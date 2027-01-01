//! Where the tray panel opens (DESIGN.md, Layout, Panel).

use tauri::{PhysicalPosition, PhysicalRect, PhysicalSize, WebviewWindow};

const WIDTH: f64 = 372.0;
const HEIGHT: f64 = 620.0;
const RIGHT_GAP: f64 = 16.0;

/// The panel's page in physical pixels: its corner and size inside a screen's work area.
fn panel_rect(
    work: PhysicalRect<i32, u32>,
    scale: f64,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let px = |logical: f64| (logical * scale).round() as u32;
    let size = PhysicalSize::new(px(WIDTH), px(HEIGHT).min(work.size.height));
    let position = PhysicalPosition::new(
        work.position.x + work.size.width as i32 - (px(RIGHT_GAP) + size.width) as i32,
        work.position.y + (work.size.height - size.height) as i32,
    );
    (position, size)
}

/// Keeps a moved panel at logical size inside the destination monitor's work area.
fn clamp_panel_to_work(
    current: PhysicalPosition<i32>,
    work: PhysicalRect<i32, u32>,
    scale: f64,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let px = |logical: f64| (logical * scale).round() as u32;
    let size = PhysicalSize::new(
        px(WIDTH).min(work.size.width),
        px(HEIGHT).min(work.size.height),
    );
    let max_x = work.position.x + work.size.width.saturating_sub(size.width) as i32;
    let max_y = work.position.y + work.size.height.saturating_sub(size.height) as i32;
    let position = PhysicalPosition::new(
        current.x.clamp(work.position.x, max_x.max(work.position.x)),
        current.y.clamp(work.position.y, max_y.max(work.position.y)),
    );
    (position, size)
}

/// Tracks native moves so mixed-DPI WM_DPICHANGED events do not snap the panel back.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct MoveState {
    dragging: bool,
    dpi_changed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MoveAction {
    None,
    ReplaceOnPrimary,
    ClampOnDestination,
}

impl MoveState {
    fn enter_move(&mut self) {
        self.dragging = true;
        self.dpi_changed = false;
    }

    fn dpi_changed(&mut self) -> MoveAction {
        if self.dragging {
            self.dpi_changed = true;
            MoveAction::None
        } else {
            MoveAction::ReplaceOnPrimary
        }
    }

    fn display_or_workarea_changed(&mut self) -> MoveAction {
        if self.dragging {
            self.dpi_changed = true;
            MoveAction::None
        } else {
            MoveAction::ReplaceOnPrimary
        }
    }

    fn exit_move(&mut self) -> MoveAction {
        let was_dpi_changed = self.dragging && self.dpi_changed;
        self.dragging = false;
        self.dpi_changed = false;
        if was_dpi_changed {
            MoveAction::ClampOnDestination
        } else {
            MoveAction::None
        }
    }
}

#[cfg(windows)]
fn outer_rect_for_inner(
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    inset_left: i32,
    inset_top: i32,
    frame_w: i32,
    frame_h: i32,
) -> (i32, i32, i32, i32) {
    (
        position.x - inset_left,
        position.y - inset_top,
        size.width as i32 + frame_w,
        size.height as i32 + frame_h,
    )
}

#[cfg(windows)]
mod win {
    use std::cell::Cell;

