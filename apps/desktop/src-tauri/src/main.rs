#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ask_ai;
mod ask_share;
mod clipboard;
mod commands;
mod desktop_glass;
mod excerpts;
mod first_timing;
mod inside;
mod mic_test;
mod packaged;
mod panel_place;
mod protection;
mod queue;
mod second_listen;
mod settings;
mod speaker_guess;
mod storage;
mod study;
mod tray;
#[cfg(test)]
mod tray_tests;

use std::process::ExitCode;
use std::sync::atomic::Ordering;

use commands::AppState;
use settings::QueueMode;
use storage::{default_app_root, ensure_safe_jobs_root};
use talaris_core::plain;
use talaris_core::plain::Plain;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
#[cfg(windows)]
use tauri::{
    Runtime,
    window::{Effect, EffectsBuilder},
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tray::{
    ExitAction, Opening, TrayRecordOutcome, WakeAction, apply_tray_update, exit_action,
    panel_reveal, tray_record_outcome, wake_action,
};
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

pub const PANEL_LABEL: &str = "panel";
pub const REVIEW_LABEL: &str = "review";
const TRAY_ID: &str = "talaris-tray";
const TRAY_ICON_RGBA: &[u8] = include_bytes!("../icons/tray-32.rgba");
const TRAY_ICON_SIZE: u32 = 32;

struct TrayRecording {
    record: MenuItem<tauri::Wry>,
    shown: std::sync::Mutex<Option<commands::TrayStatus>>,
}

/// State is emitted from worker threads, so the tray is only touched on the
/// main thread and the caller never waits for it.
pub fn sync_tray(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(tray) = handle.tray_by_id(TRAY_ID) else {
            return;
        };
        let Some(recording) = handle.try_state::<TrayRecording>() else {
            return;
        };
        let Some(state) = handle.try_state::<AppState>() else {
            return;
        };
        let status = state.tray_status();
        let mut shown = recording.shown.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(next) = apply_tray_update(&mut shown, status) {
            let _ = tray.set_tooltip(Some(&next.tooltip));
            let _ = recording.record.set_text(next.record_label);
        }
    });
}

#[cfg(windows)]
fn trim_idle_tray_memory() {
    use windows::Win32::System::Memory::{GetProcessHeap, HEAP_FLAGS, HeapCompact};
    use windows::Win32::System::Threading::{GetCurrentProcess, SetProcessWorkingSetSize};

    unsafe {
        if let Ok(heap) = GetProcessHeap() {
            let _ = HeapCompact(heap, HEAP_FLAGS(0));
        }
        // WHY: Asking for (MAX, MAX) is the Win32 hint to trim the idle working set.
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
    }
}

#[cfg(not(windows))]
fn trim_idle_tray_memory() {}

/// Both panel builders start hidden, so it never appears anywhere else first.
fn open_at_its_place(window: &tauri::WebviewWindow, opening: Opening) {
    let _ = panel_place::place(window);
    let reveal = panel_reveal(opening);
    if reveal.activate {
        let _ = window.show();
        let _ = window.set_focus();
    } else {
        raise_without_focus(window);
    }
}

/// Tauri's `show` activates the window, which would take the keyboard.
#[cfg(windows)]
fn raise_without_focus(window: &WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::{
        HWND_TOPMOST, SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowPos,
        ShowWindow,
    };
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = windows::Win32::Foundation::HWND(hwnd.0);
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

#[cfg(not(windows))]
fn raise_without_focus(window: &WebviewWindow) {
    let _ = window.show();
}

pub fn show_panel_window(app: &AppHandle) -> Result<(), Plain> {
    open_panel(app, Opening::Focused)
}

/// Puts the panel in sight for a warning that cannot wait to be looked for.
pub fn warn_with_panel(app: &AppHandle) -> Result<(), Plain> {
    open_panel(app, Opening::Warning)
}

fn open_panel(app: &AppHandle, opening: Opening) -> Result<(), Plain> {
    if let Some(window) = app.get_webview_window(PANEL_LABEL) {
        // WHY: A minimized window reports a parking spot off screen instead of its frame. Restoring
        // it activates it, so a warning leaves that to the raise.
        if panel_reveal(opening).unminimize {
            let _ = window.unminimize();
        }
        open_at_its_place(&window, opening);
        return Ok(());
    }
    let want_glass = app
        .try_state::<AppState>()
        .map(|s| {
            s.settings
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .desktop_glass
        })
        .unwrap_or(true);
    if !desktop_glass::has_graphics_acceleration() {
        return build_frosted_or_solid_panel(app, opening, false);
    }
    #[cfg(windows)]
    if want_glass
        && windows_version::OsVersion::current().build >= 22000
        && desktop_glass::is_transparency_enabled()
    {
        if build_desktop_glass_panel(app, opening).is_ok() {
            return Ok(());
        }
        destroy_panel_window(app);
    }
    let _ = want_glass;
    build_frosted_or_solid_panel(app, opening, true)
}

pub fn reopen_panel_window(app: &AppHandle) -> Result<(), Plain> {
    destroy_panel_window(app);
    show_panel_window(app)
}

/// Keeps wry's defaults (including autoplay for quote playback) and turns off
/// WebView2's update, config and proxy lookups. WebView2's browser process can
/// still contact Microsoft outside Chromium's NetworkService.
#[cfg(windows)]
const WEBVIEW2_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --disable-background-networking --disable-component-update --no-proxy-server --disable-sync --no-pings --disable-domain-reliability --disable-client-side-phishing-detection";

#[cfg(windows)]
fn apply_webview_args<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    builder.additional_browser_args(WEBVIEW2_BROWSER_ARGS)
}

