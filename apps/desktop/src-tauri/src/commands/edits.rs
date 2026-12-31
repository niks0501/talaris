use super::*;
use std::cell::RefCell;
use std::collections::VecDeque;
use tauri::ipc::{Invoke, InvokeBody};

type Work = Box<dyn FnOnce() + Send>;

/// The command a window sent. Review skips the job-changed events of its own
/// commands, whose replies already carry what changed.
#[cfg_attr(test, derive(ts_rs::TS))]
#[derive(Clone, Serialize)]
pub(crate) struct Cause {
    pub(crate) window: String,
    pub(crate) command: String,
}

#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "JobChangedDto"))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct JobChanged<'a> {
    pub(super) job_id: &'a str,
    pub(super) by: Option<Cause>,
}

thread_local! {
    static CAUSE: RefCell<Option<Cause>> = const { RefCell::new(None) };
}

/// Names `cause` on every job-changed event `work` sends from this thread.
pub(crate) fn caused_by<T>(cause: Option<Cause>, work: impl FnOnce() -> T) -> T {
    struct Restore(Option<Cause>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CAUSE.set(self.0.take());
        }
    }
    let _restore = Restore(CAUSE.replace(cause));
    work()
}

pub(super) fn cause() -> Option<Cause> {
    CAUSE.with_borrow(Clone::clone)
}

#[derive(Default, Clone)]
pub(crate) struct Fifo(Arc<Mutex<Option<VecDeque<Work>>>>);

impl Fifo {
    pub(crate) fn submit(&self, work: impl FnOnce() + Send + 'static) {
        let mut line = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(waiting) = line.as_mut() {
            waiting.push_back(Box::new(work));
            return;
        }
        *line = Some(VecDeque::new());
        let queue = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut next: Option<Work> = Some(Box::new(work));
            while let Some(run) = next {
                run();
                let mut line = queue.0.lock().unwrap_or_else(|e| e.into_inner());
                next = line.as_mut().and_then(VecDeque::pop_front);
                if next.is_none() {
                    *line = None;
                }
            }
        });
    }
}

impl AppState {
    pub(super) fn reserve_edit(&self, id: &str) -> Result<BusyExportGuard, String> {
        let mut active = self
            .active_exports
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // Zero is an exclusive operation. A positive count holds the reservation
        // across the gap between consecutive saves, including their replies.
        if active.get(id) == Some(&0) {
            return Err("wait for the current operation on this job to finish first".into());
        }
        *active.entry(id.to_owned()).or_default() += 1;
        Ok(BusyExportGuard {
            active_exports: self.active_exports.clone(),
            job_id: id.to_owned(),
        })
    }
}

enum Lane {
    /// Writes one interview, so it is refused while that interview is busy.
    Edit,
    Write,
    Playback,
}

fn lane(command: &str) -> Option<Lane> {
    match command {
        "apply_word_match"
        | "refuse_word_match"
        | "apply_auto_word_matches"
        | "undo_applied_word_match"
        | "assign_speaker"
        | "set_participant_code"
        | "move_words"
        | "add_highlight"
        | "set_highlight_checked"
        | "remove_highlight"
        | "restore_highlight"
        | "set_highlight_note"
        | "move_quote_label"
        | "toggle_hidden_word"
        | "set_last_word"
        | "replace_words"
        | "choose_second_listen"
        | "undo_fix"
        | "move_theme_quote"
        | "check_passage"
        | "mark_unclear"
        | "save_who_in_interview"
        | "swap_voices"
        | "rename_job"
        | "set_study_cue"
        | "remove_study_cue"
        | "restore_study_cue"
        | "copy_study_text" => Some(Lane::Edit),
        "combine_theme_rows"
        | "rename_theme_row"
        | "restore_theme_labels"
        | "start_recording"
        | "stop_recording"
        | "mark_moment"
        | "save_settings"
        | "set_queue_mode"
        | "enqueue_transcription"
        | "pause_queue"
        | "resume_queue"
        | "cancel_queue" => Some(Lane::Write),
        "play_range" | "play_passage" | "play_voice_sample" | "play_from" | "replay_mark"
        | "replay_boundary" | "stop_playback" | "play_word_match" => Some(Lane::Playback),
        _ => None,
    }
}

