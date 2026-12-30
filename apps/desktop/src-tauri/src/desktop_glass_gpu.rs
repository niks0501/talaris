//! Direct3D 11 + DXGI Desktop Duplication pipeline for the Windows desktop glass layer.

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;

use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Direct3D::Fxc::D3DCompile;
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST, ID3DBlob,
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
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
    DXGI_OUTDUPL_MOVE_RECT, DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1,
    DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT, IDXGIAdapter, IDXGIDevice,
    IDXGIFactory2, IDXGIOutput1, IDXGIOutputDuplication, IDXGISwapChain1,
};
use windows::core::Interface;

use super::{
    BEND_PX, GlassPiece, MAX_GLASS_PIECES, PhysRect, RIM_PX, SATURATION, any_rect_intersects,
    scale_piece, select_best_output_index,
};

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

struct DuplicationState {
    output_index: usize,
    output_bounds: PhysRect,
    dupl: IDXGIOutputDuplication,
}

pub(super) struct GpuPipeline {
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
    pub(super) bg_tex: Option<ID3D11Texture2D>,
    bg_srv: Option<ID3D11ShaderResourceView>,
    bg_size: (u32, u32),
    swap_size: (u32, u32),
    duplication: Option<DuplicationState>,
}

impl GpuPipeline {
    pub(super) fn new(glass_hwnd: HWND, width: u32, height: u32) -> Result<Self, String> {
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

    pub(super) fn resize_swap_chain(&mut self, width: u32, height: u32) -> Result<(), String> {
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

    pub(super) fn ensure_duplication(&mut self, panel: PhysRect) -> Result<(), String> {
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
    pub(super) fn capture_if_changed(
        &mut self,
        panel: PhysRect,
        pixel_scale: f32,
        force_copy: bool,
    ) -> Result<Option<(f32, f32)>, (bool, String)> {
        let (bounds, dupl) = match self.duplication {
            Some(ref dupl_state) => (dupl_state.output_bounds, dupl_state.dupl.clone()),
            None => return Err((true, "duplication not initialized".into())),
        };
        let pad = ((BEND_PX + 12.0) * pixel_scale).ceil() as i32;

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

    pub(super) fn render(
        &mut self,
        panel_w: u32,
        panel_h: u32,
        tex_offset: (f32, f32),
        pixel_scale: f32,
        pieces: &[GlassPiece],
    ) -> Result<(), String> {
        let (Some(rtv), Some(srv)) = (self.rtv.clone(), self.bg_srv.clone()) else {
            return Ok(());
        };
        let mut cb = GlassConstants {
            panel_size: [panel_w as f32, panel_h as f32],
            tex_size: [self.bg_size.0.max(1) as f32, self.bg_size.1.max(1) as f32],
            tex_offset: [tex_offset.0, tex_offset.1],
            dpi_scale: pixel_scale,
            piece_count: pieces.len().min(MAX_GLASS_PIECES) as u32,
            saturation: SATURATION,
            max_bend: BEND_PX * pixel_scale,
            rim_width: RIM_PX * pixel_scale,
            pad: 0.0,
            pieces: [PieceData::default(); MAX_GLASS_PIECES],
        };
        for (i, piece) in pieces.iter().take(MAX_GLASS_PIECES).enumerate() {
            let (x, y, w, h, r, blur) = scale_piece(piece, pixel_scale);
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