#[cfg(not(windows))]
fn apply_webview_args<'a, R: tauri::Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    builder
}

#[cfg(windows)]
fn build_desktop_glass_panel(app: &AppHandle, opening: Opening) -> Result<(), Plain> {
    let builder = apply_webview_args(WebviewWindowBuilder::new(
        app,
        PANEL_LABEL,
        WebviewUrl::App("index.html".into()),
    ))
    .title("Talaris")
    .inner_size(372.0, 620.0)
    .min_inner_size(372.0, 140.0)
    .resizable(false)
    .always_on_top(false)
    .decorations(false)
    .focused(opening == Opening::Focused)
    .transparent(true)
    .visible(false)
    .initialization_script("window.__TALARIS_DESKTOP_GLASS__ = true;");
    let window = builder.build().map_err(|_| Plain::general())?;
    panel_place::watch(&window);
    open_at_its_place(&window, opening);
    let hwnd = window.hwnd().map_err(|_| Plain::general())?;
    let controller = desktop_glass::DesktopGlassController::start(hwnd.0 as isize)
        .map_err(|_| Plain::general())?;
    if let Some(state) = app.try_state::<AppState>() {
        let prev = state
            .desktop_glass
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .replace(controller);
        if let Some(old) = prev {
            old.stop();
        }
    } else {
        controller.stop();
    }
    Ok(())
}

const SOLID_SCRIPT: &str = "window.__TALARIS_SOLID__ = true;";

fn build_frosted_or_solid_panel(
    app: &AppHandle,
    opening: Opening,
    accelerated: bool,
) -> Result<(), Plain> {
    // WHY: Without decorations the window still has WS_CAPTION and WS_SIZEBOX; only the title bar
    // is hidden. DWM frosts no window that lacks those frame styles.
    let builder = apply_webview_args(WebviewWindowBuilder::new(
        app,
        PANEL_LABEL,
        WebviewUrl::App("index.html".into()),
    ))
    .title("Talaris")
    .inner_size(372.0, 620.0)
    .min_inner_size(372.0, 140.0)
    .resizable(false)
    .always_on_top(false)
    .decorations(false)
    .focused(opening == Opening::Focused)
    .visible(false);
    // WHY: Frost is a live blur of the desktop, so a PC without graphics acceleration gets none.
    let builder = if accelerated {
        #[cfg(windows)]
        let builder = frosted(builder);
        builder
    } else {
        builder.initialization_script(SOLID_SCRIPT)
    };
    let window = builder.build().map_err(|_| Plain::general())?;
    panel_place::watch(&window);
    open_at_its_place(&window, opening);
    Ok(())
}

// WHY: Windows 11 22H2 is the first build with the system acrylic backdrop. Older builds keep an
// opaque window, and the page stays solid unless it is told otherwise.
#[cfg(windows)]
fn frosted<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    if windows_version::OsVersion::current().build < 22621 {
        return builder;
    }
    builder
        .transparent(true)
        .effects(EffectsBuilder::new().effect(Effect::Acrylic).build())
        .initialization_script("window.__TALARIS_FROSTED__ = true;")
}

