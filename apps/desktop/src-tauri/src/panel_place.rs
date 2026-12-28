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
    // No gap below: the page's own padding already keeps its pieces off the taskbar.
    let position = PhysicalPosition::new(
        work.position.x + work.size.width as i32 - (px(RIGHT_GAP) + size.width) as i32,
        work.position.y + (work.size.height - size.height) as i32,
    );
    (position, size)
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
        ClientToScreen, GetMonitorInfoW, MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MonitorFromPoint,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowRect, IsIconic, SPI_SETWORKAREA, SWP_NOACTIVATE, SWP_NOZORDER,
        SetWindowPos, WM_DISPLAYCHANGE, WM_DPICHANGED, WM_NCDESTROY, WM_SETTINGCHANGE,
    };

    use super::{outer_rect_for_inner, panel_rect};

    pub(super) const SUBCLASS_ID: usize = 0x5441_4C41_0001;

    thread_local! {
        static PLACING: Cell<bool> = const { Cell::new(false) };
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

    fn primary_work_and_scale(
        hwnd: HWND,
        scale_override: Option<f64>,
    ) -> Option<(PhysicalRect<i32, u32>, f64)> {
        unsafe {
            let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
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

    /// Synchronously sets the window so its client area matches `panel_rect(work, scale)`.
    /// Retries once because Windows can change invisible frame insets across a DPI change.
    pub(super) fn place_hwnd_in_work_area(
        hwnd: HWND,
        work: PhysicalRect<i32, u32>,
        scale: f64,
    ) -> bool {
        let (position, size) = panel_rect(work, scale);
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
            // Omit SWP_ASYNCWINDOWPOS so the updated rect and frame insets are visible immediately.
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

    pub(super) fn place_hwnd(hwnd: HWND, scale_override: Option<f64>) {
        if let Some((work, scale)) = primary_work_and_scale(hwnd, scale_override) {
            let _ = place_hwnd_in_work_area(hwnd, work, scale);
        }
    }

    fn should_replace(msg: u32, wparam: WPARAM) -> bool {
        msg == WM_DPICHANGED
            || msg == WM_DISPLAYCHANGE
            || (msg == WM_SETTINGCHANGE && wparam.0 == SPI_SETWORKAREA.0 as usize)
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
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID) };
            return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
        }
        // Let tao and WebView2 finish handling WM_DPICHANGED first; tao's Windows 11
        // handler applies the OS-suggested rect, which keeps the old logical height.
        let res = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
        if should_replace(msg, wparam)
            && !unsafe { IsIconic(hwnd) }.as_bool()
            && let Some(_guard) = PlaceGuard::enter()
        {
            let scale_override = if msg == WM_DPICHANGED {
                let dpi = (wparam.0 & 0xFFFF) as u32;
                (dpi > 0).then_some(dpi as f64 / 96.0)
            } else {
                None
            };
            place_hwnd(hwnd, scale_override);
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
    // Moved first: arriving from a screen with another scale makes Windows resize the window.
    window.set_position(position)?;
    window.set_size(size)?;
    // Windows positions the frame, which can reach past the page on an undecorated window.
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
            // A taskbar on the left and one on top both move the work area's origin.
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
        // Measured on Windows 11 1600x900: 100% insets are (L=8, T=1, R=8, B=8).
        let (pos_100, size_100) = panel_rect(work(0, 0, 1600, 852), 1.0);
        assert_eq!(
            outer_rect_for_inner(pos_100, size_100, 8, 1, 16, 9),
            (1204, 231, 388, 629)
        );
        // Measured on Windows 11 1600x900: 150% insets are (L=11, T=2, R=11, B=11).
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

            // Simulate the unclamped 150% rect (bottom past work area) and a short 100% rect.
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

            // Simulate tao applying a 150% suggested rect whose bottom extends past the work area.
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
}
