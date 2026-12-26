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

/// Puts the panel on the primary screen, the one whose taskbar holds the tray.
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
}
