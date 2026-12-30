//! Native Windows liquid glass layer behind the transparent tray panel.
//!
//! Reads only the screen rectangle directly behind the open panel via DXGI Desktop
//! Duplication (no capture border on Windows 11), bends/blurs/saturates each floating
//! piece in a Direct3D 11 pixel shader using DESIGN.md's parameters, and presents with
//! per-pixel premultiplied alpha via DirectComposition. Both windows are excluded from
//! capture so the glass never sees itself. Frames stay strictly on the GPU: nothing is
//! mapped to CPU memory, written, logged, or sent. Everything is released when hidden.

use serde::{Deserialize, Serialize};

pub const MAX_GLASS_PIECES: usize = 16;

// DESIGN.md glass parameters (logical pixels, scaled by per-window DPI).
pub const BEND_PX: f32 = 46.0;
pub const RIM_PX: f32 = 26.0;
pub const BLUR_SHEET_PX: f32 = 9.0;
pub const BLUR_CONTROL_PX: f32 = 4.0;
pub const SATURATION: f32 = 1.5;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct GlassPiece {
    pub id: String,
    pub kind: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub radius: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhysRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl PhysRect {
    pub fn width(self) -> i32 {
        (self.right - self.left).max(0)
    }

    pub fn height(self) -> i32 {
        (self.bottom - self.top).max(0)
    }

    pub fn intersects(self, other: Self) -> bool {
        self.left < other.right
            && self.right > other.left
            && self.top < other.bottom
            && self.bottom > other.top
    }
}

/// Blur radius in logical pixels for a glass piece kind, matching DESIGN.md.
pub fn blur_for_kind(kind: &str) -> f32 {
    match kind {
        "sheet" | "notice" | "toast" | "menu" => BLUR_SHEET_PX,
        _ => BLUR_CONTROL_PX,
    }
}

/// Microsoft's Basic Render Driver shades every pixel on the processor, which takes that time
/// from a running transcription. Windows makes it the first adapter when no graphics driver works.
pub fn is_software_adapter(vendor_id: u32, device_id: u32, flags: u32) -> bool {
    const SOFTWARE: u32 = 2; // DXGI_ADAPTER_FLAG_SOFTWARE
    flags & SOFTWARE != 0 || (vendor_id, device_id) == (0x1414, 0x8c)
}

/// Clamp a corner radius to at most half the shorter edge.
pub fn clamp_radius(radius: f32, width: f32, height: f32) -> f32 {
    if !radius.is_finite() || radius <= 0.0 {
        return 0.0;
    }
    radius.min((width.min(height) * 0.5).max(0.0))
}

/// Pick the WebView CSS-to-physical pixel scale. `devicePixelRatio` includes Windows
/// Text Size zoom; `GetDpiForWindow / 96.0` is only the fallback before the page reports it.
pub fn resolve_pixel_scale(reported_scale: Option<f32>, window_dpi_scale: f32) -> f32 {
    if let Some(scale) = reported_scale
        && scale.is_finite()
        && scale > 0.0
    {
        return scale;
    }
    if window_dpi_scale.is_finite() && window_dpi_scale > 0.0 {
        window_dpi_scale
    } else {
        1.0
    }
}

/// Scale a logical CSS piece into physical screen pixels for the effective pixel scale.
pub fn scale_piece(piece: &GlassPiece, dpi_scale: f32) -> (f32, f32, f32, f32, f32, f32) {
    let s = if dpi_scale.is_finite() && dpi_scale > 0.0 {
        dpi_scale
    } else {
        1.0
    };
    let w = (piece.width * s).max(0.0);
    let h = (piece.height * s).max(0.0);
    let x = piece.x * s;
    let y = piece.y * s;
    let r = clamp_radius(piece.radius * s, w, h);
    let blur = blur_for_kind(&piece.kind) * s;
    (x, y, w, h, r, blur)
}

/// Determine whether any DXGI dirty/move rectangle overlaps the panel's area on its monitor.
pub fn any_rect_intersects(panel_on_output: PhysRect, rects: &[PhysRect]) -> bool {
    rects.iter().any(|r| panel_on_output.intersects(*r))
}

/// Choose the monitor index whose bounds overlap `panel` the most (falling back to 0).
pub fn select_best_output_index(panel: PhysRect, outputs: &[PhysRect]) -> Option<usize> {
    outputs
        .iter()
        .enumerate()
        .map(|(i, o)| {
            let l = panel.left.max(o.left);
            let t = panel.top.max(o.top);
            let r = panel.right.min(o.right);
            let b = panel.bottom.min(o.bottom);
            let area = (r - l).max(0) as i64 * (b - t).max(0) as i64;
            (i, area)
        })
        .filter(|&(_, area)| area > 0)
        .max_by_key(|&(_, area)| area)
        .map(|(i, _)| i)
}

#[derive(Debug, Clone, Serialize)]
pub struct GlassLayerStatus {
    pub active: bool,
    pub mode: String,
    pub reason: Option<String>,
    pub renders: u64,
    pub skipped_frames: u64,
    pub dpi_scale: f32,
}

#[cfg(not(windows))]
pub struct DesktopGlassController;

#[cfg(not(windows))]
impl DesktopGlassController {
    pub fn start(_panel_hwnd_raw: isize) -> Result<Self, String> {
        Err("desktop glass is only supported on Windows 11".into())
    }
    pub fn update_pieces(&self, _pieces: Vec<GlassPiece>, _pixel_scale: Option<f32>) {}
    pub fn status(&self) -> GlassLayerStatus {
        GlassLayerStatus {
            active: false,
            mode: "solid".into(),
            reason: Some("not Windows".into()),
            renders: 0,
            skipped_frames: 0,
            dpi_scale: 1.0,
        }
    }
    pub fn stop(self) {}
}

#[cfg(not(windows))]
pub fn is_transparency_enabled() -> bool {
    false
}

#[cfg(not(windows))]
pub fn has_graphics_acceleration() -> bool {
    true
}

#[cfg(windows)]
#[path = "desktop_glass_gpu.rs"]
mod gpu;

#[cfg(windows)]
#[path = "desktop_glass_win.rs"]
mod win;

#[cfg(windows)]
pub use win::{
    DesktopGlassController, fit_panel_to_pieces, has_graphics_acceleration, is_transparency_enabled,
};

#[cfg(test)]
mod tests {
    use super::*;

    /// Intent: scale logical piece geometry accurately across 100%, 125%, 150%, and 200% DPI.
    #[test]
    fn scale_piece_handles_all_supported_dpi_scales() {
        let piece = GlassPiece {
            id: "sheet".into(),
            kind: "sheet".into(),
            x: 10.0,
            y: 20.0,
            width: 372.0,
            height: 200.0,
            radius: 32.0,
        };
        for scale in [1.0f32, 1.25, 1.5, 2.0] {
            let (x, y, w, h, r, blur) = scale_piece(&piece, scale);
            assert!((x - 10.0 * scale).abs() < 1e-3);
            assert!((y - 20.0 * scale).abs() < 1e-3);
            assert!((w - 372.0 * scale).abs() < 1e-3);
            assert!((h - 200.0 * scale).abs() < 1e-3);
            assert!((r - 32.0 * scale).abs() < 1e-3);
            assert!((blur - BLUR_SHEET_PX * scale).abs() < 1e-3);
        }
    }

    /// Intent: DESIGN.md assigns 9px blur to sheets/notices/menus/toasts and 4px to docks/buttons/chips.
    #[test]
    fn blur_matches_design_tokens_by_kind() {
        for kind in ["sheet", "notice", "toast", "menu"] {
            assert_eq!(blur_for_kind(kind), BLUR_SHEET_PX);
        }
        for kind in ["dock", "button", "chip", "island", "drop"] {
            assert_eq!(blur_for_kind(kind), BLUR_CONTROL_PX);
        }
    }

    /// Intent: do not redraw when desktop dirty rectangles lie outside the panel bounds.
    #[test]
    fn dirty_rect_intersection_skips_unrelated_updates() {
        let panel = PhysRect {
            left: 1500,
            top: 400,
            right: 1872,
            bottom: 1020,
        };
        let unrelated = [PhysRect {
            left: 0,
            top: 0,
            right: 800,
            bottom: 600,
        }];
        let touching = [
            unrelated[0],
            PhysRect {
                left: 1490,
                top: 500,
                right: 1510,
                bottom: 520,
            },
        ];
        assert!(!any_rect_intersects(panel, &unrelated));
        assert!(any_rect_intersects(panel, &touching));
    }

    /// Intent: pick the monitor with the largest overlap when spanning or placed on a second monitor.
    #[test]
    fn selects_monitor_with_largest_overlap() {
        let primary = PhysRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        let secondary = PhysRect {
            left: -1920,
            top: 0,
            right: 0,
            bottom: 1080,
        };
        let on_secondary = PhysRect {
            left: -400,
            top: 300,
            right: -28,
            bottom: 920,
        };
        let straddling = PhysRect {
            left: -300,
            top: 300,
            right: 72,
            bottom: 920,
        };
        assert_eq!(
            select_best_output_index(on_secondary, &[primary, secondary]),
            Some(1)
        );
        assert_eq!(
            select_best_output_index(straddling, &[primary, secondary]),
            Some(1)
        );
    }

    /// Intent: a PC without a graphics driver is not asked to draw glass, and a real one still is.
    #[test]
    fn only_a_software_adapter_counts_as_unaccelerated() {
        assert!(is_software_adapter(0x1414, 0x8c, 2));
        assert!(is_software_adapter(0x1414, 0x8c, 0));
        assert!(!is_software_adapter(0x8086, 0x9bc4, 0));
        assert!(!is_software_adapter(0x10de, 0x1f99, 0));
    }

    /// Intent: clamp corner radius to at most half the shorter edge.
    #[test]
    fn clamps_capsule_radius_to_half_min_side() {
        assert_eq!(clamp_radius(999.0, 64.0, 64.0), 32.0);
        assert_eq!(clamp_radius(32.0, 372.0, 60.0), 30.0);
        assert_eq!(clamp_radius(-4.0, 100.0, 100.0), 0.0);
    }

    /// Intent: WebView2 text-size zoom (devicePixelRatio) must override window DPI alone so
    /// SetWindowRgn and the glass shader match painted pixels at 110% and 125% text size.
    #[test]
    fn resolve_pixel_scale_prefers_webview_effective_scale_over_window_dpi() {
        assert!((resolve_pixel_scale(Some(1.1), 1.0) - 1.1).abs() < 1e-6);
        assert!((resolve_pixel_scale(Some(1.375), 1.25) - 1.375).abs() < 1e-6);
        assert!((resolve_pixel_scale(None, 1.25) - 1.25).abs() < 1e-6);
        assert!((resolve_pixel_scale(Some(0.0), 1.25) - 1.25).abs() < 1e-6);
        assert!((resolve_pixel_scale(Some(f32::NAN), 1.25) - 1.25).abs() < 1e-6);
        assert!((resolve_pixel_scale(Some(f32::INFINITY), 1.0) - 1.0).abs() < 1e-6);
        assert!((resolve_pixel_scale(None, 0.0) - 1.0).abs() < 1e-6);
    }

    /// Intent: scaling CSS rects reported at 110% text size on a 96 DPI display yields the
    /// full physical panel bounds instead of clipping the right edge and dock.
    #[test]
    fn scale_piece_with_text_scale_matches_physical_panel_bounds() {
        let dock_review = GlassPiece {
            id: "dock-review".into(),
            kind: "button".into(),
            x: 264.0,
            y: 490.0,
            width: 58.0,
            height: 58.0,
            radius: 29.0,
        };
        let scale = resolve_pixel_scale(Some(1.1), 1.0);
        let (x, y, w, h, r, _) = scale_piece(&dock_review, scale);
        assert!((x + w - 354.2).abs() < 0.1);
        assert!((y + h - 602.8).abs() < 0.1);
        assert!((r - 31.9).abs() < 0.1);
    }
}
