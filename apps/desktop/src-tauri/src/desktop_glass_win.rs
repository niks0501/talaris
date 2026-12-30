//! Win32 backdrop window, region clipping, and render loop for the desktop glass layer.

use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
use windows::Win32::Graphics::Gdi::{
    ClientToScreen, CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, RGN_OR,
    SetWindowRgn,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetWindowRect,
    IsWindowVisible, MSG, PM_REMOVE, PeekMessageW, RegisterClassExW, SW_HIDE, SW_SHOWNOACTIVATE,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SetWindowDisplayAffinity,
    SetWindowPos, ShowWindow, TranslateMessage, WDA_EXCLUDEFROMCAPTURE, WNDCLASSEXW,
    WS_EX_NOACTIVATE, WS_EX_NOREDIRECTIONBITMAP, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP,
};
use windows::core::w;

use super::gpu::GpuPipeline;
use super::{
    GlassLayerStatus, GlassPiece, PhysRect, is_software_adapter, resolve_pixel_scale, scale_piece,
};

const CLASS_NAME: windows::core::PCWSTR = w!("TalarisDesktopGlassBackdrop");

pub fn is_transparency_enabled() -> bool {
    let mut value: u32 = 1;
    let mut size = size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"),
            w!("EnableTransparency"),
            RRF_RT_REG_DWORD,
            None,
            Some((&mut value as *mut u32).cast::<c_void>()),
            Some(&mut size),
        )
    };
    if status.is_err() {
        return true;
    }
    value != 0
}

/// Looks at the adapter a default Direct3D device would use. A failed query counts as
/// accelerated: the glass layer and the page each still fall back when they cannot draw.
pub fn has_graphics_acceleration() -> bool {
    let desc = unsafe {
        CreateDXGIFactory1::<IDXGIFactory1>()
            .and_then(|factory| factory.EnumAdapters1(0))
            .and_then(|adapter| adapter.GetDesc1())
    };
    desc.map_or(true, |d| {
        !is_software_adapter(d.VendorId, d.DeviceId, d.Flags)
    })
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

fn register_backdrop_class() -> Result<(), String> {
    static REGISTERED: AtomicBool = AtomicBool::new(false);
    if REGISTERED.load(Ordering::Acquire) {
        return Ok(());
    }
    unsafe {
        let hinst = GetModuleHandleW(None).map_err(|e| format!("cannot get module handle: {e}"))?;
        let wc = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinst.into(),
            lpszClassName: CLASS_NAME,
            ..Default::default()
        };
        let atom = RegisterClassExW(&wc);
        if atom == 0 {
            // Error 1410 (ERROR_CLASS_ALREADY_EXISTS) is safe to ignore.
            let err = windows::core::Error::from_win32();
            if err.code().0 as u32 != 0x8007_0582 {
                return Err(format!("cannot register glass window class: {err}"));
            }
        }
    }
    REGISTERED.store(true, Ordering::Release);
    Ok(())
}

/// Screen-space rectangle of the panel's WebView2 client area (excludes invisible frame borders).
fn get_panel_client_screen_rect(panel_hwnd: HWND) -> Result<(PhysRect, i32, i32), String> {
    unsafe {
        let mut client = RECT::default();
        GetClientRect(panel_hwnd, &mut client).map_err(|e| format!("GetClientRect failed: {e}"))?;
        let mut origin = POINT { x: 0, y: 0 };
        if !ClientToScreen(panel_hwnd, &mut origin).as_bool() {
            return Err("ClientToScreen failed".into());
        }
        let mut win_rect = RECT::default();
        GetWindowRect(panel_hwnd, &mut win_rect)
            .map_err(|e| format!("GetWindowRect failed: {e}"))?;
        let offset_x = origin.x - win_rect.left;
        let offset_y = origin.y - win_rect.top;
        let rect = PhysRect {
            left: origin.x,
            top: origin.y,
            right: origin.x + (client.right - client.left).max(0),
            bottom: origin.y + (client.bottom - client.top).max(0),
        };
        Ok((rect, offset_x, offset_y))
    }
}

fn read_window_dpi_scale(panel_hwnd: HWND) -> f32 {
    let dpi = unsafe { GetDpiForWindow(panel_hwnd) };
    if dpi > 0 { dpi as f32 / 96.0 } else { 1.0 }
}