pub fn destroy_panel_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        let controller = state
            .desktop_glass
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(c) = controller {
            c.stop();
        }
    }
    if let Some(window) = app.get_webview_window(PANEL_LABEL) {
        let _ = window.destroy();
    }
    end_mic_test(app);
}

fn end_mic_test(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.mic_test.end_off_thread();
    }
}

#[cfg(windows)]
fn foreground_hwnd() -> isize {
    unsafe { GetForegroundWindow() }.0 as isize
}

#[cfg(windows)]
fn panel_hwnd(window: &WebviewWindow) -> Option<isize> {
    window.hwnd().ok().map(|hwnd| hwnd.0 as isize)
}

#[cfg(not(windows))]
fn foreground_hwnd() -> isize {
    1
}

#[cfg(not(windows))]
fn panel_hwnd(window: &WebviewWindow) -> Option<isize> {
    window.is_focused().unwrap_or(false).then_some(1)
}

pub fn panel_is_in_front(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window(PANEL_LABEL) else {
        return false;
    };
    let minimized = window.is_minimized().unwrap_or(false);
    matches!(
        wake_action(panel_hwnd(&window), foreground_hwnd(), minimized),
        WakeAction::Close
    )
}

pub fn toggle_panel_window(app: &AppHandle) {
    let action = match app.get_webview_window(PANEL_LABEL) {
        Some(window) => {
            let minimized = window.is_minimized().unwrap_or(false);
            wake_action(panel_hwnd(&window), foreground_hwnd(), minimized)
        }
        None => wake_action(None, foreground_hwnd(), false),
    };
    match action {
        WakeAction::Close => destroy_panel_window(app),
        WakeAction::ShowFocused { .. } => {
            let _ = show_panel_window(app);
        }
    }
}

/// `ask` opens the interview's Ask AI sheet too.
pub fn show_review_window(app: &AppHandle, job_id: Option<String>, ask: bool) -> Result<(), Plain> {
    let state = app.state::<AppState>();
    state.rescan();
    if let Some(window) = app.get_webview_window(REVIEW_LABEL) {
        state.emit_state(app);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        if let Some(id) = job_id {
            let event = if ask {
                "talaris://open-ask"
            } else {
                "talaris://select-job"
            };
            let _ = app.emit_to(REVIEW_LABEL, event, id);
        }
        return Ok(());
    }
    let url = match job_id {
        Some(id) if ask => format!("review.html?job={id}&ask=1"),
        Some(id) => format!("review.html?job={id}"),
        None => "review.html".to_string(),
    };
    let builder = apply_webview_args(WebviewWindowBuilder::new(
        app,
        REVIEW_LABEL,
        WebviewUrl::App(url.into()),
    ))
    .title("Talaris Review")
    .inner_size(1100.0, 740.0)
    .min_inner_size(760.0, 520.0)
    .resizable(true);
    let builder = if desktop_glass::has_graphics_acceleration() {
        builder
    } else {
        builder.initialization_script(SOLID_SCRIPT)
    };
    builder.build().map_err(|_| Plain::general())?;
    Ok(())
}

/// Opens Review focused on a specific word index without playing or checking.
pub fn show_review_window_at_word(
    app: &AppHandle,
    job_id: String,
    first_word: usize,
) -> Result<(), Plain> {
    let state = app.state::<AppState>();
    state.rescan();
    if let Some(window) = app.get_webview_window(REVIEW_LABEL) {
        state.emit_state(app);
        // reason: Window focus hints are best-effort once Review is already open.
        let _ = window.show();
        // reason: Unminimize may fail harmlessly if the window is not minimized.
        let _ = window.unminimize();
        // reason: Windows may refuse background focus theft; Review still receives the event.
        let _ = window.set_focus();
        // reason: If Review closes mid-emit, reopening is not wanted.
        let _ = app.emit_to(REVIEW_LABEL, "talaris://open-word", (job_id, first_word));
        return Ok(());
    }
    let url = format!("review.html?job={job_id}&word={first_word}");
    let builder = apply_webview_args(WebviewWindowBuilder::new(
        app,
        REVIEW_LABEL,
        WebviewUrl::App(url.into()),
    ))
    .title("Talaris Review")
    .inner_size(1100.0, 740.0)
    .min_inner_size(760.0, 520.0)
    .resizable(true);
    let builder = if desktop_glass::has_graphics_acceleration() {
        builder
    } else {
        builder.initialization_script(SOLID_SCRIPT)
    };
    builder.build().map_err(|_| Plain::general())?;
    Ok(())
}

