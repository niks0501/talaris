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

/// Scale a logical CSS piece into physical screen pixels for the panel's DPI.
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
    pub fn update_pieces(&self, _pieces: Vec<GlassPiece>) {}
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
mod win {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Direct3D::Fxc::D3DCompile;
    use windows::Win32::Graphics::Direct3D::{
        D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST,
        ID3DBlob,
    };
    use windows::Win32::Graphics::Direct3D11::{
        D3D11_BIND_CONSTANT_BUFFER, D3D11_BIND_SHADER_RESOURCE, D3D11_BOX, D3D11_BUFFER_DESC,
        D3D11_COMPARISON_NEVER, D3D11_CPU_ACCESS_WRITE, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_FILTER_MIN_MAG_MIP_LINEAR, D3D11_MAP_WRITE_DISCARD, D3D11_MAPPED_SUBRESOURCE,
        D3D11_RENDER_TARGET_VIEW_DESC, D3D11_SAMPLER_DESC, D3D11_SDK_VERSION,
        D3D11_SHADER_RESOURCE_VIEW_DESC, D3D11_TEXTURE_ADDRESS_CLAMP, D3D11_TEXTURE2D_DESC,
        D3D11_USAGE_DEFAULT, D3D11_USAGE_DYNAMIC, D3D11_VIEWPORT, D3D11CreateDevice, ID3D11Buffer,
        ID3D11Device, ID3D11DeviceContext, ID3D11PixelShader, ID3D11RenderTargetView,
        ID3D11SamplerState, ID3D11ShaderResourceView, ID3D11Texture2D, ID3D11VertexShader,
    };
    use windows::Win32::Graphics::DirectComposition::{
        DCompositionCreateDevice, IDCompositionDevice, IDCompositionTarget, IDCompositionVisual,
    };
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
    };
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
        DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTDUPL_MOVE_RECT, DXGI_SCALING_STRETCH,
        DXGI_SWAP_CHAIN_DESC1, DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT,
        IDXGIAdapter, IDXGIDevice, IDXGIFactory1, IDXGIFactory2, IDXGIOutput1,
        IDXGIOutputDuplication, IDXGISwapChain1,
    };
    use windows::Win32::Graphics::Gdi::{
        ClientToScreen, CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, RGN_OR,
        SetWindowRgn,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect,
        GetWindowRect, IsWindowVisible, MSG, PM_REMOVE, PeekMessageW, RegisterClassExW, SW_HIDE,
        SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
        SetWindowDisplayAffinity, SetWindowPos, ShowWindow, TranslateMessage,
        WDA_EXCLUDEFROMCAPTURE, WNDCLASSEXW, WS_EX_NOACTIVATE, WS_EX_NOREDIRECTIONBITMAP,
        WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP,
    };
    use windows::core::{Interface, w};

    use super::{
        BEND_PX, GlassLayerStatus, GlassPiece, MAX_GLASS_PIECES, PhysRect, RIM_PX, SATURATION,
        any_rect_intersects, is_software_adapter, scale_piece, select_best_output_index,
    };

    const CLASS_NAME: windows::core::PCWSTR = w!("TalarisDesktopGlassBackdrop");

    const SHADER_SRC: &str = r#"
struct PieceData {
    float4 rect;   // x, y, width, height (physical px inside panel)
    float4 params; // radius, blur_px, unused, unused
};

cbuffer GlassConstants : register(b0) {
    float2 u_panel_size;
    float2 u_tex_size;
    float2 u_tex_offset; // panel top-left minus captured sub-texture top-left
    float u_dpi_scale;
    uint u_piece_count;
    float u_saturation;
    float u_max_bend;
    float u_rim_width;
    float u_pad;
    PieceData u_pieces[16];
};

Texture2D u_bg : register(t0);
SamplerState u_sampler : register(s0);

struct VSOut {
    float4 pos : SV_POSITION;
    float2 uv  : TEXCOORD0;
};