pub fn fit_panel_to_pieces(
    panel_hwnd: HWND,
    pieces: &[GlassPiece],
    reported_pixel_scale: Option<f32>,
) -> f32 {
    // WebView2 applies Windows Text Size as page zoom (`devicePixelRatio`), which
    // GetDpiForWindow alone does not include.
    let scale = resolve_pixel_scale(reported_pixel_scale, read_window_dpi_scale(panel_hwnd));
    apply_panel_region(panel_hwnd, pieces, scale);
    scale
}

fn apply_panel_region(panel_hwnd: HWND, pieces: &[GlassPiece], pixel_scale: f32) {
    if pieces.is_empty() {
        return;
    }
    let Ok((_, offset_x, offset_y)) = get_panel_client_screen_rect(panel_hwnd) else {
        return;
    };
    unsafe {
        let combined = CreateRectRgn(0, 0, 0, 0);
        if combined.is_invalid() {
            return;
        }
        for piece in pieces {
            let (x, y, w, h, r, _) = scale_piece(piece, pixel_scale);
            if w <= 1.0 || h <= 1.0 {
                continue;
            }
            let left = x.floor() as i32 + offset_x;
            let top = y.floor() as i32 + offset_y;
            let right = (x + w).ceil() as i32 + offset_x;
            let bottom = (y + h).ceil() as i32 + offset_y;
            let diam = (r * 2.0).round() as i32;
            let rgn = CreateRoundRectRgn(left, top, right + 1, bottom + 1, diam, diam);
            if !rgn.is_invalid() {
                let _ = CombineRgn(Some(combined), Some(combined), Some(rgn), RGN_OR);
                let _ = DeleteObject(rgn.into());
            }
        }
        // SetWindowRgn takes ownership of `combined` on success.
        if SetWindowRgn(panel_hwnd, Some(combined), true) == 0 {
            let _ = DeleteObject(combined.into());
        }
    }
}

fn clear_panel_region(panel_hwnd: HWND) {
    unsafe {
        let _ = SetWindowRgn(panel_hwnd, None, true);
    }
}

struct SharedState {
    pieces: Mutex<Vec<GlassPiece>>,
    pieces_dirty: AtomicBool,
    stop: AtomicBool,
    active: AtomicBool,
    renders: AtomicU64,
    skipped_frames: AtomicU64,
    dpi_bits: AtomicU32,
    reported_scale_bits: AtomicU32,
    reason: Mutex<Option<String>>,
}

impl SharedState {
    fn reported_pixel_scale(&self) -> Option<f32> {
        let bits = self.reported_scale_bits.load(Ordering::Acquire);
        if bits == 0 {
            None
        } else {
            Some(f32::from_bits(bits))
        }
    }

    fn store_reported_pixel_scale(&self, reported: Option<f32>) {
        if let Some(scale) = reported
            && scale.is_finite()
            && scale > 0.0
        {
            self.reported_scale_bits
                .store(scale.to_bits(), Ordering::Release);
        }
    }
}

pub struct DesktopGlassController {
    panel_hwnd: isize,
    shared: Arc<SharedState>,
    thread: Option<JoinHandle<()>>,
}

impl DesktopGlassController {
    pub fn start(panel_hwnd_raw: isize) -> Result<Self, String> {
        if windows_version::OsVersion::current().build < 22000 {
            return Err("desktop glass requires Windows 11".into());
        }
        if !is_transparency_enabled() {
            return Err("Windows transparency effects are off".into());
        }
        register_backdrop_class()?;

        let panel_hwnd = HWND(panel_hwnd_raw as *mut c_void);
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(panel_hwnd, &mut rect)
                .map_err(|e| format!("GetWindowRect failed: {e}"))?;
            SetWindowDisplayAffinity(panel_hwnd, WDA_EXCLUDEFROMCAPTURE)
                .map_err(|e| format!("cannot exclude panel from capture: {e}"))?;
        }
        let dpi_scale = read_window_dpi_scale(panel_hwnd);