pub fn destroy_review_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(REVIEW_LABEL) {
        let _ = window.destroy();
    }
}

fn bind_shortcuts(app: &AppHandle, wake: &str, mark: &str) -> Result<(), Plain> {
    let taken = |_| plain!("Another app may be using that shortcut. Choose a different one.");
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.on_shortcut(wake, |app, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            toggle_panel_window(app);
        }
    })
    .map_err(taken)?;
    gs.on_shortcut(mark, |app, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            queue_menu(app, "mark".into());
        }
    })
    .map_err(taken)?;
    Ok(())
}

pub fn register_shortcuts_with_rollback(
    app: &AppHandle,
    wake: &str,
    mark: &str,
    rollback: Option<(&str, &str)>,
) -> Result<(), Plain> {
    match bind_shortcuts(app, wake, mark) {
        Ok(()) => Ok(()),
        Err(err) => {
            if let Some((old_wake, old_mark)) = rollback {
                // reason: The refusal of the new shortcut is what the person can act on.
                let _ = bind_shortcuts(app, old_wake, old_mark);
            }
            Err(err)
        }
    }
}

fn queue_menu(handle: &AppHandle, id: String) {
    let app = handle.clone();
    handle
        .state::<AppState>()
        .writes
        .submit(move || run_menu(&app, &id));
}