VSOut VSMain(uint id : SV_VertexID) {
    VSOut o;
    float2 pos = float2((id == 1) ? 3.0 : -1.0, (id == 2) ? -3.0 : 1.0);
    o.pos = float4(pos, 0.0, 1.0);
    o.uv = float2((pos.x + 1.0) * 0.5, (1.0 - pos.y) * 0.5);
    return o;
}

float sdRoundedBox(float2 p, float2 halfSize, float r) {
    float2 q = abs(p) - halfSize + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float3 sampleBlurred(float2 px, float blurPx) {
    float2 uv = (px + u_tex_offset) / u_tex_size;
    if (blurPx <= 0.5) {
        return u_bg.SampleLevel(u_sampler, saturate(uv), 0).rgb;
    }
    float2 stepUv = blurPx / u_tex_size;
    float3 acc = u_bg.SampleLevel(u_sampler, saturate(uv), 0).rgb * 0.22;
    // 12-tap concentric disk approximates a soft Gaussian blur at low GPU cost.
    static const float2 ring1[4] = {
        float2(0.5, 0.0), float2(-0.5, 0.0),
        float2(0.0, 0.5), float2(0.0, -0.5)
    };
    static const float2 ring2[8] = {
        float2(1.0, 0.0), float2(-1.0, 0.0),
        float2(0.0, 1.0), float2(0.0, -1.0),
        float2(0.7071, 0.7071), float2(-0.7071, 0.7071),
        float2(0.7071, -0.7071), float2(-0.7071, -0.7071)
    };
    [unroll] for (int i = 0; i < 4; i++) {
        acc += u_bg.SampleLevel(u_sampler, saturate(uv + ring1[i] * stepUv), 0).rgb * 0.095;
    }
    [unroll] for (int j = 0; j < 8; j++) {
        acc += u_bg.SampleLevel(u_sampler, saturate(uv + ring2[j] * stepUv), 0).rgb * 0.05;
    }
    return acc;
}

float4 PSMain(VSOut input) : SV_TARGET {
    float2 px = input.uv * u_panel_size;
    float bestDist = 1e6;
    int bestIdx = -1;

    [loop] for (uint i = 0; i < u_piece_count; i++) {
        float4 r = u_pieces[i].rect;
        float2 halfSize = r.zw * 0.5;
        float2 center = r.xy + halfSize;
        float rad = min(u_pieces[i].params.x, min(halfSize.x, halfSize.y));
        float d = sdRoundedBox(px - center, halfSize, rad);
        if (d < bestDist) {
            bestDist = d;
            bestIdx = (int)i;
        }
    }

    if (bestIdx < 0 || bestDist > 1.0) {
        return float4(0.0, 0.0, 0.0, 0.0);
    }

    float alpha = saturate(0.5 - bestDist);
    float4 rect = u_pieces[bestIdx].rect;
    float rad = u_pieces[bestIdx].params.x;
    float blurPx = u_pieces[bestIdx].params.y;
    float2 halfSize = rect.zw * 0.5;
    float2 p = px - (rect.xy + halfSize);
    float minSide = min(rect.z, rect.w);

    float rim = min(u_rim_width, max(1.0, minSide * 0.5 * 0.62));
    float bend = min(u_max_bend, minSide * 0.95);
    float t = 1.0 - saturate(-bestDist / rim);
    float strength = t * t;

    float2 q = abs(p) - halfSize + rad;
    float2 o = max(q, 0.0);
    float len = length(o);
    float2 n = (len > 1e-4) ? (o / len) : ((q.x > q.y) ? float2(1.0, 0.0) : float2(0.0, 1.0));
    n *= float2(p.x >= 0.0 ? 1.0 : -1.0, p.y >= 0.0 ? 1.0 : -1.0);

    float2 bentPx = px - n * strength * bend;
    float2 bentUv = saturate((bentPx + u_tex_offset) / u_tex_size);

    float3 sharpColor = u_bg.SampleLevel(u_sampler, bentUv, 0).rgb;
    float3 softColor = sampleBlurred(px, blurPx);
    float rimBlend = saturate(t * 1.7);
    float3 color = lerp(softColor, sharpColor, rimBlend);

    float luma = dot(color, float3(0.2126, 0.7152, 0.0722));
    color = saturate(lerp(luma.xxx, color, u_saturation));

    return float4(color * alpha, alpha);
}
"#;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct PieceData {
        rect: [f32; 4],
        params: [f32; 4],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct GlassConstants {
        panel_size: [f32; 2],
        tex_size: [f32; 2],
        tex_offset: [f32; 2],
        dpi_scale: f32,
        piece_count: u32,
        saturation: f32,
        max_bend: f32,
        rim_width: f32,
        pad: f32,
        pieces: [PieceData; MAX_GLASS_PIECES],
    }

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
            let hinst =
                GetModuleHandleW(None).map_err(|e| format!("cannot get module handle: {e}"))?;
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

    fn compile_shader(entry: &[u8], target: &[u8]) -> Result<ID3DBlob, String> {
        unsafe {
            let mut blob: Option<ID3DBlob> = None;
            let mut errors: Option<ID3DBlob> = None;
            let entry_c = std::ffi::CString::new(entry).map_err(|e| e.to_string())?;
            let target_c = std::ffi::CString::new(target).map_err(|e| e.to_string())?;
            let res = D3DCompile(
                SHADER_SRC.as_ptr().cast::<c_void>(),
                SHADER_SRC.len(),
                None,
                None,
                None,
                windows::core::PCSTR(entry_c.as_ptr().cast()),
                windows::core::PCSTR(target_c.as_ptr().cast()),
                0,
                0,
                &mut blob,
                Some(&mut errors),
            );
            if let Err(e) = res {
                let msg = errors
                    .map(|b| {
                        let slice = std::slice::from_raw_parts(
                            b.GetBufferPointer().cast::<u8>(),
                            b.GetBufferSize(),
                        );
                        String::from_utf8_lossy(slice).trim().to_string()
                    })
                    .unwrap_or_default();
                return Err(format!("shader compile failed ({e}): {msg}"));
            }
            blob.ok_or_else(|| "shader compiler returned no bytecode".to_string())
        }
    }

    /// Screen-space rectangle of the panel's WebView2 client area (excludes invisible frame borders).
    fn get_panel_client_screen_rect(panel_hwnd: HWND) -> Result<(PhysRect, i32, i32), String> {
        unsafe {
            let mut client = RECT::default();
            GetClientRect(panel_hwnd, &mut client)
                .map_err(|e| format!("GetClientRect failed: {e}"))?;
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

    pub fn fit_panel_to_pieces(panel_hwnd: HWND, pieces: &[GlassPiece]) -> f32 {
        // Read the window DPI directly so a live scaling change cannot apply a stale region.
        let dpi = unsafe { GetDpiForWindow(panel_hwnd) };
        let scale = if dpi > 0 { dpi as f32 / 96.0 } else { 1.0 };
        apply_panel_region(panel_hwnd, pieces, scale);
        scale
    }

    fn apply_panel_region(panel_hwnd: HWND, pieces: &[GlassPiece], dpi_scale: f32) {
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
                let (x, y, w, h, r, _) = scale_piece(piece, dpi_scale);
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
        reason: Mutex<Option<String>>,
    }

    struct DuplicationState {
        output_index: usize,
        output_bounds: PhysRect,
        dupl: IDXGIOutputDuplication,
    }

    struct GpuPipeline {
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        adapter: IDXGIAdapter,
        vs: ID3D11VertexShader,
        ps: ID3D11PixelShader,
        sampler: ID3D11SamplerState,
        cbuffer: ID3D11Buffer,
        swap_chain: IDXGISwapChain1,
        rtv: Option<ID3D11RenderTargetView>,
        dcomp_device: IDCompositionDevice,
        _dcomp_target: IDCompositionTarget,
        _dcomp_visual: IDCompositionVisual,
        bg_tex: Option<ID3D11Texture2D>,
        bg_srv: Option<ID3D11ShaderResourceView>,
        bg_size: (u32, u32),
        swap_size: (u32, u32),
        duplication: Option<DuplicationState>,
    }

    impl GpuPipeline {
        fn new(glass_hwnd: HWND, width: u32, height: u32) -> Result<Self, String> {
            unsafe {
                let mut device: Option<ID3D11Device> = None;
                let mut context: Option<ID3D11DeviceContext> = None;
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    windows::Win32::Foundation::HMODULE(null_mut()),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&[D3D_FEATURE_LEVEL_11_0]),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
                .map_err(|e| format!("D3D11 hardware device unavailable: {e}"))?;
                let device = device.ok_or("D3D11CreateDevice returned no device")?;
                let context = context.ok_or("D3D11CreateDevice returned no context")?;

                let dxgi_device: IDXGIDevice = device
                    .cast()
                    .map_err(|e| format!("cannot query IDXGIDevice: {e}"))?;
                let adapter: IDXGIAdapter = dxgi_device
                    .GetAdapter()
                    .map_err(|e| format!("cannot get DXGI adapter: {e}"))?;
                let factory: IDXGIFactory2 = adapter
                    .GetParent()
                    .map_err(|e| format!("cannot get IDXGIFactory2: {e}"))?;

                let vs_blob = compile_shader(b"VSMain", b"vs_5_0")?;
                let ps_blob = compile_shader(b"PSMain", b"ps_5_0")?;
                let vs_bytes = std::slice::from_raw_parts(
                    vs_blob.GetBufferPointer().cast::<u8>(),
                    vs_blob.GetBufferSize(),
                );
                let ps_bytes = std::slice::from_raw_parts(
                    ps_blob.GetBufferPointer().cast::<u8>(),
                    ps_blob.GetBufferSize(),
                );
                let mut vs: Option<ID3D11VertexShader> = None;
                device
                    .CreateVertexShader(vs_bytes, None, Some(&mut vs))
                    .map_err(|e| format!("CreateVertexShader failed: {e}"))?;
                let vs = vs.ok_or("no vertex shader created")?;

                let mut ps: Option<ID3D11PixelShader> = None;
                device
                    .CreatePixelShader(ps_bytes, None, Some(&mut ps))
                    .map_err(|e| format!("CreatePixelShader failed: {e}"))?;
                let ps = ps.ok_or("no pixel shader created")?;

                let samp_desc = D3D11_SAMPLER_DESC {
                    Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
                    AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                    AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                    ComparisonFunc: D3D11_COMPARISON_NEVER,
                    MaxLOD: f32::MAX,
                    ..Default::default()
                };
                let mut sampler: Option<ID3D11SamplerState> = None;
                device
                    .CreateSamplerState(&samp_desc, Some(&mut sampler))
                    .map_err(|e| format!("CreateSamplerState failed: {e}"))?;
                let sampler = sampler.ok_or("no sampler created")?;

                let cb_desc = D3D11_BUFFER_DESC {
                    ByteWidth: size_of::<GlassConstants>() as u32,
                    Usage: D3D11_USAGE_DYNAMIC,
                    BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
                    CPUAccessFlags: D3D11_CPU_ACCESS_WRITE.0 as u32,
                    ..Default::default()
                };
                let mut cbuffer: Option<ID3D11Buffer> = None;
                device
                    .CreateBuffer(&cb_desc, None, Some(&mut cbuffer))
                    .map_err(|e| format!("CreateBuffer failed: {e}"))?;
                let cbuffer = cbuffer.ok_or("no constant buffer created")?;

                let w = width.max(1);
                let h = height.max(1);
                let sc_desc = DXGI_SWAP_CHAIN_DESC1 {
                    Width: w,
                    Height: h,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                    BufferCount: 2,
                    Scaling: DXGI_SCALING_STRETCH,
                    SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                    AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                    ..Default::default()
                };
                let swap_chain = factory
                    .CreateSwapChainForComposition(&device, &sc_desc, None)
                    .map_err(|e| format!("CreateSwapChainForComposition failed: {e}"))?;

                let dcomp_device: IDCompositionDevice = DCompositionCreateDevice(&dxgi_device)
                    .map_err(|e| format!("DCompositionCreateDevice failed: {e}"))?;
                let dcomp_target = dcomp_device
                    .CreateTargetForHwnd(glass_hwnd, false)
                    .map_err(|e| format!("CreateTargetForHwnd failed: {e}"))?;
                let dcomp_visual = dcomp_device
                    .CreateVisual()
                    .map_err(|e| format!("CreateVisual failed: {e}"))?;
                dcomp_visual
                    .SetContent(&swap_chain)
                    .map_err(|e| format!("IDCompositionVisual::SetContent failed: {e}"))?;
                dcomp_target
                    .SetRoot(&dcomp_visual)
                    .map_err(|e| format!("IDCompositionTarget::SetRoot failed: {e}"))?;
                dcomp_device
                    .Commit()
                    .map_err(|e| format!("IDCompositionDevice::Commit failed: {e}"))?;

                let mut pipeline = Self {
                    device,
                    context,
                    adapter,
                    vs,
                    ps,
                    sampler,
                    cbuffer,
                    swap_chain,
                    rtv: None,
                    dcomp_device,
                    _dcomp_target: dcomp_target,
                    _dcomp_visual: dcomp_visual,
                    bg_tex: None,
                    bg_srv: None,
                    bg_size: (0, 0),
                    swap_size: (w, h),
                    duplication: None,
                };
                pipeline.create_rtv()?;
                Ok(pipeline)
            }
        }

        fn create_rtv(&mut self) -> Result<(), String> {
            unsafe {
                let back: ID3D11Texture2D = self
                    .swap_chain
                    .GetBuffer(0)
                    .map_err(|e| format!("GetBuffer(0) failed: {e}"))?;
                let mut rtv: Option<ID3D11RenderTargetView> = None;
                self.device
                    .CreateRenderTargetView(
                        &back,
                        None::<*const D3D11_RENDER_TARGET_VIEW_DESC>,
                        Some(&mut rtv),
                    )
                    .map_err(|e| format!("CreateRenderTargetView failed: {e}"))?;
                self.rtv = rtv;
                Ok(())
            }
        }

        fn resize_swap_chain(&mut self, width: u32, height: u32) -> Result<(), String> {
            let w = width.max(1);
            let h = height.max(1);
            if self.swap_size == (w, h) {
                return Ok(());
            }
            unsafe {
                self.context.ClearState();
                self.rtv = None;
                self.swap_chain
                    .ResizeBuffers(2, w, h, DXGI_FORMAT_B8G8R8A8_UNORM, Default::default())
                    .map_err(|e| format!("ResizeBuffers failed: {e}"))?;
                self.swap_size = (w, h);
                self.create_rtv()?;
            }
            Ok(())
        }

        fn ensure_bg_texture(&mut self, width: u32, height: u32) -> Result<(), String> {
            let w = width.max(1);
            let h = height.max(1);
            if self.bg_size == (w, h) && self.bg_tex.is_some() && self.bg_srv.is_some() {
                return Ok(());
            }
            unsafe {
                let desc = D3D11_TEXTURE2D_DESC {
                    Width: w,
                    Height: h,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
                    ..Default::default()
                };
                let mut tex: Option<ID3D11Texture2D> = None;
                self.device
                    .CreateTexture2D(&desc, None, Some(&mut tex))
                    .map_err(|e| format!("CreateTexture2D failed: {e}"))?;
                let tex = tex.ok_or("no background texture created")?;
                let mut srv: Option<ID3D11ShaderResourceView> = None;
                self.device
                    .CreateShaderResourceView(
                        &tex,
                        None::<*const D3D11_SHADER_RESOURCE_VIEW_DESC>,
                        Some(&mut srv),
                    )
                    .map_err(|e| format!("CreateShaderResourceView failed: {e}"))?;
                self.bg_tex = Some(tex);
                self.bg_srv = srv;
                self.bg_size = (w, h);
            }
            Ok(())
        }

        fn list_outputs(&self) -> Vec<(usize, PhysRect, IDXGIOutput1)> {
            let mut out = Vec::new();
            let mut idx = 0usize;
            unsafe {
                while let Ok(output) = self.adapter.EnumOutputs(idx as u32) {
                    if let Ok(desc) = output.GetDesc()
                        && desc.AttachedToDesktop.as_bool()
                    {
                        let r = PhysRect {
                            left: desc.DesktopCoordinates.left,
                            top: desc.DesktopCoordinates.top,
                            right: desc.DesktopCoordinates.right,
                            bottom: desc.DesktopCoordinates.bottom,
                        };
                        if let Ok(o1) = output.cast::<IDXGIOutput1>() {
                            out.push((idx, r, o1));
                        }
                    }
                    idx += 1;
                }
            }
            out
        }

        fn ensure_duplication(&mut self, panel: PhysRect) -> Result<(), String> {
            let outputs = self.list_outputs();
            if outputs.is_empty() {
                return Err("no attached DXGI outputs found".into());
            }
            let rects: Vec<PhysRect> = outputs.iter().map(|(_, r, _)| *r).collect();
            let pick = select_best_output_index(panel, &rects).unwrap_or(0);
            let (out_idx, out_rect, ref output1) = outputs[pick];

            if let Some(ref existing) = self.duplication
                && existing.output_index == out_idx
                && existing.output_bounds == out_rect
            {
                return Ok(());
            }

            // Release previous duplication before creating a new one on another monitor.
            self.duplication = None;
            let dupl = unsafe {
                output1
                    .DuplicateOutput(&self.device)
                    .map_err(|e| format!("DuplicateOutput failed on output {out_idx}: {e}"))?
            };
            self.duplication = Some(DuplicationState {
                output_index: out_idx,
                output_bounds: out_rect,
                dupl,
            });
            Ok(())
        }

        /// Returns Ok(Some(offset)) if a fresh desktop sub-region was copied into bg_tex,
        /// Ok(None) if nothing behind the panel changed, or Err if duplication was lost.
        fn capture_if_changed(
            &mut self,
            panel: PhysRect,
            dpi_scale: f32,
            force_copy: bool,
        ) -> Result<Option<(f32, f32)>, (bool, String)> {
            let (bounds, dupl) = match self.duplication {
                Some(ref dupl_state) => (dupl_state.output_bounds, dupl_state.dupl.clone()),
                None => return Err((true, "duplication not initialized".into())),
            };
            let pad = ((BEND_PX + 12.0) * dpi_scale).ceil() as i32;

            let src_left = (panel.left - pad).max(bounds.left);
            let src_top = (panel.top - pad).max(bounds.top);
            let src_right = (panel.right + pad).min(bounds.right);
            let src_bottom = (panel.bottom + pad).min(bounds.bottom);
            if src_right <= src_left || src_bottom <= src_top {
                return Ok(None);
            }

            let panel_rel = PhysRect {
                left: src_left - bounds.left,
                top: src_top - bounds.top,
                right: src_right - bounds.left,
                bottom: src_bottom - bounds.top,
            };

            let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            let acquire_res = unsafe { dupl.AcquireNextFrame(0, &mut frame_info, &mut resource) };

            match acquire_res {
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    return Ok(None);
                }
                Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                    self.duplication = None;
                    return Err((true, "DXGI access lost".into()));
                }
                Err(e) => {
                    return Err((false, format!("AcquireNextFrame failed: {e}")));
                }
                Ok(()) => {}
            }

            let mut relevant = force_copy || frame_info.AccumulatedFrames == 0;
            if !relevant && frame_info.TotalMetadataBufferSize > 0 {
                let mut rects = Vec::new();
                unsafe {
                    let mut needed = 0u32;
                    let mut move_buf = vec![
                        DXGI_OUTDUPL_MOVE_RECT::default();
                        (frame_info.TotalMetadataBufferSize as usize)
                            / size_of::<DXGI_OUTDUPL_MOVE_RECT>()
                            + 1
                    ];
                    let move_bytes = (move_buf.len() * size_of::<DXGI_OUTDUPL_MOVE_RECT>()) as u32;
                    if dupl
                        .GetFrameMoveRects(move_bytes, move_buf.as_mut_ptr(), &mut needed)
                        .is_ok()
                    {
                        let count = (needed as usize) / size_of::<DXGI_OUTDUPL_MOVE_RECT>();
                        for mr in &move_buf[..count] {
                            rects.push(PhysRect {
                                left: mr.DestinationRect.left,
                                top: mr.DestinationRect.top,
                                right: mr.DestinationRect.right,
                                bottom: mr.DestinationRect.bottom,
                            });
                        }
                    }

                    let mut dirty_buf =
                        vec![
                            RECT::default();
                            (frame_info.TotalMetadataBufferSize as usize) / size_of::<RECT>() + 1
                        ];
                    let dirty_bytes = (dirty_buf.len() * size_of::<RECT>()) as u32;
                    if dupl
                        .GetFrameDirtyRects(dirty_bytes, dirty_buf.as_mut_ptr(), &mut needed)
                        .is_ok()
                    {
                        let count = (needed as usize) / size_of::<RECT>();
                        for dr in &dirty_buf[..count] {
                            rects.push(PhysRect {
                                left: dr.left,
                                top: dr.top,
                                right: dr.right,
                                bottom: dr.bottom,
                            });
                        }
                    }
                }
                relevant = rects.is_empty() || any_rect_intersects(panel_rel, &rects);
            }

            let mut offset = None;
            if relevant
                && let Some(res) = resource
                && let Ok(desktop_tex) = res.cast::<ID3D11Texture2D>()
            {
                let w = panel_rel.width() as u32;
                let h = panel_rel.height() as u32;
                if self.ensure_bg_texture(w, h).is_ok()
                    && let Some(ref bg) = self.bg_tex
                {
                    let src_box = D3D11_BOX {
                        left: panel_rel.left as u32,
                        top: panel_rel.top as u32,
                        front: 0,
                        right: panel_rel.right as u32,
                        bottom: panel_rel.bottom as u32,
                        back: 1,
                    };
                    unsafe {
                        self.context.CopySubresourceRegion(
                            bg,
                            0,
                            0,
                            0,
                            0,
                            &desktop_tex,
                            0,
                            Some(&src_box),
                        );
                    }
                    offset = Some(((panel.left - src_left) as f32, (panel.top - src_top) as f32));
                }
            }

            unsafe {
                let _ = dupl.ReleaseFrame();
            }

            Ok(offset)
        }

        fn render(
            &mut self,
            panel_w: u32,
            panel_h: u32,
            tex_offset: (f32, f32),
            dpi_scale: f32,
            pieces: &[GlassPiece],
        ) -> Result<(), String> {
            let (Some(rtv), Some(srv)) = (self.rtv.clone(), self.bg_srv.clone()) else {
                return Ok(());
            };
            let mut cb = GlassConstants {
                panel_size: [panel_w as f32, panel_h as f32],
                tex_size: [self.bg_size.0.max(1) as f32, self.bg_size.1.max(1) as f32],
                tex_offset: [tex_offset.0, tex_offset.1],
                dpi_scale,
                piece_count: pieces.len().min(MAX_GLASS_PIECES) as u32,
                saturation: SATURATION,
                max_bend: BEND_PX * dpi_scale,
                rim_width: RIM_PX * dpi_scale,
                pad: 0.0,
                pieces: [PieceData::default(); MAX_GLASS_PIECES],
            };
            for (i, piece) in pieces.iter().take(MAX_GLASS_PIECES).enumerate() {
                let (x, y, w, h, r, blur) = scale_piece(piece, dpi_scale);
                cb.pieces[i] = PieceData {
                    rect: [x, y, w, h],
                    params: [r, blur, 0.0, 0.0],
                };
            }

            unsafe {
                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                self.context
                    .Map(
                        &self.cbuffer,
                        0,
                        D3D11_MAP_WRITE_DISCARD,
                        0,
                        Some(&mut mapped),
                    )
                    .map_err(|e| format!("Map cbuffer failed: {e}"))?;
                std::ptr::copy_nonoverlapping(&cb, mapped.pData.cast::<GlassConstants>(), 1);
                self.context.Unmap(&self.cbuffer, 0);

                let clear = [0.0f32, 0.0, 0.0, 0.0];
                self.context.ClearRenderTargetView(&rtv, &clear);
                self.context.OMSetRenderTargets(Some(&[Some(rtv)]), None);

                let vp = D3D11_VIEWPORT {
                    TopLeftX: 0.0,
                    TopLeftY: 0.0,
                    Width: panel_w as f32,
                    Height: panel_h as f32,
                    MinDepth: 0.0,
                    MaxDepth: 1.0,
                };
                self.context.RSSetViewports(Some(&[vp]));
                self.context
                    .IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
                self.context.IASetInputLayout(None);
                self.context.VSSetShader(&self.vs, None);
                self.context.PSSetShader(&self.ps, None);
                self.context
                    .PSSetConstantBuffers(0, Some(&[Some(self.cbuffer.clone())]));
                self.context.PSSetShaderResources(0, Some(&[Some(srv)]));
                self.context
                    .PSSetSamplers(0, Some(&[Some(self.sampler.clone())]));
                self.context.Draw(3, 0);

                // Unbind SRV so future copies never alias a bound shader input.
                self.context.PSSetShaderResources(0, Some(&[None]));

                self.swap_chain
                    .Present(0, Default::default())
                    .ok()
                    .map_err(|e| format!("Present failed: {e}"))?;
                self.dcomp_device
                    .Commit()
                    .map_err(|e| format!("Commit failed: {e}"))?;
            }
            Ok(())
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
            let dpi = unsafe { GetDpiForWindow(panel_hwnd) };
            let dpi_scale = if dpi > 0 { dpi as f32 / 96.0 } else { 1.0 };

            let shared = Arc::new(SharedState {
                pieces: Mutex::new(Vec::new()),
                pieces_dirty: AtomicBool::new(false),
                stop: AtomicBool::new(false),
                active: AtomicBool::new(true),
                renders: AtomicU64::new(0),
                skipped_frames: AtomicU64::new(0),
                dpi_bits: AtomicU32::new(dpi_scale.to_bits()),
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

        pub fn update_pieces(&self, pieces: Vec<GlassPiece>) {
            let panel_hwnd = HWND(self.panel_hwnd as *mut c_void);
            let dpi_scale = fit_panel_to_pieces(panel_hwnd, &pieces);
            self.shared
                .dpi_bits
                .store(dpi_scale.to_bits(), Ordering::Release);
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

            let dpi = unsafe { GetDpiForWindow(panel_hwnd) };
            let dpi_scale = if dpi > 0 { dpi as f32 / 96.0 } else { 1.0 };
            shared
                .dpi_bits
                .store(dpi_scale.to_bits(), Ordering::Release);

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

            match pipeline.capture_if_changed(panel, dpi_scale, force_copy) {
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
                            dpi_scale,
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
                                dpi_scale,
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
}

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
}