/// Runs the listed commands off the window thread, in the order they arrive.
/// They stay declared without `(async)`: Tauri would otherwise schedule each on
/// its own, and a later click could overtake an earlier one. A single writer
/// also orders multi-interview theme changes and tray actions with page writes.
pub fn dispatch(
    handler: impl Fn(Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    let handler = Arc::new(handler);
    move |invoke| {
        let Some(lane) = lane(invoke.message.command()) else {
            return handler(invoke);
        };
        let webview = invoke.message.webview();
        let state = webview.state::<AppState>();
        let guard = if matches!(lane, Lane::Edit) {
            let InvokeBody::Json(body) = invoke.message.payload() else {
                invoke.resolver.reject("expected edit arguments");
                return true;
            };
            let Some(id) = body.get("jobId").and_then(|v| v.as_str()) else {
                invoke.resolver.reject("missing jobId");
                return true;
            };
            match state.reserve_edit(id) {
                Ok(guard) => Some(guard),
                Err(error) => {
                    invoke.resolver.reject(error);
                    return true;
                }
            }
        } else {
            None
        };
        let line = match lane {
            Lane::Playback => &state.playback_order,
            Lane::Edit | Lane::Write => &state.writes,
        };
        let handler = handler.clone();
        let cause = Cause {
            window: webview.label().to_owned(),
            command: invoke.message.command().to_owned(),
        };
        line.submit(move || {
            let _reservation = guard;
            caused_by(Some(cause), || handler(invoke));
        });
        true
    }
}

pub(super) fn edit<T>(
    state: &AppState,
    id: &str,
    change: impl FnOnce(&mut Review, &Path) -> Result<T, String>,
) -> Result<(Review, T), String> {
    let (review, result) = save_review(state, id, change)?;
    state.refresh_row(id, Some(&review));
    Ok((review, result))
}

pub(super) fn save_review<T>(
    state: &AppState,
    id: &str,
    change: impl FnOnce(&mut Review, &Path) -> Result<T, String>,
) -> Result<(Review, T), String> {
    let dir = job_dir(state, id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    let result = change(&mut review, &dir)?;
    review.save(&dir).map_err(|e| e.to_string())?;

    Ok((review, result))
}

/// Saves only when `change` says it changed something.
pub(super) fn edit_if_changed(
    state: &AppState,
    id: &str,
    change: impl FnOnce(&mut Review) -> bool,
) -> Result<(Review, bool), String> {
    let dir = job_dir(state, id)?;
    let mut review = Review::load(&dir).map_err(|e| e.to_string())?;
    let changed = change(&mut review);
    if changed {
        review.save(&dir).map_err(|e| e.to_string())?;
        state.refresh_row(id, Some(&review));
    }
    Ok((review, changed))
}

pub(super) fn edit_detail(
    state: &AppState,
    app: &AppHandle,
    id: &str,
    change: impl FnOnce(&mut Review, &Path) -> Result<(), String>,
) -> Result<JobDetailDto, String> {
    let (review, ()) = edit(state, id, change)?;
    saved_detail(state, app, id, &review)
}

pub(super) fn saved_detail(
    state: &AppState,
    app: &AppHandle,
    id: &str,
    review: &Review,
) -> Result<JobDetailDto, String> {
    let detail = review::detail_with_review(
        &jobs_root(&state.app_root),
        id,
        &current_my_words(state),
        Some(review),
    );
    announce_answer(state, app, id, detail.is_ok());
    state.emit_state(app);
    detail
}

/// Tells the windows about a change whose reply is the interview. Review does not
/// read it again, so what that read would have started is started here.
fn announce_answer(state: &AppState, app: &AppHandle, id: &str, answered: bool) {
    if !answered {
        // No reply will carry the change, so every window has to read it.
        caused_by(None, || state.notify_job(app, id));
        return;
    }
    if cause().is_some_and(|by| by.window == crate::REVIEW_LABEL) {
        state.second_listen.wake(app, id);
    }
    state.notify_job(app, id);
}

pub(super) fn edit_manifest(
    state: &AppState,
    app: &AppHandle,
    id: &str,
    change: impl FnOnce(&mut Manifest),
) -> Result<JobDetailDto, String> {
    let dir = job_dir(state, id)?;
    Manifest::update(&dir, change).map_err(|e| e.to_string())?;
    state.refresh_row(id, None);
    let detail = job_detail(state, &jobs_root(&state.app_root), id);
    announce_answer(state, app, id, detail.is_ok());
    state.emit_state(app);
    detail
}

#[cfg(test)]
#[path = "edits/tests/cause.rs"]
mod cause_tests;
#[cfg(test)]
mod tests;