fn run_menu(app: &AppHandle, id: &str) {
    match id {
        "show" => toggle_panel_window(app),
        "record" => {
            if let Some(state) = app.try_state::<AppState>() {
                let active = state
                    .recording
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .is_some();
                let result = if active {
                    commands::stop_recording_inner(&state, Some(app))
                } else {
                    commands::start_watched_recording(app, &state, None)
                };
                match tray_record_outcome(result.map(|_| ())) {
                    TrayRecordOutcome::ClearAndSync => {
                        state.clear_error(app);
                        state.emit_state(app);
                    }
                    TrayRecordOutcome::ReportAndReveal { error } => {
                        state.hold_tray_failure(&error);
                        state.record_error(app, error);
                        if let Err(err) = show_panel_window(app) {
                            state.record_error(app, err);
                        }
                    }
                }
            }
        }
        "mark" => {
            if let Some(state) = app.try_state::<AppState>() {
                match commands::mark_moment_inner(&state) {
                    Ok(_) => {
                        state.clear_error(app);
                        state.emit_state(app);
                    }
                    Err(err) => state.record_error(app, err),
                }
            }
        }
        mode @ ("quiet" | "fast") => {
            if let Some(state) = app.try_state::<AppState>() {
                let mode = if mode == "quiet" {
                    QueueMode::Quiet
                } else {
                    QueueMode::Fast
                };
                state.queue.set_mode(mode);
                let saved = {
                    let mut s = state.settings.lock().unwrap_or_else(|e| e.into_inner());
                    s.mode = mode;
                    s.save(&state.app_root)
                };
                if saved.is_err() {
                    let message =
                        plain!("The speed changed. Talaris could not save it for next time.");
                    state.hold_tray_failure(&message);
                    state.record_error(app, message);
                } else {
                    state.emit_state(app);
                }
            }
        }
        "pause" => {
            if let Some(state) = app.try_state::<AppState>() {
                state.queue.pause();
                state.emit_state(app);
            }
        }
        "resume" => {
            if let Some(state) = app.try_state::<AppState>() {
                match commands::resume_queue_inner(app, &state) {
                    Ok(_) => state.clear_error(app),
                    Err(err) => state.record_error(app, err),
                }
            }
        }
        "review" => {
            if let Err(error) = show_review_window(app, None, false) {
                app.state::<AppState>().record_error(app, error);
            }
        }
        "folder" => {
            if let Some(state) = app.try_state::<AppState>() {
                match ensure_safe_jobs_root(&state.app_root) {
                    Ok(dir) => {
                        if let Err(err) = commands::open_folder_in_shell(&dir) {
                            state.record_error(app, err);
                        }
                    }
                    Err(err) => state.record_error(app, err),
                }
            }
        }
        "quit" => {
            if let Some(state) = app.try_state::<AppState>() {
                state.quitting.store(true, Ordering::SeqCst);
                drop(state.mic_test.end());
                if let Err(error) = commands::stop_recording_inner(&state, None) {
                    state.record_error(app, error);
                }
                state.queue.pause();
                state.second_listen.stop(None);
            }
            app.exit(0);
        }
        _ => {}
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let record = MenuItem::with_id(app, "record", "Start recording", true, None::<&str>)?;
    app.manage(TrayRecording {
        record: record.clone(),
        shown: std::sync::Mutex::new(None),
    });
    let mark = MenuItem::with_id(app, "mark", "Mark moment", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let show = MenuItem::with_id(app, "show", "Open Talaris", true, None::<&str>)?;
    let review = MenuItem::with_id(app, "review", "Open Review", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let pause = MenuItem::with_id(app, "pause", "Pause transcription", true, None::<&str>)?;
    let resume = MenuItem::with_id(app, "resume", "Resume transcription", true, None::<&str>)?;
    let quiet = MenuItem::with_id(app, "quiet", "Work quietly", true, None::<&str>)?;
    let fast = MenuItem::with_id(app, "fast", "Finish faster", true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let folder = MenuItem::with_id(app, "folder", "Open interviews folder", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Talaris", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &record, &mark, &sep1, &show, &review, &sep2, &pause, &resume, &quiet, &fast, &sep3,
            &folder, &quit,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Talaris — Offline interview transcriber")
        .on_menu_event(|app, event| queue_menu(app, event.id.as_ref().to_owned()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_panel_window(tray.app_handle());
            }
        });

    // WHY: Use the pixel-aligned 32x32 RGBA rendition so the three vertical strokes remain distinct
    // when Windows downsamples the tray icon to 16 px.
    let tray_icon = tauri::image::Image::new(TRAY_ICON_RGBA, TRAY_ICON_SIZE, TRAY_ICON_SIZE);
    builder = builder.icon(tray_icon);
    builder.build(app)?;
    Ok(())
}

fn invoke_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    commands::dispatch(tauri::generate_handler![
        commands::get_snapshot,
        commands::search_recordings,
        commands::get_recording_status,
        commands::dismiss_recovery,
        commands::hide_panel,
        commands::set_glass_pieces,
        commands::open_review_window,
        commands::open_review_at_word,
        commands::open_speech_page,
        commands::take_asked_page,
        commands::start_recording,
        commands::tray_failure_taken,
        commands::stop_recording,
        commands::mark_moment,
        commands::import_audio_file,
        commands::import_audio_named,
        commands::suggest_name_from_filename,
        commands::import_voice_notes,
        commands::combine_recordings,
        commands::enqueue_transcription,
        commands::set_queue_mode,
        commands::pause_queue,
        commands::resume_queue,
        commands::cancel_queue,
        commands::save_settings,
        commands::get_job_detail,
        commands::apply_word_match,
        commands::refuse_word_match,
        commands::apply_auto_word_matches,
        commands::undo_applied_word_match,
        commands::play_word_match,
        commands::assign_speaker,
        commands::set_participant_code,
        commands::move_words,
        commands::add_highlight,
        commands::set_highlight_checked,
        commands::remove_highlight,
        commands::restore_highlight,
        commands::set_highlight_note,
        commands::move_quote_label,
        commands::toggle_hidden_word,
        commands::set_last_word,
        commands::replace_words,
        commands::choose_second_listen,
        commands::undo_fix,
        commands::suggest_labels,
        commands::get_theme_table,
        commands::get_chapter_note,
        commands::move_theme_quote,
        commands::combine_theme_rows,
        commands::rename_theme_row,
        commands::restore_theme_labels,
        commands::export_theme_table_docx,
        commands::export_theme_table_csv,
        commands::export_defense_proof_pack,
        commands::open_saved_folder,
        commands::play_range,
        commands::play_passage,
        commands::await_passage,
        commands::check_passage,
        commands::mark_unclear,
        commands::replace_job_audio,
        commands::save_who_in_interview,
        commands::swap_voices,
        commands::play_voice_sample,
        commands::rename_job,
        commands::create_folder,
        commands::rename_folder,
        commands::delete_folder,
        commands::restore_folder,
        commands::move_jobs_to_folder,
        commands::list_input_devices,
        commands::start_mic_test,
        commands::read_mic_test,
        commands::stop_mic_test,
        commands::play_from,
        commands::replay_mark,
        commands::replay_boundary,
        commands::stop_playback,
        commands::export_job,
        commands::get_job_text_preview,
        commands::get_coded_quote,
        ask_ai::ask_status,
        ask_ai::ask_preview,
        ask_ai::ask_start,
        ask_ai::ask_send_draft,
        ask_ai::ask_discard_draft,
        ask_ai::ask_seen,
        ask_ai::ask_sign_in,
        ask_ai::ask_cancel_sign_in,
        ask_ai::ask_stop,
        ask_ai::ask_keep,
        ask_ai::ask_paste,
        ask_ai::ask_found,
        ask_ai::ask_get_program,
        ask_ai::ask_report,
        ask_ai::ask_use,
        commands::copy_privately,
        protection::recovery_key_create,
        protection::recovery_key_show,
        protection::recovery_key_save,
        protection::unlock_with_recovery_key,
        protection::start_fresh,
        study::get_study,
        study::set_study_cue,
        study::remove_study_cue,
        study::restore_study_cue,
        study::copy_study_text,
        excerpts::get_excerpts,
        excerpts::copy_excerpts,
        commands::list_models,
        commands::import_local_model,
        commands::export_portable_job,
        commands::delete_job,
        commands::open_job_folder,
        commands::open_notes_folder,
        commands::open_windows_sound_settings,
        commands::open_windows_microphone_settings,
        commands::open_web_page,
    ])
}

fn main() -> ExitCode {
    let app_state = AppState::new(default_app_root());
    let (initial_wake, initial_mark) = {
        let s = app_state.settings.lock().unwrap_or_else(|e| e.into_inner());
        (s.wake_shortcut.clone(), s.mark_shortcut.clone())
    };

    let built = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = show_panel_window(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(app_state)
        .invoke_handler(invoke_handler())
        .on_page_load(|webview, payload| {
            if webview.label() == PANEL_LABEL
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                end_mic_test(webview.app_handle());
            }
        })
        .on_window_event(|window, event| {
            let left_panel = match event {
                tauri::WindowEvent::Destroyed => true,
                // WHY: Windows reports minimizing as a resize.
                tauri::WindowEvent::Resized(_) => window.is_minimized().unwrap_or(false),
                _ => false,
            };
            if window.label() == PANEL_LABEL && left_panel {
                end_mic_test(window.app_handle());
            }
            if window.label() == REVIEW_LABEL && matches!(event, tauri::WindowEvent::Destroyed) {
                commands::stop_playback(window.state::<AppState>());
                let state = window.state::<AppState>();
                state
                    .removed
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
            }
        })
        .setup(move |app| {
            if let Some(state) = app.try_state::<AppState>() {
                commands::install_completion_notifier(app.handle().clone(), &state);
                let handle = app.handle().clone();
                let words = app.handle().clone();
                state.asks.on_hiding(move |dir| {
                    let words = commands::current_my_words(&words.state::<commands::AppState>());
                    talaris_core::ask::Hiding::now(dir, &words).ok()
                });
                state.asks.on_change(move |job_id| {
                    let _ = handle.emit("talaris://ask-changed", job_id);
                    let state = handle.state::<commands::AppState>();
                    state.refresh_row(job_id, None);
                    state.emit_state(&handle);
                });
            }
            commands::spawn_bundled_verification(app.handle().clone());
            protection::watch_preparing(app.handle().clone());
            build_tray(app.handle())?;
            if let Err(err) =
                register_shortcuts_with_rollback(app.handle(), &initial_wake, &initial_mark, None)
                && let Some(state) = app.try_state::<AppState>()
            {
                state.record_error(app.handle(), err);
            }
            if let Err(err) = show_panel_window(app.handle())
                && let Some(state) = app.try_state::<AppState>()
            {
                state.record_error(app.handle(), err);
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    let app = match built {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Talaris could not start: {error}");
            return ExitCode::FAILURE;
        }
    };

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { code, api, .. } = event {
            let quitting = app_handle
                .try_state::<AppState>()
                .is_some_and(|s| s.quitting.load(Ordering::SeqCst));
            let windows_empty = app_handle.webview_windows().is_empty();
            let is_idle = !quitting
                && code.is_none()
                && windows_empty
                && app_handle
                    .try_state::<AppState>()
                    .is_some_and(|s| s.try_is_idle());
            match exit_action(quitting, code, windows_empty, is_idle) {
                ExitAction::AllowExit => {}
                ExitAction::PreventAndKeep => api.prevent_exit(),
                ExitAction::PreventAndTrim => {
                    api.prevent_exit();
                    trim_idle_tray_memory();
                }
            }
        }
    });
    ExitCode::SUCCESS
}