    use tauri::{PhysicalPosition, PhysicalRect, PhysicalSize, WebviewWindow};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        ClientToScreen, GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY,
        MONITORINFO, MonitorFromPoint, MonitorFromWindow,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowRect, IsIconic, SPI_SETWORKAREA, SWP_NOACTIVATE, SWP_NOZORDER,
        SetWindowPos, WM_DISPLAYCHANGE, WM_DPICHANGED, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE,
        WM_NCDESTROY, WM_SETTINGCHANGE,
    };

    use super::{MoveAction, MoveState, clamp_panel_to_work, outer_rect_for_inner, panel_rect};

    pub(super) const SUBCLASS_ID: usize = 0x5441_4C41_0001;

    thread_local! {
        static PLACING: Cell<bool> = const { Cell::new(false) };
        static MOVE_STATE: Cell<MoveState> = const { Cell::new(MoveState { dragging: false, dpi_changed: false }) };
    }

    struct PlaceGuard;

    impl PlaceGuard {
        fn enter() -> Option<Self> {
            PLACING.with(|flag| {
                if flag.get() {
                    None
                } else {
                    flag.set(true);
                    Some(Self)
                }
            })
        }
    }

    impl Drop for PlaceGuard {
        fn drop(&mut self) {
            PLACING.with(|flag| flag.set(false));
        }
    }

    fn monitor_work_and_scale(
        hwnd: HWND,
        monitor: windows::Win32::Graphics::Gdi::HMONITOR,
        scale_override: Option<f64>,
    ) -> Option<(PhysicalRect<i32, u32>, f64)> {
        unsafe {
            if monitor.is_invalid() {
                return None;
            }
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(monitor, &mut info).as_bool() {
                return None;
            }
            let w = (info.rcWork.right - info.rcWork.left).max(0) as u32;
            let h = (info.rcWork.bottom - info.rcWork.top).max(0) as u32;
            let work = PhysicalRect {
                position: PhysicalPosition::new(info.rcWork.left, info.rcWork.top),
                size: PhysicalSize::new(w, h),
            };
            let scale = match scale_override {
                Some(s) if s > 0.0 && s.is_finite() => s,
                _ => {
                    let mut dpi_x = 0u32;
                    let mut dpi_y = 0u32;
                    let dpi =
                        if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y)
                            .is_ok()
                            && dpi_x > 0
                        {
                            dpi_x
                        } else {
                            let win_dpi = GetDpiForWindow(hwnd);
                            if win_dpi > 0 { win_dpi } else { 96 }
                        };
                    dpi as f64 / 96.0
                }
            };
            Some((work, scale))
        }
    }

    fn primary_work_and_scale(
        hwnd: HWND,
        scale_override: Option<f64>,
    ) -> Option<(PhysicalRect<i32, u32>, f64)> {
        let monitor = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
        monitor_work_and_scale(hwnd, monitor, scale_override)
    }

    fn current_work_and_scale(hwnd: HWND) -> Option<(PhysicalRect<i32, u32>, f64)> {
        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        monitor_work_and_scale(hwnd, monitor, None)
    }

    struct WindowMetrics {
        origin: PhysicalPosition<i32>,
        size: PhysicalSize<u32>,
        inset_left: i32,
        inset_top: i32,
        frame_w: i32,
        frame_h: i32,
    }

    fn client_and_frame(hwnd: HWND) -> Option<WindowMetrics> {
        unsafe {
            let mut outer = RECT::default();
            GetWindowRect(hwnd, &mut outer).ok()?;
            let mut client = RECT::default();
            GetClientRect(hwnd, &mut client).ok()?;
            let mut origin = POINT { x: 0, y: 0 };
            if !ClientToScreen(hwnd, &mut origin).as_bool() {
                return None;
            }
            let client_w = (client.right - client.left).max(0);
            let client_h = (client.bottom - client.top).max(0);
            Some(WindowMetrics {
                origin: PhysicalPosition::new(origin.x, origin.y),
                size: PhysicalSize::new(client_w as u32, client_h as u32),
                inset_left: origin.x - outer.left,
                inset_top: origin.y - outer.top,
                frame_w: (outer.right - outer.left) - client_w,
                frame_h: (outer.bottom - outer.top) - client_h,
            })
        }
    }

    fn apply_target_rect(
        hwnd: HWND,
        position: PhysicalPosition<i32>,
        size: PhysicalSize<u32>,
    ) -> bool {
        for _ in 0..2 {
            let Some(metrics) = client_and_frame(hwnd) else {
                return false;
            };
            let (ox, oy, ow, oh) = outer_rect_for_inner(
                position,
                size,
                metrics.inset_left,
                metrics.inset_top,
                metrics.frame_w,
                metrics.frame_h,
            );
            // WHY: Omit SWP_ASYNCWINDOWPOS so the updated rect and frame insets are visible
            // immediately.
            let ok =
                unsafe { SetWindowPos(hwnd, None, ox, oy, ow, oh, SWP_NOZORDER | SWP_NOACTIVATE) };
            if ok.is_err() {
                return false;
            }
            if let Some(actual) = client_and_frame(hwnd)
                && actual.origin == position
                && actual.size == size
            {
                return true;
            }
        }
        true
    }

    /// Synchronously sets the window so its client area matches `panel_rect(work, scale)`.
    /// Retries once because Windows can change invisible frame insets across a DPI change.
    pub(super) fn place_hwnd_in_work_area(
        hwnd: HWND,
        work: PhysicalRect<i32, u32>,
        scale: f64,
    ) -> bool {
        let (position, size) = panel_rect(work, scale);
        apply_target_rect(hwnd, position, size)
    }

    pub(super) fn place_hwnd(hwnd: HWND, scale_override: Option<f64>) {
        if let Some((work, scale)) = primary_work_and_scale(hwnd, scale_override) {
            // reason: best-effort placement; a destroyed window or rejected resize keeps the previous frame.
            let _ = place_hwnd_in_work_area(hwnd, work, scale);
        }
    }

    pub(super) fn clamp_hwnd_to_current_monitor(hwnd: HWND) -> bool {
        let Some(metrics) = client_and_frame(hwnd) else {
            return false;
        };
        let Some((work, scale)) = current_work_and_scale(hwnd) else {
            return false;
        };
        let (position, size) = clamp_panel_to_work(metrics.origin, work, scale);
        apply_target_rect(hwnd, position, size)
    }

    fn take_move_action(msg: u32, wparam: WPARAM) -> MoveAction {
        MOVE_STATE.with(|cell| {
            let mut state = cell.get();
            let action = match msg {
                WM_ENTERSIZEMOVE => {
                    state.enter_move();
                    MoveAction::None
                }
                WM_DPICHANGED => state.dpi_changed(),
                WM_DISPLAYCHANGE => state.display_or_workarea_changed(),
                WM_SETTINGCHANGE if wparam.0 == SPI_SETWORKAREA.0 as usize => {
                    state.display_or_workarea_changed()
                }
                WM_EXITSIZEMOVE => state.exit_move(),
                _ => MoveAction::None,
            };
            cell.set(state);
            action
        })
    }

    pub(super) unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid: usize,
        _ref_data: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            MOVE_STATE.with(|cell| cell.set(MoveState::default()));
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID) };
            return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
        }
        // WHY: Let tao and WebView2 finish handling WM_DPICHANGED first; tao's Windows 11 handler
        // applies the OS-suggested rect, which keeps the old logical height.
        let res = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
        let action = take_move_action(msg, wparam);
        if !unsafe { IsIconic(hwnd) }.as_bool() {
            match action {
                MoveAction::ReplaceOnPrimary => {
                    if let Some(_guard) = PlaceGuard::enter() {
                        let scale_override = if msg == WM_DPICHANGED {
                            let dpi = (wparam.0 & 0xFFFF) as u32;
                            (dpi > 0).then_some(dpi as f64 / 96.0)
                        } else {
                            None
                        };
                        place_hwnd(hwnd, scale_override);
                    }
                }
                MoveAction::ClampOnDestination => {
                    if let Some(_guard) = PlaceGuard::enter() {
                        // reason: keep the best-effort post-drag clamp silent if Windows closed the handle.
                        let _ = clamp_hwnd_to_current_monitor(hwnd);
                    }
                }
                MoveAction::None => {}
            }
        }
        res
    }

    pub fn watch(window: &WebviewWindow) {
        if let Ok(hwnd) = window.hwnd() {
            let hwnd = HWND(hwnd.0);
            let _ = unsafe { SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0) };
        }
    }

    pub fn place(window: &WebviewWindow) -> tauri::Result<()> {
        let hwnd = HWND(window.hwnd()?.0);
        if let Some(_guard) = PlaceGuard::enter() {
            place_hwnd(hwnd, None);
        }
        Ok(())
    }
}