        let shared = Arc::new(SharedState {
            pieces: Mutex::new(Vec::new()),
            pieces_dirty: AtomicBool::new(false),
            stop: AtomicBool::new(false),
            active: AtomicBool::new(true),
            renders: AtomicU64::new(0),
            skipped_frames: AtomicU64::new(0),
            dpi_bits: AtomicU32::new(dpi_scale.to_bits()),
            reported_scale_bits: AtomicU32::new(0),
            reason: Mutex::new(None),
        });

        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let shared_bg = Arc::clone(&shared);
        let handle = thread::Builder::new()
            .name("talaris-desktop-glass".into())
            .spawn(move || {
                run_glass_thread(panel_hwnd_raw, shared_bg, ready_tx);
            })
            .map_err(|e| format!("cannot spawn glass thread: {e}"))?;

        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                panel_hwnd: panel_hwnd_raw,
                shared,
                thread: Some(handle),
            }),
            Ok(Err(err)) => {
                shared.stop.store(true, Ordering::Release);
                let _ = handle.join();
                Err(err)
            }
            Err(_) => Err("glass thread exited during startup".into()),
        }
    }

    pub fn update_pieces(&self, pieces: Vec<GlassPiece>, pixel_scale: Option<f32>) {
        self.shared.store_reported_pixel_scale(pixel_scale);
        let reported = self.shared.reported_pixel_scale();
        let panel_hwnd = HWND(self.panel_hwnd as *mut c_void);
        let effective_scale = fit_panel_to_pieces(panel_hwnd, &pieces, reported);
        self.shared
            .dpi_bits
            .store(effective_scale.to_bits(), Ordering::Release);
        *self.shared.pieces.lock().unwrap_or_else(|e| e.into_inner()) = pieces;
        self.shared.pieces_dirty.store(true, Ordering::Release);
    }

    pub fn status(&self) -> GlassLayerStatus {
        let active = self.shared.active.load(Ordering::Acquire);
        GlassLayerStatus {
            active,
            mode: if active {
                "desktop-glass".into()
            } else {
                "frosted".into()
            },
            reason: self
                .shared
                .reason
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
            renders: self.shared.renders.load(Ordering::Acquire),
            skipped_frames: self.shared.skipped_frames.load(Ordering::Acquire),
            dpi_scale: f32::from_bits(self.shared.dpi_bits.load(Ordering::Acquire)),
        }
    }

    pub fn stop(mut self) {
        self.shared.stop.store(true, Ordering::Release);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        clear_panel_region(HWND(self.panel_hwnd as *mut c_void));
        self.shared.active.store(false, Ordering::Release);
    }
}

impl Drop for DesktopGlassController {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        clear_panel_region(HWND(self.panel_hwnd as *mut c_void));
    }
}