/// Re-places the panel after live DPI, display, or work-area changes while open.
#[cfg(windows)]
pub fn watch(window: &WebviewWindow) {
    win::watch(window);
}

#[cfg(not(windows))]
pub fn watch(_window: &WebviewWindow) {}

/// Puts the panel on the primary screen, the one whose taskbar holds the tray.
#[cfg(windows)]
pub fn place(window: &WebviewWindow) -> tauri::Result<()> {
    win::place(window)
}

#[cfg(not(windows))]
pub fn place(window: &WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.primary_monitor()? else {
        return Ok(());
    };
    let (position, size) = panel_rect(*monitor.work_area(), monitor.scale_factor());
    // WHY: Moved first: arriving from a screen with another scale makes Windows resize the window.
    window.set_position(position)?;
    window.set_size(size)?;
    // WHY: Windows positions the frame, which can reach past the page on an undecorated window.
    let outer = window.outer_position()?;
    let inner = window.inner_position()?;
    window.set_position(PhysicalPosition::new(
        position.x - (inner.x - outer.x),
        position.y - (inner.y - outer.y),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn work(x: i32, y: i32, width: u32, height: u32) -> PhysicalRect<i32, u32> {
        PhysicalRect {
            position: PhysicalPosition::new(x, y),
            size: PhysicalSize::new(width, height),
        }
    }

    /// Intent: the panel opens 16 from the right edge of the work area, resting on the taskbar.
    #[test]
    fn opens_at_the_right_edge_above_the_taskbar() {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let area = work(72, 48, 2560, 1400);
            let (position, size) = panel_rect(area, scale);
            assert_eq!(size.width, (372.0 * scale) as u32);
            assert_eq!(size.height, (620.0 * scale) as u32);
            assert_eq!(
                position.x + size.width as i32 + (16.0 * scale) as i32,
                72 + 2560
            );
            assert_eq!(position.y + size.height as i32, 48 + 1400);
        }
    }

    /// Intent: the panel is never taller than the space above the taskbar.
    #[test]
    fn shrinks_to_a_short_work_area() {
        let (position, size) = panel_rect(work(0, 0, 1280, 672), 1.5);
        assert_eq!(size.height, 672);
        assert_eq!(position.y, 0);
    }

    /// Intent: outer coordinates compensate for invisible undecorated window frame borders.
    #[cfg(windows)]
    #[test]
    fn outer_rect_compensates_for_frame_insets_at_100_and_150() {
        // WHY: Measured on Windows 11 1600x900: 100% insets are (L=8, T=1, R=8, B=8).
        let (pos_100, size_100) = panel_rect(work(0, 0, 1600, 852), 1.0);
        assert_eq!(
            outer_rect_for_inner(pos_100, size_100, 8, 1, 16, 9),
            (1204, 231, 388, 629)
        );
        // WHY: Measured on Windows 11 1600x900: 150% insets are (L=11, T=2, R=11, B=11).
        let (pos_150, size_150) = panel_rect(work(0, 0, 1600, 828), 1.5);
        assert_eq!(
            outer_rect_for_inner(pos_150, size_150, 11, 2, 22, 13),
            (1007, -2, 580, 841)
        );
    }

    /// Intent: live scaling moves from an unclamped 150% rect and a shrunken 100% rect back inside
    /// the primary work area without waiting for a reopen.
    #[cfg(windows)]
    #[test]
    fn win32_place_clamps_and_restores_panel_client_rect() {
        use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
        use windows::Win32::Graphics::Gdi::{
            ClientToScreen, GetMonitorInfoW, MONITOR_DEFAULTTOPRIMARY, MONITORINFO,
            MonitorFromPoint,
        };
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, RegisterClassW,
            SWP_NOACTIVATE, SWP_NOZORDER, SetWindowPos, WNDCLASSW, WS_CAPTION, WS_SIZEBOX,
        };
        use windows::core::w;

        unsafe extern "system" fn test_wndproc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }

        unsafe {
            let hinst = GetModuleHandleW(None).unwrap();
            let class = w!("TalarisPanelPlaceTest");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(test_wndproc),
                hInstance: hinst.into(),
                lpszClassName: class,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                Default::default(),
                class,
                w!("Test"),
                WS_CAPTION | WS_SIZEBOX,
                0,
                0,
                300,
                300,
                None,
                None,
                Some(hinst.into()),
                None,
            )
            .unwrap();

            let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            assert!(GetMonitorInfoW(monitor, &mut info).as_bool());
            let mut dpi_x = 0u32;
            let mut dpi_y = 0u32;
            let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y);
            let scale = if dpi_x > 0 { dpi_x as f64 / 96.0 } else { 1.0 };
            let live_work = work(
                info.rcWork.left,
                info.rcWork.top,
                (info.rcWork.right - info.rcWork.left) as u32,
                (info.rcWork.bottom - info.rcWork.top) as u32,
            );
            let (expected_pos, expected_size) = panel_rect(live_work, scale);

            let _ = SetWindowPos(hwnd, None, 100, 0, 582, 944, SWP_NOZORDER | SWP_NOACTIVATE);
            assert!(win::place_hwnd_in_work_area(hwnd, live_work, scale));
            let mut origin = POINT { x: 0, y: 0 };
            let mut client = RECT::default();
            assert!(ClientToScreen(hwnd, &mut origin).as_bool());
            GetClientRect(hwnd, &mut client).unwrap();
            assert_eq!(origin.x, expected_pos.x);
            assert_eq!(origin.y, expected_pos.y);
            assert_eq!(client.right - client.left, expected_size.width as i32);
            assert_eq!(client.bottom - client.top, expected_size.height as i32);

            let _ = SetWindowPos(hwnd, None, 100, 0, 387, 561, SWP_NOZORDER | SWP_NOACTIVATE);
            assert!(win::place_hwnd_in_work_area(hwnd, live_work, scale));
            let mut origin = POINT { x: 0, y: 0 };
            let mut client = RECT::default();
            assert!(ClientToScreen(hwnd, &mut origin).as_bool());
            GetClientRect(hwnd, &mut client).unwrap();
            assert_eq!(origin.x, expected_pos.x);
            assert_eq!(origin.y, expected_pos.y);
            assert_eq!(client.right - client.left, expected_size.width as i32);
            assert_eq!(client.bottom - client.top, expected_size.height as i32);

            let _ = DestroyWindow(hwnd);
        }
    }

    /// Intent: WM_DPICHANGED triggers re-placement after the base window procedure applies the
    /// OS-suggested oversized rect, matching tao 0.37.3's ordering on Windows 11.
    #[cfg(windows)]
    #[test]
    fn subclass_overrides_base_wm_dpichanged_rect() {
        use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
        use windows::Win32::Graphics::Gdi::{
            ClientToScreen, GetMonitorInfoW, MONITOR_DEFAULTTOPRIMARY, MONITORINFO,
            MonitorFromPoint,
        };
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::Shell::SetWindowSubclass;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, RegisterClassW,
            SWP_NOACTIVATE, SWP_NOZORDER, SendMessageW, SetWindowPos, WM_DPICHANGED, WNDCLASSW,
            WS_CAPTION, WS_SIZEBOX,
        };
        use windows::core::w;

        unsafe extern "system" fn tao_like_wndproc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            if msg == WM_DPICHANGED {
                let suggested = unsafe { *(lparam.0 as *const RECT) };
                let _ = unsafe {
                    SetWindowPos(
                        hwnd,
                        None,
                        suggested.left,
                        suggested.top,
                        suggested.right - suggested.left,
                        suggested.bottom - suggested.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    )
                };
                return LRESULT(0);
            }
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }

        unsafe {
            let hinst = GetModuleHandleW(None).unwrap();
            let class = w!("TalarisPanelDpiSubclassTest");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(tao_like_wndproc),
                hInstance: hinst.into(),
                lpszClassName: class,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                Default::default(),
                class,
                w!("Test"),
                WS_CAPTION | WS_SIZEBOX,
                0,
                0,
                300,
                300,
                None,
                None,
                Some(hinst.into()),
                None,
            )
            .unwrap();
            assert!(
                SetWindowSubclass(hwnd, Some(win::subclass_proc), win::SUBCLASS_ID, 0).as_bool()
            );

            let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            assert!(GetMonitorInfoW(monitor, &mut info).as_bool());
            let live_work = work(
                info.rcWork.left,
                info.rcWork.top,
                (info.rcWork.right - info.rcWork.left) as u32,
                (info.rcWork.bottom - info.rcWork.top) as u32,
            );
            let (expected_pos, expected_size) = panel_rect(live_work, 1.5);

            let suggested = RECT {
                left: 100,
                top: 0,
                right: 682,
                bottom: live_work.position.y + live_work.size.height as i32 + 120,
            };
            let dpi = 144usize;
            let _ = SendMessageW(
                hwnd,
                WM_DPICHANGED,
                Some(WPARAM((dpi << 16) | dpi)),
                Some(LPARAM((&suggested as *const RECT) as isize)),
            );

            let mut origin = POINT { x: 0, y: 0 };
            let mut client = RECT::default();
            assert!(ClientToScreen(hwnd, &mut origin).as_bool());
            GetClientRect(hwnd, &mut client).unwrap();
            assert_eq!(origin.x, expected_pos.x);
            assert_eq!(origin.y, expected_pos.y);
            assert_eq!(client.right - client.left, expected_size.width as i32);
            assert_eq!(client.bottom - client.top, expected_size.height as i32);
            assert!(
                origin.y + (client.bottom - client.top)
                    <= live_work.position.y + live_work.size.height as i32
            );

            let _ = DestroyWindow(hwnd);
        }
    }

    /// Intent: a native drag across monitors defers WM_DPICHANGED re-placement until release
    /// instead of snapping the panel back to the primary monitor.
    #[test]
    fn move_state_defers_dpi_change_until_drag_ends() {
        let mut state = MoveState::default();
        assert_eq!(state.dpi_changed(), MoveAction::ReplaceOnPrimary);
        assert_eq!(
            state.display_or_workarea_changed(),
            MoveAction::ReplaceOnPrimary
        );

        state.enter_move();
        assert_eq!(state.dpi_changed(), MoveAction::None);
        assert_eq!(state.exit_move(), MoveAction::ClampOnDestination);

        state.enter_move();
        assert_eq!(state.exit_move(), MoveAction::None);
        assert_eq!(state.dpi_changed(), MoveAction::ReplaceOnPrimary);
    }

    /// Intent: post-drag clamping preserves a valid position on the destination monitor and
    /// pulls oversized or off-edge rects back inside that monitor's work area.
    #[test]
    fn clamp_panel_to_work_keeps_controls_reachable() {
        let area = work(1920, 0, 1280, 720);
        let (pos, size) = clamp_panel_to_work(PhysicalPosition::new(2100, 40), area, 1.5);
        assert_eq!(size, PhysicalSize::new(558, 720));
        assert_eq!(pos, PhysicalPosition::new(2100, 0));

        let (edge_pos, edge_size) =
            clamp_panel_to_work(PhysicalPosition::new(3500, -80), area, 1.0);
        assert_eq!(edge_size, PhysicalSize::new(372, 620));
        assert_eq!(edge_pos, PhysicalPosition::new(1920 + 1280 - 372, 0));
    }

    /// Intent: WM_DPICHANGED between WM_ENTERSIZEMOVE and WM_EXITSIZEMOVE leaves the panel
    /// where the user dragged it instead of snapping back to the primary corner.
    #[cfg(windows)]
    #[test]
    fn subclass_preserves_position_for_mixed_dpi_drag() {
        use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
        use windows::Win32::Graphics::Gdi::{
            ClientToScreen, GetMonitorInfoW, MONITOR_DEFAULTTOPRIMARY, MONITORINFO,
            MonitorFromPoint,
        };
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::Shell::SetWindowSubclass;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, SWP_NOACTIVATE,
            SWP_NOZORDER, SendMessageW, SetWindowPos, WM_DPICHANGED, WM_ENTERSIZEMOVE,
            WM_EXITSIZEMOVE, WNDCLASSW, WS_CAPTION, WS_SIZEBOX,
        };
        use windows::core::w;

        unsafe extern "system" fn move_wndproc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            if msg == WM_DPICHANGED {
                let suggested = unsafe { *(lparam.0 as *const RECT) };
                let _ = unsafe {
                    SetWindowPos(
                        hwnd,
                        None,
                        suggested.left,
                        suggested.top,
                        suggested.right - suggested.left,
                        suggested.bottom - suggested.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    )
                };
                return LRESULT(0);
            }
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }

        unsafe {
            let hinst = GetModuleHandleW(None).unwrap();
            let class = w!("TalarisPanelDragDpiTest");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(move_wndproc),
                hInstance: hinst.into(),
                lpszClassName: class,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                Default::default(),
                class,
                w!("Test"),
                WS_CAPTION | WS_SIZEBOX,
                40,
                40,
                388,
                629,
                None,
                None,
                Some(hinst.into()),
                None,
            )
            .unwrap();
            assert!(
                SetWindowSubclass(hwnd, Some(win::subclass_proc), win::SUBCLASS_ID, 0).as_bool()
            );

            let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            assert!(GetMonitorInfoW(monitor, &mut info).as_bool());
            let dragged_x = info.rcWork.left + 32;
            let dragged_y = info.rcWork.top + 32;

            let _ = SendMessageW(hwnd, WM_ENTERSIZEMOVE, None, None);
            let suggested = RECT {
                left: dragged_x,
                top: dragged_y,
                right: dragged_x + 420,
                bottom: dragged_y + 640,
            };
            let dpi = 144usize;
            let _ = SendMessageW(
                hwnd,
                WM_DPICHANGED,
                Some(WPARAM((dpi << 16) | dpi)),
                Some(LPARAM((&suggested as *const RECT) as isize)),
            );
            let mut mid_origin = POINT { x: 0, y: 0 };
            assert!(ClientToScreen(hwnd, &mut mid_origin).as_bool());
            assert!(
                mid_origin.x < info.rcWork.left + 200,
                "drag must not snap back to right edge"
            );

            let _ = SendMessageW(hwnd, WM_EXITSIZEMOVE, None, None);
            let mut final_origin = POINT { x: 0, y: 0 };
            assert!(ClientToScreen(hwnd, &mut final_origin).as_bool());
            assert!(final_origin.x >= info.rcWork.left && final_origin.x < info.rcWork.left + 200);
            assert!(final_origin.y >= info.rcWork.top);

            let _ = DestroyWindow(hwnd);
        }
    }
}