fn run_glass_thread(
    panel_hwnd_raw: isize,
    shared: Arc<SharedState>,
    ready_tx: std::sync::mpsc::Sender<Result<(), String>>,
) {
    let panel_hwnd = HWND(panel_hwnd_raw as *mut c_void);
    let (init_panel, _, _) = match get_panel_client_screen_rect(panel_hwnd) {
        Ok(v) => v,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return;
        }
    };
    let w = init_panel.width().max(1) as u32;
    let h = init_panel.height().max(1) as u32;

    let glass_hwnd = unsafe {
        let hinst = match GetModuleHandleW(None) {
            Ok(h) => h,
            Err(e) => {
                let _ = ready_tx.send(Err(format!("GetModuleHandleW failed: {e}")));
                return;
            }
        };
        let ex =
            WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_NOREDIRECTIONBITMAP;
        match CreateWindowExW(
            ex,
            CLASS_NAME,
            w!("Talaris Glass"),
            WS_POPUP,
            init_panel.left,
            init_panel.top,
            w as i32,
            h as i32,
            None,
            None,
            Some(hinst.into()),
            None,
        ) {
            Ok(hwnd) => hwnd,
            Err(e) => {
                let _ = ready_tx.send(Err(format!("CreateWindowExW failed: {e}")));
                return;
            }
        }
    };

    if let Err(e) = unsafe { SetWindowDisplayAffinity(glass_hwnd, WDA_EXCLUDEFROMCAPTURE) } {
        unsafe {
            let _ = DestroyWindow(glass_hwnd);
        }
        let _ = ready_tx.send(Err(format!(
            "cannot exclude glass window from capture: {e}"
        )));
        return;
    }

    let mut pipeline = match GpuPipeline::new(glass_hwnd, w, h) {
        Ok(p) => p,
        Err(e) => {
            unsafe {
                let _ = DestroyWindow(glass_hwnd);
            }
            let _ = ready_tx.send(Err(e));
            return;
        }
    };

    if let Err(e) = pipeline.ensure_duplication(init_panel) {
        drop(pipeline);
        unsafe {
            let _ = DestroyWindow(glass_hwnd);
        }
        let _ = ready_tx.send(Err(e));
        return;
    }

    unsafe {
        let _ = SetWindowPos(
            glass_hwnd,
            Some(panel_hwnd),
            init_panel.left,
            init_panel.top,
            w as i32,
            h as i32,
            SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        );
        let _ = ShowWindow(glass_hwnd, SW_SHOWNOACTIVATE);
    }

    let _ = ready_tx.send(Ok(()));

    let mut last_rect = init_panel;
    let mut last_offset = (0.0f32, 0.0f32);
    let mut access_lost_retries = 0u32;

    while !shared.stop.load(Ordering::Acquire) {
        // Pump minimal window messages on the glass window thread.
        unsafe {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, Some(glass_hwnd), 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        let Ok((panel, _, _)) = get_panel_client_screen_rect(panel_hwnd) else {
            break;
        };
        let visible = unsafe { IsWindowVisible(panel_hwnd) }.as_bool();
        if !visible {
            unsafe {
                let _ = ShowWindow(glass_hwnd, SW_HIDE);
            }
            thread::sleep(Duration::from_millis(32));
            continue;
        }
        unsafe {
            let _ = ShowWindow(glass_hwnd, SW_SHOWNOACTIVATE);
        }

        let effective_scale = resolve_pixel_scale(
            shared.reported_pixel_scale(),
            read_window_dpi_scale(panel_hwnd),
        );
        shared
            .dpi_bits
            .store(effective_scale.to_bits(), Ordering::Release);

        let moved_or_resized = panel != last_rect;
        if moved_or_resized {
            let pw = panel.width().max(1) as u32;
            let ph = panel.height().max(1) as u32;
            let _ = pipeline.resize_swap_chain(pw, ph);
            unsafe {
                let _ = SetWindowPos(
                    glass_hwnd,
                    Some(panel_hwnd),
                    panel.left,
                    panel.top,
                    pw as i32,
                    ph as i32,
                    SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                );
            }
            last_rect = panel;
        } else {
            // Keep glass directly beneath panel in Z-order without moving.
            unsafe {
                let _ = SetWindowPos(
                    glass_hwnd,
                    Some(panel_hwnd),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                );
            }
        }

        if let Err(err) = pipeline.ensure_duplication(panel) {
            access_lost_retries += 1;
            if access_lost_retries > 20 {
                *shared.reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
                shared.active.store(false, Ordering::Release);
                break;
            }
            thread::sleep(Duration::from_millis(50));
            continue;
        }

        let pieces_dirty = shared.pieces_dirty.swap(false, Ordering::AcqRel);
        let force_copy = moved_or_resized || pipeline.bg_tex.is_none();

        match pipeline.capture_if_changed(panel, effective_scale, force_copy) {
            Ok(Some(offset)) => {
                access_lost_retries = 0;
                last_offset = offset;
                let pieces = shared
                    .pieces
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                if pipeline
                    .render(
                        panel.width().max(1) as u32,
                        panel.height().max(1) as u32,
                        last_offset,
                        effective_scale,
                        &pieces,
                    )
                    .is_ok()
                {
                    shared.renders.fetch_add(1, Ordering::Relaxed);
                }
            }
            Ok(None) => {
                if pieces_dirty && pipeline.bg_tex.is_some() {
                    let pieces = shared
                        .pieces
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                    if pipeline
                        .render(
                            panel.width().max(1) as u32,
                            panel.height().max(1) as u32,
                            last_offset,
                            effective_scale,
                            &pieces,
                        )
                        .is_ok()
                    {
                        shared.renders.fetch_add(1, Ordering::Relaxed);
                    }
                } else {
                    shared.skipped_frames.fetch_add(1, Ordering::Relaxed);
                }
            }
            Err((lost, msg)) => {
                if lost {
                    access_lost_retries += 1;
                    if access_lost_retries > 20 {
                        *shared.reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(msg);
                        shared.active.store(false, Ordering::Release);
                        break;
                    }
                    thread::sleep(Duration::from_millis(50));
                    continue;
                }
                *shared.reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(msg);
            }
        }

        thread::sleep(Duration::from_millis(16));
    }

    // Release every GPU, DirectComposition, DXGI, and window resource before exiting.
    drop(pipeline);
    unsafe {
        let _ = DestroyWindow(glass_hwnd);
    }
    shared.active.store(false, Ordering::Release);
}
