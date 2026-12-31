import asyncio
import gc
import json
import math
import os
import numpy as np
import torch
from PIL import Image, ImageOps
import folder_paths

try:
    from aiohttp import web
    HAS_AIOHTTP = True
except Exception:
    web = None
    HAS_AIOHTTP = False

try:
    import av
    HAS_AV = True
except Exception:
    av = None
    HAS_AV = False

try:
    from server import PromptServer
    HAS_SERVER = True
except Exception:
    PromptServer = None
    HAS_SERVER = False

try:
    import cv2
    HAS_CV2 = True
except Exception:
    cv2 = None
    HAS_CV2 = False

try:
    import comfy.utils
    HAS_COMFY_UTILS = True
except Exception:
    comfy = None
    HAS_COMFY_UTILS = False

try:
    from comfy_execution.graph_utils import ExecutionBlocker
    HAS_EXECUTION_BLOCKER = True
except Exception:
    ExecutionBlocker = None
    HAS_EXECUTION_BLOCKER = False


class _AnyType(str):
    def __ne__(self, __value: object) -> bool:
        return False


ANY = _AnyType("*")

UPSCALE_METHODS = ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"]
IMAGE_SIZE_MODES = ["original", "manual", "scale_shorter", "scale_longer", "match_min_size", "match_max_size"]
IMAGE_RESIZE_METHODS = ["crop", "pad", "resize"]
BYPASS_MODES = ["none", "1x1"]
VIDEO_TRANSFORM_METHODS = ["crop", "pad", "resize", "stretch"]

PIL_RESAMPLE_FALLBACK = {
    "nearest-exact": Image.Resampling.NEAREST,
    "bilinear": Image.Resampling.BILINEAR,
    "area": Image.Resampling.BOX,
    "bicubic": Image.Resampling.BICUBIC,
    "lanczos": Image.Resampling.LANCZOS,
}

IMAGE_SLOT_COUNT = 9
_PIPE_SCHEMAS: dict[str, dict] = {}


def _snap_to_multiple(val: int, multiple: int) -> int:
    m = max(1, int(multiple))
    if m <= 1:
        return max(1, int(val))
    return max(m, int(round(float(val) / m)) * m)


def _load_image_tensor(rel_path: str):
    if not rel_path or str(rel_path).strip() in ("", "none"):
        return None
    full_path = folder_paths.get_annotated_filepath(str(rel_path).strip())
    if not full_path or not os.path.isfile(full_path):
        return None
    with Image.open(full_path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        arr = np.asarray(im, dtype=np.float32) / 255.0
        return torch.from_numpy(arr).unsqueeze(0)


def _comfy_scale_bhwc(img_bhwc: torch.Tensor, width: int, height: int, method: str, crop: str = "disabled") -> torch.Tensor:
    w = max(1, int(width))
    h = max(1, int(height))
    m = method if method in UPSCALE_METHODS else "lanczos"

    if HAS_COMFY_UTILS:
        bchw = img_bhwc.movedim(-1, 1)
        scaled = comfy.utils.common_upscale(bchw, w, h, m, crop)
        return torch.clamp(scaled.movedim(1, -1).to(torch.float32), 0.0, 1.0)

    resample = PIL_RESAMPLE_FALLBACK.get(m, Image.Resampling.LANCZOS)
    out_list = []
    for i in range(img_bhwc.shape[0]):
        arr = (torch.clamp(img_bhwc[i], 0.0, 1.0).cpu().numpy() * 255.0).astype(np.uint8)
        pil_im = Image.fromarray(arr, mode="RGB")
        if crop == "center":
            src_w, src_h = pil_im.size
            scale = max(w / max(1, src_w), h / max(1, src_h))
            nw = max(w, int(math.ceil(src_w * scale)))
            nh = max(h, int(math.ceil(src_h * scale)))
            resized = pil_im.resize((nw, nh), resample=resample)
            left = max(0, (nw - w) // 2)
            top = max(0, (nh - h) // 2)
            cropped = resized.crop((left, top, left + w, top + h))
        else:
            cropped = pil_im.resize((w, h), resample=resample)
        out_list.append(torch.from_numpy(np.asarray(cropped, dtype=np.float32) / 255.0))
    return torch.stack(out_list, dim=0)


def _transform_image_tensor(img_bhwc: torch.Tensor, target_w: int, target_h: int, method: str, resample: str) -> torch.Tensor:
    tw = max(1, int(target_w))
    th = max(1, int(target_h))
    mode = (method or "crop").lower()
    upscale_method = resample if resample in UPSCALE_METHODS else "lanczos"

    if mode == "resize":
        return _comfy_scale_bhwc(img_bhwc, tw, th, upscale_method, crop="disabled")

    if mode == "crop":
        return _comfy_scale_bhwc(img_bhwc, tw, th, upscale_method, crop="center")

    if mode == "pad":
        _, src_h, src_w, _ = img_bhwc.shape
        scale = min(tw / max(1, src_w), th / max(1, src_h))
        nw = max(1, int(round(src_w * scale)))
        nh = max(1, int(round(src_h * scale)))
        resized = _comfy_scale_bhwc(img_bhwc, nw, nh, upscale_method, crop="disabled")
        canvas = torch.zeros((resized.shape[0], th, tw, resized.shape[3]), dtype=torch.float32, device=resized.device)
        ox = (tw - nw) // 2
        oy = (th - nh) // 2
        canvas[:, oy : oy + nh, ox : ox + nw, :] = resized[:, :nh, :nw, :]
        return canvas

    return _comfy_scale_bhwc(img_bhwc, tw, th, upscale_method, crop="center")


def _write_chunk_file(uploaded_file, dest_path: str, append: bool) -> None:
    mode = "ab" if append else "wb"
    data = uploaded_file.file.read()
    with open(dest_path, mode) as fp:
        fp.write(data)


def _resolve_video_source_path(raw_path: str) -> str:
    candidate = (raw_path or "").strip()
    if not candidate:
        return ""
    if os.path.isfile(candidate):
        return candidate
    try:
        annotated = folder_paths.get_annotated_filepath(candidate)
        if annotated and os.path.isfile(annotated):
            return annotated
    except Exception:
        pass
    in_dir = folder_paths.get_input_directory()
    joined = os.path.join(in_dir, candidate.lstrip("/\\"))
    if os.path.isfile(joined):
        return joined
    return ""


def _parse_ratio(ratio_str: str):
    if not ratio_str or ratio_str == "Free":
        return None
    parts = str(ratio_str).split(":")
    if len(parts) != 2:
        return None
    try:
        w_ratio = float(parts[0])
        h_ratio = float(parts[1])
        if w_ratio > 0.0 and h_ratio > 0.0:
            return w_ratio / h_ratio
    except ValueError:
        pass
    return None


def _crop_video_frames(frames_bhwc: torch.Tensor, crop_cfg: dict, aspect_ratio: str) -> torch.Tensor:
    if frames_bhwc is None or frames_bhwc.numel() == 0:
        return frames_bhwc

    _, img_h, img_w, _ = frames_bhwc.shape
    nx = max(0.0, min(1.0, float(crop_cfg.get("x", 0.0))))
    ny = max(0.0, min(1.0, float(crop_cfg.get("y", 0.0))))
    nw = max(0.02, min(1.0 - nx, float(crop_cfg.get("w", 1.0))))
    nh = max(0.02, min(1.0 - ny, float(crop_cfg.get("h", 1.0))))

    if nx <= 0.0005 and ny <= 0.0005 and nw >= 0.9995 and nh >= 0.9995 and (not aspect_ratio or aspect_ratio == "Free"):
        return frames_bhwc

    left = max(0, min(img_w - 2, int(round(nx * img_w))))
    top = max(0, min(img_h - 2, int(round(ny * img_h))))
    box_w = max(2, min(img_w - left, int(round(nw * img_w))))
    box_h = max(2, min(img_h - top, int(round(nh * img_h))))

    locked = _parse_ratio(aspect_ratio)
    if locked is not None:
        cur_ratio = box_w / max(1.0, float(box_h))
        if cur_ratio > locked:
            box_w = max(2, int(round(box_h * locked)))
        else:
            box_h = max(2, int(round(box_w / locked)))

    if box_w > 2 and (box_w % 2) != 0:
        box_w -= 1
    if box_h > 2 and (box_h % 2) != 0:
        box_h -= 1

    right = min(img_w, left + box_w)
    bottom = min(img_h, top + box_h)
    if right <= left:
        right = min(img_w, left + 2)
    if bottom <= top:
        bottom = min(img_h, top + 2)

    return frames_bhwc[:, top:bottom, left:right, :].contiguous()


def _apply_video_color_adjust(frames_bhwc: torch.Tensor, color_cfg) -> tuple[torch.Tensor, bool]:
    """Apply real-time-matched sRGB color grading (Exposure/Brightness/Contrast, Gamma, Temp/Tint, Hue, Saturation).
    Uses GPU (CUDA/MPS) chunked acceleration with automatic VRAM-safe chunk sizing and CPU fallback.
    """
    if frames_bhwc is None or frames_bhwc.numel() == 0 or not isinstance(color_cfg, dict):
        return frames_bhwc, False
    if not bool(color_cfg.get("enabled", False)):
        return frames_bhwc, False

    exposure = max(-2.0, min(2.0, float(color_cfg.get("exposure", 0.0) or 0.0)))
    brightness = max(-1.0, min(1.0, float(color_cfg.get("brightness", 0.0) or 0.0)))
    contrast = max(0.0, min(2.0, float(color_cfg.get("contrast", 1.0) if color_cfg.get("contrast") is not None else 1.0)))
    gamma = max(0.2, min(3.0, float(color_cfg.get("gamma", 1.0) if color_cfg.get("gamma") is not None else 1.0)))
    saturation = max(0.0, min(2.0, float(color_cfg.get("saturation", 1.0) if color_cfg.get("saturation") is not None else 1.0)))
    hue = max(-180.0, min(180.0, float(color_cfg.get("hue", 0.0) or 0.0)))
    temperature = max(-1.0, min(1.0, float(color_cfg.get("temperature", 0.0) or 0.0)))
    tint = max(-1.0, min(1.0, float(color_cfg.get("tint", 0.0) or 0.0)))

    gain = 2.0 ** exposure
    slope = gain * contrast
    intercept = (brightness - 0.5) * contrast + 0.5

    need_linear = abs(slope - 1.0) > 1e-5 or abs(intercept) > 1e-5
    need_gamma = abs(gamma - 1.0) > 1e-5
    need_wb = abs(temperature) > 1e-5 or abs(tint) > 1e-5
    need_hue = abs(hue) > 1e-4
    need_sat = abs(saturation - 1.0) > 1e-5

    if not (need_linear or need_gamma or need_wb or need_hue or need_sat):
        return frames_bhwc, False

    orig_dev = frames_bhwc.device
    dt = torch.float32
    inv_gamma = 1.0 / gamma

    total = int(frames_bhwc.shape[0])
    h_dim = int(frames_bhwc.shape[1]) if frames_bhwc.ndim >= 3 else 1
    w_dim = int(frames_bhwc.shape[2]) if frames_bhwc.ndim >= 3 else 1
    c_dim = int(frames_bhwc.shape[-1])
    if c_dim < 3:
        return frames_bhwc, False
    has_alpha = c_dim > 3
    total_pixels = total * h_dim * w_dim

    # Pick GPU device for non-trivial workloads (keeps tiny tensors on CPU with zero transfer overhead)
    work_dev = orig_dev
    if orig_dev.type == "cpu" and total_pixels >= 512_000:
        try:
            import comfy.model_management as _mm
            cand = _mm.get_torch_device()
            if isinstance(cand, torch.device) and cand.type in ("cuda", "mps"):
                work_dev = cand
        except Exception:
            if torch.cuda.is_available():
                work_dev = torch.device("cuda")

    # Dynamic VRAM-safe chunk size: cap working buffer around ~192 MB (safe for 4K/8K on 8GB+ GPUs)
    frame_bytes = max(1, h_dim * w_dim * 3 * 4)
    if work_dev.type in ("cuda", "mps"):
        chunk_size = max(1, min(64, (192 * 1024 * 1024) // frame_bytes))
    else:
        chunk_size = max(1, min(64, (256 * 1024 * 1024) // frame_bytes))

    wb_vals = [
        1.0 + temperature * 0.25 + tint * 0.12,
        1.0 - tint * 0.20,
        1.0 - temperature * 0.25 + tint * 0.12,
    ]
    hue_vals = None
    if need_hue:
        rad = math.radians(hue)
        c_val = math.cos(rad)
        s_val = math.sin(rad)
        # Transpose of W3C SVG feColorMatrix type="hueRotate" matrix (row-vector right-multiply)
        hue_vals = [
            [0.213 + c_val * 0.787 - s_val * 0.213, 0.213 - c_val * 0.213 + s_val * 0.143, 0.213 - c_val * 0.213 - s_val * 0.787],
            [0.715 - c_val * 0.715 - s_val * 0.715, 0.715 + c_val * 0.285 + s_val * 0.140, 0.715 - c_val * 0.715 + s_val * 0.715],
            [0.072 - c_val * 0.072 + s_val * 0.928, 0.072 - c_val * 0.072 - s_val * 0.283, 0.072 + c_val * 0.928 + s_val * 0.072],
        ]
    luma_vals = [0.213, 0.715, 0.072]

    def _make_dev_params(dev: torch.device):
        wb_t = torch.tensor(wb_vals, dtype=dt, device=dev) if need_wb else None
        hue_t = torch.tensor(hue_vals, dtype=dt, device=dev) if hue_vals is not None else None
        luma_t = torch.tensor(luma_vals, dtype=dt, device=dev).view(1, 1, 1, 3) if need_sat else None
        return wb_t, hue_t, luma_t

    def _grade_chunk(x_rgb: torch.Tensor, wb_t, hue_t, luma_t) -> torch.Tensor:
        if need_linear:
            x_rgb.mul_(slope).add_(intercept).clamp_(0.0, 1.0)
        if need_gamma:
            x_rgb.clamp_(0.0, 1.0).pow_(inv_gamma)
        if wb_t is not None:
            x_rgb.mul_(wb_t).clamp_(0.0, 1.0)
        if hue_t is not None:
            x_rgb = torch.matmul(x_rgb, hue_t).clamp_(0.0, 1.0)
        if luma_t is not None:
            luma = (x_rgb * luma_t).sum(dim=-1, keepdim=True)
            x_rgb.sub_(luma).mul_(saturation).add_(luma).clamp_(0.0, 1.0)
        return x_rgb

    out = frames_bhwc.to(dtype=dt, copy=True)

    with torch.no_grad():
        wb_t, hue_t, luma_t = _make_dev_params(work_dev)
        s_idx = 0
        while s_idx < total:
            e_idx = min(total, s_idx + chunk_size)
            src_slice = out[s_idx:e_idx, ..., :3] if has_alpha else out[s_idx:e_idx]
            try:
                if work_dev != orig_dev:
                    x = src_slice.to(device=work_dev, dtype=dt, non_blocking=True)
                    x = _grade_chunk(x, wb_t, hue_t, luma_t)
                    out_chunk = x.to(device=orig_dev, non_blocking=False)
                else:
                    x = src_slice.clone()
                    out_chunk = _grade_chunk(x, wb_t, hue_t, luma_t)
                if has_alpha:
                    out[s_idx:e_idx, ..., :3] = out_chunk
                else:
                    out[s_idx:e_idx] = out_chunk
                s_idx = e_idx
            except RuntimeError as err:
                if work_dev.type in ("cuda", "mps"):
                    print(f"[jvX ColorAdjust] GPU chunk fallback to CPU ({err})")
                    work_dev = orig_dev
                    chunk_size = max(1, min(64, (256 * 1024 * 1024) // frame_bytes))
                    wb_t, hue_t, luma_t = _make_dev_params(work_dev)
                    if torch.cuda.is_available():
                        try:
                            torch.cuda.empty_cache()
                        except Exception:
                            pass
                else:
                    raise

    return out.contiguous(), True

def _apply_video_size_method(frames_bhwc: torch.Tensor, width: int, height: int, multiple: int, method: str, resample: str) -> torch.Tensor:
    req_w = int(width or 0)
    req_h = int(height or 0)
    if req_w <= 0 and req_h <= 0:
        return frames_bhwc

    _, cur_h, cur_w, _ = frames_bhwc.shape
    if req_w > 0 and req_h > 0:
        tw = _snap_to_multiple(req_w, multiple)
        th = _snap_to_multiple(req_h, multiple)
    elif req_w > 0:
        tw = _snap_to_multiple(req_w, multiple)
        th = _snap_to_multiple(max(1, int(round(cur_h * (tw / max(1, cur_w))))), multiple)
    else:
        th = _snap_to_multiple(req_h, multiple)
        tw = _snap_to_multiple(max(1, int(round(cur_w * (th / max(1, cur_h))))), multiple)

    mode = (method or "crop").lower()
    if mode in ("resize", "stretch"):
        return _comfy_scale_bhwc(frames_bhwc, tw, th, resample, crop="disabled")
    if mode == "pad":
        scale = min(tw / max(1, cur_w), th / max(1, cur_h))
        nw = max(1, int(round(cur_w * scale)))
        nh = max(1, int(round(cur_h * scale)))
        resized = _comfy_scale_bhwc(frames_bhwc, nw, nh, resample, crop="disabled")
        canvas = torch.zeros((resized.shape[0], th, tw, resized.shape[3]), dtype=torch.float32, device=resized.device)
        ox = (tw - nw) // 2
        oy = (th - nh) // 2
        canvas[:, oy : oy + nh, ox : ox + nw, :] = resized[:, :nh, :nw, :]
        return canvas
    return _comfy_scale_bhwc(frames_bhwc, tw, th, resample, crop="center")


def _extract_audio_av(video_path: str, start_sec: float, end_sec: float) -> dict:
    empty = {
        "waveform": torch.zeros((1, 1, 44100), dtype=torch.float32),
        "sample_rate": 44100,
    }
    if not HAS_AV or av is None or not video_path or not os.path.isfile(video_path):
        return empty
    container = None
    try:
        container = av.open(video_path)
        if len(container.streams.audio) == 0:
            return empty
        audio_stream = container.streams.audio[0]
        audio_stream.thread_type = "AUTO"
        sample_rate = int(getattr(audio_stream, "rate", 44100) or 44100)

        if audio_stream.time_base:
            seek_pts = int(max(0.0, start_sec) / float(audio_stream.time_base))
        else:
            seek_pts = int(max(0.0, start_sec) * av.time_base)
        container.seek(seek_pts, stream=audio_stream, backward=True)

        resampler = av.AudioResampler(format="fltp")
        audio_chunks = []
        first_frame_time = None

        for frame in container.decode(audio_stream):
            frame_time = frame.time
            if frame_time is None:
                frame_time = float(frame.pts * float(audio_stream.time_base)) if frame.pts and audio_stream.time_base else 0.0
            if frame_time > end_sec + 1.0:
                break
            if first_frame_time is None:
                first_frame_time = frame_time
            for r_frame in resampler.resample(frame):
                audio_chunks.append(r_frame.to_ndarray())

        if not audio_chunks:
            return empty

        waveform_np = np.concatenate(audio_chunks, axis=1)
        waveform = torch.from_numpy(waveform_np).to(torch.float32)
        if first_frame_time is None:
            first_frame_time = 0.0

        offset_sec = max(0.0, start_sec - first_frame_time)
        start_sample = int(offset_sec * sample_rate)
        if end_sec > start_sec:
            end_sample = start_sample + int((end_sec - start_sec) * sample_rate)
            waveform = waveform[:, start_sample:end_sample] if end_sample > start_sample else waveform[:, start_sample:]
        else:
            waveform = waveform[:, start_sample:]

        return {
            "waveform": waveform.unsqueeze(0).contiguous(),
            "sample_rate": sample_rate,
        }
    except Exception as e:
        print(f"[jvX VideoLoader] Audio track extraction skipped or failed: {e}")
        return empty
    finally:
        if container is not None:
            try:
                container.close()
            except Exception:
                pass


def _build_native_video(images_bhwc: torch.Tensor, audio_obj: dict, fps: float, fallback_path: str = "", fallback_exporter=None):
    try:
        from comfy_api.input_impl import VideoFromComponents
        from comfy_api.util import VideoComponents

        audio_payload = None
        if (
            isinstance(audio_obj, dict)
            and isinstance(audio_obj.get("waveform"), torch.Tensor)
            and audio_obj["waveform"].numel() > 1
        ):
            audio_payload = {
                "waveform": audio_obj["waveform"].to(torch.float32),
                "sample_rate": int(audio_obj.get("sample_rate") or 44100),
            }

        comp = VideoComponents(
            images=images_bhwc.to(torch.float32),
            audio=audio_payload,
            frame_rate=float(fps),
        )
        return VideoFromComponents(comp)
    except Exception:
        pass

    resolved_path = fallback_path
    if callable(fallback_exporter):
        try:
            exported = fallback_exporter()
            if exported and os.path.isfile(exported):
                resolved_path = exported
        except Exception:
            pass

    try:
        from comfy_api.input_impl import VideoFromFile
        if resolved_path and os.path.isfile(resolved_path):
            return VideoFromFile(resolved_path)
    except Exception:
        pass

    return {
        "images": images_bhwc,
        "audio": audio_obj,
        "fps": float(fps),
        "path": resolved_path,
    }


def _normalize_type_name(raw_type) -> str:
    if raw_type is None:
        return "*"
    if isinstance(raw_type, _AnyType):
        return "*"
    text = str(raw_type).strip()
    if not text or text == "*":
        return "*"
    return text


def _register_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_routes_registered", False):
        return

    _ALLOWED_VIDEO_EXTS = (".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".gif")

    @routes.get("/jvx_video_view")
    async def jvx_video_view(request):
        target = request.query.get("path", "").strip()
        if target and os.path.isfile(target) and target.lower().endswith(_ALLOWED_VIDEO_EXTS):
            return web.FileResponse(target)
        return web.Response(status=404, text="Video not found")

    _ALLOWED_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")

    @routes.get("/jvx_image_view")
    async def jvx_image_view(request):
        target = request.query.get("path", "").strip()
        if target and os.path.isfile(target) and target.lower().endswith(_ALLOWED_IMAGE_EXTS):
            return web.FileResponse(target)
        return web.Response(status=404, text="Image not found")

    @routes.post("/jvx_video_chunk")
    async def jvx_video_chunk(request):
        form = await request.post()
        chunk = form.get("chunk")
        filename = os.path.basename(str(form.get("filename") or "upload.mp4"))
        part_idx = int(form.get("part_index") or 0)
        part_total = int(form.get("part_total") or 1)

        if chunk is None or not hasattr(chunk, "file"):
            return web.Response(status=400, text="Missing chunk data")

        input_dir = folder_paths.get_input_directory()
        os.makedirs(input_dir, exist_ok=True)
        dest = os.path.join(input_dir, filename)

        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, _write_chunk_file, chunk, dest, part_idx > 0)

        if part_idx >= part_total - 1:
            return web.json_response({"name": filename, "path": dest})
        return web.json_response({"status": "chunk_saved", "part": part_idx})

    @routes.get("/jvx_pipe_schema")
    async def jvx_pipe_schema(request):
        pipe_id = request.query.get("pipe_id", "").strip()
        if pipe_id and pipe_id in _PIPE_SCHEMAS:
            return web.json_response(_PIPE_SCHEMAS[pipe_id])
        if not pipe_id:
            return web.json_response({"pipes": _PIPE_SCHEMAS})
        return web.json_response({"slots": []})

    @routes.post("/jvx_pipe_schema")
    async def jvx_pipe_schema_post(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        pipe_id = str(payload.get("pipe_id") or "").strip()
        slots = payload.get("slots") if isinstance(payload.get("slots"), list) else []
        if pipe_id:
            normalized = []
            for s in slots:
                if isinstance(s, dict):
                    name = str(s.get("name") or "").strip()
                    stype = _normalize_type_name(s.get("type"))
                    if name:
                        normalized.append({"name": name, "type": stype})
            _PIPE_SCHEMAS[pipe_id] = {"pipe_id": pipe_id, "slots": normalized}
        return web.json_response({"ok": True})

    routes.__jvx_routes_registered = True


_register_routes()


class MultiImageLoaderNode:
    CATEGORY = "jvX / Loaders"
    FUNCTION = "load_images"
    RETURN_TYPES = tuple(["IMAGE"] * IMAGE_SLOT_COUNT)
    RETURN_NAMES = tuple([f"image{i}" for i in range(IMAGE_SLOT_COUNT)])

    @classmethod
    def INPUT_TYPES(cls):
        optional_inputs = {f"image{i}": ("IMAGE",) for i in range(IMAGE_SLOT_COUNT)}
        return {
            "required": {
                "width": ("INT", {"default": 1024, "min": 64, "max": 8192, "step": 8}),
                "height": ("INT", {"default": 1024, "min": 64, "max": 8192, "step": 8}),
                "size_mode": (IMAGE_SIZE_MODES, {"default": "original"}),
                "method": (IMAGE_RESIZE_METHODS, {"default": "crop"}),
                "resample": (UPSCALE_METHODS, {"default": "lanczos"}),
                "multiple": ("INT", {"default": 8, "min": 1, "max": 256, "step": 1}),
                "bypass_mode": (BYPASS_MODES, {"default": "none"}),
                "loader_state": ("STRING", {"default": "{}", "multiline": False}),
            },
            "optional": optional_inputs,
        }

    @classmethod
    def IS_CHANGED(
        cls,
        width=1024,
        height=1024,
        size_mode="original",
        method="crop",
        resample="lanczos",
        multiple=8,
        bypass_mode="none",
        loader_state="",
        **kwargs,
    ):
        ext_keys = [f"image{i}" for i in range(IMAGE_SLOT_COUNT)]
        ext_sig = "|".join(str(id(kwargs.get(k))) if kwargs.get(k) is not None else "none" for k in ext_keys)
        return f"{width}|{height}|{size_mode}|{method}|{resample}|{multiple}|{bypass_mode}|{loader_state}::{ext_sig}"

    def load_images(
        self,
        width: int,
        height: int,
        size_mode: str,
        method: str,
        resample: str,
        multiple: int,
        bypass_mode: str = "none",
        loader_state: str = "{}",
        **kwargs,
    ):
        try:
            parsed = json.loads(loader_state) if loader_state else {}
        except Exception:
            parsed = {}

        raw_slots = parsed.get("slots") if isinstance(parsed, dict) else None
        if not isinstance(raw_slots, list):
            raw_slots = []

        slots = []
        for idx in range(IMAGE_SLOT_COUNT):
            if idx < len(raw_slots) and isinstance(raw_slots[idx], dict):
                s = raw_slots[idx]
                slots.append({
                    "path": str(s.get("path") or ""),
                    "bypass": bool(s.get("bypass", False)),
                })
            else:
                slots.append({"path": "", "bypass": False})

        # Collect active dropbox images first (in order)
        drop_active = []
        for s in slots:
            if s["bypass"]:
                continue
            im = _load_image_tensor(s["path"])
            if im is not None:
                drop_active.append(im)

        # Collect connected external input images (image0..image8 in order)
        ext_active = []
        for idx in range(IMAGE_SLOT_COUNT):
            val = kwargs.get(f"image{idx}", None)
            if isinstance(val, torch.Tensor) and val.numel() > 0:
                if val.ndim == 3:
                    val = val.unsqueeze(0)
                if val.ndim == 4 and val.shape[0] > 0:
                    for b_i in range(val.shape[0]):
                        ext_active.append(val[b_i : b_i + 1].to(torch.float32))

        # Merge with dropbox priority, capped at IMAGE_SLOT_COUNT (9)
        merged_active = (drop_active + ext_active)[:IMAGE_SLOT_COUNT]

        dummy_1x1 = torch.zeros((1, 1, 1, 3), dtype=torch.float32)
        b_mode = (bypass_mode or "none").lower()
        empty_val = None if b_mode == "none" else dummy_1x1

        mode_name = (size_mode or "original").lower()

        if mode_name == "original":
            outputs = []
            for idx in range(IMAGE_SLOT_COUNT):
                if idx < len(merged_active):
                    outputs.append(merged_active[idx])
                else:
                    outputs.append(empty_val)
            return tuple(outputs)

        if mode_name in ("scale_shorter", "scale_longer"):
            target_side = _snap_to_multiple(max(1, int(width)), multiple)
            outputs = []
            for idx in range(IMAGE_SLOT_COUNT):
                if idx < len(merged_active):
                    im = merged_active[idx]
                    src_h = max(1, int(im.shape[1]))
                    src_w = max(1, int(im.shape[2]))
                    ref_side = min(src_w, src_h) if mode_name == "scale_shorter" else max(src_w, src_h)
                    scale = float(target_side) / float(max(1, ref_side))
                    tw = _snap_to_multiple(max(1, int(round(src_w * scale))), multiple)
                    th = _snap_to_multiple(max(1, int(round(src_h * scale))), multiple)
                    outputs.append(_comfy_scale_bhwc(im, tw, th, resample, crop="disabled"))
                else:
                    outputs.append(empty_val)
            return tuple(outputs)

        if merged_active:
            if mode_name == "match_min_size":
                base_w = min(int(im.shape[2]) for im in merged_active)
                base_h = min(int(im.shape[1]) for im in merged_active)
            elif mode_name == "match_max_size":
                base_w = max(int(im.shape[2]) for im in merged_active)
                base_h = max(int(im.shape[1]) for im in merged_active)
            else:
                base_w = int(width)
                base_h = int(height)
        else:
            base_w = int(width)
            base_h = int(height)

        target_w = _snap_to_multiple(base_w, multiple)
        target_h = _snap_to_multiple(base_h, multiple)

        outputs = []
        for idx in range(IMAGE_SLOT_COUNT):
            if idx < len(merged_active):
                outputs.append(_transform_image_tensor(merged_active[idx], target_w, target_h, method, resample))
            else:
                outputs.append(empty_val)

        return tuple(outputs)


_VIDEO_FRAME_SNAP_PRESETS: dict[str, tuple[int, int]] = {
    "free": (1, 0),
    "minimax_h3": (17, 5),
    "wan_4n1": (4, 1),
    "ltx_8n1": (8, 1),
    "mochi_6n1": (6, 1),
}


def _resolve_video_frame_snap(state: dict) -> tuple[bool, int, int]:
    if not isinstance(state, dict):
        return False, 1, 0
    preset = str(state.get("frameSnapPreset") or "free").strip().lower()
    if preset == "free":
        return False, 1, 0
    if preset == "custom":
        try:
            step = max(1, min(1024, int(round(float(state.get("frameSnapStep", 17))))))
        except (TypeError, ValueError):
            step = 17
        try:
            offset = max(0, min(1023, int(round(float(state.get("frameSnapOffset", 5))))))
        except (TypeError, ValueError):
            offset = 5
        if step == 1 and offset == 0:
            return False, 1, 0
        return True, step, offset
    if preset in _VIDEO_FRAME_SNAP_PRESETS:
        step, offset = _VIDEO_FRAME_SNAP_PRESETS[preset]
        if step == 1 and offset == 0:
            return False, 1, 0
        return True, step, offset
    return False, 1, 0


def _snap_video_frame_count_floor(raw_frames: int, step: int, offset: int) -> int:
    raw = max(1, int(raw_frames))
    st = max(1, int(step))
    off = max(0, int(offset))
    if st == 1 and off == 0:
        return raw
    min_valid = off if off >= 1 else st
    if raw < min_valid:
        return raw
    n = (raw - off) // st
    snapped = n * st + off
    if snapped < 1:
        return min_valid
    if snapped > raw:
        snapped = max(min_valid, snapped - st)
    return int(snapped)


class VideoLoaderNode:
    CATEGORY = "jvX / Loaders"
    FUNCTION = "execute"
    RETURN_TYPES = ("IMAGE", "AUDIO", "VIDEO", "FLOAT", "INT", "FLOAT")
    RETURN_NAMES = ("images", "audio", "video", "duration", "frame_count", "fps")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "width": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 8}),
                "height": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 8}),
                "method": (VIDEO_TRANSFORM_METHODS, {"default": "crop"}),
                "resample": (UPSCALE_METHODS, {"default": "lanczos"}),
                "multiple": ("INT", {"default": 32, "min": 1, "max": 4096, "step": 1}),
                "force_fps": ("FLOAT", {"default": 24.0, "min": 0.0, "max": 120.0, "step": 0.5}),
                "aspect_ratio": (
                    ["Free", "1:1", "16:9", "9:16", "4:3", "3:4"],
                    {"default": "Free"},
                ),
                "video_state": ("STRING", {"default": "{}", "multiline": False}),
            }
        }

    @classmethod
    def IS_CHANGED(cls, width=0, height=0, method="crop", resample="lanczos", multiple=32, force_fps=24.0, aspect_ratio="Free", video_state="{}", **kwargs):
        return f"{width}|{height}|{method}|{resample}|{multiple}|{force_fps}|{aspect_ratio}|{video_state}"

    def execute(
        self,
        width: int = 0,
        height: int = 0,
        method: str = "crop",
        resample: str = "lanczos",
        multiple: int = 32,
        force_fps: float = 24.0,
        aspect_ratio: str = "Free",
        video_state: str = "{}",
    ):
        try:
            state = json.loads(video_state) if video_state else {}
        except Exception:
            state = {}

        src_path = _resolve_video_source_path(state.get("videoPath") or state.get("videoName") or "")
        trim_s = max(0.0, min(0.9999, float(state.get("trimStart", 0.0))))
        trim_e = max(trim_s + 1e-5, min(1.0, float(state.get("trimEnd", 1.0))))
        snap_enabled, snap_step, snap_offset = _resolve_video_frame_snap(state)
        crop_enabled = bool(state.get("cropEnabled", True))
        crop_cfg = state.get("crop") if isinstance(state.get("crop"), dict) else {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}
        audio_output_muted = bool(state.get("audioOutputMuted", False))

        if not src_path:
            blank = torch.zeros((1, 64, 64, 3), dtype=torch.float32)
            empty_audio = None if audio_output_muted else {"waveform": torch.zeros((1, 1, 44100), dtype=torch.float32), "sample_rate": 44100}
            out_fps = float(force_fps) if float(force_fps) > 0 else 24.0
            vid = _build_native_video(blank, empty_audio, out_fps, "")
            return (blank, empty_audio, vid, 0.0, 1, out_fps)

        if not HAS_CV2:
            raise RuntimeError("[VideoLoader] opencv-python (cv2) is required.")

        cap = cv2.VideoCapture(src_path)
        if not cap.isOpened():
            raise RuntimeError(f"[VideoLoader] Unable to open video: {src_path}")

        try:
            native_fps = float(cap.get(cv2.CAP_PROP_FPS) or 24.0)
            if native_fps <= 0.0:
                native_fps = 24.0

            total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            full_duration = (total_frames / native_fps) if total_frames > 0 else 0.0

            start_sec = trim_s * full_duration
            end_sec = trim_e * full_duration if full_duration > 0 else start_sec
            target_fps = float(force_fps) if float(force_fps) > 0.0 else native_fps

            f_start = int(round(start_sec * native_fps))
            f_end = max(f_start + 1, int(round(end_sec * native_fps)))
            if total_frames > 0:
                f_start = max(0, min(total_frames - 1, f_start))
                f_end = max(f_start + 1, min(total_frames, f_end))

            span_frames = max(1, f_end - f_start)
            span_seconds = span_frames / native_fps
            if snap_enabled:
                raw_span_sec = max(0.0, end_sec - start_sec) if full_duration > 0 else span_seconds
                raw_out_count = max(1, int(math.floor(raw_span_sec * target_fps + 0.05)))
                out_count = _snap_video_frame_count_floor(raw_out_count, snap_step, snap_offset)
                end_sec = min(full_duration, start_sec + (float(out_count) / max(1e-6, target_fps))) if full_duration > 0 else end_sec
                f_end = max(f_start + 1, int(round(end_sec * native_fps)))
                if total_frames > 0:
                    f_end = max(f_start + 1, min(total_frames, f_end))
                span_frames = max(1, f_end - f_start)
            else:
                out_count = max(1, int(round(span_seconds * target_fps)))

            sample_indices = [
                min(f_end - 1, f_start + int(round((idx / max(1, out_count)) * span_frames)))
                for idx in range(out_count)
            ]

            if f_start > 0:
                cap.set(cv2.CAP_PROP_POS_FRAMES, f_start)
            next_read_pos = f_start
            last_decoded_idx = -1
            last_rgb = None
            collected = []

            for target_idx in sample_indices:
                if target_idx == last_decoded_idx and last_rgb is not None:
                    collected.append(last_rgb.copy())
                    continue

                skip = target_idx - next_read_pos
                if skip < 0 or skip > 16:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
                    next_read_pos = target_idx
                elif skip > 0:
                    for _ in range(skip):
                        if not cap.grab():
                            break
                        next_read_pos += 1

                ok, bgr = cap.read()
                next_read_pos += 1
                if not ok or bgr is None:
                    if last_rgb is not None:
                        collected.append(last_rgb.copy())
                    continue
                rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32) * (1.0 / 255.0)
                last_decoded_idx = target_idx
                last_rgb = rgb
                collected.append(rgb)
        finally:
            cap.release()

        if not collected:
            collected.append(np.zeros((64, 64, 3), dtype=np.float32))

        frames_tensor = torch.from_numpy(np.stack(collected, axis=0))
        if crop_enabled:
            frames_tensor = _crop_video_frames(frames_tensor, crop_cfg, aspect_ratio)
        color_cfg = state.get("color") if isinstance(state.get("color"), dict) else None
        is_pad_resize = (method or "crop").lower() == "pad" and (int(width or 0) > 0 or int(height or 0) > 0)
        if is_pad_resize:
            frames_tensor, is_color_adjusted = _apply_video_color_adjust(frames_tensor, color_cfg)
            frames_tensor = _apply_video_size_method(frames_tensor, width, height, multiple, method, resample)
        else:
            frames_tensor = _apply_video_size_method(frames_tensor, width, height, multiple, method, resample)
            frames_tensor, is_color_adjusted = _apply_video_color_adjust(frames_tensor, color_cfg)

        audio_segment = None if audio_output_muted else _extract_audio_av(src_path, start_sec, max(start_sec + 0.01, end_sec))
        final_count = int(frames_tensor.shape[0])
        final_duration = round(final_count / max(1e-6, target_fps), 4)

        is_cropped = crop_enabled and (
            float(crop_cfg.get("x", 0.0)) > 0.001
            or float(crop_cfg.get("y", 0.0)) > 0.001
            or float(crop_cfg.get("w", 1.0)) < 0.999
            or float(crop_cfg.get("h", 1.0)) < 0.999
            or (aspect_ratio and aspect_ratio != "Free")
        )
        is_resized = (int(width or 0) > 0 or int(height or 0) > 0)
        is_trimmed = (trim_s > 0.001 or trim_e < 0.999)
        is_fps_forced = (float(force_fps or 0.0) > 0.0)
        needs_reencode = is_cropped or is_resized or is_trimmed or is_fps_forced or audio_output_muted or is_color_adjusted

        def _lazy_export_mp4():
            if not needs_reencode:
                return src_path
            temp_dir = folder_paths.get_temp_directory()
            os.makedirs(temp_dir, exist_ok=True)
            out_mp4 = os.path.join(temp_dir, f"jvx_vid_{os.path.basename(src_path)}.mp4")
            _, ch, cw, _ = frames_tensor.shape
            ew = cw - (cw % 2) if cw > 2 else cw
            eh = ch - (ch % 2) if ch > 2 else ch
            writer = cv2.VideoWriter(out_mp4, cv2.VideoWriter_fourcc(*"mp4v"), target_fps, (ew, eh))
            if writer.isOpened():
                try:
                    u8 = (torch.clamp(frames_tensor[:, :eh, :ew, :], 0.0, 1.0) * 255.0).to(torch.uint8).cpu().numpy()
                    for i in range(u8.shape[0]):
                        writer.write(cv2.cvtColor(u8[i], cv2.COLOR_RGB2BGR))
                finally:
                    writer.release()
                if os.path.isfile(out_mp4) and os.path.getsize(out_mp4) > 0:
                    return out_mp4
            return src_path

        native_video = _build_native_video(
            frames_tensor,
            audio_segment,
            target_fps,
            src_path,
            fallback_exporter=_lazy_export_mp4 if needs_reencode else None,
        )
        return (frames_tensor, audio_segment, native_video, float(final_duration), final_count, float(target_fps))


MAX_PIPE_SLOTS = 32


class _PipeInOptionalDict(dict):
    def __contains__(self, key):
        if super().__contains__(key):
            return True
        k = str(key or "")
        return k not in ("", "pipe_id", "pipe_schema")

    def __getitem__(self, key):
        if super().__contains__(key):
            return super().__getitem__(key)
        k = str(key or "")
        if k not in ("", "pipe_id", "pipe_schema"):
            return (ANY,)
        raise KeyError(key)

    def get(self, key, default=None):
        if key in self:
            return self[key]
        return default


class PipeInNode:
    CATEGORY = "jvX / Pipe"
    FUNCTION = "pack_pipe"
    RETURN_TYPES = ("JVX_PIPE",)
    RETURN_NAMES = ("pipe",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": _PipeInOptionalDict(),
            "hidden": {
                "pipe_id": ("STRING", {"default": ""}),
                "pipe_schema": ("STRING", {"default": "[]"}),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def pack_pipe(self, pipe_id: str = "", pipe_schema: str = "[]", **kwargs):
        try:
            schema_list = json.loads(pipe_schema) if pipe_schema else []
        except Exception:
            schema_list = []

        if not isinstance(schema_list, list):
            schema_list = []

        items = []
        seen_keys = set()

        for entry in schema_list:
            if not isinstance(entry, dict):
                continue
            key = str(entry.get("name") or "").strip()
            if not key or key in seen_keys:
                continue
            if key in kwargs:
                seen_keys.add(key)
                val = kwargs[key]
                stype = _normalize_type_name(entry.get("type"))
                items.append({
                    "name": key,
                    "type": stype,
                    "value": val,
                })

        for key, val in kwargs.items():
            if key in seen_keys or key in ("pipe_id", "pipe_schema"):
                continue
            seen_keys.add(key)
            items.append({
                "name": key,
                "type": "*",
                "value": val,
            })

        if pipe_id:
            _PIPE_SCHEMAS[str(pipe_id)] = {
                "pipe_id": str(pipe_id),
                "slots": [{"name": it["name"], "type": it["type"]} for it in items],
            }

        pipe_payload = {
            "__jvx_pipe__": True,
            "pipe_id": str(pipe_id or ""),
            "items": items,
        }
        return (pipe_payload,)


class PipeOutNode:
    CATEGORY = "jvX / Pipe"
    FUNCTION = "unpack_pipe"
    RETURN_TYPES = tuple([ANY] * MAX_PIPE_SLOTS)
    RETURN_NAMES = tuple(["pipe_data"] + [f"out_{i}" for i in range(1, MAX_PIPE_SLOTS)])
    OUTPUT_NODE = False

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "pipe": ("JVX_PIPE",),
            },
            "hidden": {
                "pipe_id": ("STRING", {"default": ""}),
                "output_schema": ("STRING", {"default": "[]"}),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def unpack_pipe(self, pipe, pipe_id: str = "", output_schema: str = "[]", **kwargs):
        try:
            schema_list = json.loads(output_schema) if output_schema else []
        except Exception:
            schema_list = []

        if not isinstance(schema_list, list):
            schema_list = []

        value_map = {}
        if isinstance(pipe, dict) and isinstance(pipe.get("items"), list):
            for it in pipe["items"]:
                if isinstance(it, dict) and "name" in it:
                    value_map[str(it["name"])] = it.get("value")

        if not schema_list and isinstance(pipe, dict) and isinstance(pipe.get("items"), list):
            schema_list = [{"name": str(it["name"])} for it in pipe["items"] if isinstance(it, dict) and "name" in it]

        results = []
        if not schema_list:
            results.append(pipe)
        else:
            for entry in schema_list:
                if not isinstance(entry, dict):
                    continue
                name = str(entry.get("name") or "").strip()
                if not name:
                    continue
                results.append(value_map.get(name, None))
            if not results:
                results.append(pipe)

        while len(results) < MAX_PIPE_SLOTS:
            results.append(None)

        return tuple(results[:MAX_PIPE_SLOTS])


class BooleanGateNode:
    CATEGORY = "jvX / Logic"
    FUNCTION = "gate_value"
    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("output",)
    OUTPUT_NODE = False

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "boolean": ("BOOLEAN", {"default": True}),
            },
            "optional": {
                "input": (ANY,),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def gate_value(self, boolean: bool = True, **kwargs):
        inp = kwargs.get("input", None)
        if bool(boolean):
            return (inp,)
        if HAS_EXECUTION_BLOCKER and ExecutionBlocker is not None:
            return (ExecutionBlocker(None),)
        return (None,)




def _resolve_audio_source_path(raw_path: str) -> str:
    candidate = (raw_path or "").strip()
    if not candidate:
        return ""
    if os.path.isfile(candidate):
        return candidate
    try:
        annotated = folder_paths.get_annotated_filepath(candidate)
        if annotated and os.path.isfile(annotated):
            return annotated
    except Exception:
        pass
    in_dir = folder_paths.get_input_directory()
    for sub in ("", "audio"):
        base = os.path.join(in_dir, sub) if sub else in_dir
        joined = os.path.join(base, candidate.lstrip("/\\"))
        if os.path.isfile(joined):
            return joined
    return ""


def _load_audio_waveform(audio_path: str) -> tuple[torch.Tensor, int]:
    empty = (torch.zeros((1, 1, 44100), dtype=torch.float32), 44100)
    if not audio_path or not os.path.isfile(audio_path):
        return empty

    if HAS_AV and av is not None:
        container = None
        try:
            container = av.open(audio_path)
            if len(container.streams.audio) > 0:
                stream = container.streams.audio[0]
                stream.thread_type = "AUTO"
                sr = int(getattr(stream, "rate", 44100) or 44100)
                resampler = av.AudioResampler(format="fltp")
                chunks = []
                for frame in container.decode(stream):
                    for r_frame in resampler.resample(frame):
                        chunks.append(r_frame.to_ndarray())
                if chunks:
                    wf = torch.from_numpy(np.concatenate(chunks, axis=1)).to(torch.float32)
                    if wf.ndim == 1:
                        wf = wf.unsqueeze(0)
                    return (wf.unsqueeze(0).contiguous(), sr)
        except Exception:
            pass
        finally:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass

    try:
        import torchaudio
        wf, sr = torchaudio.load(audio_path)
        wf = wf.to(torch.float32)
        if wf.ndim == 1:
            wf = wf.unsqueeze(0)
        return (wf.unsqueeze(0).contiguous(), int(sr))
    except Exception:
        pass

    try:
        import scipy.io.wavfile as wavfile
        sr, data = wavfile.read(audio_path)
        arr = np.asarray(data)
        if np.issubdtype(arr.dtype, np.integer):
            max_val = float(np.iinfo(arr.dtype).max)
            arr = arr.astype(np.float32) / max(1.0, max_val)
        else:
            arr = arr.astype(np.float32)
        if arr.ndim == 1:
            arr = arr[np.newaxis, :]
        else:
            arr = arr.T
        wf = torch.from_numpy(arr).unsqueeze(0).contiguous()
        return (wf, int(sr))
    except Exception:
        pass

    return empty


def _list_input_audio_files() -> list[str]:
    input_dir = folder_paths.get_input_directory()
    files = []
    if os.path.isdir(input_dir):
        for root_d, _, fnames in os.walk(input_dir):
            for fn in sorted(fnames):
                if fn.lower().endswith((".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac", ".opus")):
                    rel = os.path.relpath(os.path.join(root_d, fn), input_dir).replace("\\", "/")
                    files.append(rel)
    return files


_MEDIA_PEAKS_CACHE: dict[tuple[str, float, int], dict] = {}
_MEDIA_PEAKS_CACHE_ORDER: list[tuple[str, float, int]] = []


def _compute_media_audio_peaks(raw_path: str, bins: int = 240) -> dict:
    """Extract lightweight downsampled audio peak envelope [0..1] for video or audio files."""
    n_bins = max(32, min(1024, int(bins or 240)))
    src_path = _resolve_audio_source_path(raw_path) or _resolve_video_source_path(raw_path)
    if not src_path or not os.path.isfile(src_path):
        return {"has_audio": False, "duration": 0.0, "peaks": []}

    try:
        mtime = float(os.path.getmtime(src_path))
    except OSError:
        mtime = 0.0

    cache_key = (src_path, mtime, n_bins)
    cached = _MEDIA_PEAKS_CACHE.get(cache_key)
    if cached is not None:
        return cached

    result = {"has_audio": False, "duration": 0.0, "peaks": []}

    # Fast path: PyAV streaming mono 8kHz downsample (fast & tiny RAM even on large MP4s)
    if HAS_AV and av is not None:
        container = None
        try:
            container = av.open(src_path)
            if len(container.streams.audio) > 0:
                stream = container.streams.audio[0]
                stream.thread_type = "AUTO"
                target_sr = 8000
                resampler = av.AudioResampler(format="fltp", layout="mono", rate=target_sr)
                chunks = []
                for frame in container.decode(stream):
                    for r_frame in resampler.resample(frame):
                        arr = r_frame.to_ndarray()
                        if arr.ndim == 2:
                            arr = arr[0]
                        if arr.size > 0:
                            chunks.append(np.abs(arr.astype(np.float32, copy=False)))
                if chunks:
                    mono_abs = np.concatenate(chunks)
                    total_samples = int(mono_abs.size)
                    dur = float(total_samples) / float(target_sr)
                    if total_samples > 0:
                        edges = np.linspace(0, total_samples, n_bins + 1, dtype=np.int64)
                        peaks = []
                        for i in range(n_bins):
                            s0 = int(edges[i])
                            s1 = max(s0 + 1, int(edges[i + 1]))
                            seg = mono_abs[s0:min(total_samples, s1)]
                            val = float(np.max(seg)) if seg.size > 0 else 0.0
                            if not math.isfinite(val):
                                val = 0.0
                            peaks.append(round(min(1.0, max(0.0, val)), 3))
                        result = {
                            "has_audio": True,
                            "duration": round(dur, 4),
                            "peaks": peaks,
                        }
        except Exception:
            pass
        finally:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass

    # Fallback path: _load_audio_waveform for audio files if PyAV failed or unavailable
    if not result["has_audio"]:
        try:
            wf, sr = _load_audio_waveform(src_path)
            if isinstance(wf, torch.Tensor) and wf.numel() > 1 and wf.shape[-1] > 1:
                t = wf.detach().to(torch.float32).cpu()
                if t.ndim == 3:
                    t = t[0]
                mono_abs = torch.max(torch.abs(t), dim=0).values.numpy() if t.ndim == 2 else np.abs(t.numpy())
                total_samples = int(mono_abs.size)
                dur = float(total_samples) / float(max(1, int(sr or 44100)))
                if total_samples > 0 and float(np.max(mono_abs)) > 0.0:
                    edges = np.linspace(0, total_samples, n_bins + 1, dtype=np.int64)
                    peaks = []
                    for i in range(n_bins):
                        s0 = int(edges[i])
                        s1 = max(s0 + 1, int(edges[i + 1]))
                        seg = mono_abs[s0:min(total_samples, s1)]
                        val = float(np.max(seg)) if seg.size > 0 else 0.0
                        if not math.isfinite(val):
                            val = 0.0
                        peaks.append(round(min(1.0, max(0.0, val)), 3))
                    result = {
                        "has_audio": True,
                        "duration": round(dur, 4),
                        "peaks": peaks,
                    }
        except Exception:
            pass

    _MEDIA_PEAKS_CACHE[cache_key] = result
    _MEDIA_PEAKS_CACHE_ORDER.append(cache_key)
    while len(_MEDIA_PEAKS_CACHE_ORDER) > 64:
        old_k = _MEDIA_PEAKS_CACHE_ORDER.pop(0)
        _MEDIA_PEAKS_CACHE.pop(old_k, None)
    return result


def _register_audio_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_audio_routes_registered", False):
        return

    @routes.get("/jvx_audio_list")
    async def jvx_audio_list(request):
        return web.json_response({"files": _list_input_audio_files()})

    @routes.get("/jvx_media_peaks")
    async def jvx_media_peaks(request):
        target = request.query.get("path", "").strip()
        try:
            bins = int(request.query.get("bins", "240"))
        except ValueError:
            bins = 240
        if not target:
            return web.json_response({"has_audio": False, "duration": 0.0, "peaks": []})
        loop = asyncio.get_running_loop()
        data = await loop.run_in_executor(None, _compute_media_audio_peaks, target, bins)
        return web.json_response(data)

    _ALLOWED_AUDIO_EXTS = (".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac", ".opus")

    @routes.get("/jvx_audio_view")
    async def jvx_audio_view(request):
        target = request.query.get("path", "").strip()
        if target and os.path.isfile(target) and target.lower().endswith(_ALLOWED_AUDIO_EXTS):
            return web.FileResponse(target)
        return web.Response(status=404, text="Audio not found")

    @routes.post("/jvx_audio_chunk")
    async def jvx_audio_chunk(request):
        form = await request.post()
        chunk = form.get("chunk")
        filename = os.path.basename(str(form.get("filename") or "upload.wav"))
        part_idx = int(form.get("part_index") or 0)
        part_total = int(form.get("part_total") or 1)

        if chunk is None or not hasattr(chunk, "file"):
            return web.Response(status=400, text="Missing chunk data")

        input_dir = folder_paths.get_input_directory()
        os.makedirs(input_dir, exist_ok=True)
        dest = os.path.join(input_dir, filename)

        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, _write_chunk_file, chunk, dest, part_idx > 0)

        if part_idx >= part_total - 1:
            return web.json_response({"name": filename, "path": dest})
        return web.json_response({"status": "chunk_saved", "part": part_idx})

    routes.__jvx_audio_routes_registered = True


_register_audio_routes()


def _build_extension_segment(
    ext_sec: float,
    target_sr: int,
    target_channels: int,
    device: torch.device,
    custom_audio_path: str = "",
):
    sec = max(0.0, float(ext_sec or 0.0))
    n_samples = int(round(sec * target_sr))
    if n_samples <= 0:
        return None

    src_p = _resolve_audio_source_path(custom_audio_path)
    if not src_p:
        return torch.zeros((1, target_channels, n_samples), dtype=torch.float32, device=device)

    wf, sr = _load_audio_waveform(src_p)
    wf = wf.to(dtype=torch.float32, device=device)
    if wf.ndim == 2:
        wf = wf.unsqueeze(0)
    if wf.shape[0] <= 0 or wf.shape[-1] <= 0:
        return torch.zeros((1, target_channels, n_samples), dtype=torch.float32, device=device)

    ch = wf.shape[1]
    if ch < target_channels:
        repeat_times = math.ceil(target_channels / max(1, ch))
        wf = wf.repeat(1, repeat_times, 1)[:, :target_channels, :]
    elif ch > target_channels:
        wf = wf[:, :target_channels, :]

    src_sr = max(1, int(sr or target_sr))
    if src_sr != target_sr and wf.shape[-1] > 1:
        orig_len = wf.shape[-1]
        new_len = max(1, int(round(orig_len * (float(target_sr) / float(src_sr)))))
        wf = torch.nn.functional.interpolate(wf, size=new_len, mode="linear", align_corners=False)

    cur_samples = wf.shape[-1]
    if cur_samples < n_samples:
        loops = math.ceil(n_samples / max(1, cur_samples))
        wf = wf.repeat(1, 1, loops)[:, :, :n_samples]
    elif cur_samples > n_samples:
        wf = wf[:, :, :n_samples]

    return wf.contiguous()


_AUDIO_FADE_CURVES = ("smooth", "linear", "exp")


def _resolve_effective_fade_samples(
    total_samples: int,
    sample_rate: int,
    fade_in_sec: float,
    fade_out_sec: float,
) -> tuple[int, int]:
    total = max(0, int(total_samples))
    sr = max(1, int(sample_rate))
    if total <= 1:
        return 0, 0
    try:
        fi = float(fade_in_sec or 0.0)
    except (TypeError, ValueError):
        fi = 0.0
    try:
        fo = float(fade_out_sec or 0.0)
    except (TypeError, ValueError):
        fo = 0.0
    if not math.isfinite(fi) or fi < 0.0:
        fi = 0.0
    if not math.isfinite(fo) or fo < 0.0:
        fo = 0.0
    fi = min(fi, 3600.0)
    fo = min(fo, 3600.0)
    dur = total / float(sr)
    fi = min(fi, dur)
    fo = min(fo, dur)
    if (fi + fo) > dur and (fi + fo) > 0.0:
        scale = dur / (fi + fo)
        fi *= scale
        fo = max(0.0, dur - fi)
    in_n = int(round(fi * sr))
    out_n = int(round(fo * sr))
    if in_n + out_n > total:
        out_n = max(0, total - in_n)
    return max(0, min(total, in_n)), max(0, min(total, out_n))


def _build_audio_fade_envelope(num_samples: int, curve: str, fade_in: bool, dtype, device) -> torch.Tensor:
    n = int(num_samples)
    if n <= 0:
        return torch.ones((0,), dtype=dtype, device=device)
    if n == 1:
        return torch.zeros((1,), dtype=dtype, device=device)
    if fade_in:
        t = torch.linspace(0.0, 1.0, n, dtype=dtype, device=device)
    else:
        t = torch.linspace(1.0, 0.0, n, dtype=dtype, device=device)
    mode = str(curve or "smooth").strip().lower()
    if mode == "linear":
        return t
    if mode == "exp":
        return t * t
    return 0.5 * (1.0 - torch.cos(t * math.pi))


def _apply_audio_fade(
    waveform_bcs: torch.Tensor,
    sample_rate: int,
    fade_in_sec: float = 0.0,
    fade_out_sec: float = 0.0,
    curve: str = "smooth",
) -> torch.Tensor:
    """Apply fade-in / fade-out envelope to [B, C, S] audio tensor using only fade-length 1D buffers."""
    if not isinstance(waveform_bcs, torch.Tensor) or waveform_bcs.ndim < 1:
        return waveform_bcs
    total_samples = int(waveform_bcs.shape[-1])
    in_n, out_n = _resolve_effective_fade_samples(total_samples, sample_rate, fade_in_sec, fade_out_sec)
    if in_n <= 0 and out_n <= 0:
        return waveform_bcs
    out = waveform_bcs.clone()
    mode = str(curve or "smooth").strip().lower()
    if mode not in _AUDIO_FADE_CURVES:
        mode = "smooth"
    if in_n > 0:
        env_in = _build_audio_fade_envelope(in_n, mode, True, out.dtype, out.device)
        out[..., :in_n] *= env_in
    if out_n > 0:
        env_out = _build_audio_fade_envelope(out_n, mode, False, out.dtype, out.device)
        out[..., total_samples - out_n :] *= env_out
    return out.contiguous()


EXTENSION_MODES = ["none", "before", "after", "both"]


class AudioLoaderNode:
    CATEGORY = "jvX / Loaders"
    FUNCTION = "load_audio"
    RETURN_TYPES = ("AUDIO", "FLOAT")
    RETURN_NAMES = ("audio", "duration")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "duration": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 86400.0, "step": 0.01}),
                "start_time": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 86400.0, "step": 0.01}),
                "end_time": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 86400.0, "step": 0.01}),
                "extension_mode": (EXTENSION_MODES, {"default": "none"}),
                "before_sec": ("FLOAT", {"default": 2.0, "min": 0.0, "max": 3600.0, "step": 0.05}),
                "after_sec": ("FLOAT", {"default": 2.0, "min": 0.0, "max": 3600.0, "step": 0.05}),
                "audio_state": ("STRING", {"default": "{}", "multiline": False}),
            }
        }

    @classmethod
    def IS_CHANGED(
        cls,
        duration=0.0,
        start_time=0.0,
        end_time=0.0,
        extension_mode="none",
        before_sec=2.0,
        after_sec=2.0,
        audio_state="{}",
        **kwargs,
    ):
        return f"{duration}|{start_time}|{end_time}|{extension_mode}|{before_sec}|{after_sec}|{audio_state}"

    def load_audio(
        self,
        duration: float = 0.0,
        start_time: float = 0.0,
        end_time: float = 0.0,
        extension_mode: str = "none",
        before_sec: float = 2.0,
        after_sec: float = 2.0,
        audio_state: str = "{}",
        **kwargs,
    ):
        try:
            state = json.loads(audio_state) if audio_state else {}
        except Exception:
            state = {}

        fallback_audio = str(kwargs.get("audio") or "")
        if not state.get("audioPath") and not state.get("audioName") and not fallback_audio:
            avail = _list_input_audio_files()
            if avail:
                fallback_audio = avail[0]

        src_path = _resolve_audio_source_path(
            state.get("audioPath") or state.get("audioName") or fallback_audio
        )

        ext_mode = (extension_mode or "none").strip().lower()
        has_before = ext_mode in ("before", "both")
        has_after = ext_mode in ("after", "both")

        pre_sec = max(0.0, float(before_sec if before_sec is not None else state.get("beforeExtSec", 2.0))) if has_before else 0.0
        post_sec = max(0.0, float(after_sec if after_sec is not None else state.get("afterExtSec", 2.0))) if has_after else 0.0

        before_path = str(state.get("beforeAudioPath") or "")
        after_path = str(state.get("afterAudioPath") or "")

        try:
            fade_in_sec = max(0.0, min(3600.0, float(state.get("fadeInSec", 0.0) or 0.0)))
        except (TypeError, ValueError):
            fade_in_sec = 0.0
        try:
            fade_out_sec = max(0.0, min(3600.0, float(state.get("fadeOutSec", 0.0) or 0.0)))
        except (TypeError, ValueError):
            fade_out_sec = 0.0
        if not math.isfinite(fade_in_sec):
            fade_in_sec = 0.0
        if not math.isfinite(fade_out_sec):
            fade_out_sec = 0.0
        fade_curve = str(state.get("fadeCurve") or "smooth").strip().lower()
        if fade_curve not in _AUDIO_FADE_CURVES:
            fade_curve = "smooth"

        if not src_path:
            sr = 44100
            pre_seg = _build_extension_segment(pre_sec, sr, 1, torch.device("cpu"), before_path)
            post_seg = _build_extension_segment(post_sec, sr, 1, torch.device("cpu"), after_path)
            segs = [s for s in (pre_seg, post_seg) if s is not None and s.shape[-1] > 0]
            if not segs:
                empty_audio = {
                    "waveform": torch.zeros((1, 1, sr), dtype=torch.float32),
                    "sample_rate": sr,
                }
                return (empty_audio, 0.0)
            merged_empty = torch.cat(segs, dim=-1).contiguous()
            merged_empty = _apply_audio_fade(merged_empty, sr, fade_in_sec, fade_out_sec, fade_curve)
            return ({"waveform": merged_empty, "sample_rate": sr}, round(merged_empty.shape[-1] / float(sr), 4))

        waveform, sample_rate = _load_audio_waveform(src_path)
        sr = max(1, int(sample_rate or 44100))
        channels = int(waveform.shape[1]) if waveform.ndim >= 3 and waveform.shape[1] > 0 else 1
        total_samples = int(waveform.shape[-1]) if waveform.ndim >= 3 else 0

        if total_samples <= 0:
            empty_audio = {
                "waveform": torch.zeros((1, channels, sr), dtype=torch.float32),
                "sample_rate": sr,
            }
            return (empty_audio, 0.0)

        full_duration = total_samples / float(sr)
        trim_s = max(0.0, min(0.995, float(state.get("trimStart", 0.0))))
        trim_e = max(trim_s + 0.005, min(1.0, float(state.get("trimEnd", 1.0))))

        state_start_sec = round(trim_s * full_duration, 2)
        state_end_sec = round(trim_e * full_duration, 2)
        state_total_dur = round(pre_sec + max(0.0, (trim_e - trim_s) * full_duration) + post_sec, 2)

        in_start = float(start_time or 0.0)
        in_end = float(end_time or 0.0)
        in_dur = float(duration or 0.0)

        start_changed = abs(in_start - state_start_sec) > 0.02
        end_changed = (in_end > 0.0) and (abs(in_end - state_end_sec) > 0.02)
        dur_changed = (in_dur > 0.0) and (abs(in_dur - state_total_dur) > 0.02)

        s_sec = trim_s * full_duration
        e_sec = trim_e * full_duration

        if start_changed and end_changed:
            s_sec = max(0.0, min(full_duration, in_start))
            e_sec = max(s_sec + 0.005, min(full_duration, in_end))
        elif start_changed:
            prev_span = max(0.005, e_sec - s_sec)
            s_sec = max(0.0, min(full_duration, in_start))
            e_sec = max(s_sec + 0.005, min(full_duration, s_sec + prev_span))
        elif end_changed:
            e_sec = max(0.005, min(full_duration, in_end))
            s_sec = max(0.0, min(e_sec - 0.005, s_sec))

        if dur_changed and not end_changed:
            rem_after_pre = max(0.005, in_dur - pre_sec)
            if s_sec + rem_after_pre <= full_duration and post_sec <= 0.0:
                e_sec = max(s_sec + 0.005, s_sec + rem_after_pre)
            elif has_after:
                main_span = max(0.005, e_sec - s_sec)
                if rem_after_pre >= main_span:
                    post_sec = max(0.0, rem_after_pre - main_span)
                else:
                    post_sec = 0.0
                    e_sec = max(s_sec + 0.005, min(full_duration, s_sec + rem_after_pre))
            else:
                e_sec = max(s_sec + 0.005, min(full_duration, s_sec + max(0.005, rem_after_pre - post_sec)))

        start_sample = max(0, min(total_samples - 1, int(round((s_sec / max(1e-6, full_duration)) * total_samples))))
        end_sample = max(start_sample + 1, min(total_samples, int(round((e_sec / max(1e-6, full_duration)) * total_samples))))

        trimmed_wf = waveform[:, :, start_sample:end_sample].to(torch.float32).contiguous()

        parts = []
        pre_seg = _build_extension_segment(pre_sec, sr, channels, trimmed_wf.device, before_path)
        if pre_seg is not None and pre_seg.shape[-1] > 0:
            parts.append(pre_seg)

        parts.append(trimmed_wf)

        post_seg = _build_extension_segment(post_sec, sr, channels, trimmed_wf.device, after_path)
        if post_seg is not None and post_seg.shape[-1] > 0:
            parts.append(post_seg)

        final_wf = torch.cat(parts, dim=-1).contiguous() if len(parts) > 1 else trimmed_wf
        final_wf = _apply_audio_fade(final_wf, sr, fade_in_sec, fade_out_sec, fade_curve)
        out_samples = int(final_wf.shape[-1])
        out_duration = round(out_samples / float(sr), 4)

        audio_out = {
            "waveform": final_wf,
            "sample_rate": sr,
        }
        return (audio_out, float(out_duration))




MAX_SWITCH_PAIRS = 32


class _SwitchOptionalDict(dict):
    def __contains__(self, key):
        if super().__contains__(key):
            return True
        k = str(key or "")
        return k != "select_b" and (k.endswith("_a") or k.endswith("_b"))

    def __getitem__(self, key):
        if super().__contains__(key):
            return super().__getitem__(key)
        k = str(key or "")
        if k != "select_b" and (k.endswith("_a") or k.endswith("_b")):
            return (ANY, {"lazy": True})
        raise KeyError(key)

    def get(self, key, default=None):
        if key in self:
            return self[key]
        return default


def _coerce_switch_bool(val) -> bool:
    if isinstance(val, torch.Tensor):
        if val.numel() == 0:
            return False
        if val.numel() == 1:
            return bool(val.detach().cpu().item())
        return bool(val.detach().cpu().any().item())
    if isinstance(val, np.ndarray):
        if val.size == 0:
            return False
        if val.size == 1:
            return bool(val.item())
        return bool(val.any())
    if isinstance(val, str):
        return val.strip().lower() not in ("", "0", "false", "no", "off", "none")
    return bool(val)


class MultiSwitchNode:
    CATEGORY = "jvX / Logic"
    FUNCTION = "switch_multi"
    RETURN_TYPES = tuple([ANY] * MAX_SWITCH_PAIRS)
    RETURN_NAMES = tuple(["output"] + [f"output{i}" for i in range(2, MAX_SWITCH_PAIRS + 1)])
    OUTPUT_NODE = False

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "select_b": ("BOOLEAN", {"default": False}),
                "switch_schema": ("STRING", {"default": "[]", "multiline": False}),
            },
            "optional": _SwitchOptionalDict({
                "input_a": (ANY, {"lazy": True}),
                "input_b": (ANY, {"lazy": True}),
            }),
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def check_lazy_status(self, select_b: bool = False, switch_schema: str = "[]", **kwargs):
        use_b = _coerce_switch_bool(select_b)
        active_suffix = "_b" if use_b else "_a"
        needed = []

        try:
            schema = json.loads(switch_schema) if switch_schema else []
        except Exception:
            schema = []

        if isinstance(schema, list) and len(schema) > 0:
            for item in schema:
                if not isinstance(item, dict):
                    continue
                idx = int(item.get("index", 1))
                a_key = str(item.get("a_name") or "") or ("input_a" if idx == 1 else f"input{idx}_a")
                b_key = str(item.get("b_name") or "") or ("input_b" if idx == 1 else f"input{idx}_b")
                target_key = b_key if use_b else a_key
                if target_key in kwargs and kwargs[target_key] is None and target_key not in needed:
                    needed.append(target_key)

        for k, val in kwargs.items():
            if k != "select_b" and k.endswith(active_suffix) and val is None and k not in needed:
                needed.append(k)

        return needed

    def switch_multi(self, select_b: bool = False, switch_schema: str = "[]", **kwargs):
        try:
            schema = json.loads(switch_schema) if switch_schema else []
        except Exception:
            schema = []

        use_b = _coerce_switch_bool(select_b)
        results = []

        if isinstance(schema, list) and len(schema) > 0:
            for item in schema:
                if not isinstance(item, dict):
                    continue
                a_key = str(item.get("a_name") or "")
                b_key = str(item.get("b_name") or "")
                idx = int(item.get("index", 1))
                if not a_key:
                    a_key = "input_a" if idx == 1 else f"input{idx}_a"
                if not b_key:
                    b_key = "input_b" if idx == 1 else f"input{idx}_b"

                chosen = kwargs.get(b_key, None) if use_b else kwargs.get(a_key, None)
                results.append(chosen)
        else:
            seen_bases = []
            for k in kwargs.keys():
                if k.endswith("_a"):
                    base = k[:-2]
                    if base not in seen_bases:
                        seen_bases.append(base)
                elif k.endswith("_b"):
                    base = k[:-2]
                    if base not in seen_bases:
                        seen_bases.append(base)

            for base in seen_bases:
                a_key = f"{base}_a"
                b_key = f"{base}_b"
                chosen = kwargs.get(b_key, None) if use_b else kwargs.get(a_key, None)
                results.append(chosen)

        while len(results) < MAX_SWITCH_PAIRS:
            results.append(None)

        return tuple(results[:MAX_SWITCH_PAIRS])




_PREVIEW_VIDEO_CACHE: dict[str, dict] = {}
_PREVIEW_VIDEO_CACHE_ORDER: list[str] = []
_PREVIEW_VIDEO_MAX_CACHE = 6
_PREVIEW_VIDEO_MAX_RAW_CACHE = 2
_PREVIEW_VIDEO_MAX_DIM = 1280


def _extract_audio_numpy(audio_obj):
    if not isinstance(audio_obj, dict):
        return None, 44100
    wf = audio_obj.get("waveform")
    sr = int(audio_obj.get("sample_rate") or 44100)
    if not isinstance(wf, torch.Tensor) or wf.numel() <= 1:
        return None, sr
    t = wf.detach().to(torch.float32).cpu()
    if t.ndim == 3:
        t = t[0]
    elif t.ndim == 1:
        t = t.unsqueeze(0)
    if t.ndim != 2 or t.shape[0] <= 0 or t.shape[1] <= 0:
        return None, sr
    if t.shape[0] > 2:
        t = t[:2, :]
    return np.ascontiguousarray(np.clip(t.numpy(), -1.0, 1.0), dtype=np.float32), max(8000, sr)


def _build_wav_bytes(waveform_cs: np.ndarray, sample_rate: int) -> bytes:
    import io
    import wave

    arr = np.asarray(waveform_cs, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[np.newaxis, :]
    if arr.shape[0] > 2:
        arr = arr[:2, :]
    channels = int(arr.shape[0])
    interleaved = np.clip(arr.T, -1.0, 1.0)
    pcm16 = (interleaved * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def _encode_frame_jpeg(frame_rgb_u8: np.ndarray, quality: int = 82) -> bytes:
    import io

    h, w = frame_rgb_u8.shape[:2]
    max_side = max(h, w)
    if max_side > _PREVIEW_VIDEO_MAX_DIM:
        scale = _PREVIEW_VIDEO_MAX_DIM / float(max_side)
        nw = max(2, int(round(w * scale)))
        nh = max(2, int(round(h * scale)))
        if HAS_CV2 and cv2 is not None:
            frame_rgb_u8 = cv2.resize(frame_rgb_u8, (nw, nh), interpolation=cv2.INTER_AREA)
        else:
            frame_rgb_u8 = np.asarray(
                Image.fromarray(frame_rgb_u8, mode="RGB").resize((nw, nh), Image.Resampling.BILINEAR)
            )

    if HAS_CV2 and cv2 is not None:
        bgr = cv2.cvtColor(frame_rgb_u8, cv2.COLOR_RGB2BGR)
        ok, enc = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
        if ok:
            return enc.tobytes()

    buf = io.BytesIO()
    Image.fromarray(frame_rgb_u8, mode="RGB").save(buf, format="JPEG", quality=int(quality))
    return buf.getvalue()


def _cleanup_preview_mp4(entry: dict | None) -> None:
    if not isinstance(entry, dict):
        return
    for key in ("mp4_path", "thumb_path"):
        p = entry.get(key)
        if p and os.path.isfile(p):
            try:
                os.remove(p)
            except Exception:
                pass


def _store_preview_cache(cache_id: str, entry: dict) -> None:
    freed_mem = False
    if cache_id in _PREVIEW_VIDEO_CACHE:
        _cleanup_preview_mp4(_PREVIEW_VIDEO_CACHE.get(cache_id))
        freed_mem = True
        try:
            _PREVIEW_VIDEO_CACHE_ORDER.remove(cache_id)
        except ValueError:
            pass
    _PREVIEW_VIDEO_CACHE[cache_id] = entry
    _PREVIEW_VIDEO_CACHE_ORDER.append(cache_id)
    while len(_PREVIEW_VIDEO_CACHE_ORDER) > _PREVIEW_VIDEO_MAX_CACHE:
        oldest = _PREVIEW_VIDEO_CACHE_ORDER.pop(0)
        old_entry = _PREVIEW_VIDEO_CACHE.pop(oldest, None)
        _cleanup_preview_mp4(old_entry)
        freed_mem = True
    # Free uncompressed raw_frames on older entries beyond _PREVIEW_VIDEO_MAX_RAW_CACHE to bound RAM usage
    if len(_PREVIEW_VIDEO_CACHE_ORDER) > _PREVIEW_VIDEO_MAX_RAW_CACHE:
        for older_id in _PREVIEW_VIDEO_CACHE_ORDER[:-_PREVIEW_VIDEO_MAX_RAW_CACHE]:
            older_entry = _PREVIEW_VIDEO_CACHE.get(older_id)
            if isinstance(older_entry, dict) and older_entry.get("raw_frames") is not None:
                older_entry["raw_frames"] = None
                freed_mem = True
    if freed_mem:
        gc.collect()


def _encode_preview_mp4_pyav(frames_u8: np.ndarray, audio_np, audio_sr: int, fps: float, out_path: str, metadata: dict | None = None) -> bool:
    if not HAS_AV or av is None:
        return False
    from fractions import Fraction

    frame_count, h, w, _ = frames_u8.shape
    ew = w - (w % 2) if w > 2 else max(2, w)
    eh = h - (h % 2) if h > 2 else max(2, h)
    rate_frac = Fraction(float(fps)).limit_denominator(10000)

    for vcodec in ("libx264", "h264", "libopenh264"):
        container = None
        try:
            try:
                container = av.open(out_path, mode="w", format="mp4", options={"movflags": "faststart"})
            except TypeError:
                container = av.open(out_path, mode="w", format="mp4")
            if isinstance(metadata, dict) and metadata:
                try:
                    container.metadata["comment"] = json.dumps(metadata, ensure_ascii=False)
                except Exception:
                    pass
            v_stream = container.add_stream(vcodec, rate=rate_frac)
            v_stream.width = int(ew)
            v_stream.height = int(eh)
            v_stream.pix_fmt = "yuv420p"
            if vcodec == "libx264":
                v_stream.options = {"crf": "18", "preset": "veryfast", "threads": str(_get_ffmpeg_cpu_threads(4))}

            a_stream = None
            resampler = None
            target_sr = int(audio_sr)
            if audio_np is not None and audio_np.shape[1] > 0:
                ch = int(audio_np.shape[0])
                layout = "mono" if ch == 1 else "stereo"
                try:
                    a_stream = container.add_stream("aac", rate=target_sr)
                except Exception:
                    target_sr = 44100
                    a_stream = container.add_stream("aac", rate=target_sr)
                try:
                    a_stream.layout = layout
                except Exception:
                    pass
                resampler = av.AudioResampler(format="fltp", layout=layout, rate=target_sr)

            for i in range(frame_count):
                fr = frames_u8[i, :eh, :ew, :]
                vf = av.VideoFrame.from_ndarray(np.ascontiguousarray(fr), format="rgb24")
                for pkt in v_stream.encode(vf):
                    container.mux(pkt)
            for pkt in v_stream.encode(None):
                container.mux(pkt)

            if a_stream is not None and resampler is not None and audio_np is not None:
                ch = int(audio_np.shape[0])
                layout = "mono" if ch == 1 else "stereo"
                total_samples = int(audio_np.shape[1])
                chunk_size = max(1024, int(audio_sr // 4))
                pts_cursor = 0
                for start in range(0, total_samples, chunk_size):
                    seg = np.ascontiguousarray(audio_np[:, start : start + chunk_size], dtype=np.float32)
                    af = av.AudioFrame.from_ndarray(seg, format="fltp", layout=layout)
                    af.sample_rate = int(audio_sr)
                    af.pts = pts_cursor
                    pts_cursor += int(seg.shape[1])
                    for r_af in resampler.resample(af):
                        for pkt in a_stream.encode(r_af):
                            container.mux(pkt)
                for r_af in resampler.resample(None):
                    for pkt in a_stream.encode(r_af):
                        container.mux(pkt)
                for pkt in a_stream.encode(None):
                    container.mux(pkt)

            container.close()
            container = None
            if os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
                return True
        except Exception:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass
            try:
                if os.path.isfile(out_path):
                    os.remove(out_path)
            except Exception:
                pass
    return False


def _encode_preview_mp4_ffmpeg(frames_u8: np.ndarray, audio_np, audio_sr: int, fps: float, out_path: str, metadata: dict | None = None) -> bool:
    import shutil
    import subprocess

    ffmpeg_exe = shutil.which("ffmpeg")
    if not ffmpeg_exe:
        try:
            import imageio_ffmpeg
            ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            ffmpeg_exe = None
    if not ffmpeg_exe:
        return False

    import threading

    _, h, w, _ = frames_u8.shape
    ew = w - (w % 2) if w > 2 else max(2, w)
    eh = h - (h % 2) if h > 2 else max(2, h)
    cpu_threads = _get_ffmpeg_cpu_threads(4)
    tmp_wav = None
    tmp_meta = None
    proc = None
    try:
        cmd = [
            ffmpeg_exe,
            "-y",
            "-hide_banner",
            "-loglevel", "error",
            "-threads", str(cpu_threads),
            "-f", "rawvideo",
            "-vcodec", "rawvideo",
            "-s", f"{ew}x{eh}",
            "-pix_fmt", "rgb24",
            "-r", f"{float(fps):.6f}",
            "-i", "-",
        ]
        meta_input_idx = None
        next_idx = 1
        if audio_np is not None and audio_np.shape[1] > 0:
            tmp_wav = out_path + ".wav"
            with open(tmp_wav, "wb") as wf:
                wf.write(_build_wav_bytes(audio_np, audio_sr))
            cmd.extend(["-i", tmp_wav])
            next_idx += 1

        if isinstance(metadata, dict) and metadata:
            try:
                comment_json = json.dumps(metadata, ensure_ascii=False)
                esc = (
                    comment_json
                    .replace("\\", "\\\\")
                    .replace("=", "\\=")
                    .replace(";", "\\;")
                    .replace("#", "\\#")
                    .replace("\n", "\\\n")
                )
                tmp_meta = out_path + ".ffmeta"
                with open(tmp_meta, "w", encoding="utf-8") as mf:
                    mf.write(";FFMETADATA1\n")
                    mf.write(f"comment={esc}\n")
                cmd.extend(["-f", "ffmetadata", "-i", tmp_meta])
                meta_input_idx = next_idx
                next_idx += 1
            except Exception:
                tmp_meta = None
                meta_input_idx = None

        cmd.extend([
            "-c:v", "libx264",
            "-threads", str(cpu_threads),
            "-pix_fmt", "yuv420p",
            "-preset", "veryfast",
            "-crf", "18",
            "-movflags", "+faststart",
        ])
        if tmp_wav is not None:
            cmd.extend(["-c:a", "aac", "-b:a", "192k"])
        if meta_input_idx is not None:
            cmd.extend(["-map_metadata", str(meta_input_idx)])
        cmd.append(out_path)

        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        def _drain(pipe):
            try:
                pipe.read()
            except Exception:
                pass

        t_err = threading.Thread(target=_drain, args=(proc.stderr,), daemon=True)
        t_err.start()

        assert proc.stdin is not None
        for i in range(frames_u8.shape[0]):
            proc.stdin.write(np.ascontiguousarray(frames_u8[i, :eh, :ew, :]).tobytes())
        proc.stdin.close()
        proc.wait(timeout=180)
        t_err.join(timeout=5)
        return proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0
    except Exception:
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass
        return False
    finally:
        if tmp_wav and os.path.isfile(tmp_wav):
            try:
                os.remove(tmp_wav)
            except Exception:
                pass
        if tmp_meta and os.path.isfile(tmp_meta):
            try:
                os.remove(tmp_meta)
            except Exception:
                pass


def _encode_preview_mp4_cv2(frames_u8: np.ndarray, fps: float, out_path: str) -> bool:
    if not HAS_CV2 or cv2 is None:
        return False
    _, h, w, _ = frames_u8.shape
    ew = w - (w % 2) if w > 2 else max(2, w)
    eh = h - (h % 2) if h > 2 else max(2, h)
    for fourcc_str in ("avc1", "H264", "mp4v"):
        writer = None
        try:
            writer = cv2.VideoWriter(out_path, cv2.VideoWriter_fourcc(*fourcc_str), float(fps), (int(ew), int(eh)))
            if not writer.isOpened():
                writer.release()
                continue
            for i in range(frames_u8.shape[0]):
                writer.write(cv2.cvtColor(frames_u8[i, :eh, :ew, :], cv2.COLOR_RGB2BGR))
            writer.release()
            writer = None
            if os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
                return True
        except Exception:
            if writer is not None:
                try:
                    writer.release()
                except Exception:
                    pass
    return False


def _ensure_preview_mp4(cache_id: str, entry: dict) -> str | None:
    existing = entry.get("mp4_path")
    if existing and os.path.isfile(existing) and os.path.getsize(existing) > 0:
        return existing

    frames_u8 = entry.get("raw_frames")
    if frames_u8 is None or not isinstance(frames_u8, np.ndarray) or frames_u8.ndim != 4 or frames_u8.shape[0] <= 0:
        return None

    fps = float(entry.get("fps") or 24.0)
    audio_np = entry.get("audio_np")
    audio_sr = int(entry.get("audio_sr") or 44100)
    metadata = entry.get("metadata")

    temp_dir = folder_paths.get_temp_directory()
    os.makedirs(temp_dir, exist_ok=True)
    out_path = os.path.join(temp_dir, f"jvx_preview_{cache_id}.mp4")

    ok = _encode_preview_mp4_pyav(frames_u8, audio_np, audio_sr, fps, out_path, metadata=metadata)
    if not ok:
        ok = _encode_preview_mp4_ffmpeg(frames_u8, audio_np, audio_sr, fps, out_path, metadata=metadata)
    if not ok:
        ok = _encode_preview_mp4_cv2(frames_u8, fps, out_path)

    if ok and os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
        entry["mp4_path"] = out_path
        return out_path
    return None


def _register_preview_video_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_preview_video_routes_registered", False):
        return

    @routes.get("/jvx_preview_frame")
    async def jvx_preview_frame(request):
        cid = request.query.get("id", "").strip()
        idx_str = request.query.get("idx", "0").strip()
        entry = _PREVIEW_VIDEO_CACHE.get(cid)
        if not entry:
            return web.Response(status=404, text="Preview cache expired")
        try:
            idx = int(idx_str)
        except ValueError:
            return web.Response(status=400, text="Invalid frame index")
        frames = entry.get("frames") or []
        if idx < 0 or idx >= len(frames):
            return web.Response(status=404, text="Frame out of range")
        return web.Response(
            body=frames[idx],
            content_type="image/jpeg",
            headers={"Cache-Control": "public, max-age=3600"},
        )

    @routes.get("/jvx_preview_audio")
    async def jvx_preview_audio(request):
        cid = request.query.get("id", "").strip()
        entry = _PREVIEW_VIDEO_CACHE.get(cid)
        wav_bytes = entry.get("wav") if entry else None
        if not wav_bytes:
            return web.Response(status=404, text="Audio not found")

        total_len = len(wav_bytes)
        range_header = request.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            try:
                spec = range_header[6:].split(",")[0].strip()
                start_s, end_s = spec.split("-", 1)
                start = int(start_s) if start_s else 0
                end = int(end_s) if end_s else total_len - 1
                start = max(0, min(start, total_len - 1))
                end = max(start, min(end, total_len - 1))
                chunk = wav_bytes[start : end + 1]
                return web.Response(
                    status=206,
                    body=chunk,
                    content_type="audio/wav",
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes {start}-{end}/{total_len}",
                        "Content-Length": str(len(chunk)),
                        "Cache-Control": "public, max-age=3600",
                    },
                )
            except Exception:
                pass

        return web.Response(
            body=wav_bytes,
            content_type="audio/wav",
            headers={
                "Accept-Ranges": "bytes",
                "Content-Length": str(total_len),
                "Cache-Control": "public, max-age=3600",
            },
        )

    @routes.get("/jvx_preview_latest")
    async def jvx_preview_latest(request):
        req_nid = request.query.get("node_id", "").strip()
        force_any = request.query.get("any", "").strip().lower() in ("1", "true", "yes")

        chosen_cid = None
        chosen_entry = None

        if req_nid and not force_any:
            for cid in reversed(_PREVIEW_VIDEO_CACHE_ORDER):
                entry = _PREVIEW_VIDEO_CACHE.get(cid)
                if not isinstance(entry, dict):
                    continue
                entry_nid = str(entry.get("node_id") or "").strip()
                if entry_nid and (entry_nid == req_nid or entry_nid.endswith(f":{req_nid}") or req_nid.endswith(f":{entry_nid}")):
                    chosen_cid = cid
                    chosen_entry = entry
                    break

        if chosen_entry is None:
            for cid in reversed(_PREVIEW_VIDEO_CACHE_ORDER):
                entry = _PREVIEW_VIDEO_CACHE.get(cid)
                if isinstance(entry, dict):
                    chosen_cid = cid
                    chosen_entry = entry
                    break

        if not chosen_cid or not chosen_entry:
            return web.json_response({"ok": False, "item": None, "error": "No preview cache available"})

        frames_list = chosen_entry.get("frames") or []
        frame_count = int(chosen_entry.get("frame_count") or len(frames_list))
        wav_bytes = chosen_entry.get("wav")
        item = {
            "cache_id": chosen_cid,
            "fps": float(chosen_entry.get("fps") or 24.0),
            "frame_count": frame_count,
            "width": int(chosen_entry.get("width") or 0),
            "height": int(chosen_entry.get("height") or 0),
            "has_audio": bool(chosen_entry.get("has_audio") if "has_audio" in chosen_entry else (wav_bytes is not None)),
            "audio_duration": float(chosen_entry.get("audio_duration") or 0.0),
        }
        return web.json_response({"ok": True, "item": item}, headers={"Cache-Control": "no-store"})

    @routes.get("/jvx_preview_download")
    async def jvx_preview_download(request):
        import asyncio

        cid = request.query.get("id", "").strip()
        entry = _PREVIEW_VIDEO_CACHE.get(cid)
        if not entry:
            return web.Response(status=404, text="Preview cache expired")

        mp4_path = await asyncio.to_thread(_ensure_preview_mp4, cid, entry)
        if not mp4_path or not os.path.isfile(mp4_path):
            return web.Response(status=500, text="Failed to encode MP4")

        with open(mp4_path, "rb") as f:
            data = f.read()

        filename = f"jvx_preview_{cid}.mp4"
        return web.Response(
            body=data,
            content_type="video/mp4",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "Content-Length": str(len(data)),
                "Cache-Control": "no-store",
            },
        )

    routes.__jvx_preview_video_routes_registered = True


_register_preview_video_routes()


class PreviewVideoNode:
    CATEGORY = "jvX / Preview"
    FUNCTION = "preview_video"
    RETURN_TYPES = ()
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
                "fps": ("FLOAT", {"default": 24.0, "min": 1.0, "max": 120.0, "step": 0.5}),
            },
            "optional": {
                "audio": ("AUDIO",),
            },
            "hidden": {
                "prompt": "PROMPT",
                "extra_pnginfo": "EXTRA_PNGINFO",
                "unique_id": "UNIQUE_ID",
            },
        }

    def preview_video(self, images: torch.Tensor, fps: float = 24.0, audio=None, prompt=None, extra_pnginfo=None, unique_id=None):
        import uuid

        safe_fps = max(1.0, min(120.0, float(fps or 24.0)))
        if not isinstance(images, torch.Tensor) or images.numel() == 0:
            return {"ui": {"jvx_preview_video": []}}

        frames = images.detach()
        if frames.ndim == 3:
            frames = frames.unsqueeze(0)
        if frames.ndim != 4 or frames.shape[0] <= 0:
            return {"ui": {"jvx_preview_video": []}}

        frame_count, orig_h, orig_w, _ = frames.shape
        frame_count = int(frame_count)
        orig_h = int(orig_h)
        orig_w = int(orig_w)

        # Pre-allocate uint8 buffer and convert in memory-bounded chunks (avoids 3x float32 spike)
        frames_u8 = np.empty((frame_count, orig_h, orig_w, 3), dtype=np.uint8)
        jpeg_frames = []
        chunk_size = max(4, min(_STREAM_UINT8_CHUNK_FRAMES, (128 * 1024 * 1024) // max(1, orig_h * orig_w * 3 * 4)))
        for chunk_idx, start_i in enumerate(range(0, frame_count, chunk_size)):
            end_i = min(frame_count, start_i + chunk_size)
            chunk_np = _tensor_chunk_to_rgb_u8(frames[start_i:end_i], orig_h, orig_w)
            frames_u8[start_i:end_i] = chunk_np
            for j in range(chunk_np.shape[0]):
                jpeg_frames.append(_encode_frame_jpeg(chunk_np[j], quality=82))
            del chunk_np
            if (chunk_idx & 15) == 15:
                gc.collect()

        audio_np, audio_sr = _extract_audio_numpy(audio)
        wav_bytes = None
        audio_duration = 0.0
        if audio_np is not None and audio_np.shape[1] > 0:
            wav_bytes = _build_wav_bytes(audio_np, audio_sr)
            audio_duration = float(audio_np.shape[1]) / float(audio_sr)

        disable_meta = False
        try:
            from comfy.cli_args import args as _comfy_cli_args
            disable_meta = bool(getattr(_comfy_cli_args, "disable_metadata", False))
        except Exception:
            disable_meta = False

        saved_metadata = None
        if not disable_meta:
            meta_dict = {}
            if isinstance(extra_pnginfo, dict):
                for k, v in extra_pnginfo.items():
                    meta_dict[k] = v
            if prompt is not None:
                meta_dict["prompt"] = prompt
            if meta_dict:
                saved_metadata = meta_dict

        cache_id = uuid.uuid4().hex[:12]
        thumb_filename = ""
        thumb_path = None
        if jpeg_frames:
            try:
                temp_dir = folder_paths.get_temp_directory()
                os.makedirs(temp_dir, exist_ok=True)
                thumb_filename = f"jvx_preview_thumb_{cache_id}.jpg"
                thumb_path = os.path.join(temp_dir, thumb_filename)
                with open(thumb_path, "wb") as tf:
                    tf.write(jpeg_frames[0])
            except Exception:
                thumb_filename = ""
                thumb_path = None

        _store_preview_cache(
            cache_id,
            {
                "frames": jpeg_frames,
                "frame_count": int(frame_count),
                "raw_frames": frames_u8,
                "audio_np": audio_np,
                "audio_sr": int(audio_sr),
                "audio_duration": round(audio_duration, 4),
                "has_audio": bool(wav_bytes is not None),
                "wav": wav_bytes,
                "fps": float(safe_fps),
                "width": int(orig_w),
                "height": int(orig_h),
                "node_id": str(unique_id) if unique_id is not None else "",
                "metadata": saved_metadata,
                "mp4_path": None,
                "thumb_path": thumb_path,
            },
        )

        if HAS_COMFY_UTILS and comfy is not None and hasattr(comfy.utils, "ProgressBar"):
            try:
                _pbar = comfy.utils.ProgressBar(1)
                _pbar.update_absolute(1, 1)
            except Exception:
                pass

        ui_payload = {
            "jvx_preview_video": [
                {
                    "cache_id": cache_id,
                    "fps": float(safe_fps),
                    "frame_count": frame_count,
                    "width": int(orig_w),
                    "height": int(orig_h),
                    "has_audio": bool(wav_bytes is not None),
                    "audio_duration": round(audio_duration, 4),
                }
            ]
        }
        if thumb_filename:
            ui_payload["images"] = [
                {
                    "filename": thumb_filename,
                    "subfolder": "",
                    "type": "temp",
                }
            ]

        return {"ui": ui_payload}




class _GroupControllerOptionalDict(dict):
    def __contains__(self, key):
        if super().__contains__(key):
            return True
        k = str(key or "")
        return k not in ("", "controller_state")

    def __getitem__(self, key):
        if super().__contains__(key):
            return super().__getitem__(key)
        k = str(key or "")
        if k not in ("", "controller_state"):
            return ("BOOLEAN", {"forceInput": True})
        raise KeyError(key)

    def get(self, key, default=None):
        if key in self:
            return self[key]
        return default


MAX_GROUP_CONTROLLER_SLOTS = 32


class GroupControllerNode:
    CATEGORY = "jvX / Logic"
    FUNCTION = "evaluate_groups"
    RETURN_TYPES = tuple(["BOOLEAN"] * MAX_GROUP_CONTROLLER_SLOTS)
    RETURN_NAMES = tuple([f"group_{i + 1}" for i in range(MAX_GROUP_CONTROLLER_SLOTS)])
    OUTPUT_NODE = False

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "controller_state": ("STRING", {"default": "{}", "multiline": False}),
            },
            "optional": _GroupControllerOptionalDict(),
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    @classmethod
    def IS_CHANGED(cls, controller_state: str = "{}", **kwargs):
        dyn_items = [f"{k}={kwargs[k]!r}" for k in sorted(kwargs.keys()) if k != "controller_state"]
        return f"{controller_state or '{}'}::{'|'.join(dyn_items)}"

    def evaluate_groups(self, controller_state: str = "{}", **kwargs):
        try:
            parsed = json.loads(controller_state) if controller_state else {}
        except Exception:
            parsed = {}

        raw_controls = parsed.get("controls") if isinstance(parsed, dict) else []
        if not isinstance(raw_controls, list):
            raw_controls = []

        results = []
        for idx, ctrl in enumerate(raw_controls[:MAX_GROUP_CONTROLLER_SLOTS]):
            if not isinstance(ctrl, dict):
                results.append(False)
                continue
            slot_name = str(ctrl.get("groupTitle") or ctrl.get("label") or ctrl.get("key") or "").strip()
            if not slot_name:
                slot_name = f"Group {idx + 1}"

            if slot_name in kwargs and kwargs[slot_name] is not None:
                raw_bool = _coerce_switch_bool(kwargs[slot_name])
            else:
                raw_bool = bool(ctrl.get("enabled", True))

            is_active = (not raw_bool) if bool(ctrl.get("invert", False)) else raw_bool
            results.append(bool(is_active))

        while len(results) < MAX_GROUP_CONTROLLER_SLOTS:
            results.append(False)

        return tuple(results[:MAX_GROUP_CONTROLLER_SLOTS])




def _list_lora_files() -> list[str]:
    try:
        items = list(folder_paths.get_filename_list("loras"))
    except Exception:
        items = []
    return ["None"] + items


def _register_lora_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_lora_routes_registered", False):
        return

    @routes.get("/jvx_lora_list")
    async def jvx_lora_list(request):
        return web.json_response({"loras": _list_lora_files()})

    routes.__jvx_lora_routes_registered = True


_register_lora_routes()


class _LoraStackOptionalDict(dict):
    def _is_dynamic_key(self, key: str) -> bool:
        k = str(key or "")
        return k.startswith("lora") and (k.endswith("_on") or k.endswith("_name") or k.endswith("_str"))

    def __contains__(self, key):
        if super().__contains__(key):
            return True
        return self._is_dynamic_key(key)

    def __getitem__(self, key):
        if super().__contains__(key):
            return super().__getitem__(key)
        k = str(key or "")
        if k.startswith("lora"):
            if k.endswith("_on"):
                return ("BOOLEAN", {"forceInput": True})
            if k.endswith("_name"):
                return (ANY, {"forceInput": True})
            if k.endswith("_str"):
                return ("FLOAT", {"forceInput": True})
        raise KeyError(key)

    def get(self, key, default=None):
        if key in self:
            return self[key]
        return default


class LoraStackNode:
    CATEGORY = "jvX / Loaders"
    FUNCTION = "apply_loras"
    RETURN_TYPES = ("MODEL", "CLIP")
    RETURN_NAMES = ("MODEL", "CLIP")
    OUTPUT_NODE = False

    def __init__(self):
        self._loaded_loras: dict[str, tuple[str, object]] = {}

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "lora_state": ("STRING", {"default": "{}", "multiline": False}),
            },
            "optional": _LoraStackOptionalDict({
                "clip": ("CLIP",),
            }),
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    @classmethod
    def IS_CHANGED(cls, lora_state="{}", **kwargs):
        dyn_items = []
        for k in sorted(kwargs.keys()):
            if k.startswith("lora") and (k.endswith("_on") or k.endswith("_name") or k.endswith("_str")):
                dyn_items.append(f"{k}={kwargs.get(k)!r}")
        return f"{lora_state or '{}'}::{'|'.join(dyn_items)}"

    def _load_lora_file(self, lora_name: str):
        if hasattr(folder_paths, "get_full_path_or_raise"):
            lora_path = folder_paths.get_full_path_or_raise("loras", lora_name)
        else:
            lora_path = folder_paths.get_full_path("loras", lora_name)
            if not lora_path:
                raise FileNotFoundError(f"[jvX-LoRA Stack] LoRA file not found: {lora_name}")

        cached = self._loaded_loras.get(lora_name)
        if cached is not None and cached[0] == lora_path:
            return cached[1]

        import comfy.utils as _comfy_utils
        loaded = _comfy_utils.load_torch_file(lora_path, safe_load=True)
        if len(self._loaded_loras) >= 16:
            oldest_key = next(iter(self._loaded_loras))
            self._loaded_loras.pop(oldest_key, None)
        self._loaded_loras[lora_name] = (lora_path, loaded)
        return loaded

    def apply_loras(self, model, lora_state: str = "{}", clip=None, **kwargs):
        try:
            parsed = json.loads(lora_state) if lora_state else {}
        except Exception:
            parsed = {}

        raw_items = parsed.get("items") if isinstance(parsed, dict) else []
        if not isinstance(raw_items, list) or len(raw_items) == 0:
            return (model, clip)

        cur_model = model
        cur_clip = clip

        for idx, entry in enumerate(raw_items):
            if not isinstance(entry, dict):
                continue

            slot_num = idx + 1
            on_key = f"lora{slot_num}_on"
            name_key = f"lora{slot_num}_name"
            str_key = f"lora{slot_num}_str"

            if on_key in kwargs and kwargs[on_key] is not None:
                is_enabled = _coerce_switch_bool(kwargs[on_key])
            else:
                is_enabled = bool(entry.get("enabled", True))
            if not is_enabled:
                continue

            if name_key in kwargs and kwargs[name_key] is not None:
                raw_name = kwargs[name_key]
                lora_name = str(raw_name).strip()
            else:
                lora_name = str(entry.get("lora_name") or "").strip()
            if not lora_name or lora_name.lower() == "none":
                continue

            if str_key in kwargs and kwargs[str_key] is not None:
                raw_str = kwargs[str_key]
            else:
                raw_str = entry.get("strength", entry.get("strength_model", 0.0))

            try:
                if isinstance(raw_str, torch.Tensor):
                    strength_model = float(raw_str.detach().cpu().item()) if raw_str.numel() > 0 else 0.0
                else:
                    strength_model = float(raw_str)
            except (TypeError, ValueError):
                strength_model = 0.0

            if cur_clip is not None:
                raw_clip_str = entry.get("strength_clip", None)
                try:
                    strength_clip = float(raw_clip_str) if raw_clip_str is not None else strength_model
                except (TypeError, ValueError):
                    strength_clip = strength_model
            else:
                strength_clip = 0.0

            if strength_model == 0.0 and strength_clip == 0.0:
                continue

            lora_data = self._load_lora_file(lora_name)
            import comfy.sd as _comfy_sd
            cur_model, cur_clip = _comfy_sd.load_lora_for_models(
                cur_model, cur_clip, lora_data, strength_model, strength_clip
            )

        return (cur_model, cur_clip)




MAX_PROMPT_LIST_SLOTS = 32
_PROMPT_LIST_ALLOWED_EXTS = (".txt", ".tsv")
_PROMPT_LIST_RESULTS_MARKER = "__RESULTS__"


def _get_prompt_list_dir() -> str:
    base_dir = ""
    try:
        if hasattr(folder_paths, "get_user_directory"):
            u_dir = folder_paths.get_user_directory()
            if u_dir:
                base_dir = os.path.join(u_dir, "default", "jvx_prompt_lists")
    except Exception:
        base_dir = ""
    if not base_dir:
        base_dir = os.path.join(folder_paths.get_input_directory(), "jvx_prompt_lists")
    os.makedirs(base_dir, exist_ok=True)
    return base_dir


def _sanitize_prompt_list_filename(raw_name: str, default_ext: str = ".txt") -> str:
    name = os.path.basename(str(raw_name or "").strip())
    if not name or name in (".", ".."):
        return ""
    # Strip OS-invalid filename characters while preserving Japanese / Unicode
    for ch in '<>:"/\\|?*':
        name = name.replace(ch, "_")
    name = "".join(ch for ch in name if ord(ch) >= 32).strip(" .")
    if not name:
        return ""
    stem, ext = os.path.splitext(name)
    ext_low = ext.lower()
    if ext_low in _PROMPT_LIST_ALLOWED_EXTS:
        if not stem.strip(" ."):
            return ""
        return f"{stem}{ext_low}"
    use_ext = default_ext if default_ext in _PROMPT_LIST_ALLOWED_EXTS else ".txt"
    return f"{name}{use_ext}"


def _resolve_prompt_list_path(raw_name: str, default_ext: str = ".txt") -> tuple[str, str]:
    safe_name = _sanitize_prompt_list_filename(raw_name, default_ext=default_ext)
    if not safe_name:
        return "", ""
    base_dir = os.path.realpath(_get_prompt_list_dir())
    candidate = os.path.realpath(os.path.join(base_dir, safe_name))
    try:
        if os.path.commonpath([base_dir, candidate]) != base_dir:
            return "", ""
    except ValueError:
        return "", ""
    if os.path.dirname(candidate) != base_dir:
        return "", ""
    return safe_name, candidate


def _list_prompt_list_files() -> list[str]:
    base_dir = _get_prompt_list_dir()
    files = []
    try:
        for fn in sorted(os.listdir(base_dir), key=lambda s: s.lower()):
            full_p = os.path.join(base_dir, fn)
            if os.path.isfile(full_p) and fn.lower().endswith(_PROMPT_LIST_ALLOWED_EXTS):
                files.append(fn)
    except Exception:
        pass
    return files


def _read_prompt_list_rows(full_path: str) -> list[dict]:
    import csv

    rows = []
    if not full_path or not os.path.isfile(full_path):
        return rows
    with open(full_path, "r", encoding="utf-8-sig", newline="") as fp:
        reader = csv.reader(fp, delimiter="\t")
        for row in reader:
            if not row or all(str(cell).strip() == "" for cell in row):
                continue
            title = str(row[0]) if len(row) >= 1 else ""
            body = [str(c) for c in row[1:]]
            if _PROMPT_LIST_RESULTS_MARKER in body:
                sep_idx = body.index(_PROMPT_LIST_RESULTS_MARKER)
                prompts = body[:sep_idx][:MAX_PROMPT_LIST_SLOTS]
                results = body[sep_idx + 1 :][:MAX_PROMPT_LIST_SLOTS]
                has_results = any(r.strip() != "" for r in results)
            else:
                prompts = body[:MAX_PROMPT_LIST_SLOTS]
                results = []
                has_results = False
            rows.append({
                "index": len(rows),
                "title": title,
                "prompts": prompts,
                "results": results,
                "has_results": has_results,
            })
    return rows


def _save_prompt_list_row(
    full_path: str,
    title: str,
    prompts: list[str],
    results: list[str] | None = None,
    mode: str = "append",
    row_index: int | None = None,
) -> int:
    import csv

    m = str(mode or "append").strip().lower()
    clean_title = str(title or "").replace("\r", " ").replace("\n", " ").strip()
    clean_prompts = [str(p if p is not None else "") for p in (prompts or [])[:MAX_PROMPT_LIST_SLOTS]]
    if not clean_prompts:
        clean_prompts = [""]

    clean_results = [str(r if r is not None else "") for r in (results or [])[: len(clean_prompts)]]
    if len(clean_results) < len(clean_prompts):
        clean_results.extend([""] * (len(clean_prompts) - len(clean_results)))

    if any(r.strip() != "" for r in clean_results):
        record = [clean_title] + clean_prompts + [_PROMPT_LIST_RESULTS_MARKER] + clean_results
    else:
        record = [clean_title] + clean_prompts
    os.makedirs(os.path.dirname(full_path), exist_ok=True)

    if m == "rewrite":
        if not full_path or not os.path.isfile(full_path):
            raise FileNotFoundError("File not found")
        raw_rows = []
        with open(full_path, "r", encoding="utf-8-sig", newline="") as fp:
            reader = csv.reader(fp, delimiter="\t")
            for row in reader:
                if not row or all(str(cell).strip() == "" for cell in row):
                    continue
                raw_rows.append([str(c) for c in row])
        if row_index is None or row_index < 0 or row_index >= len(raw_rows):
            raise IndexError("Row index out of range")
        raw_rows[row_index] = record
        with open(full_path, "w", encoding="utf-8", newline="") as fp:
            writer = csv.writer(fp, delimiter="\t", lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
            for rec in raw_rows:
                writer.writerow(rec)
    elif m == "append" and os.path.isfile(full_path) and os.path.getsize(full_path) > 0:
        needs_nl = False
        try:
            with open(full_path, "rb") as rf:
                rf.seek(-1, os.SEEK_END)
                needs_nl = rf.read(1) not in (b"\n", b"\r")
        except Exception:
            needs_nl = False
        with open(full_path, "a", encoding="utf-8", newline="") as fp:
            if needs_nl:
                fp.write("\n")
            writer = csv.writer(fp, delimiter="\t", lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
            writer.writerow(record)
    else:
        with open(full_path, "w", encoding="utf-8", newline="") as fp:
            writer = csv.writer(fp, delimiter="\t", lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
            writer.writerow(record)

    return len(_read_prompt_list_rows(full_path))


def _delete_prompt_list_row(full_path: str, row_index: int) -> list[dict]:
    import csv

    if not full_path or not os.path.isfile(full_path):
        raise FileNotFoundError("File not found")

    raw_rows = []
    with open(full_path, "r", encoding="utf-8-sig", newline="") as fp:
        reader = csv.reader(fp, delimiter="\t")
        for row in reader:
            if not row or all(str(cell).strip() == "" for cell in row):
                continue
            raw_rows.append([str(c) for c in row])

    if row_index < 0 or row_index >= len(raw_rows):
        raise IndexError("Row index out of range")

    raw_rows.pop(row_index)

    with open(full_path, "w", encoding="utf-8", newline="") as fp:
        writer = csv.writer(fp, delimiter="\t", lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
        for rec in raw_rows:
            writer.writerow(rec)

    return _read_prompt_list_rows(full_path)


def _register_prompt_list_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_prompt_list_routes_registered", False):
        return

    @routes.get("/jvx_prompt_list/files")
    async def jvx_prompt_list_files(request):
        return web.json_response({
            "ok": True,
            "dir": _get_prompt_list_dir(),
            "files": _list_prompt_list_files(),
        })

    @routes.get("/jvx_prompt_list/read")
    async def jvx_prompt_list_read(request):
        req_file = request.query.get("file", "").strip()
        safe_name, full_path = _resolve_prompt_list_path(req_file)
        if not safe_name or not full_path or not os.path.isfile(full_path):
            return web.json_response({"ok": False, "error": "File not found", "rows": []}, status=404)
        try:
            rows = _read_prompt_list_rows(full_path)
            return web.json_response({"ok": True, "file": safe_name, "rows": rows})
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e), "rows": []}, status=500)

    @routes.post("/jvx_prompt_list/save")
    async def jvx_prompt_list_save(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        req_file = str(payload.get("file") or "").strip()
        mode = str(payload.get("mode") or "append").strip().lower()
        title = str(payload.get("title") or "")
        prompts = payload.get("prompts") if isinstance(payload.get("prompts"), list) else []
        results = payload.get("results") if isinstance(payload.get("results"), list) else []
        default_ext = ".tsv" if str(payload.get("ext") or "").strip().lower() == ".tsv" else ".txt"

        safe_name, full_path = _resolve_prompt_list_path(req_file, default_ext=default_ext)
        if not safe_name or not full_path:
            return web.json_response({"ok": False, "error": "Invalid filename"}, status=400)

        row_idx = None
        if mode == "rewrite":
            try:
                row_idx = int(payload.get("index"))
            except (TypeError, ValueError):
                return web.json_response({"ok": False, "error": "Invalid row index"}, status=400)
            if not os.path.isfile(full_path):
                return web.json_response({"ok": False, "error": "File not found"}, status=404)

        if mode == "new" and os.path.isfile(full_path):
            return web.json_response({"ok": False, "exists": True, "file": safe_name, "error": "File already exists"}, status=409)

        try:
            row_count = _save_prompt_list_row(full_path, title, prompts, results=results, mode=mode, row_index=row_idx)
            resp_data = {
                "ok": True,
                "file": safe_name,
                "row_count": row_count,
                "files": _list_prompt_list_files(),
            }
            if mode == "rewrite":
                resp_data["rows"] = _read_prompt_list_rows(full_path)
            return web.json_response(resp_data)
        except FileNotFoundError:
            return web.json_response({"ok": False, "error": "File not found"}, status=404)
        except IndexError:
            return web.json_response({"ok": False, "error": "Row index out of range"}, status=404)
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=500)

    @routes.post("/jvx_prompt_list/delete")
    async def jvx_prompt_list_delete(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        req_file = str(payload.get("file") or "").strip()
        safe_name, full_path = _resolve_prompt_list_path(req_file)
        if not safe_name or not full_path or not os.path.isfile(full_path):
            return web.json_response({"ok": False, "error": "File not found"}, status=404)
        try:
            os.remove(full_path)
            return web.json_response({
                "ok": True,
                "deleted": safe_name,
                "files": _list_prompt_list_files(),
            })
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=500)

    @routes.post("/jvx_prompt_list/delete_row")
    async def jvx_prompt_list_delete_row(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        req_file = str(payload.get("file") or "").strip()
        try:
            row_idx = int(payload.get("index"))
        except (TypeError, ValueError):
            return web.json_response({"ok": False, "error": "Invalid row index"}, status=400)

        safe_name, full_path = _resolve_prompt_list_path(req_file)
        if not safe_name or not full_path or not os.path.isfile(full_path):
            return web.json_response({"ok": False, "error": "File not found"}, status=404)
        try:
            rows = _delete_prompt_list_row(full_path, row_idx)
            return web.json_response({
                "ok": True,
                "file": safe_name,
                "row_count": len(rows),
                "rows": rows,
            })
        except IndexError:
            return web.json_response({"ok": False, "error": "Row index out of range"}, status=404)
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=500)

    routes.__jvx_prompt_list_routes_registered = True


_register_prompt_list_routes()


class PromptListHubNode:
    CATEGORY = "jvX / Prompt"
    FUNCTION = "build_list"
    RETURN_TYPES = ("STRING", "STRING", "BOOLEAN")
    RETURN_NAMES = ("prompts", "results", "use_llm")
    OUTPUT_IS_LIST = (True, True, False)
    OUTPUT_NODE = False

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "count": ("INT", {"default": 6, "min": 1, "max": MAX_PROMPT_LIST_SLOTS, "step": 1}),
                "channel": ("STRING", {"default": "default", "multiline": False}),
                "hub_state": ("STRING", {"default": "{}", "multiline": False}),
            }
        }

    @classmethod
    def IS_CHANGED(cls, count=6, channel="default", hub_state="{}", **kwargs):
        return f"{count}|{channel}|{hub_state}"

    def build_list(self, count: int = 6, channel: str = "default", hub_state: str = "{}"):
        try:
            state = json.loads(hub_state) if hub_state else {}
        except Exception:
            state = {}

        raw_items = state.get("items") if isinstance(state, dict) else []
        if not isinstance(raw_items, list):
            raw_items = []

        use_llm = bool(state.get("useLlm", True)) if isinstance(state, dict) else True
        show_results = bool(state.get("showResults", True)) if isinstance(state, dict) else True

        n = max(1, min(MAX_PROMPT_LIST_SLOTS, int(count or 1)))
        out_prompts = []
        out_results = []
        for i in range(n):
            if i < len(raw_items) and isinstance(raw_items[i], dict):
                p_txt = str(raw_items[i].get("prompt") or "")
                r_txt = str(raw_items[i].get("result") or "")
            else:
                p_txt = ""
                r_txt = ""
            out_prompts.append(p_txt)
            out_results.append(r_txt if (show_results and r_txt.strip()) else p_txt)

        return (out_prompts, out_results, use_llm)


class PromptListReceiverNode:
    CATEGORY = "jvX / Prompt"
    FUNCTION = "receive_prompts"
    INPUT_IS_LIST = True
    RETURN_TYPES = tuple(["STRING"] * MAX_PROMPT_LIST_SLOTS)
    RETURN_NAMES = tuple([f"prompt_{i}" for i in range(MAX_PROMPT_LIST_SLOTS)])
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "result_prompts": (ANY,),
                "channel": ("STRING", {"default": "default", "multiline": False}),
            }
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def receive_prompts(self, result_prompts, channel="default"):
        ch = str(channel[0]) if isinstance(channel, list) and len(channel) > 0 else str(channel or "default")
        ch = ch.strip() or "default"

        flat_results = []
        if isinstance(result_prompts, list):
            for item in result_prompts:
                if isinstance(item, list):
                    for sub in item:
                        flat_results.append("" if sub is None else str(sub))
                else:
                    flat_results.append("" if item is None else str(item))
        elif result_prompts is not None:
            flat_results.append(str(result_prompts))

        outputs = []
        for i in range(MAX_PROMPT_LIST_SLOTS):
            if i < len(flat_results):
                outputs.append(flat_results[i])
            else:
                outputs.append("")

        return {
            "ui": {
                "jvx_prompt_results": [
                    {
                        "channel": ch,
                        "results": flat_results,
                    }
                ]
            },
            "result": tuple(outputs[:MAX_PROMPT_LIST_SLOTS]),
        }




def _get_native_video_container_options() -> list[str]:
    try:
        from comfy_api.latest import Types
        opts = list(Types.VideoContainer.as_input())
        if opts:
            return opts
    except Exception:
        pass
    try:
        from comfy_api.util import VideoContainer
        if hasattr(VideoContainer, "as_input"):
            opts = list(VideoContainer.as_input())
            if opts:
                return opts
        opts = [str(getattr(m, "value", m)) for m in VideoContainer]
        if opts:
            return opts
    except Exception:
        pass
    return ["auto", "mp4", "mkv", "webm", "mov"]


def _get_native_video_codec_options() -> list[str]:
    try:
        from comfy_api.latest import Types
        opts = list(Types.VideoCodec.as_input())
        if opts:
            return opts
    except Exception:
        pass
    try:
        from comfy_api.util import VideoCodec
        if hasattr(VideoCodec, "as_input"):
            opts = list(VideoCodec.as_input())
            if opts:
                return opts
        opts = [str(getattr(m, "value", m)) for m in VideoCodec]
        if opts:
            return opts
    except Exception:
        pass
    return ["auto", "h264", "av1", "vp9", "prores"]


def _resolve_video_extension(format_name: str, codec_name: str) -> str:
    fmt = str(format_name or "auto").strip().lower()
    cdc = str(codec_name or "auto").strip().lower()
    if fmt != "auto":
        try:
            from comfy_api.util import VideoContainer
            if hasattr(VideoContainer, "get_extension"):
                ext = str(VideoContainer.get_extension(fmt) or "").lstrip(".")
                if ext:
                    return ext
        except Exception:
            pass
        return fmt
    if "prores" in cdc:
        return "mov"
    if cdc in ("av1", "vp9"):
        return "webm"
    try:
        from comfy_api.util import VideoContainer
        if hasattr(VideoContainer, "get_extension"):
            ext = str(VideoContainer.get_extension("auto") or "").lstrip(".")
            if ext and ext != "auto":
                return ext
    except Exception:
        pass
    return "mp4"


def _resolve_saved_output_video_path(filename: str, subfolder: str = "") -> str:
    fn = os.path.basename(str(filename or "").strip())
    if not fn:
        return ""
    output_dir = os.path.realpath(folder_paths.get_output_directory())
    sub_clean = str(subfolder or "").strip().replace("\\", "/").strip("/")
    candidate = os.path.realpath(os.path.join(output_dir, sub_clean, fn) if sub_clean else os.path.join(output_dir, fn))
    try:
        if os.path.commonpath([output_dir, candidate]) != output_dir:
            return ""
    except ValueError:
        return ""
    return candidate


def _open_path_in_os(target_path: str, action: str) -> tuple[bool, str]:
    import subprocess
    import sys

    act = str(action or "player").strip().lower()
    allowed_exts = (".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".gif", ".wav", ".flac", ".mp3", ".ogg", ".m4a", ".aac", ".opus", ".png", ".exr", ".avif", ".webp", ".jpg", ".jpeg", ".ico", ".svg")

    if act == "folder":
        if os.path.isfile(target_path):
            try:
                if os.name == "nt":
                    subprocess.Popen(["explorer", "/select,", os.path.normpath(target_path)])
                elif sys.platform == "darwin":
                    subprocess.Popen(["open", "-R", target_path])
                else:
                    subprocess.Popen(["xdg-open", os.path.dirname(target_path)])
                return True, "ok"
            except Exception as e:
                return False, str(e)
        parent_dir = os.path.dirname(target_path)
        if os.path.isdir(parent_dir):
            try:
                if os.name == "nt":
                    os.startfile(os.path.normpath(parent_dir))
                elif sys.platform == "darwin":
                    subprocess.Popen(["open", parent_dir])
                else:
                    subprocess.Popen(["xdg-open", parent_dir])
                return True, "ok"
            except Exception as e:
                return False, str(e)
        return False, "Saved folder not found"

    # action == "player"
    if not os.path.isfile(target_path) or not target_path.lower().endswith(allowed_exts):
        return False, "Saved video file not found"
    try:
        if os.name == "nt":
            os.startfile(os.path.normpath(target_path))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", target_path])
        else:
            subprocess.Popen(["xdg-open", target_path])
        return True, "ok"
    except Exception as e:
        return False, str(e)


def _register_video_saver_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_video_saver_routes_registered", False):
        return

    @routes.post("/jvx_video_saver_open")
    async def jvx_video_saver_open(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        action = str(payload.get("action") or "player").strip().lower()
        filename = str(payload.get("filename") or "").strip()
        subfolder = str(payload.get("subfolder") or "").strip()

        target_path = _resolve_saved_output_video_path(filename, subfolder)
        if not target_path:
            return web.json_response({"ok": False, "error": "Invalid output path"}, status=400)

        ok, msg = _open_path_in_os(target_path, action)
        if not ok:
            return web.json_response({"ok": False, "error": msg}, status=404)
        return web.json_response({"ok": True})

    routes.__jvx_video_saver_routes_registered = True


_register_video_saver_routes()



_STREAM_UINT8_CHUNK_FRAMES = 32


def _get_ffmpeg_cpu_threads(max_threads: int = 4) -> int:
    try:
        cnt = os.cpu_count() or max_threads
    except Exception:
        cnt = max_threads
    return max(1, min(int(max_threads), int(cnt)))


def _tensor_chunk_to_rgb_u8(chunk_bhwc: torch.Tensor, eh: int, ew: int) -> np.ndarray:
    """Convert a small [B, H, W, C] frame slice to contiguous RGB uint8 [B, eh, ew, 3]
    using in-place float32 ops on CPU to avoid 3x temporary float32 memory spikes.
    """
    sl = chunk_bhwc[:, :eh, :ew, :3].detach()
    if sl.shape[-1] == 1:
        sl = sl.expand(-1, -1, -1, 3)
    if sl.dtype == torch.uint8:
        return np.ascontiguousarray(sl.cpu().numpy())
    buf = sl.to(device="cpu", dtype=torch.float32, copy=True)
    buf.nan_to_num_(nan=0.0, posinf=1.0, neginf=0.0).clamp_(0.0, 1.0).mul_(255.0).round_()
    out_u8 = np.ascontiguousarray(buf.to(torch.uint8).numpy())
    del buf
    return out_u8


def _encode_video_stream_pyav(
    frames_bhwc: torch.Tensor,
    audio_np,
    audio_sr: int,
    fps: float,
    out_path: str,
    metadata: dict | None = None,
    pbar=None,
) -> bool:
    """Memory-safe chunked PyAV MP4 (H.264 + AAC) fallback encoder with CPU thread cap."""
    if not HAS_AV or av is None:
        return False
    from fractions import Fraction

    frame_count, h, w, _ = frames_bhwc.shape
    ew = w - (w % 2) if w > 2 else max(2, w)
    eh = h - (h % 2) if h > 2 else max(2, h)
    rate_frac = Fraction(float(fps)).limit_denominator(10000)
    cpu_threads = _get_ffmpeg_cpu_threads(4)
    chunk_size = max(4, min(_STREAM_UINT8_CHUNK_FRAMES, (128 * 1024 * 1024) // max(1, ew * eh * 3 * 4)))

    for vcodec in ("libx264", "h264", "libopenh264"):
        container = None
        try:
            try:
                container = av.open(out_path, mode="w", format="mp4", options={"movflags": "faststart"})
            except TypeError:
                container = av.open(out_path, mode="w", format="mp4")
            if isinstance(metadata, dict) and metadata:
                try:
                    container.metadata["comment"] = json.dumps(metadata, ensure_ascii=False)
                except Exception:
                    pass
            v_stream = container.add_stream(vcodec, rate=rate_frac)
            v_stream.width = int(ew)
            v_stream.height = int(eh)
            v_stream.pix_fmt = "yuv420p"
            if vcodec == "libx264":
                v_stream.options = {"crf": "18", "preset": "veryfast", "threads": str(cpu_threads)}

            a_stream = None
            resampler = None
            target_sr = int(audio_sr)
            if audio_np is not None and audio_np.shape[1] > 0:
                ch = int(audio_np.shape[0])
                layout = "mono" if ch == 1 else "stereo"
                try:
                    a_stream = container.add_stream("aac", rate=target_sr)
                except Exception:
                    target_sr = 44100
                    a_stream = container.add_stream("aac", rate=target_sr)
                try:
                    a_stream.layout = layout
                except Exception:
                    pass
                resampler = av.AudioResampler(format="fltp", layout=layout, rate=target_sr)

            for chunk_idx, start_i in enumerate(range(0, frame_count, chunk_size)):
                end_i = min(frame_count, start_i + chunk_size)
                chunk_np = _tensor_chunk_to_rgb_u8(frames_bhwc[start_i:end_i], eh, ew)
                for j in range(chunk_np.shape[0]):
                    vf = av.VideoFrame.from_ndarray(chunk_np[j], format="rgb24")
                    for pkt in v_stream.encode(vf):
                        container.mux(pkt)
                del chunk_np
                if (chunk_idx & 15) == 15:
                    gc.collect()
                if pbar is not None:
                    try:
                        pbar.update_absolute(end_i, frame_count)
                    except Exception:
                        pass
            for pkt in v_stream.encode(None):
                container.mux(pkt)

            if a_stream is not None and resampler is not None and audio_np is not None:
                ch = int(audio_np.shape[0])
                layout = "mono" if ch == 1 else "stereo"
                total_samples = int(audio_np.shape[1])
                a_chunk = max(1024, int(audio_sr // 4))
                pts_cursor = 0
                for start in range(0, total_samples, a_chunk):
                    seg = np.ascontiguousarray(audio_np[:, start : start + a_chunk], dtype=np.float32)
                    af = av.AudioFrame.from_ndarray(seg, format="fltp", layout=layout)
                    af.sample_rate = int(audio_sr)
                    af.pts = pts_cursor
                    pts_cursor += int(seg.shape[1])
                    for r_af in resampler.resample(af):
                        for pkt in a_stream.encode(r_af):
                            container.mux(pkt)
                for r_af in resampler.resample(None):
                    for pkt in a_stream.encode(r_af):
                        container.mux(pkt)
                for pkt in a_stream.encode(None):
                    container.mux(pkt)

            container.close()
            container = None
            if os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
                return True
        except Exception:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass
            try:
                if os.path.isfile(out_path):
                    os.remove(out_path)
            except Exception:
                pass
    return False


def _encode_video_stream_ffmpeg(
    frames_bhwc: torch.Tensor,
    audio_np,
    audio_sr: int,
    fps: float,
    out_path: str,
    metadata: dict | None = None,
    pbar=None,
) -> bool:
    """Memory-safe chunked CPU FFmpeg MP4 (libx264 + AAC) fallback encoder with -threads cap."""
    import subprocess
    import threading

    ffmpeg_exe = _find_ffmpeg_executable()
    if not ffmpeg_exe:
        return False

    frame_count, h, w, _ = frames_bhwc.shape
    ew = w - (w % 2) if w > 2 else max(2, w)
    eh = h - (h % 2) if h > 2 else max(2, h)
    cpu_threads = _get_ffmpeg_cpu_threads(4)
    chunk_size = max(4, min(_STREAM_UINT8_CHUNK_FRAMES, (128 * 1024 * 1024) // max(1, ew * eh * 3 * 4)))
    tmp_wav = None
    tmp_meta = None
    proc = None
    try:
        cmd = [
            ffmpeg_exe,
            "-y",
            "-hide_banner",
            "-loglevel", "error",
            "-threads", str(cpu_threads),
            "-f", "rawvideo",
            "-vcodec", "rawvideo",
            "-s", f"{ew}x{eh}",
            "-pix_fmt", "rgb24",
            "-r", f"{float(fps):.6f}",
            "-i", "-",
        ]
        meta_input_idx = None
        next_idx = 1
        if audio_np is not None and audio_np.shape[1] > 0:
            tmp_wav = out_path + ".wav"
            with open(tmp_wav, "wb") as wf:
                wf.write(_build_wav_bytes(audio_np, audio_sr))
            cmd.extend(["-i", tmp_wav])
            next_idx += 1

        if isinstance(metadata, dict) and metadata:
            try:
                comment_json = json.dumps(metadata, ensure_ascii=False)
                esc = (
                    comment_json
                    .replace("\\", "\\\\")
                    .replace("=", "\\=")
                    .replace(";", "\\;")
                    .replace("#", "\\#")
                    .replace("\n", "\\\n")
                )
                tmp_meta = out_path + ".ffmeta"
                with open(tmp_meta, "w", encoding="utf-8") as mf:
                    mf.write(";FFMETADATA1\n")
                    mf.write(f"comment={esc}\n")
                cmd.extend(["-f", "ffmetadata", "-i", tmp_meta])
                meta_input_idx = next_idx
                next_idx += 1
            except Exception:
                tmp_meta = None
                meta_input_idx = None

        cmd.extend([
            "-c:v", "libx264",
            "-threads", str(cpu_threads),
            "-pix_fmt", "yuv420p",
            "-preset", "veryfast",
            "-crf", "18",
            "-movflags", "+faststart",
        ])
        if tmp_wav is not None:
            cmd.extend(["-c:a", "aac", "-b:a", "192k"])
        if meta_input_idx is not None:
            cmd.extend(["-map_metadata", str(meta_input_idx)])
        cmd.append(out_path)

        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        def _drain(pipe):
            try:
                pipe.read()
            except Exception:
                pass

        t_err = threading.Thread(target=_drain, args=(proc.stderr,), daemon=True)
        t_err.start()

        assert proc.stdin is not None
        for chunk_idx, start_i in enumerate(range(0, frame_count, chunk_size)):
            end_i = min(frame_count, start_i + chunk_size)
            chunk_np = _tensor_chunk_to_rgb_u8(frames_bhwc[start_i:end_i], eh, ew)
            proc.stdin.write(chunk_np.tobytes())
            del chunk_np
            if (chunk_idx & 15) == 15:
                gc.collect()
            if pbar is not None:
                try:
                    pbar.update_absolute(end_i, frame_count)
                except Exception:
                    pass
        proc.stdin.close()
        proc.wait(timeout=300)
        t_err.join(timeout=5)
        return proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0
    except Exception:
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass
        return False
    finally:
        for tmp_p in (tmp_wav, tmp_meta):
            if tmp_p and os.path.isfile(tmp_p):
                try:
                    os.remove(tmp_p)
                except Exception:
                    pass


def _encode_video_stream_cv2(
    frames_bhwc: torch.Tensor,
    fps: float,
    out_path: str,
    pbar=None,
) -> bool:
    """Memory-safe chunked OpenCV MP4 fallback encoder."""
    if not HAS_CV2 or cv2 is None:
        return False
    frame_count, h, w, _ = frames_bhwc.shape
    ew = w - (w % 2) if w > 2 else max(2, w)
    eh = h - (h % 2) if h > 2 else max(2, h)
    chunk_size = max(4, min(_STREAM_UINT8_CHUNK_FRAMES, (128 * 1024 * 1024) // max(1, ew * eh * 3 * 4)))
    for fourcc_str in ("avc1", "H264", "mp4v"):
        writer = None
        try:
            writer = cv2.VideoWriter(out_path, cv2.VideoWriter_fourcc(*fourcc_str), float(fps), (int(ew), int(eh)))
            if not writer.isOpened():
                writer.release()
                continue
            for chunk_idx, start_i in enumerate(range(0, frame_count, chunk_size)):
                end_i = min(frame_count, start_i + chunk_size)
                chunk_np = _tensor_chunk_to_rgb_u8(frames_bhwc[start_i:end_i], eh, ew)
                for j in range(chunk_np.shape[0]):
                    writer.write(cv2.cvtColor(chunk_np[j], cv2.COLOR_RGB2BGR))
                del chunk_np
                if (chunk_idx & 15) == 15:
                    gc.collect()
                if pbar is not None:
                    try:
                        pbar.update_absolute(end_i, frame_count)
                    except Exception:
                        pass
            writer.release()
            writer = None
            if os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
                return True
        except Exception:
            if writer is not None:
                try:
                    writer.release()
                except Exception:
                    pass
    return False


_GPU_FFMPEG_EXE_CACHE: list = []  # [exe_or_None]
_GPU_FFMPEG_ENCODERS_CACHE: dict[str, set[str]] = {}


def _find_ffmpeg_executable() -> str | None:
    import shutil

    if _GPU_FFMPEG_EXE_CACHE:
        return _GPU_FFMPEG_EXE_CACHE[0]
    exe = shutil.which("ffmpeg")
    if not exe:
        try:
            import imageio_ffmpeg
            exe = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            exe = None
    _GPU_FFMPEG_EXE_CACHE.append(exe)
    return exe


def _get_ffmpeg_encoders(ffmpeg_exe: str) -> set[str]:
    import re
    import subprocess

    cached = _GPU_FFMPEG_ENCODERS_CACHE.get(ffmpeg_exe)
    if cached is not None:
        return cached
    found: set[str] = set()
    try:
        res = subprocess.run(
            [ffmpeg_exe, "-hide_banner", "-encoders"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=10,
        )
        if res.returncode == 0 and res.stdout:
            for line in res.stdout.splitlines():
                m = re.match(r"^\s*[A-Z\.]{6}\s+([a-zA-Z0-9_]+)\s+", line)
                if m:
                    found.add(m.group(1))
    except Exception:
        pass
    _GPU_FFMPEG_ENCODERS_CACHE[ffmpeg_exe] = found
    return found


def _normalize_saver_codec_family(codec_name: str) -> str:
    c = str(codec_name or "auto").strip().lower()
    if c in ("auto", "h264", "avc", "x264", "libx264"):
        return "h264"
    if c in ("hevc", "h265", "x265", "libx265"):
        return "hevc"
    if c in ("av1", "libaom-av1", "libsvtav1"):
        return "av1"
    return c


def _get_gpu_encoder_candidates(codec_family: str) -> list[str]:
    if codec_family == "h264":
        return ["h264_nvenc", "h264_amf", "h264_qsv", "h264_videotoolbox", "h264_mf"]
    if codec_family == "hevc":
        return ["hevc_nvenc", "hevc_amf", "hevc_qsv", "hevc_videotoolbox", "hevc_mf"]
    if codec_family == "av1":
        return ["av1_nvenc", "av1_amf", "av1_qsv"]
    return []


def _gpu_encoder_ffmpeg_args(encoder: str) -> list[str]:
    if encoder.endswith("_nvenc"):
        return ["-c:v", encoder, "-preset", "p4", "-rc", "vbr", "-cq", "19", "-b:v", "0", "-pix_fmt", "yuv420p"]
    if encoder.endswith("_amf"):
        return ["-c:v", encoder, "-quality", "balanced", "-rc", "cqp", "-qp_i", "19", "-qp_p", "19", "-pix_fmt", "yuv420p"]
    if encoder.endswith("_qsv"):
        return ["-c:v", encoder, "-preset", "fast", "-global_quality", "19", "-pix_fmt", "yuv420p"]
    if encoder.endswith("_videotoolbox"):
        return ["-c:v", encoder, "-q:v", "65", "-pix_fmt", "yuv420p"]
    if encoder.endswith("_mf"):
        return ["-c:v", encoder, "-rate_control", "quality", "-quality", "80", "-pix_fmt", "yuv420p"]
    return ["-c:v", encoder, "-pix_fmt", "yuv420p"]


def _gpu_encoder_pyav_options(encoder: str) -> dict[str, str]:
    if encoder.endswith("_nvenc"):
        return {"preset": "p4", "rc": "vbr", "cq": "19"}
    if encoder.endswith("_amf"):
        return {"quality": "balanced", "rc": "cqp", "qp_i": "19", "qp_p": "19"}
    if encoder.endswith("_qsv"):
        return {"preset": "fast", "global_quality": "19"}
    if encoder.endswith("_mf"):
        return {"rate_control": "quality", "quality": "80"}
    return {}


def _encode_video_gpu_ffmpeg(
    frames_bhwc: torch.Tensor,
    audio_np,
    audio_sr: int,
    fps: float,
    out_path: str,
    ext: str,
    codec_family: str,
    metadata: dict | None = None,
    pbar=None,
) -> tuple[bool, str]:
    import subprocess
    import threading

    ffmpeg_exe = _find_ffmpeg_executable()
    if not ffmpeg_exe:
        return False, ""

    available = _get_ffmpeg_encoders(ffmpeg_exe)
    candidates = [enc for enc in _get_gpu_encoder_candidates(codec_family) if enc in available]
    if not candidates:
        return False, ""

    frame_count, orig_h, orig_w, _ = frames_bhwc.shape
    ew = orig_w - (orig_w % 2) if orig_w > 2 else max(2, orig_w)
    eh = orig_h - (orig_h % 2) if orig_h > 2 else max(2, orig_h)

    tmp_wav = None
    tmp_meta = None
    try:
        if audio_np is not None and audio_np.shape[1] > 0:
            tmp_wav = out_path + ".gpu_tmp.wav"
            with open(tmp_wav, "wb") as wf:
                wf.write(_build_wav_bytes(audio_np, audio_sr))

        if isinstance(metadata, dict) and metadata:
            try:
                comment_json = json.dumps(metadata, ensure_ascii=False)
                esc = (
                    comment_json
                    .replace("\\", "\\\\")
                    .replace("=", "\\=")
                    .replace(";", "\\;")
                    .replace("#", "\\#")
                    .replace("\n", "\\\n")
                )
                tmp_meta = out_path + ".gpu_tmp.ffmeta"
                with open(tmp_meta, "w", encoding="utf-8") as mf:
                    mf.write(";FFMETADATA1\n")
                    mf.write(f"comment={esc}\n")
            except Exception:
                tmp_meta = None

        cpu_threads = _get_ffmpeg_cpu_threads(4)
        chunk_size = max(4, min(32, (128 * 1024 * 1024) // max(1, ew * eh * 3 * 4)))
        for encoder in candidates:
            cmd = [
                ffmpeg_exe,
                "-y",
                "-hide_banner",
                "-loglevel", "error",
                "-threads", str(cpu_threads),
                "-f", "rawvideo",
                "-vcodec", "rawvideo",
                "-s", f"{ew}x{eh}",
                "-pix_fmt", "rgb24",
                "-r", f"{float(fps):.6f}",
                "-i", "-",
            ]
            next_idx = 1
            meta_input_idx = None
            if tmp_wav is not None:
                cmd.extend(["-i", tmp_wav])
                next_idx += 1
            if tmp_meta is not None:
                cmd.extend(["-f", "ffmetadata", "-i", tmp_meta])
                meta_input_idx = next_idx
                next_idx += 1

            cmd.extend(_gpu_encoder_ffmpeg_args(encoder))
            if ext in ("mp4", "mov"):
                cmd.extend(["-movflags", "+faststart"])
            if tmp_wav is not None:
                cmd.extend(["-c:a", "aac", "-b:a", "192k"])
            if meta_input_idx is not None:
                cmd.extend(["-map_metadata", str(meta_input_idx)])
            cmd.append(out_path)

            proc = None
            stderr_chunks: list[bytes] = []
            try:
                proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

                def _drain_stderr(pipe):
                    try:
                        data = pipe.read()
                        if data:
                            stderr_chunks.append(data)
                    except Exception:
                        pass

                t_err = threading.Thread(target=_drain_stderr, args=(proc.stderr,), daemon=True)
                t_err.start()

                assert proc.stdin is not None
                for chunk_idx, start_i in enumerate(range(0, frame_count, chunk_size)):
                    end_i = min(frame_count, start_i + chunk_size)
                    chunk_np = _tensor_chunk_to_rgb_u8(frames_bhwc[start_i:end_i], eh, ew)
                    proc.stdin.write(chunk_np.tobytes())
                    del chunk_np
                    if (chunk_idx & 15) == 15:
                        gc.collect()
                    if pbar is not None:
                        try:
                            pbar.update_absolute(end_i, frame_count)
                        except Exception:
                            pass

                proc.stdin.close()
                proc.wait(timeout=300)
                t_err.join(timeout=5)
                if proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
                    return True, f"{encoder} / ffmpeg"
            except Exception:
                if proc is not None:
                    try:
                        proc.kill()
                    except Exception:
                        pass
            try:
                if os.path.isfile(out_path):
                    os.remove(out_path)
            except Exception:
                pass
    finally:
        for tmp_p in (tmp_wav, tmp_meta):
            if tmp_p and os.path.isfile(tmp_p):
                try:
                    os.remove(tmp_p)
                except Exception:
                    pass

    return False, ""


def _encode_video_gpu_pyav(
    frames_bhwc: torch.Tensor,
    audio_np,
    audio_sr: int,
    fps: float,
    out_path: str,
    ext: str,
    codec_family: str,
    metadata: dict | None = None,
    pbar=None,
) -> tuple[bool, str]:
    if not HAS_AV or av is None:
        return False, ""
    from fractions import Fraction

    av_codecs = getattr(av, "codecs_available", set()) or set()
    candidates = [enc for enc in _get_gpu_encoder_candidates(codec_family) if enc in av_codecs]
    if not candidates:
        return False, ""

    frame_count, orig_h, orig_w, _ = frames_bhwc.shape
    ew = orig_w - (orig_w % 2) if orig_w > 2 else max(2, orig_w)
    eh = orig_h - (orig_h % 2) if orig_h > 2 else max(2, orig_h)
    rate_frac = Fraction(float(fps)).limit_denominator(10000)
    fmt_name = "matroska" if ext == "mkv" else ("mov" if ext == "mov" else "mp4")
    chunk_size = 16

    for encoder in candidates:
        container = None
        try:
            open_opts = {"movflags": "faststart"} if fmt_name in ("mp4", "mov") else {}
            try:
                container = av.open(out_path, mode="w", format=fmt_name, options=open_opts)
            except TypeError:
                container = av.open(out_path, mode="w", format=fmt_name)

            if isinstance(metadata, dict) and metadata:
                try:
                    container.metadata["comment"] = json.dumps(metadata, ensure_ascii=False)
                except Exception:
                    pass

            v_stream = container.add_stream(encoder, rate=rate_frac)
            v_stream.width = int(ew)
            v_stream.height = int(eh)
            v_stream.pix_fmt = "yuv420p"
            opts = _gpu_encoder_pyav_options(encoder)
            if opts:
                v_stream.options = opts

            a_stream = None
            resampler = None
            target_sr = int(audio_sr)
            if audio_np is not None and audio_np.shape[1] > 0:
                ch = int(audio_np.shape[0])
                layout = "mono" if ch == 1 else "stereo"
                try:
                    a_stream = container.add_stream("aac", rate=target_sr)
                except Exception:
                    target_sr = 44100
                    a_stream = container.add_stream("aac", rate=target_sr)
                try:
                    a_stream.layout = layout
                except Exception:
                    pass
                resampler = av.AudioResampler(format="fltp", layout=layout, rate=target_sr)

            for chunk_idx, start_i in enumerate(range(0, frame_count, chunk_size)):
                end_i = min(frame_count, start_i + chunk_size)
                chunk_np = _tensor_chunk_to_rgb_u8(frames_bhwc[start_i:end_i], eh, ew)
                for j in range(chunk_np.shape[0]):
                    vf = av.VideoFrame.from_ndarray(chunk_np[j], format="rgb24")
                    for pkt in v_stream.encode(vf):
                        container.mux(pkt)
                del chunk_np
                if (chunk_idx & 15) == 15:
                    gc.collect()
                if pbar is not None:
                    try:
                        pbar.update_absolute(end_i, frame_count)
                    except Exception:
                        pass

            for pkt in v_stream.encode(None):
                container.mux(pkt)

            if a_stream is not None and resampler is not None and audio_np is not None:
                ch = int(audio_np.shape[0])
                layout = "mono" if ch == 1 else "stereo"
                total_samples = int(audio_np.shape[1])
                a_chunk = max(1024, int(audio_sr // 4))
                pts_cursor = 0
                for s_i in range(0, total_samples, a_chunk):
                    seg = np.ascontiguousarray(audio_np[:, s_i : s_i + a_chunk], dtype=np.float32)
                    af = av.AudioFrame.from_ndarray(seg, format="fltp", layout=layout)
                    af.sample_rate = int(audio_sr)
                    af.pts = pts_cursor
                    pts_cursor += int(seg.shape[1])
                    for r_af in resampler.resample(af):
                        for pkt in a_stream.encode(r_af):
                            container.mux(pkt)
                for r_af in resampler.resample(None):
                    for pkt in a_stream.encode(r_af):
                        container.mux(pkt)
                for pkt in a_stream.encode(None):
                    container.mux(pkt)

            container.close()
            container = None
            if os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
                return True, f"{encoder} / PyAV"
        except Exception:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass
            try:
                if os.path.isfile(out_path):
                    os.remove(out_path)
            except Exception:
                pass

    return False, ""

class VideoSaverNode:
    CATEGORY = "jvX / Output"
    FUNCTION = "save_video"
    RETURN_TYPES = ()
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
                "fps_value": ("FLOAT", {"default": 24.0, "min": 1.0, "max": 120.0, "step": 0.5}),
                "filename_prefix": ("STRING", {"default": "video/ComfyUI"}),
                "format": (_get_native_video_container_options(), {"default": "auto"}),
                "codec": (_get_native_video_codec_options(), {"default": "auto"}),
                "bit_depth": (["auto", "8", "10"], {"default": "auto"}),
                "color_space": (["sRGB", "HDR", "HDR PQ"], {"default": "sRGB"}),
                "chroma_subsampling": (["auto", "444", "422", "420"], {"default": "auto"}),
            },
            "optional": {
                "audio": ("AUDIO",),
                "fps": ("FLOAT", {"forceInput": True}),
            },
            "hidden": {
                "prompt": "PROMPT",
                "extra_pnginfo": "EXTRA_PNGINFO",
            },
        }

    def save_video(
        self,
        images: torch.Tensor,
        fps_value: float = 24.0,
        filename_prefix: str = "video/ComfyUI",
        format: str = "auto",
        codec: str = "auto",
        bit_depth: str = "auto",
        color_space: str = "sRGB",
        chroma_subsampling: str = "auto",
        audio=None,
        fps=None,
        prompt=None,
        extra_pnginfo=None,
    ):
        from fractions import Fraction
        import inspect

        chosen_fps = fps_value
        if fps is not None:
            try:
                f_in = float(fps)
                if f_in > 0.0:
                    chosen_fps = f_in
            except (TypeError, ValueError):
                pass
        safe_fps = max(1.0, min(120.0, float(chosen_fps or 24.0)))
        if not isinstance(images, torch.Tensor) or images.numel() == 0:
            return {"ui": {"jvx_video_saver": []}}

        frames = images.detach()
        if frames.ndim == 3:
            frames = frames.unsqueeze(0)
        if frames.ndim != 4 or frames.shape[0] <= 0:
            return {"ui": {"jvx_video_saver": []}}

        frame_count, orig_h, orig_w, c = frames.shape
        if c == 1:
            frames = frames.repeat(1, 1, 1, 3)

        output_dir = folder_paths.get_output_directory()
        full_output_folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
            filename_prefix or "video/ComfyUI",
            output_dir,
            int(orig_w),
            int(orig_h),
        )
        os.makedirs(full_output_folder, exist_ok=True)

        ext = _resolve_video_extension(format, codec)
        file_name = f"{filename}_{counter:05}_.{ext}"
        full_path = os.path.join(full_output_folder, file_name)

        # Normalize bit_depth / color_space / chroma_subsampling (never pass literal "auto" to native APIs expecting int | None)
        bd_str = str(bit_depth or "auto").strip().lower()
        cs_val = str(color_space or "sRGB").strip() or "sRGB"
        if bd_str in ("8", "10"):
            bd_int = int(bd_str)
        elif cs_val in ("HDR", "HDR PQ"):
            bd_int = 10
        else:
            bd_int = None

        sub_str = str(chroma_subsampling or "auto").strip().lower()
        sub_opt = sub_str if sub_str in ("444", "422", "420") else None

        has_audio = bool(
            isinstance(audio, dict)
            and isinstance(audio.get("waveform"), torch.Tensor)
            and audio["waveform"].numel() > 1
        )

        # Build ComfyUI workflow metadata (respecting --disable-metadata CLI flag if set)
        disable_meta = False
        try:
            from comfy.cli_args import args as _comfy_cli_args
            disable_meta = bool(getattr(_comfy_cli_args, "disable_metadata", False))
        except Exception:
            disable_meta = False

        saved_metadata = None
        if not disable_meta:
            meta_dict = {}
            if isinstance(extra_pnginfo, dict):
                for k, v in extra_pnginfo.items():
                    meta_dict[k] = v
            if prompt is not None:
                meta_dict["prompt"] = prompt
            if meta_dict:
                saved_metadata = meta_dict

        import time as _time

        t_save_start = _time.perf_counter()
        saved_ok = False
        used_encoder_label = ""
        pbar = None
        if HAS_COMFY_UTILS and comfy is not None and hasattr(comfy.utils, "ProgressBar"):
            try:
                pbar = comfy.utils.ProgressBar(int(frame_count))
            except Exception:
                pbar = None

        # 0. GPU hardware-accelerated fast path (NVENC / AMF / QSV / VideoToolbox / MF) with chunked streaming
        codec_family = _normalize_saver_codec_family(codec)
        gpu_eligible = (
            cs_val == "sRGB"
            and bd_int in (None, 8)
            and sub_opt in (None, "420")
            and ext in ("mp4", "mkv", "mov")
            and codec_family in ("h264", "hevc", "av1")
            and int(orig_w) >= 64
            and int(orig_h) >= 64
        )
        if gpu_eligible:
            audio_np, audio_sr = _extract_audio_numpy(audio) if has_audio else (None, 44100)
            saved_ok, used_encoder_label = _encode_video_gpu_ffmpeg(
                frames, audio_np, audio_sr, safe_fps, full_path, ext, codec_family, metadata=saved_metadata, pbar=pbar
            )
            if not saved_ok:
                saved_ok, used_encoder_label = _encode_video_gpu_pyav(
                    frames, audio_np, audio_sr, safe_fps, full_path, ext, codec_family, metadata=saved_metadata, pbar=pbar
                )
            del audio_np
            gc.collect()
            if saved_ok:
                elapsed = _time.perf_counter() - t_save_start
                print(f"[jvX-Video Saver] Saved {int(frame_count)} frames via GPU ({used_encoder_label}) in {elapsed:.2f}s")

        # 1. Try ComfyUI native VideoFromComponents + save_to (HDR / 10-bit / 4:4:4 / ProRes / VP9 / WebM / CPU fallback)
        if not saved_ok:
            try:
                try:
                    from comfy_api.latest import InputImpl, Types
                    VideoFromComponents = InputImpl.VideoFromComponents
                    VideoComponents = Types.VideoComponents
                    VideoContainer = Types.VideoContainer
                    VideoCodec = Types.VideoCodec
                except Exception:
                    from comfy_api.input_impl import VideoFromComponents
                    from comfy_api.util import VideoComponents, VideoContainer, VideoCodec

                audio_payload = None
                if has_audio:
                    clean_wf = torch.nan_to_num(audio["waveform"].to(torch.float32), nan=0.0, posinf=1.0, neginf=-1.0)
                    audio_payload = {
                        "waveform": torch.clamp(clean_wf, -1.0, 1.0),
                        "sample_rate": int(audio.get("sample_rate") or 44100),
                    }

                comp_kwargs = {
                    "images": frames.to(torch.float32),
                    "audio": audio_payload,
                    "frame_rate": Fraction(safe_fps).limit_denominator(10000),
                }
                comp_params = set(inspect.signature(VideoComponents).parameters.keys())
                if "bit_depth" in comp_params and bd_int is not None:
                    comp_kwargs["bit_depth"] = bd_int
                if "color_space" in comp_params and cs_val != "sRGB":
                    comp_kwargs["color_space"] = cs_val
                if "chroma_subsampling" in comp_params and sub_opt is not None:
                    comp_kwargs["chroma_subsampling"] = sub_opt

                comp = VideoComponents(**comp_kwargs)

                vfc_kwargs = {}
                vfc_params = set(inspect.signature(VideoFromComponents).parameters.keys())
                if "bit_depth" in vfc_params and bd_int is not None:
                    vfc_kwargs["bit_depth"] = bd_int
                if "color_space" in vfc_params:
                    vfc_kwargs["color_space"] = cs_val
                if "chroma_subsampling" in vfc_params and sub_opt is not None:
                    vfc_kwargs["chroma_subsampling"] = sub_opt
                vid = VideoFromComponents(comp, **vfc_kwargs)

                fmt_enum = VideoContainer(format) if format != "auto" else VideoContainer.AUTO
                codec_enum = VideoCodec(codec) if codec != "auto" else VideoCodec.AUTO

                save_kwargs = {
                    "format": fmt_enum,
                    "codec": codec_enum,
                    "metadata": saved_metadata,
                }
                save_params = set(inspect.signature(vid.save_to).parameters.keys())
                if "bit_depth" in save_params and bd_int is not None:
                    save_kwargs["bit_depth"] = bd_int
                if "color_space" in save_params and cs_val != "sRGB":
                    save_kwargs["color_space"] = cs_val
                if "chroma_subsampling" in save_params and sub_opt is not None:
                    save_kwargs["chroma_subsampling"] = sub_opt

                try:
                    vid.save_to(full_path, **save_kwargs)
                except TypeError:
                    # Retry with minimal native signature while preserving metadata
                    vid.save_to(full_path, format=fmt_enum, codec=codec_enum, metadata=saved_metadata)
                saved_ok = os.path.isfile(full_path) and os.path.getsize(full_path) > 0
            except Exception as e:
                print(f"[jvX-Video Saver] Native save_to fallback triggered: {e}")
                saved_ok = False
        # 2. Fallback to chunked streaming PyAV / ffmpeg / OpenCV encoder (no full-frame float32->uint8 spike)
        if not saved_ok:
            gc.collect()
            audio_np, audio_sr = _extract_audio_numpy(audio) if has_audio else (None, 44100)
            if ext != "mp4":
                file_name = f"{filename}_{counter:05}_.mp4"
                full_path = os.path.join(full_output_folder, file_name)
            saved_ok = _encode_video_stream_pyav(frames, audio_np, audio_sr, safe_fps, full_path, metadata=saved_metadata, pbar=pbar)
            if not saved_ok:
                saved_ok = _encode_video_stream_ffmpeg(frames, audio_np, audio_sr, safe_fps, full_path, metadata=saved_metadata, pbar=pbar)
            if not saved_ok:
                saved_ok = _encode_video_stream_cv2(frames, safe_fps, full_path, pbar=pbar)
            del audio_np
            gc.collect()

        if not saved_ok:
            raise RuntimeError(f"[jvX-Video Saver] Failed to save video to: {full_path}")

        if pbar is not None:
            try:
                pbar.update_absolute(int(frame_count), int(frame_count))
            except Exception:
                pass

        return {
            "ui": {
                "images": [
                    {
                        "filename": file_name,
                        "subfolder": subfolder,
                        "type": "output",
                    }
                ],
                "animated": (True,),
                "jvx_video_saver": [
                    {
                        "filename": file_name,
                        "subfolder": subfolder,
                        "type": "output",
                        "fps": float(safe_fps),
                        "frame_count": int(frame_count),
                        "width": int(orig_w),
                        "height": int(orig_h),
                        "has_audio": bool(has_audio),
                        "format": str(format),
                        "codec": str(codec),
                    }
                ],
            }
        }




def _resample_and_stereo_audio(wf_bcs: torch.Tensor, src_sr: int, target_sr: int) -> torch.Tensor:
    """Normalize [B, C, S] or [C, S] waveform to [2, S_out] float32 at target_sr."""
    if not isinstance(wf_bcs, torch.Tensor) or wf_bcs.numel() == 0:
        return torch.zeros((2, 0), dtype=torch.float32)
    t = torch.nan_to_num(wf_bcs.detach().to(torch.float32).cpu(), nan=0.0, posinf=1.0, neginf=-1.0)
    if t.ndim == 3:
        t = t[0]
    elif t.ndim == 1:
        t = t.unsqueeze(0)
    if t.ndim != 2 or t.shape[1] <= 0:
        return torch.zeros((2, 0), dtype=torch.float32)

    ch = int(t.shape[0])
    if ch == 1:
        t = t.repeat(2, 1)
    elif ch > 2:
        t = t[:2, :]

    s_in = max(1, int(src_sr or target_sr))
    s_out = max(1, int(target_sr))
    if s_in != s_out and t.shape[1] > 1:
        new_len = max(1, int(round(t.shape[1] * (float(s_out) / float(s_in)))))
        t = torch.nn.functional.interpolate(t.unsqueeze(0), size=new_len, mode="linear", align_corners=False).squeeze(0)

    return t.contiguous()


def _load_image_rgba_tensor(full_path: str) -> torch.Tensor | None:
    if not full_path or not os.path.isfile(full_path):
        return None
    try:
        with Image.open(full_path) as im:
            im = ImageOps.exif_transpose(im).convert("RGBA")
            arr = np.asarray(im, dtype=np.float32) * (1.0 / 255.0)
            return torch.from_numpy(arr).unsqueeze(0).contiguous()
    except Exception:
        return None


def _scale_bhwc_any_channels(frames_bhwc: torch.Tensor, width: int, height: int, resample: str, crop: str = "disabled") -> torch.Tensor:
    """Scale [B, H, W, 3] or [B, H, W, 4] preserving alpha channel cleanly."""
    c = int(frames_bhwc.shape[-1])
    if c <= 3:
        return _comfy_scale_bhwc(frames_bhwc[..., :3], width, height, resample, crop=crop)
    rgb = _comfy_scale_bhwc(frames_bhwc[..., :3], width, height, resample, crop=crop)
    alpha_3 = frames_bhwc[..., 3:4].repeat(1, 1, 1, 3)
    alpha_scaled = _comfy_scale_bhwc(alpha_3, width, height, "bilinear", crop=crop)[..., :1]
    return torch.cat([rgb, torch.clamp(alpha_scaled, 0.0, 1.0)], dim=-1).contiguous()


def _apply_media_size_method_rgba(
    frames_bhwc: torch.Tensor,
    target_w: int,
    target_h: int,
    method: str,
    resample: str,
) -> torch.Tensor:
    """Fit RGB or RGBA frames to (target_w, target_h). Pad mode emits transparent alpha outside content."""
    tw = max(1, int(target_w))
    th = max(1, int(target_h))
    _, cur_h, cur_w, c = frames_bhwc.shape
    mode = (method or "crop").lower()

    if cur_w == tw and cur_h == th:
        return frames_bhwc

    if mode in ("resize", "stretch"):
        return _scale_bhwc_any_channels(frames_bhwc, tw, th, resample, crop="disabled")

    if mode == "pad":
        scale = min(tw / max(1, cur_w), th / max(1, cur_h))
        nw = max(1, int(round(cur_w * scale)))
        nh = max(1, int(round(cur_h * scale)))
        resized = _scale_bhwc_any_channels(frames_bhwc, nw, nh, resample, crop="disabled")
        # Always produce 4-channel RGBA in pad mode so transparent padding lets lower layers show through
        canvas = torch.zeros((resized.shape[0], th, tw, 4), dtype=torch.float32, device=resized.device)
        ox = (tw - nw) // 2
        oy = (th - nh) // 2
        canvas[:, oy : oy + nh, ox : ox + nw, :3] = resized[:, :nh, :nw, :3]
        if resized.shape[-1] == 4:
            canvas[:, oy : oy + nh, ox : ox + nw, 3:4] = resized[:, :nh, :nw, 3:4]
        else:
            canvas[:, oy : oy + nh, ox : ox + nw, 3:4] = 1.0
        return canvas

    return _scale_bhwc_any_channels(frames_bhwc, tw, th, resample, crop="center")


_STUDIO_BLEND_MODES = {
    "normal",
    "multiply",
    "screen",
    "add",
    "overlay",
    "soft_light",
    "hard_light",
    "darken",
    "lighten",
    "color_dodge",
    "color_burn",
    "difference",
    "exclusion",
    "subtract",
}


def _apply_blend_rgb(dst: torch.Tensor, src: torch.Tensor, alpha, blend_mode: str) -> torch.Tensor:
    """Blend src [..., 3] over dst [..., 3] with scalar or [..., 1] alpha using standard blend_mode."""
    mode = str(blend_mode or "normal").strip().lower()
    if mode not in _STUDIO_BLEND_MODES:
        mode = "normal"

    if mode == "add":
        return torch.clamp(dst + src * alpha, 0.0, 1.0)
    if mode == "subtract":
        return torch.clamp(dst - src * alpha, 0.0, 1.0)

    if mode == "normal":
        blended = src
    elif mode == "multiply":
        blended = dst * src
    elif mode == "screen":
        blended = 1.0 - (1.0 - dst) * (1.0 - src)
    elif mode == "overlay":
        blended = torch.where(
            dst < 0.5,
            2.0 * dst * src,
            1.0 - 2.0 * (1.0 - dst) * (1.0 - src),
        )
    elif mode == "hard_light":
        blended = torch.where(
            src < 0.5,
            2.0 * dst * src,
            1.0 - 2.0 * (1.0 - dst) * (1.0 - src),
        )
    elif mode == "soft_light":
        # W3C Compositing & Blending Level 1 formula (matches HTML5 Canvas soft-light)
        d_b = torch.where(
            dst <= 0.25,
            ((16.0 * dst - 12.0) * dst + 4.0) * dst,
            torch.sqrt(torch.clamp(dst, min=0.0)),
        )
        blended = torch.where(
            src <= 0.5,
            dst - (1.0 - 2.0 * src) * dst * (1.0 - dst),
            dst + (2.0 * src - 1.0) * (d_b - dst),
        )
    elif mode == "darken":
        blended = torch.minimum(dst, src)
    elif mode == "lighten":
        blended = torch.maximum(dst, src)
    elif mode == "color_dodge":
        denom = torch.clamp(1.0 - src, min=1e-6)
        dodged = torch.clamp(dst / denom, 0.0, 1.0)
        blended = torch.where(dst <= 0.0, torch.zeros_like(dst), torch.where(src >= 1.0, torch.ones_like(dst), dodged))
    elif mode == "color_burn":
        denom = torch.clamp(src, min=1e-6)
        burned = 1.0 - torch.clamp((1.0 - dst) / denom, 0.0, 1.0)
        blended = torch.where(dst >= 1.0, torch.ones_like(dst), torch.where(src <= 0.0, torch.zeros_like(dst), burned))
    elif mode == "difference":
        blended = torch.abs(dst - src)
    elif mode == "exclusion":
        blended = dst + src - 2.0 * dst * src
    else:
        blended = src

    return torch.clamp(dst * (1.0 - alpha) + blended * alpha, 0.0, 1.0)



import threading as _threading

_FONT_CATALOG_CACHE: list[dict] | None = None
_FONT_PATH_MAP: dict[str, str] = {}
_FONT_SCAN_LOCK = _threading.Lock()


def _scan_system_fonts(force_refresh: bool = False) -> list[dict]:
    global _FONT_CATALOG_CACHE, _FONT_PATH_MAP
    if _FONT_CATALOG_CACHE is not None and not force_refresh:
        return _FONT_CATALOG_CACHE

    with _FONT_SCAN_LOCK:
        if _FONT_CATALOG_CACHE is not None and not force_refresh:
            return _FONT_CATALOG_CACHE

        from PIL import ImageFont

        dirs = []
        if os.name == "nt":
            windir = os.environ.get("WINDIR") or "C:\\Windows"
            dirs.append(os.path.join(windir, "Fonts"))
            localapp = os.environ.get("LOCALAPPDATA") or ""
            if localapp:
                dirs.append(os.path.join(localapp, "Microsoft", "Windows", "Fonts"))
        else:
            dirs.extend([
                "/System/Library/Fonts",
                "/Library/Fonts",
                os.path.expanduser("~/Library/Fonts"),
                "/usr/share/fonts",
                "/usr/local/share/fonts",
                os.path.expanduser("~/.local/share/fonts"),
                os.path.expanduser("~/.fonts"),
            ])

        allowed_exts = (".ttf", ".otf", ".ttc")
        found: list[dict] = []
        seen_real: set[str] = set()
        new_map: dict[str, str] = {}

        for base_dir in dirs:
            if not base_dir or not os.path.isdir(base_dir):
                continue
            for root_d, _, files in os.walk(base_dir):
                for fn in files:
                    low = fn.lower()
                    if not low.endswith(allowed_exts):
                        continue
                    full_p = os.path.join(root_d, fn)
                    real_p = os.path.realpath(full_p)
                    if real_p in seen_real or not os.path.isfile(real_p):
                        continue
                    seen_real.add(real_p)

                    stem = os.path.splitext(fn)[0]
                    ext = os.path.splitext(low)[1]
                    family = stem
                    style = ""
                    try:
                        fobj = ImageFont.truetype(real_p, 18)
                        fam, sty = fobj.getname()
                        if fam:
                            family = str(fam).strip()
                        if sty:
                            style = str(sty).strip()
                    except Exception:
                        pass

                    if style and style.lower() not in ("regular", "normal", "roman"):
                        display_name = f"{family} {style}"
                    else:
                        display_name = family

                    norm_key = real_p.replace("\\", "/")
                    new_map[norm_key] = real_p
                    new_map[real_p] = real_p
                    found.append({
                        "path": norm_key,
                        "name": display_name,
                        "family": family,
                        "file": fn,
                        "ext": ext,
                    })

        found.sort(key=lambda item: (item["name"].lower(), item["file"].lower()))
        _FONT_PATH_MAP = new_map
        _FONT_CATALOG_CACHE = found
        return found


def _register_studio_font_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_studio_font_routes_registered", False):
        return

    @routes.get("/jvx_font_list")
    async def jvx_font_list(request):
        refresh = request.query.get("refresh", "").strip() in ("1", "true", "yes")
        loop = asyncio.get_running_loop()
        fonts = await loop.run_in_executor(None, _scan_system_fonts, refresh)
        return web.json_response({"fonts": fonts})

    @routes.get("/jvx_font_file")
    async def jvx_font_file(request):
        req_path = request.query.get("path", "").strip()
        if not req_path:
            return web.Response(status=400, text="Missing font path")
        if not _FONT_PATH_MAP:
            _scan_system_fonts(False)
        norm_req = req_path.replace("\\", "/")
        real_p = _FONT_PATH_MAP.get(norm_req) or _FONT_PATH_MAP.get(req_path)
        if not real_p or not os.path.isfile(real_p):
            return web.Response(status=404, text="Font not found")
        return web.FileResponse(real_p, headers={"Cache-Control": "public, max-age=86400"})

    routes.__jvx_studio_font_routes_registered = True


_register_studio_font_routes()


def _parse_hex_rgba(hex_str: str, alpha_float: float = 1.0) -> tuple[int, int, int, int]:
    s = str(hex_str or "#ffffff").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) < 6:
        s = "ffffff"
    try:
        r = int(s[0:2], 16)
        g = int(s[2:4], 16)
        b = int(s[4:6], 16)
    except ValueError:
        r, g, b = 255, 255, 255
    a = max(0, min(255, int(round(max(0.0, min(1.0, float(alpha_float))) * 255.0))))
    return (r, g, b, a)


def _load_studio_font(font_path: str, px_size: int):
    from PIL import ImageFont

    size = max(8, min(600, int(round(px_size))))
    cand = str(font_path or "").strip()
    if cand:
        if not _FONT_PATH_MAP:
            _scan_system_fonts(False)
        resolved = _FONT_PATH_MAP.get(cand.replace("\\", "/")) or _FONT_PATH_MAP.get(cand)
        if not resolved and os.path.isfile(cand):
            resolved = cand
        if resolved and os.path.isfile(resolved):
            try:
                return ImageFont.truetype(resolved, size)
            except Exception:
                pass

    # Fallback to common installed system fonts (CJK-friendly first)
    fallbacks = [
        "C:/Windows/Fonts/meiryo.ttc",
        "C:/Windows/Fonts/YuGothM.ttc",
        "C:/Windows/Fonts/msgothic.ttc",
        "C:/Windows/Fonts/arial.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
    ]
    for fb in fallbacks:
        if os.path.isfile(fb):
            try:
                return ImageFont.truetype(fb, size)
            except Exception:
                pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _render_text_rgba_tensor(
    text: str,
    font_path: str = "",
    font_size: float = 64.0,
    text_color: str = "#ffffff",
    stroke_color: str = "#000000",
    stroke_width: float = 3.0,
    text_align: str = "center",
    bg_color: str = "#000000",
    bg_opacity: float = 0.0,
) -> torch.Tensor | None:
    from PIL import ImageDraw

    txt = str(text or "")
    if not txt.strip():
        return None

    px_size = max(8, min(600, int(round(float(font_size or 64.0)))))
    sw = max(0, min(40, int(round(float(stroke_width or 0.0)))))
    align = str(text_align or "center").strip().lower()
    if align not in ("left", "center", "right"):
        align = "center"
    bg_op = max(0.0, min(1.0, float(bg_opacity or 0.0)))

    font = _load_studio_font(font_path, px_size)
    spacing = max(2, int(round(px_size * 0.2)))

    dummy_im = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    dummy_draw = ImageDraw.Draw(dummy_im)
    bbox = dummy_draw.multiline_textbbox((0, 0), txt, font=font, align=align, stroke_width=sw, spacing=spacing)
    if not bbox:
        return None

    bx0, by0, bx1, by1 = bbox
    text_w = max(1, int(math.ceil(bx1 - bx0)))
    text_h = max(1, int(math.ceil(by1 - by0)))

    pad_x = max(6, sw + (int(round(px_size * 0.35)) if bg_op > 0.001 else 4))
    pad_y = max(6, sw + (int(round(px_size * 0.22)) if bg_op > 0.001 else 4))

    img_w = max(2, text_w + pad_x * 2)
    img_h = max(2, text_h + pad_y * 2)

    canvas_im = Image.new("RGBA", (img_w, img_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas_im)

    if bg_op > 0.001:
        bg_rgba = _parse_hex_rgba(bg_color, bg_op)
        radius = max(0, min(img_h // 4, int(round(px_size * 0.18))))
        try:
            draw.rounded_rectangle([0, 0, img_w - 1, img_h - 1], radius=radius, fill=bg_rgba)
        except Exception:
            draw.rectangle([0, 0, img_w - 1, img_h - 1], fill=bg_rgba)

    fill_rgba = _parse_hex_rgba(text_color, 1.0)
    stroke_rgba = _parse_hex_rgba(stroke_color, 1.0)
    draw.multiline_text(
        (pad_x - bx0, pad_y - by0),
        txt,
        font=font,
        fill=fill_rgba,
        align=align,
        spacing=spacing,
        stroke_width=sw,
        stroke_fill=stroke_rgba if sw > 0 else None,
    )

    arr = np.asarray(canvas_im, dtype=np.float32) * (1.0 / 255.0)
    return torch.from_numpy(arr).unsqueeze(0).contiguous()


def _composite_clip_onto_canvas(
    canvas_thw3: torch.Tensor,
    frames_nhwc: torch.Tensor,
    dst_start: int,
    dst_end: int,
    opacity: float = 1.0,
    scale: float = 1.0,
    pos_x: float = 0.0,
    pos_y: float = 0.0,
    resample: str = "lanczos",
    blend_mode: str = "normal",
) -> None:
    """Alpha-composite [N, H, W, 3|4] frames onto canvas_thw3[dst_start:dst_end] in-place."""
    actual_count = int(dst_end - dst_start)
    if actual_count <= 0 or frames_nhwc is None or frames_nhwc.numel() == 0:
        return

    op = max(0.0, min(1.0, float(opacity)))
    if op <= 1e-5:
        return

    mode = str(blend_mode or "normal").strip().lower()
    if mode not in _STUDIO_BLEND_MODES:
        mode = "normal"

    _, out_h, out_w, _ = canvas_thw3.shape
    src = frames_nhwc
    n_src = int(src.shape[0])
    if n_src > 1:
        if n_src < actual_count:
            pad_tail = src[-1:].repeat(actual_count - n_src, 1, 1, 1)
            src = torch.cat([src, pad_tail], dim=0)
        elif n_src > actual_count:
            src = src[:actual_count]

    sc = max(0.05, min(4.0, float(scale)))
    px = max(-2.0, min(2.0, float(pos_x)))
    py = max(-2.0, min(2.0, float(pos_y)))

    _, src_h, src_w, _ = src.shape
    if abs(sc - 1.0) < 1e-4 and abs(px) < 1e-4 and abs(py) < 1e-4 and src_w == out_w and src_h == out_h:
        c = int(src.shape[-1])
        if mode == "normal" and c == 3 and op >= 0.9999:
            canvas_thw3[dst_start:dst_end] = src
            return
        rgb = src[..., :3]
        alpha = (src[..., 3:4] * op) if c == 4 else op
        dst_slice = canvas_thw3[dst_start:dst_end]
        canvas_thw3[dst_start:dst_end] = _apply_blend_rgb(dst_slice, rgb, alpha, mode)
        return

    sw = max(1, int(round(src_w * sc)))
    sh = max(1, int(round(src_h * sc)))
    if sw != src_w or sh != src_h:
        scaled = _scale_bhwc_any_channels(src, sw, sh, resample, crop="disabled")
    else:
        scaled = src

    left = int(round((out_w - sw) * 0.5 + px * out_w))
    top = int(round((out_h - sh) * 0.5 + py * out_h))

    dst_x0 = max(0, left)
    dst_y0 = max(0, top)
    dst_x1 = min(out_w, left + sw)
    dst_y1 = min(out_h, top + sh)
    if dst_x1 <= dst_x0 or dst_y1 <= dst_y0:
        return

    src_x0 = dst_x0 - left
    src_y0 = dst_y0 - top
    src_x1 = src_x0 + (dst_x1 - dst_x0)
    src_y1 = src_y0 + (dst_y1 - dst_y0)

    patch = scaled[:, src_y0:src_y1, src_x0:src_x1, :]
    c = int(patch.shape[-1])
    rgb = patch[..., :3]
    alpha = (patch[..., 3:4] * op) if c == 4 else op
    dst_slice = canvas_thw3[dst_start:dst_end, dst_y0:dst_y1, dst_x0:dst_x1, :]
    canvas_thw3[dst_start:dst_end, dst_y0:dst_y1, dst_x0:dst_x1, :] = _apply_blend_rgb(dst_slice, rgb, alpha, mode)


def _probe_video_clip_meta(src_path: str, trim_s: float, trim_e: float, target_fps: float) -> tuple[int, int, float, float] | None:
    """Fast header-only probe of a video clip's (width, height, trimmed_dur_sec, full_dur_sec)."""
    ts = max(0.0, min(0.995, float(trim_s)))
    te = max(ts + 0.005, min(1.0, float(trim_e)))

    if HAS_CV2 and cv2 is not None:
        cap = cv2.VideoCapture(src_path)
        if cap.isOpened():
            try:
                w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
                h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
                native_fps = float(cap.get(cv2.CAP_PROP_FPS) or 24.0)
                if native_fps <= 0.0:
                    native_fps = 24.0
                total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
                if w > 0 and h > 0 and total_frames > 0:
                    full_dur = total_frames / native_fps
                    f_start = max(0, min(total_frames - 1, int(round(ts * full_dur * native_fps))))
                    f_end = max(f_start + 1, min(total_frames, int(round(te * full_dur * native_fps))))
                    span_sec = max(1, f_end - f_start) / native_fps
                    out_count = max(1, int(round(span_sec * target_fps)))
                    clip_dur = float(out_count) / float(target_fps)
                    return (w, h, clip_dur, full_dur)
            finally:
                cap.release()

    if HAS_AV and av is not None:
        container = None
        try:
            container = av.open(src_path)
            if len(container.streams.video) > 0:
                vs = container.streams.video[0]
                w = int(getattr(vs, "width", 0) or 0)
                h = int(getattr(vs, "height", 0) or 0)
                full_dur = 0.0
                if vs.duration is not None and vs.time_base is not None:
                    full_dur = float(vs.duration * vs.time_base)
                elif container.duration is not None:
                    full_dur = float(container.duration) / float(av.time_base)
                if w > 0 and h > 0 and full_dur > 0.0:
                    span_sec = max(1.0 / target_fps, (te - ts) * full_dur)
                    out_count = max(1, int(round(span_sec * target_fps)))
                    clip_dur = float(out_count) / float(target_fps)
                    return (w, h, clip_dur, full_dur)
        except Exception:
            pass
        finally:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass

    return None


def _decode_video_clip_frames(src_path: str, trim_s: float, trim_e: float, target_fps: float) -> tuple[torch.Tensor | None, float, float]:
    """Decode trimmed frames from src_path resampled to target_fps.
    Returns (frames_bhwc, clip_duration_sec, full_native_duration_sec).
    """
    ts = max(0.0, min(0.995, float(trim_s)))
    te = max(ts + 0.005, min(1.0, float(trim_e)))

    if HAS_CV2 and cv2 is not None:
        cap = cv2.VideoCapture(src_path)
        if cap.isOpened():
            try:
                native_fps = float(cap.get(cv2.CAP_PROP_FPS) or 24.0)
                if native_fps <= 0.0:
                    native_fps = 24.0
                total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
                full_duration = (total_frames / native_fps) if total_frames > 0 else 0.0

                start_sec = ts * full_duration
                end_sec = te * full_duration if full_duration > 0 else start_sec

                f_start = int(round(start_sec * native_fps))
                f_end = max(f_start + 1, int(round(end_sec * native_fps)))
                if total_frames > 0:
                    f_start = max(0, min(total_frames - 1, f_start))
                    f_end = max(f_start + 1, min(total_frames, f_end))

                span_frames = max(1, f_end - f_start)
                span_seconds = span_frames / native_fps
                out_count = max(1, int(round(span_seconds * target_fps)))

                sample_indices = [
                    min(f_end - 1, f_start + int(round((idx / max(1, out_count)) * span_frames)))
                    for idx in range(out_count)
                ]

                if f_start > 0:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, f_start)
                next_read_pos = f_start
                last_decoded_idx = -1
                last_rgb_t = None
                out_tensor = None
                written = 0

                for target_idx in sample_indices:
                    if target_idx == last_decoded_idx and last_rgb_t is not None and out_tensor is not None:
                        out_tensor[written].copy_(last_rgb_t)
                        written += 1
                        continue

                    skip = target_idx - next_read_pos
                    if skip < 0 or skip > 16:
                        cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
                        next_read_pos = target_idx
                    elif skip > 0:
                        for _ in range(skip):
                            if not cap.grab():
                                break
                            next_read_pos += 1

                    ok, bgr = cap.read()
                    next_read_pos += 1
                    if not ok or bgr is None:
                        if last_rgb_t is not None and out_tensor is not None:
                            out_tensor[written].copy_(last_rgb_t)
                            written += 1
                        continue
                    rgb_u8 = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
                    if out_tensor is None:
                        fh, fw = int(rgb_u8.shape[0]), int(rgb_u8.shape[1])
                        out_tensor = torch.empty((len(sample_indices), fh, fw, 3), dtype=torch.float32)
                    frame_slot = out_tensor[written]
                    frame_slot.copy_(torch.from_numpy(rgb_u8))
                    frame_slot.mul_(1.0 / 255.0)
                    last_decoded_idx = target_idx
                    last_rgb_t = frame_slot
                    written += 1

                if out_tensor is not None and written > 0:
                    if written < out_tensor.shape[0]:
                        out_tensor = out_tensor[:written].clone()
                    clip_dur = float(out_tensor.shape[0]) / float(target_fps)
                    return out_tensor, clip_dur, (full_duration if full_duration > 0 else clip_dur / max(0.005, te - ts))
            finally:
                cap.release()

    if HAS_AV and av is not None:
        container = None
        try:
            container = av.open(src_path)
            if len(container.streams.video) > 0:
                vstream = container.streams.video[0]
                vstream.thread_type = "AUTO"
                rate = float(vstream.average_rate) if vstream.average_rate else 24.0
                if rate <= 0.0:
                    rate = 24.0
                raw_rgb = []
                for frame in container.decode(vstream):
                    raw_rgb.append(frame.to_ndarray(format="rgb24").astype(np.float32) * (1.0 / 255.0))
                if raw_rgb:
                    total_f = len(raw_rgb)
                    full_dur = total_f / rate
                    f_s = max(0, min(total_f - 1, int(round(ts * total_f))))
                    f_e = max(f_s + 1, min(total_f, int(round(te * total_f))))
                    span_f = max(1, f_e - f_s)
                    span_sec = span_f / rate
                    out_count = max(1, int(round(span_sec * target_fps)))
                    sampled = [
                        raw_rgb[min(f_e - 1, f_s + int(round((idx / max(1, out_count)) * span_f)))]
                        for idx in range(out_count)
                    ]
                    tensor = torch.from_numpy(np.stack(sampled, axis=0))
                    return tensor, float(tensor.shape[0]) / float(target_fps), full_dur
        except Exception:
            pass
        finally:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass

    return None, 0.0, 0.0


class VideoStudioNode:
    CATEGORY = "jvX / Video"
    FUNCTION = "render_timeline"
    RETURN_TYPES = ("IMAGE", "AUDIO", "FLOAT")
    RETURN_NAMES = ("images", "audio", "fps")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "width": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 8}),
                "height": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 8}),
                "method": (VIDEO_TRANSFORM_METHODS, {"default": "crop"}),
                "resample": (UPSCALE_METHODS, {"default": "lanczos"}),
                "multiple": ("INT", {"default": 32, "min": 1, "max": 4096, "step": 1}),
                "fps": ("FLOAT", {"default": 24.0, "min": 1.0, "max": 120.0, "step": 0.5}),
                "studio_state": ("STRING", {"default": "{}", "multiline": False}),
            },
        }

    @classmethod
    def IS_CHANGED(
        cls,
        width=0,
        height=0,
        method="crop",
        resample="lanczos",
        multiple=32,
        fps=24.0,
        studio_state="{}",
        **kwargs,
    ):
        return f"{width}|{height}|{method}|{resample}|{multiple}|{fps}|{studio_state}"

    def render_timeline(
        self,
        width: int = 0,
        height: int = 0,
        method: str = "crop",
        resample: str = "lanczos",
        multiple: int = 32,
        fps: float = 24.0,
        studio_state: str = "{}",
        **kwargs,
    ):
        try:
            state = json.loads(studio_state) if studio_state else {}
        except Exception:
            state = {}

        target_fps = max(1.0, min(120.0, float(fps or 24.0)))
        target_sr = 44100
        mult = max(1, int(multiple or 32))

        raw_tracks = state.get("videoTracks") if isinstance(state, dict) else []
        if not isinstance(raw_tracks, list) or len(raw_tracks) == 0:
            raw_tracks = [{"id": "v1", "name": "V1", "visible": True, "muted": False}]

        raw_clips = state.get("clips") if isinstance(state, dict) else []
        if not isinstance(raw_clips, list):
            raw_clips = []

        orig_audio_enabled = bool(state.get("origAudioEnabled", True)) if isinstance(state, dict) else True
        orig_audio_gain = max(0.0, min(3.0, float(state.get("origAudioGain", 1.0)))) if isinstance(state, dict) else 1.0

        raw_layers = state.get("audioLayers") if isinstance(state, dict) else []
        if not isinstance(raw_layers, list):
            raw_layers = []

        _IMG_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")

        # 1. Decode all active visual clips (videos and images)
        prepared_clips = []
        target_w = int(width or 0)
        target_h = int(height or 0)

        for order_idx, clip in enumerate(raw_clips):
            if not isinstance(clip, dict) or bool(clip.get("bypass", False)):
                continue

            track_idx = max(0, int(clip.get("trackIndex", 0) or 0))
            track_cfg = raw_tracks[track_idx] if track_idx < len(raw_tracks) and isinstance(raw_tracks[track_idx], dict) else {}
            track_visible = bool(track_cfg.get("visible", True))
            track_muted = bool(track_cfg.get("muted", False))
            if not track_visible:
                continue

            media_type = str(clip.get("mediaType") or "").strip().lower()
            src_path = ""
            if media_type != "text":
                raw_path = str(clip.get("videoPath") or clip.get("videoName") or "").strip()
                src_path = _resolve_video_source_path(raw_path)
                if not src_path:
                    continue
                if media_type not in ("video", "image"):
                    media_type = "image" if src_path.lower().endswith(_IMG_EXTS) else "video"

            start_sec = max(0.0, float(clip.get("startSec", 0.0) or 0.0))
            opacity = max(0.0, min(1.0, float(clip.get("opacity", 1.0))))
            scale = max(0.05, min(4.0, float(clip.get("scale", 1.0))))
            pos_x = max(-2.0, min(2.0, float(clip.get("posX", 0.0))))
            pos_y = max(-2.0, min(2.0, float(clip.get("posY", 0.0))))
            blend_mode = str(clip.get("blendMode") or "normal").strip().lower()
            if blend_mode not in _STUDIO_BLEND_MODES:
                blend_mode = "normal"

            if media_type == "text":
                txt_rgba = _render_text_rgba_tensor(
                    text=str(clip.get("text") or ""),
                    font_path=str(clip.get("fontPath") or ""),
                    font_size=float(clip.get("fontSize", 64.0) or 64.0),
                    text_color=str(clip.get("textColor") or "#ffffff"),
                    stroke_color=str(clip.get("strokeColor") or "#000000"),
                    stroke_width=float(clip.get("strokeWidth", 3.0) or 0.0),
                    text_align=str(clip.get("textAlign") or "center"),
                    bg_color=str(clip.get("bgColor") or "#000000"),
                    bg_opacity=float(clip.get("bgOpacity", 0.0) or 0.0),
                )
                if txt_rgba is None or txt_rgba.numel() == 0:
                    continue
                clip_dur = max(1.0 / target_fps, float(clip.get("displayDuration", 3.0) or 3.0))
                frames_raw = txt_rgba
                ts = 0.0
                te = 1.0
                full_dur = clip_dur
            elif media_type == "image":
                img_rgba = _load_image_rgba_tensor(src_path)
                if img_rgba is None or img_rgba.numel() == 0:
                    continue
                clip_dur = max(1.0 / target_fps, float(clip.get("displayDuration", 3.0) or 3.0))
                frames_raw = img_rgba
                ts = 0.0
                te = 1.0
                full_dur = clip_dur
            else:
                ts = max(0.0, min(0.995, float(clip.get("trimStart", 0.0))))
                te = max(ts + 0.005, min(1.0, float(clip.get("trimEnd", 1.0))))
                probed = _probe_video_clip_meta(src_path, ts, te, target_fps)
                if probed is not None:
                    ch_w, ch_h, clip_dur, full_dur = probed
                    frames_raw = None  # Deferred streaming decode in Pass 2 to minimize peak RAM
                else:
                    frames_raw, clip_dur, full_dur = _decode_video_clip_frames(src_path, ts, te, target_fps)
                    if frames_raw is None or frames_raw.numel() == 0:
                        continue
                    _, ch_h, ch_w, _ = frames_raw.shape

            if media_type != "text":
                if media_type == "image":
                    _, ch_h, ch_w, _ = frames_raw.shape
                if target_w <= 0 and target_h <= 0:
                    target_w = _snap_to_multiple(ch_w, mult)
                    target_h = _snap_to_multiple(ch_h, mult)
                elif target_w > 0 and target_h <= 0:
                    target_w = _snap_to_multiple(target_w, mult)
                    target_h = _snap_to_multiple(max(1, int(round(ch_h * (target_w / max(1, ch_w))))), mult)
                elif target_h > 0 and target_w <= 0:
                    target_h = _snap_to_multiple(target_h, mult)
                    target_w = _snap_to_multiple(max(1, int(round(ch_w * (target_h / max(1, ch_h))))), mult)
                else:
                    target_w = _snap_to_multiple(target_w, mult)
                    target_h = _snap_to_multiple(target_h, mult)

            prepared_clips.append({
                "order_idx": order_idx,
                "track_idx": track_idx,
                "media_type": media_type,
                "src_path": src_path,
                "frames_raw": frames_raw,
                "start_sec": start_sec,
                "clip_dur": clip_dur,
                "full_dur": full_dur,
                "trim_s": ts,
                "trim_e": te,
                "opacity": opacity,
                "scale": scale,
                "pos_x": pos_x,
                "pos_y": pos_y,
                "blend_mode": blend_mode,
                "color": clip.get("color") if isinstance(clip.get("color"), dict) else None,
                "audio_muted": bool(clip.get("audioMuted", False)) or track_muted,
                "audio_gain": max(0.0, min(3.0, float(clip.get("audioGain", 1.0)))),
            })

        if not prepared_clips:
            blank = torch.zeros((1, 64, 64, 3), dtype=torch.float32)
            empty_audio = {
                "waveform": torch.zeros((1, 2, target_sr), dtype=torch.float32),
                "sample_rate": target_sr,
            }
            return (blank, empty_audio, float(target_fps))

        if target_w <= 0 and target_h <= 0:
            target_w = _snap_to_multiple(1280, mult)
            target_h = _snap_to_multiple(720, mult)
        elif target_w > 0 and target_h <= 0:
            target_w = _snap_to_multiple(target_w, mult)
            target_h = _snap_to_multiple(max(1, int(round(target_w * 9.0 / 16.0))), mult)
        elif target_h > 0 and target_w <= 0:
            target_h = _snap_to_multiple(target_h, mult)
            target_w = _snap_to_multiple(max(1, int(round(target_h * 16.0 / 9.0))), mult)
        else:
            target_w = _snap_to_multiple(target_w, mult)
            target_h = _snap_to_multiple(target_h, mult)

        # 2. Compute total timeline span (including any leading/middle gaps)
        total_video_sec = max(c["start_sec"] + c["clip_dur"] for c in prepared_clips)
        total_frames = max(1, int(round(total_video_sec * target_fps)))

        # Black canvas — gaps between clips automatically remain pure black
        canvas = torch.zeros((total_frames, target_h, target_w, 3), dtype=torch.float32)

        # Sort bottom-to-top by track_idx (V1 -> V2 -> V3...), then by start_sec & order_idx
        prepared_clips.sort(key=lambda c: (c["track_idx"], c["start_sec"], c["order_idx"]))

        # 3. Composite each clip onto its exact timeline range [dst_start : dst_end]
        # Use round((start_sec + clip_dur) * fps) instead of dst_start + round(clip_dur * fps)
        # so abutting clips never suffer a 1-frame black gap from independent rounding.
        for c in prepared_clips:
            dst_start = max(0, int(round(c["start_sec"] * target_fps)))
            dst_end = min(
                total_frames,
                max(dst_start + 1, int(round((c["start_sec"] + c["clip_dur"]) * target_fps))),
            )
            if dst_end <= dst_start:
                c["frames_raw"] = None
                continue

            frames_src = c["frames_raw"]
            if frames_src is None and c["media_type"] == "video":
                frames_src, _, _ = _decode_video_clip_frames(c["src_path"], c["trim_s"], c["trim_e"], target_fps)
            if frames_src is None or frames_src.numel() == 0:
                c["frames_raw"] = None
                continue

            if c["media_type"] == "text":
                fitted = frames_src
                comp_scale = c["scale"]
            else:
                # Single-pass resize directly to final scaled dimensions (avoids double-resampling & saves RAM)
                sc = max(0.05, min(4.0, float(c["scale"])))
                fit_w = max(1, int(round(target_w * sc)))
                fit_h = max(1, int(round(target_h * sc)))
                fitted = _apply_media_size_method_rgba(frames_src, fit_w, fit_h, method, resample)
                if c.get("color"):
                    fitted, _ = _apply_video_color_adjust(fitted, c["color"])
                comp_scale = 1.0

            _composite_clip_onto_canvas(
                canvas,
                fitted,
                dst_start,
                dst_end,
                opacity=c["opacity"],
                scale=comp_scale,
                pos_x=c["pos_x"],
                pos_y=c["pos_y"],
                resample=resample,
                blend_mode=c["blend_mode"],
            )
            del fitted, frames_src
            c["frames_raw"] = None
            if c["media_type"] == "video":
                gc.collect()

        # 4. Mix audio tracks synced to exact clip start_sec positions
        total_samples = max(1, int(round((float(total_frames) / float(target_fps)) * target_sr)))
        mix_buffer = torch.zeros((2, total_samples), dtype=torch.float32)

        # 4a. Original audio from all non-muted video clips at their exact start_sec
        if orig_audio_enabled and orig_audio_gain > 0.0:
            for c in prepared_clips:
                if c["media_type"] != "video" or c["audio_muted"] or c["audio_gain"] <= 0.0:
                    continue
                s_sec = c["trim_s"] * c["full_dur"]
                e_sec = max(s_sec + 0.01, c["trim_e"] * c["full_dur"])
                aud_dict = _extract_audio_av(c["src_path"], s_sec, e_sec)
                wf_stereo = _resample_and_stereo_audio(
                    aud_dict.get("waveform"),
                    int(aud_dict.get("sample_rate") or target_sr),
                    target_sr,
                )
                if wf_stereo.shape[1] <= 0:
                    continue

                dst_sample = max(0, int(round(c["start_sec"] * target_sr)))
                if dst_sample >= total_samples:
                    continue
                clip_samples = max(1, int(round(c["clip_dur"] * target_sr)))
                max_len = min(wf_stereo.shape[1], clip_samples, total_samples - dst_sample)
                if max_len > 0:
                    gain = float(c["audio_gain"]) * float(orig_audio_gain)
                    mix_buffer[:, dst_sample : dst_sample + max_len] += wf_stereo[:, :max_len] * gain

        # 4b. Custom audio layers from UI
        for layer in raw_layers:
            if not isinstance(layer, dict) or not bool(layer.get("enabled", True)):
                continue
            gain = max(0.0, min(3.0, float(layer.get("gain", 1.0))))
            if gain <= 0.0:
                continue
            a_path = _resolve_audio_source_path(layer.get("audioPath") or layer.get("audioName") or "")
            if not a_path:
                continue

            wf_raw, src_sr = _load_audio_waveform(a_path)
            wf_stereo = _resample_and_stereo_audio(wf_raw, src_sr, target_sr)
            if wf_stereo.shape[1] <= 1:
                continue

            a_ts = max(0.0, min(0.995, float(layer.get("trimStart", 0.0))))
            a_te = max(a_ts + 0.005, min(1.0, float(layer.get("trimEnd", 1.0))))
            s_idx = max(0, min(wf_stereo.shape[1] - 1, int(round(a_ts * wf_stereo.shape[1]))))
            e_idx = max(s_idx + 1, min(wf_stereo.shape[1], int(round(a_te * wf_stereo.shape[1]))))
            seg = wf_stereo[:, s_idx:e_idx]
            if seg.shape[1] <= 0:
                continue

            offset_sec = max(0.0, float(layer.get("offsetSec", 0.0)))
            offset_samples = int(round(offset_sec * target_sr))
            if offset_samples >= total_samples:
                continue

            avail = total_samples - offset_samples
            if bool(layer.get("loop", False)) and seg.shape[1] < avail:
                reps = math.ceil(avail / max(1, seg.shape[1]))
                seg = seg.repeat(1, reps)[:, :avail]

            use_len = min(seg.shape[1], avail)
            if use_len > 0:
                mix_buffer[:, offset_samples : offset_samples + use_len] += seg[:, :use_len] * gain

        mix_buffer.nan_to_num_(nan=0.0, posinf=1.0, neginf=-1.0).clamp_(-1.0, 1.0)
        canvas.nan_to_num_(nan=0.0, posinf=1.0, neginf=0.0).clamp_(0.0, 1.0)
        gc.collect()
        audio_out = {
            "waveform": mix_buffer.unsqueeze(0).contiguous(),
            "sample_rate": target_sr,
        }
        return (canvas.contiguous(), audio_out, float(target_fps))



# =============================================================================
# jvX-Video Studio Streaming Direct MP4 Export (Constant Low-RAM Chunk Pipeline)
# =============================================================================

_STUDIO_EXPORT_JOBS: dict[str, dict] = {}
_STUDIO_EXPORT_ORDER: list[str] = []
_STUDIO_EXPORT_LOCK = _threading.Lock()
_STUDIO_WORKING_ENCODER_CACHE: dict[tuple[str, str], tuple[str, bool]] = {}


class _StreamingVideoClipReader:
    """Lazy, sequential chunk-by-chunk video frame reader for low-RAM timeline export."""

    def __init__(self, src_path: str, trim_s: float, trim_e: float, clip_frames: int):
        self.src_path = src_path
        self.trim_s = max(0.0, min(0.995, float(trim_s)))
        self.trim_e = max(self.trim_s + 0.005, min(1.0, float(trim_e)))
        self.clip_frames = max(1, int(clip_frames))
        self.cap = None
        self.native_fps = 24.0
        self.total_frames = 0
        self.f_start = 0
        self.f_end = 1
        self.span_frames = 1
        self.next_read_pos = 0
        self.last_decoded_idx = -1
        self.last_rgb = None
        self._opened = False

    def _open(self) -> bool:
        if self._opened:
            return self.cap is not None
        self._opened = True
        if not HAS_CV2 or cv2 is None or not self.src_path or not os.path.isfile(self.src_path):
            return False
        cap = cv2.VideoCapture(self.src_path)
        if not cap.isOpened():
            try:
                cap.release()
            except Exception:
                pass
            return False
        self.cap = cap
        native_fps = float(cap.get(cv2.CAP_PROP_FPS) or 24.0)
        if native_fps <= 0.0:
            native_fps = 24.0
        self.native_fps = native_fps
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        self.total_frames = total_frames
        full_duration = (total_frames / native_fps) if total_frames > 0 else 0.0
        start_sec = self.trim_s * full_duration
        end_sec = self.trim_e * full_duration if full_duration > 0 else start_sec
        f_start = int(round(start_sec * native_fps))
        f_end = max(f_start + 1, int(round(end_sec * native_fps)))
        if total_frames > 0:
            f_start = max(0, min(total_frames - 1, f_start))
            f_end = max(f_start + 1, min(total_frames, f_end))
        self.f_start = f_start
        self.f_end = f_end
        self.span_frames = max(1, f_end - f_start)
        if f_start > 0:
            cap.set(cv2.CAP_PROP_POS_FRAMES, f_start)
        self.next_read_pos = f_start
        return True

    def read_slice(self, local_start: int, local_end: int) -> torch.Tensor | None:
        if local_end <= local_start:
            return None
        if not self._open() or self.cap is None:
            return None
        cap = self.cap
        n_req = local_end - local_start
        out_tensor = None
        written = 0
        denom = max(1, self.clip_frames)
        for idx in range(local_start, local_end):
            target_idx = min(
                self.f_end - 1,
                self.f_start + int(round((idx / denom) * self.span_frames)),
            )
            if target_idx == self.last_decoded_idx and self.last_rgb is not None:
                if out_tensor is None:
                    fh, fw = int(self.last_rgb.shape[0]), int(self.last_rgb.shape[1])
                    out_tensor = torch.empty((n_req, fh, fw, 3), dtype=torch.float32)
                out_tensor[written].copy_(self.last_rgb)
                written += 1
                continue
            skip = target_idx - self.next_read_pos
            if skip < 0 or skip > 16:
                cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
                self.next_read_pos = target_idx
            elif skip > 0:
                for _ in range(skip):
                    if not cap.grab():
                        break
                    self.next_read_pos += 1
            ok, bgr = cap.read()
            self.next_read_pos += 1
            if not ok or bgr is None:
                if self.last_rgb is not None:
                    if out_tensor is None:
                        fh, fw = int(self.last_rgb.shape[0]), int(self.last_rgb.shape[1])
                        out_tensor = torch.empty((n_req, fh, fw, 3), dtype=torch.float32)
                    out_tensor[written].copy_(self.last_rgb)
                    written += 1
                continue
            rgb_u8 = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
            if out_tensor is None:
                fh, fw = int(rgb_u8.shape[0]), int(rgb_u8.shape[1])
                out_tensor = torch.empty((n_req, fh, fw, 3), dtype=torch.float32)
            slot = out_tensor[written]
            slot.copy_(torch.from_numpy(rgb_u8))
            slot.mul_(1.0 / 255.0)
            self.last_decoded_idx = target_idx
            self.last_rgb = slot.clone()
            written += 1
        if out_tensor is None or written <= 0:
            return None
        if written < out_tensor.shape[0]:
            return out_tensor[:written].clone()
        return out_tensor

    def close(self) -> None:
        if self.cap is not None:
            try:
                self.cap.release()
            except Exception:
                pass
            self.cap = None
        self.last_rgb = None
        self._opened = False


def _probe_ffmpeg_encoder_works(ffmpeg_exe: str, encoder: str, enc_args: list[str]) -> bool:
    import subprocess

    cmd = [
        ffmpeg_exe,
        "-y",
        "-hide_banner",
        "-loglevel", "error",
        "-f", "lavfi",
        "-i", "color=c=black:s=64x64:r=24:d=0.05",
        "-frames:v", "1",
        *enc_args,
        "-f", "null",
        "-",
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        return res.returncode == 0
    except Exception:
        return False


def _cpu_encoder_ffmpeg_args(encoder: str) -> list[str]:
    t = str(_get_ffmpeg_cpu_threads(4))
    if encoder == "libx264":
        return ["-c:v", "libx264", "-threads", t, "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p"]
    if encoder == "libx265":
        return ["-c:v", "libx265", "-threads", t, "-preset", "fast", "-crf", "22", "-tag:v", "hvc1", "-pix_fmt", "yuv420p"]
    if encoder == "libopenh264":
        return ["-c:v", "libopenh264", "-threads", t, "-pix_fmt", "yuv420p"]
    return ["-c:v", encoder, "-threads", t, "-q:v", "4", "-pix_fmt", "yuv420p"]


def _select_studio_ffmpeg_encoder(ffmpeg_exe: str, codec_family: str) -> tuple[str, list[str]]:
    fam = _normalize_saver_codec_family(codec_family)
    if fam not in ("h264", "hevc"):
        fam = "h264"
    cache_key = (ffmpeg_exe, fam)
    cached = _STUDIO_WORKING_ENCODER_CACHE.get(cache_key)
    if cached is not None:
        enc_name, is_gpu = cached
        args = _gpu_encoder_ffmpeg_args(enc_name) if is_gpu else _cpu_encoder_ffmpeg_args(enc_name)
        if fam == "hevc" and "-tag:v" not in args:
            args = [*args, "-tag:v", "hvc1"]
        return enc_name, args

    available = _get_ffmpeg_encoders(ffmpeg_exe)
    for enc in _get_gpu_encoder_candidates(fam):
        if enc not in available:
            continue
        args = _gpu_encoder_ffmpeg_args(enc)
        if fam == "hevc" and "-tag:v" not in args:
            args = [*args, "-tag:v", "hvc1"]
        if _probe_ffmpeg_encoder_works(ffmpeg_exe, enc, args):
            _STUDIO_WORKING_ENCODER_CACHE[cache_key] = (enc, True)
            return enc, args

    cpu_candidates = ["libx265", "libx264", "libopenh264", "mpeg4"] if fam == "hevc" else ["libx264", "libopenh264", "mpeg4"]
    for enc in cpu_candidates:
        if enc not in available:
            continue
        args = _cpu_encoder_ffmpeg_args(enc)
        if _probe_ffmpeg_encoder_works(ffmpeg_exe, enc, args):
            _STUDIO_WORKING_ENCODER_CACHE[cache_key] = (enc, False)
            return enc, args

    return "libx264", _cpu_encoder_ffmpeg_args("libx264")


def _update_studio_job(job_id: str, **fields) -> None:
    with _STUDIO_EXPORT_LOCK:
        job = _STUDIO_EXPORT_JOBS.get(job_id)
        if job is not None:
            job.update(fields)


def _prune_studio_jobs() -> None:
    with _STUDIO_EXPORT_LOCK:
        while len(_STUDIO_EXPORT_ORDER) > 12:
            old_id = _STUDIO_EXPORT_ORDER[0]
            old_job = _STUDIO_EXPORT_JOBS.get(old_id)
            if old_job and old_job.get("status") == "running":
                break
            _STUDIO_EXPORT_ORDER.pop(0)
            _STUDIO_EXPORT_JOBS.pop(old_id, None)


def _run_studio_stream_export(
    job_id: str,
    width: int,
    height: int,
    method: str,
    resample: str,
    multiple: int,
    fps: float,
    state: dict,
    filename_prefix: str = "video/jvx_studio",
    codec: str = "h264",
) -> None:
    import subprocess
    import time as _time

    t0 = _time.perf_counter()
    with _STUDIO_EXPORT_LOCK:
        job = _STUDIO_EXPORT_JOBS.get(job_id)
        cancel_ev = job["cancel_event"] if job else _threading.Event()

    tmp_wav = None
    full_path = None
    proc = None
    av_container = None
    readers: list[_StreamingVideoClipReader] = []
    export_succeeded = False

    def _is_cancelled() -> bool:
        return cancel_ev.is_set()

    try:
        _update_studio_job(job_id, phase="preparing", elapsed=0.0)
        target_fps = max(1.0, min(120.0, float(fps or 24.0)))
        target_sr = 44100
        mult = max(1, int(multiple or 32))

        raw_tracks = state.get("videoTracks") if isinstance(state, dict) else []
        if not isinstance(raw_tracks, list) or len(raw_tracks) == 0:
            raw_tracks = [{"id": "v1", "name": "V1", "visible": True, "muted": False}]

        raw_clips = state.get("clips") if isinstance(state, dict) else []
        if not isinstance(raw_clips, list):
            raw_clips = []

        orig_audio_enabled = bool(state.get("origAudioEnabled", True)) if isinstance(state, dict) else True
        orig_audio_gain = max(0.0, min(3.0, float(state.get("origAudioGain", 1.0)))) if isinstance(state, dict) else 1.0

        raw_layers = state.get("audioLayers") if isinstance(state, dict) else []
        if not isinstance(raw_layers, list):
            raw_layers = []

        _IMG_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")

        # 1. Probe metadata only for video clips (no full-video decoding into RAM)
        prepared_clips = []
        target_w = int(width or 0)
        target_h = int(height or 0)

        for order_idx, clip in enumerate(raw_clips):
            if _is_cancelled():
                _update_studio_job(job_id, status="cancelled", phase="cancelled", elapsed=round(_time.perf_counter() - t0, 2))
                return
            if not isinstance(clip, dict) or bool(clip.get("bypass", False)):
                continue

            track_idx = max(0, int(clip.get("trackIndex", 0) or 0))
            track_cfg = raw_tracks[track_idx] if track_idx < len(raw_tracks) and isinstance(raw_tracks[track_idx], dict) else {}
            if not bool(track_cfg.get("visible", True)):
                continue
            track_muted = bool(track_cfg.get("muted", False))

            media_type = str(clip.get("mediaType") or "").strip().lower()
            src_path = ""
            if media_type != "text":
                raw_path = str(clip.get("videoPath") or clip.get("videoName") or "").strip()
                src_path = _resolve_video_source_path(raw_path)
                if not src_path:
                    continue
                if media_type not in ("video", "image"):
                    media_type = "image" if src_path.lower().endswith(_IMG_EXTS) else "video"

            start_sec = max(0.0, float(clip.get("startSec", 0.0) or 0.0))
            opacity = max(0.0, min(1.0, float(clip.get("opacity", 1.0))))
            scale = max(0.05, min(4.0, float(clip.get("scale", 1.0))))
            pos_x = max(-2.0, min(2.0, float(clip.get("posX", 0.0))))
            pos_y = max(-2.0, min(2.0, float(clip.get("posY", 0.0))))
            blend_mode = str(clip.get("blendMode") or "normal").strip().lower()
            if blend_mode not in _STUDIO_BLEND_MODES:
                blend_mode = "normal"

            static_frame = None
            ts = 0.0
            te = 1.0
            if media_type == "text":
                txt_rgba = _render_text_rgba_tensor(
                    text=str(clip.get("text") or ""),
                    font_path=str(clip.get("fontPath") or ""),
                    font_size=float(clip.get("fontSize", 64.0) or 64.0),
                    text_color=str(clip.get("textColor") or "#ffffff"),
                    stroke_color=str(clip.get("strokeColor") or "#000000"),
                    stroke_width=float(clip.get("strokeWidth", 3.0) or 0.0),
                    text_align=str(clip.get("textAlign") or "center"),
                    bg_color=str(clip.get("bgColor") or "#000000"),
                    bg_opacity=float(clip.get("bgOpacity", 0.0) or 0.0),
                )
                if txt_rgba is None or txt_rgba.numel() == 0:
                    continue
                clip_dur = max(1.0 / target_fps, float(clip.get("displayDuration", 3.0) or 3.0))
                static_frame = txt_rgba
                full_dur = clip_dur
            elif media_type == "image":
                img_rgba = _load_image_rgba_tensor(src_path)
                if img_rgba is None or img_rgba.numel() == 0:
                    continue
                clip_dur = max(1.0 / target_fps, float(clip.get("displayDuration", 3.0) or 3.0))
                static_frame = img_rgba
                full_dur = clip_dur
                _, ch_h, ch_w, _ = img_rgba.shape
            else:
                ts = max(0.0, min(0.995, float(clip.get("trimStart", 0.0))))
                te = max(ts + 0.005, min(1.0, float(clip.get("trimEnd", 1.0))))
                probed = _probe_video_clip_meta(src_path, ts, te, target_fps)
                if probed is None:
                    continue
                ch_w, ch_h, clip_dur, full_dur = probed

            if media_type != "text":
                if target_w <= 0 and target_h <= 0:
                    target_w = _snap_to_multiple(ch_w, mult)
                    target_h = _snap_to_multiple(ch_h, mult)
                elif target_w > 0 and target_h <= 0:
                    target_w = _snap_to_multiple(target_w, mult)
                    target_h = _snap_to_multiple(max(1, int(round(ch_h * (target_w / max(1, ch_w))))), mult)
                elif target_h > 0 and target_w <= 0:
                    target_h = _snap_to_multiple(target_h, mult)
                    target_w = _snap_to_multiple(max(1, int(round(ch_w * (target_h / max(1, ch_h))))), mult)
                else:
                    target_w = _snap_to_multiple(target_w, mult)
                    target_h = _snap_to_multiple(target_h, mult)

            prepared_clips.append({
                "order_idx": order_idx,
                "track_idx": track_idx,
                "media_type": media_type,
                "src_path": src_path,
                "static_frame": static_frame,
                "start_sec": start_sec,
                "clip_dur": clip_dur,
                "full_dur": full_dur,
                "trim_s": ts,
                "trim_e": te,
                "opacity": opacity,
                "scale": scale,
                "pos_x": pos_x,
                "pos_y": pos_y,
                "blend_mode": blend_mode,
                "color": clip.get("color") if isinstance(clip.get("color"), dict) else None,
                "audio_muted": bool(clip.get("audioMuted", False)) or track_muted,
                "audio_gain": max(0.0, min(3.0, float(clip.get("audioGain", 1.0)))),
            })

        if not prepared_clips:
            _update_studio_job(job_id, status="error", phase="error", error="No active clips on timeline", elapsed=round(_time.perf_counter() - t0, 2))
            return

        if target_w <= 0 and target_h <= 0:
            target_w = _snap_to_multiple(1280, mult)
            target_h = _snap_to_multiple(720, mult)
        elif target_w > 0 and target_h <= 0:
            target_w = _snap_to_multiple(target_w, mult)
            target_h = _snap_to_multiple(max(1, int(round(target_w * 9.0 / 16.0))), mult)
        elif target_h > 0 and target_w <= 0:
            target_h = _snap_to_multiple(target_h, mult)
            target_w = _snap_to_multiple(max(1, int(round(target_h * 16.0 / 9.0))), mult)
        else:
            target_w = _snap_to_multiple(target_w, mult)
            target_h = _snap_to_multiple(target_h, mult)

        ew = target_w - (target_w % 2) if target_w > 2 else max(2, target_w)
        eh = target_h - (target_h % 2) if target_h > 2 else max(2, target_h)

        total_video_sec = max(c["start_sec"] + c["clip_dur"] for c in prepared_clips)
        total_frames = max(1, int(round(total_video_sec * target_fps)))
        prepared_clips.sort(key=lambda c: (c["track_idx"], c["start_sec"], c["order_idx"]))

        for c in prepared_clips:
            dst_start = max(0, int(round(c["start_sec"] * target_fps)))
            dst_end = min(
                total_frames,
                max(dst_start + 1, int(round((c["start_sec"] + c["clip_dur"]) * target_fps))),
            )
            c["dst_start"] = dst_start
            c["dst_end"] = dst_end
            c["reader"] = None
            if c["media_type"] == "image" and c["static_frame"] is not None:
                sc = max(0.05, min(4.0, float(c["scale"])))
                fit_w = max(1, int(round(ew * sc)))
                fit_h = max(1, int(round(eh * sc)))
                fitted = _apply_media_size_method_rgba(c["static_frame"], fit_w, fit_h, method, resample)
                if c.get("color"):
                    fitted, _ = _apply_video_color_adjust(fitted, c["color"])
                c["static_frame"] = fitted
                c["comp_scale"] = 1.0
            elif c["media_type"] == "text":
                c["comp_scale"] = c["scale"]
            else:
                reader = _StreamingVideoClipReader(c["src_path"], c["trim_s"], c["trim_e"], max(1, dst_end - dst_start))
                c["reader"] = reader
                readers.append(reader)
                c["comp_scale"] = 1.0

        _update_studio_job(
            job_id,
            total_frames=int(total_frames),
            width=int(ew),
            height=int(eh),
            fps=float(target_fps),
            phase="mixing_audio",
            elapsed=round(_time.perf_counter() - t0, 2),
        )

        # 2. Mix audio tracks and write to temporary WAV, then release audio RAM immediately
        total_samples = max(1, int(round((float(total_frames) / float(target_fps)) * target_sr)))
        mix_buffer = torch.zeros((2, total_samples), dtype=torch.float32)

        if orig_audio_enabled and orig_audio_gain > 0.0:
            for c in prepared_clips:
                if _is_cancelled():
                    del mix_buffer
                    _update_studio_job(job_id, status="cancelled", phase="cancelled", elapsed=round(_time.perf_counter() - t0, 2))
                    return
                if c["media_type"] != "video" or c["audio_muted"] or c["audio_gain"] <= 0.0:
                    continue
                s_sec = c["trim_s"] * c["full_dur"]
                e_sec = max(s_sec + 0.01, c["trim_e"] * c["full_dur"])
                aud_dict = _extract_audio_av(c["src_path"], s_sec, e_sec)
                wf_stereo = _resample_and_stereo_audio(
                    aud_dict.get("waveform"),
                    int(aud_dict.get("sample_rate") or target_sr),
                    target_sr,
                )
                if wf_stereo.shape[1] <= 0:
                    continue
                dst_sample = max(0, int(round(c["start_sec"] * target_sr)))
                if dst_sample >= total_samples:
                    continue
                clip_samples = max(1, int(round(c["clip_dur"] * target_sr)))
                max_len = min(wf_stereo.shape[1], clip_samples, total_samples - dst_sample)
                if max_len > 0:
                    gain = float(c["audio_gain"]) * float(orig_audio_gain)
                    mix_buffer[:, dst_sample : dst_sample + max_len] += wf_stereo[:, :max_len] * gain

        for layer in raw_layers:
            if _is_cancelled():
                del mix_buffer
                _update_studio_job(job_id, status="cancelled", phase="cancelled", elapsed=round(_time.perf_counter() - t0, 2))
                return
            if not isinstance(layer, dict) or not bool(layer.get("enabled", True)):
                continue
            gain = max(0.0, min(3.0, float(layer.get("gain", 1.0))))
            if gain <= 0.0:
                continue
            a_path = _resolve_audio_source_path(layer.get("audioPath") or layer.get("audioName") or "")
            if not a_path:
                continue
            wf_raw, src_sr = _load_audio_waveform(a_path)
            wf_stereo = _resample_and_stereo_audio(wf_raw, src_sr, target_sr)
            if wf_stereo.shape[1] <= 1:
                continue
            a_ts = max(0.0, min(0.995, float(layer.get("trimStart", 0.0))))
            a_te = max(a_ts + 0.005, min(1.0, float(layer.get("trimEnd", 1.0))))
            s_idx = max(0, min(wf_stereo.shape[1] - 1, int(round(a_ts * wf_stereo.shape[1]))))
            e_idx = max(s_idx + 1, min(wf_stereo.shape[1], int(round(a_te * wf_stereo.shape[1]))))
            seg = wf_stereo[:, s_idx:e_idx]
            if seg.shape[1] <= 0:
                continue
            offset_sec = max(0.0, float(layer.get("offsetSec", 0.0)))
            offset_samples = int(round(offset_sec * target_sr))
            if offset_samples >= total_samples:
                continue
            avail = total_samples - offset_samples
            if bool(layer.get("loop", False)) and seg.shape[1] < avail:
                reps = math.ceil(avail / max(1, seg.shape[1]))
                seg = seg.repeat(1, reps)[:, :avail]
            use_len = min(seg.shape[1], avail)
            if use_len > 0:
                mix_buffer[:, offset_samples : offset_samples + use_len] += seg[:, :use_len] * gain

        mix_buffer.nan_to_num_(nan=0.0, posinf=1.0, neginf=-1.0).clamp_(-1.0, 1.0)
        has_audio = bool(torch.max(torch.abs(mix_buffer)).item() > 1e-6)

        output_dir = folder_paths.get_output_directory()
        full_output_folder, filename_stem, counter, subfolder, _ = folder_paths.get_save_image_path(
            (filename_prefix or "video/jvx_studio").strip() or "video/jvx_studio",
            output_dir,
            int(ew),
            int(eh),
        )
        os.makedirs(full_output_folder, exist_ok=True)
        out_filename = f"{filename_stem}_{counter:05}_.mp4"
        full_path = os.path.join(full_output_folder, out_filename)

        if has_audio:
            temp_dir = folder_paths.get_temp_directory()
            os.makedirs(temp_dir, exist_ok=True)
            tmp_wav = os.path.join(temp_dir, f"jvx_studio_export_{job_id}.wav")
            wav_bytes = _build_wav_bytes(mix_buffer.numpy(), target_sr)
            with open(tmp_wav, "wb") as wf:
                wf.write(wav_bytes)
            del wav_bytes
        del mix_buffer
        gc.collect()

        # 3. Start streaming FFmpeg (GPU-preferred, CPU fallback) or PyAV encoder
        ffmpeg_exe = _find_ffmpeg_executable()
        codec_family = _normalize_saver_codec_family(codec)
        if codec_family not in ("h264", "hevc"):
            codec_family = "h264"

        stderr_chunks: list[bytes] = []
        t_err = None
        encoder_label = ""
        av_vstream = None

        cpu_threads = _get_ffmpeg_cpu_threads(4)
        if ffmpeg_exe:
            enc_name, enc_args = _select_studio_ffmpeg_encoder(ffmpeg_exe, codec_family)
            encoder_label = f"{enc_name} / ffmpeg"
            cmd = [
                ffmpeg_exe,
                "-y",
                "-hide_banner",
                "-loglevel", "error",
                "-threads", str(cpu_threads),
                "-f", "rawvideo",
                "-vcodec", "rawvideo",
                "-s", f"{ew}x{eh}",
                "-pix_fmt", "rgb24",
                "-r", f"{float(target_fps):.6f}",
                "-i", "-",
            ]
            if tmp_wav is not None:
                cmd.extend(["-i", tmp_wav])
            cmd.extend(enc_args)
            cmd.extend(["-movflags", "+faststart"])
            if tmp_wav is not None:
                cmd.extend(["-c:a", "aac", "-b:a", "192k"])
            cmd.append(full_path)

            proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            with _STUDIO_EXPORT_LOCK:
                if job_id in _STUDIO_EXPORT_JOBS:
                    _STUDIO_EXPORT_JOBS[job_id]["proc"] = proc

            def _drain_err(pipe):
                try:
                    data = pipe.read()
                    if data:
                        stderr_chunks.append(data)
                except Exception:
                    pass

            t_err = _threading.Thread(target=_drain_err, args=(proc.stderr,), daemon=True)
            t_err.start()
        elif HAS_AV and av is not None:
            from fractions import Fraction

            av_container = av.open(full_path, mode="w", format="mp4", options={"movflags": "faststart"})
            rate_frac = Fraction(float(target_fps)).limit_denominator(10000)
            av_vstream = av_container.add_stream("libx264", rate=rate_frac)
            av_vstream.width = int(ew)
            av_vstream.height = int(eh)
            av_vstream.pix_fmt = "yuv420p"
            av_vstream.options = {"crf": "19", "preset": "veryfast", "threads": str(cpu_threads)}
            encoder_label = "libx264 / PyAV"
        else:
            raise RuntimeError("Neither ffmpeg nor PyAV is available for streaming MP4 export.")

        _update_studio_job(
            job_id,
            phase="encoding",
            encoder=encoder_label,
            filename=out_filename,
            subfolder=subfolder,
            elapsed=round(_time.perf_counter() - t0, 2),
        )

        # 4. Stream-composite timeline in memory-bounded chunks (~256 MB canvas cap)
        frame_bytes = max(1, ew * eh * 3 * 4)
        chunk_frames = max(4, min(32, (256 * 1024 * 1024) // frame_bytes))

        for chunk_idx, chunk_start in enumerate(range(0, total_frames, chunk_frames)):
            if _is_cancelled():
                _update_studio_job(job_id, status="cancelled", phase="cancelled", elapsed=round(_time.perf_counter() - t0, 2))
                return

            chunk_end = min(total_frames, chunk_start + chunk_frames)
            chunk_len = chunk_end - chunk_start
            canvas_chunk = torch.zeros((chunk_len, eh, ew, 3), dtype=torch.float32)

            for c in prepared_clips:
                ds = c["dst_start"]
                de = c["dst_end"]
                if de <= chunk_start:
                    if c["reader"] is not None:
                        c["reader"].close()
                        c["reader"] = None
                    continue
                if ds >= chunk_end:
                    continue

                ov_start = max(chunk_start, ds)
                ov_end = min(chunk_end, de)
                if ov_end <= ov_start:
                    continue

                dst_s_local = ov_start - chunk_start
                dst_e_local = ov_end - chunk_start

                if c["media_type"] in ("image", "text"):
                    fitted = c["static_frame"]
                    if fitted is None or fitted.numel() == 0:
                        continue
                    _composite_clip_onto_canvas(
                        canvas_chunk,
                        fitted,
                        dst_s_local,
                        dst_e_local,
                        opacity=c["opacity"],
                        scale=c["comp_scale"],
                        pos_x=c["pos_x"],
                        pos_y=c["pos_y"],
                        resample=resample,
                        blend_mode=c["blend_mode"],
                    )
                else:
                    reader = c["reader"]
                    if reader is None:
                        continue
                    frames_src = reader.read_slice(ov_start - ds, ov_end - ds)
                    if frames_src is None or frames_src.numel() == 0:
                        continue
                    sc = max(0.05, min(4.0, float(c["scale"])))
                    fit_w = max(1, int(round(ew * sc)))
                    fit_h = max(1, int(round(eh * sc)))
                    fitted = _apply_media_size_method_rgba(frames_src, fit_w, fit_h, method, resample)
                    if c.get("color"):
                        fitted, _ = _apply_video_color_adjust(fitted, c["color"])
                    _composite_clip_onto_canvas(
                        canvas_chunk,
                        fitted,
                        dst_s_local,
                        dst_e_local,
                        opacity=c["opacity"],
                        scale=1.0,
                        pos_x=c["pos_x"],
                        pos_y=c["pos_y"],
                        resample=resample,
                        blend_mode=c["blend_mode"],
                    )
                    del fitted, frames_src

                if ov_end >= de and c["reader"] is not None:
                    c["reader"].close()
                    c["reader"] = None

            canvas_chunk.nan_to_num_(nan=0.0, posinf=1.0, neginf=0.0).clamp_(0.0, 1.0).mul_(255.0).round_()
            chunk_u8 = np.ascontiguousarray(canvas_chunk.to(torch.uint8).cpu().numpy())
            del canvas_chunk

            if proc is not None:
                assert proc.stdin is not None
                proc.stdin.write(np.ascontiguousarray(chunk_u8).tobytes())
            elif av_container is not None and av_vstream is not None:
                for j in range(chunk_u8.shape[0]):
                    vf = av.VideoFrame.from_ndarray(np.ascontiguousarray(chunk_u8[j]), format="rgb24")
                    for pkt in av_vstream.encode(vf):
                        av_container.mux(pkt)
            del chunk_u8
            if (chunk_idx & 15) == 15:
                gc.collect()

            _update_studio_job(
                job_id,
                done_frames=int(chunk_end),
                progress=round(float(chunk_end) / float(total_frames), 4),
                elapsed=round(_time.perf_counter() - t0, 2),
            )

        # 5. Finalize container
        _update_studio_job(job_id, phase="finalizing", elapsed=round(_time.perf_counter() - t0, 2))
        if proc is not None:
            if proc.stdin is not None:
                try:
                    proc.stdin.close()
                except Exception:
                    pass
            proc.wait(timeout=300)
            if t_err is not None:
                t_err.join(timeout=5)
            if _is_cancelled():
                _update_studio_job(job_id, status="cancelled", phase="cancelled", elapsed=round(_time.perf_counter() - t0, 2))
                return
            if proc.returncode != 0 or not os.path.isfile(full_path) or os.path.getsize(full_path) <= 0:
                err_msg = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()
                raise RuntimeError(err_msg or f"ffmpeg exited with code {proc.returncode}")
        elif av_container is not None and av_vstream is not None:
            for pkt in av_vstream.encode(None):
                av_container.mux(pkt)
            av_container.close()
            av_container = None

        export_succeeded = True
        elapsed_final = round(_time.perf_counter() - t0, 2)
        print(f"[jvX-Video Studio] Stream-exported {total_frames} frames ({ew}x{eh} @ {target_fps}fps) via {encoder_label} in {elapsed_final:.2f}s -> {out_filename}")
        _update_studio_job(
            job_id,
            status="done",
            phase="done",
            done_frames=int(total_frames),
            progress=1.0,
            filename=out_filename,
            subfolder=subfolder,
            elapsed=elapsed_final,
        )
    except Exception as exc:
        if _is_cancelled():
            _update_studio_job(job_id, status="cancelled", phase="cancelled", elapsed=round(_time.perf_counter() - t0, 2))
        else:
            print(f"[jvX-Video Studio] Stream export error: {exc}")
            _update_studio_job(job_id, status="error", phase="error", error=str(exc), elapsed=round(_time.perf_counter() - t0, 2))
    finally:
        for r in readers:
            try:
                r.close()
            except Exception:
                pass
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass
        if av_container is not None:
            try:
                av_container.close()
            except Exception:
                pass
        if tmp_wav and os.path.isfile(tmp_wav):
            try:
                os.remove(tmp_wav)
            except Exception:
                pass
        if not export_succeeded and full_path and os.path.isfile(full_path):
            try:
                os.remove(full_path)
            except Exception:
                pass
        gc.collect()
        with _STUDIO_EXPORT_LOCK:
            if job_id in _STUDIO_EXPORT_JOBS:
                _STUDIO_EXPORT_JOBS[job_id]["proc"] = None


def _register_video_studio_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_video_studio_routes_registered", False):
        return

    @routes.post("/jvx_video_studio/export")
    async def jvx_video_studio_export(request):
        import uuid

        try:
            payload = await request.json()
        except Exception:
            payload = {}

        with _STUDIO_EXPORT_LOCK:
            for existing in _STUDIO_EXPORT_JOBS.values():
                if existing.get("status") == "running":
                    return web.json_response(
                        {"ok": False, "error": "Another Video Studio export is already running."},
                        status=409,
                    )

        raw_state = payload.get("studio_state")
        if isinstance(raw_state, str):
            try:
                state = json.loads(raw_state) if raw_state else {}
            except Exception:
                state = {}
        elif isinstance(raw_state, dict):
            state = raw_state
        else:
            state = {}

        width = int(payload.get("width") or 0)
        height = int(payload.get("height") or 0)
        method = str(payload.get("method") or "crop")
        resample = str(payload.get("resample") or "lanczos")
        multiple = int(payload.get("multiple") or 32)
        fps = float(payload.get("fps") or 24.0)
        filename_prefix = str(payload.get("filename_prefix") or "video/jvx_studio").strip() or "video/jvx_studio"
        codec = str(payload.get("codec") or "h264").strip().lower()

        job_id = uuid.uuid4().hex[:12]
        cancel_ev = _threading.Event()
        with _STUDIO_EXPORT_LOCK:
            _STUDIO_EXPORT_JOBS[job_id] = {
                "job_id": job_id,
                "status": "running",
                "phase": "preparing",
                "done_frames": 0,
                "total_frames": 0,
                "progress": 0.0,
                "encoder": "",
                "filename": "",
                "subfolder": "",
                "width": 0,
                "height": 0,
                "fps": fps,
                "elapsed": 0.0,
                "error": "",
                "cancel_event": cancel_ev,
                "proc": None,
            }
            _STUDIO_EXPORT_ORDER.append(job_id)
        _prune_studio_jobs()

        th = _threading.Thread(
            target=_run_studio_stream_export,
            args=(job_id, width, height, method, resample, multiple, fps, state, filename_prefix, codec),
            daemon=True,
        )
        th.start()
        return web.json_response({"ok": True, "job_id": job_id})

    @routes.get("/jvx_video_studio/export_status")
    async def jvx_video_studio_export_status(request):
        job_id = request.query.get("job_id", "").strip()
        with _STUDIO_EXPORT_LOCK:
            job = _STUDIO_EXPORT_JOBS.get(job_id)
            if job is None:
                return web.json_response({"ok": False, "error": "Job not found"}, status=404)
            snap = {
                "ok": True,
                "job_id": job["job_id"],
                "status": job["status"],
                "phase": job["phase"],
                "done_frames": job["done_frames"],
                "total_frames": job["total_frames"],
                "progress": job["progress"],
                "encoder": job["encoder"],
                "filename": job["filename"],
                "subfolder": job["subfolder"],
                "width": job["width"],
                "height": job["height"],
                "fps": job["fps"],
                "elapsed": job["elapsed"],
                "error": job["error"],
            }
        return web.json_response(snap, headers={"Cache-Control": "no-store"})

    @routes.post("/jvx_video_studio/export_cancel")
    async def jvx_video_studio_export_cancel(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        job_id = str(payload.get("job_id") or "").strip()
        with _STUDIO_EXPORT_LOCK:
            job = _STUDIO_EXPORT_JOBS.get(job_id)
            if job is None:
                return web.json_response({"ok": False, "error": "Job not found"}, status=404)
            job["cancel_event"].set()
            p = job.get("proc")
        if p is not None and p.poll() is None:
            try:
                p.kill()
            except Exception:
                pass
        return web.json_response({"ok": True, "job_id": job_id})

    routes.__jvx_video_studio_routes_registered = True


_register_video_studio_routes()


# =============================================================================
# jvX-Audio Player (Inline Waveform Player & Multi-Format Exporter: WAV/FLAC/MP3)
# =============================================================================

_AUDIO_PLAYER_CACHE: dict[str, dict] = {}
_AUDIO_PLAYER_CACHE_ORDER: list[str] = []
_AUDIO_PLAYER_MAX_CACHE = 8


def _store_audio_player_cache(cache_id: str, entry: dict) -> None:
    freed = False
    if cache_id in _AUDIO_PLAYER_CACHE:
        freed = True
        try:
            _AUDIO_PLAYER_CACHE_ORDER.remove(cache_id)
        except ValueError:
            pass
    _AUDIO_PLAYER_CACHE[cache_id] = entry
    _AUDIO_PLAYER_CACHE_ORDER.append(cache_id)
    while len(_AUDIO_PLAYER_CACHE_ORDER) > _AUDIO_PLAYER_MAX_CACHE:
        oldest = _AUDIO_PLAYER_CACHE_ORDER.pop(0)
        _AUDIO_PLAYER_CACHE.pop(oldest, None)
        freed = True
    if freed:
        gc.collect()


def _compute_waveform_peaks_list(waveform_cs: np.ndarray, bins: int = 480) -> list[float]:
    n_bins = max(32, min(1024, int(bins or 480)))
    if waveform_cs is None or waveform_cs.size == 0:
        return []
    arr = np.asarray(waveform_cs, dtype=np.float32)
    mono_abs = np.max(np.abs(arr), axis=0) if arr.ndim == 2 else np.abs(arr.reshape(-1))
    total_samples = int(mono_abs.size)
    if total_samples <= 0:
        return []
    edges = np.linspace(0, total_samples, n_bins + 1, dtype=np.int64)
    peaks: list[float] = []
    for i in range(n_bins):
        s0 = int(edges[i])
        s1 = max(s0 + 1, int(edges[i + 1]))
        seg = mono_abs[s0:min(total_samples, s1)]
        val = float(np.max(seg)) if seg.size > 0 else 0.0
        peaks.append(round(min(1.0, max(0.0, val if math.isfinite(val) else 0.0)), 4))
    return peaks


def _build_wav_bytes_ex(waveform_cs: np.ndarray, sample_rate: int, wav_codec: str = "pcm_s16le") -> tuple[bytes, str]:
    """Encode float32 [C, S] audio to WAV bytes (PCM 16-bit, PCM 24-bit, IEEE Float 32-bit)."""
    import struct

    arr = np.asarray(waveform_cs, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[np.newaxis, :]
    if arr.shape[0] > 2:
        arr = arr[:2, :]
    channels = max(1, int(arr.shape[0]))
    sr = max(8000, int(sample_rate or 44100))
    interleaved = np.ascontiguousarray(np.clip(np.nan_to_num(arr.T, nan=0.0, posinf=1.0, neginf=-1.0), -1.0, 1.0), dtype=np.float32)

    codec = str(wav_codec or "pcm_s16le").strip().lower()
    if codec in ("pcm_f32le", "float32", "f32", "32f"):
        audio_format, bits_per_sample, label = 3, 32, "WAV IEEE Float 32-bit"
        data_bytes = np.ascontiguousarray(interleaved, dtype="<f4").tobytes()
    elif codec in ("pcm_s24le", "24", "pcm24", "s24"):
        audio_format, bits_per_sample, label = 1, 24, "WAV PCM 24-bit"
        scaled = np.ascontiguousarray(np.rint(interleaved * 8388607.0), dtype="<i4")
        data_bytes = np.ascontiguousarray(scaled.view(np.uint8).reshape(-1, 4)[:, :3]).tobytes()
    else:
        audio_format, bits_per_sample, label = 1, 16, "WAV PCM 16-bit"
        data_bytes = np.ascontiguousarray(np.rint(interleaved * 32767.0), dtype="<i2").tobytes()

    block_align = channels * (bits_per_sample // 8)
    byte_rate = sr * block_align
    data_size = len(data_bytes)
    pad_byte = b"\x00" if (data_size % 2) == 1 else b""
    riff_size = 4 + (8 + 16) + (8 + data_size + len(pad_byte))
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", riff_size, b"WAVE", b"fmt ", 16,
        audio_format, channels, sr, byte_rate, block_align, bits_per_sample,
        b"data", data_size,
    )
    return header + data_bytes + pad_byte, label


def _encode_id3_synchsafe(val: int) -> bytes:
    n = max(0, int(val))
    return bytes([
        (n >> 21) & 0x7F,
        (n >> 14) & 0x7F,
        (n >> 7) & 0x7F,
        n & 0x7F,
    ])


def _decode_id3_synchsafe(raw: bytes) -> int:
    if len(raw) < 4:
        return 0
    return (
        ((raw[0] & 0x7F) << 21)
        | ((raw[1] & 0x7F) << 14)
        | ((raw[2] & 0x7F) << 7)
        | (raw[3] & 0x7F)
    )


def _extract_id3_txxx_desc(payload: bytes) -> str:
    if not payload:
        return ""
    enc = payload[0]
    rest = payload[1:]
    if enc in (1, 2):
        # UTF-16: scan 2-byte aligned null terminator
        for i in range(0, len(rest) - 1, 2):
            if rest[i] == 0 and rest[i + 1] == 0:
                codec = "utf-16" if enc == 1 else "utf-16-be"
                try:
                    return rest[:i].decode(codec, errors="ignore")
                except Exception:
                    return ""
        return ""
    nul_idx = rest.find(b"\x00")
    if nul_idx < 0:
        return ""
    codec = "utf-8" if enc == 3 else "latin-1"
    try:
        return rest[:nul_idx].decode(codec, errors="ignore")
    except Exception:
        return ""


def _build_id3v24_tag(tags: dict[str, str], extra_frames: list[bytes] | None = None) -> bytes:
    frames: list[bytes] = list(extra_frames) if extra_frames else []
    for k, v in (tags or {}).items():
        key_b = str(k).encode("utf-8")
        val_b = str(v).encode("utf-8")
        payload = b"\x03" + key_b + b"\x00" + val_b + b"\x00"
        if len(payload) > 0x0FFFFFFF:
            continue
        frames.append(b"TXXX" + _encode_id3_synchsafe(len(payload)) + b"\x00\x00" + payload)
    body = b"".join(frames)
    if len(body) > 0x0FFFFFFF:
        return b""
    return b"ID3\x04\x00\x00" + _encode_id3_synchsafe(len(body)) + body


def _escape_ffmetadata_field(val: str) -> str:
    return (
        str(val)
        .replace("\\", "\\\\")
        .replace("=", "\\=")
        .replace(";", "\\;")
        .replace("#", "\\#")
        .replace("\r", "")
        .replace("\n", "\\\n")
    )


def _write_ffmetadata_temp_file(tags: dict[str, str]) -> str | None:
    import tempfile

    if not isinstance(tags, dict) or not tags:
        return None
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(prefix="jvx_audio_meta_", suffix=".ffmeta")
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as mf:
            mf.write(";FFMETADATA1\n")
            for k, v in tags.items():
                key = _escape_ffmetadata_field(str(k).strip())
                if not key:
                    continue
                val = _escape_ffmetadata_field(str(v))
                mf.write(f"{key}={val}\n")
        return tmp_path
    except Exception:
        if tmp_path and os.path.isfile(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
        return None


def _collect_audio_player_metadata(prompt, extra_pnginfo) -> dict | None:
    """Collect immutable ComfyUI workflow/prompt metadata respecting --disable-metadata."""
    disable_meta = False
    try:
        from comfy.cli_args import args as _comfy_cli_args
        disable_meta = bool(getattr(_comfy_cli_args, "disable_metadata", False))
    except Exception:
        disable_meta = False
    if disable_meta:
        return None

    tags: dict[str, str] = {}
    combined_obj: dict = {}

    if isinstance(extra_pnginfo, dict):
        for k, v in extra_pnginfo.items():
            if v is None:
                continue
            key = str(k).strip()
            if not key:
                continue
            if isinstance(v, str):
                tags[key] = v
                try:
                    combined_obj[key] = json.loads(v)
                except Exception:
                    combined_obj[key] = v
            else:
                try:
                    tags[key] = json.dumps(v, ensure_ascii=False, separators=(",", ":"))
                    combined_obj[key] = v
                except Exception:
                    pass

    if prompt is not None:
        if isinstance(prompt, str):
            tags["prompt"] = prompt
            try:
                combined_obj["prompt"] = json.loads(prompt)
            except Exception:
                combined_obj["prompt"] = prompt
        else:
            try:
                tags["prompt"] = json.dumps(prompt, ensure_ascii=False, separators=(",", ":"))
                combined_obj["prompt"] = prompt
            except Exception:
                pass

    if not tags:
        return None

    try:
        combined_json = json.dumps(combined_obj, ensure_ascii=False, separators=(",", ":"))
    except Exception:
        combined_json = json.dumps(tags, ensure_ascii=False, separators=(",", ":"))

    return {
        "tags": tags,
        "combined_json": combined_json,
    }


def _embed_mp3_id3v2_metadata(mp3_bytes: bytes, meta_bundle: dict | None) -> bytes:
    """Embed workflow/prompt as ID3v2.4 UTF-8 TXXX frames while preserving unrelated frames."""
    if not meta_bundle or not isinstance(meta_bundle, dict):
        return mp3_bytes
    tags = meta_bundle.get("tags")
    if not isinstance(tags, dict) or not tags:
        return mp3_bytes

    replace_keys = {str(k).strip().lower() for k in tags.keys()}
    preserved_frames: list[bytes] = []
    audio_body = mp3_bytes

    if len(mp3_bytes) >= 10 and mp3_bytes[:3] == b"ID3":
        ver_major = mp3_bytes[3]
        flags = mp3_bytes[5]
        tag_size = _decode_id3_synchsafe(mp3_bytes[6:10])
        footer_len = 10 if (flags & 0x10) else 0
        tag_end = 10 + tag_size + footer_len
        if tag_end <= len(mp3_bytes):
            audio_body = mp3_bytes[tag_end:]
            frames_data = mp3_bytes[10 : 10 + tag_size]
            has_unsync = bool(flags & 0x80)
            if not has_unsync and ver_major in (3, 4):
                pos = 0
                if flags & 0x40 and len(frames_data) >= 4:
                    if ver_major == 4:
                        ext_len = _decode_id3_synchsafe(frames_data[0:4])
                        pos = ext_len if ext_len >= 6 else 4 + ext_len
                    else:
                        ext_len = int.from_bytes(frames_data[0:4], "big")
                        pos = 4 + ext_len
                v23_legacy_ids = {
                    b"TYER", b"TDAT", b"TIME", b"TORY", b"TRDA",
                    b"TSIZ", b"EQUA", b"RVAD", b"IPLS",
                }
                while pos + 10 <= len(frames_data):
                    fid = frames_data[pos : pos + 4]
                    if fid == b"\x00\x00\x00\x00":
                        break
                    if not all((65 <= b <= 90) or (48 <= b <= 57) for b in fid):
                        break
                    size_raw = frames_data[pos + 4 : pos + 8]
                    fsize = _decode_id3_synchsafe(size_raw) if ver_major == 4 else int.from_bytes(size_raw, "big")
                    fflags = frames_data[pos + 8 : pos + 10]
                    if fsize < 0 or pos + 10 + fsize > len(frames_data):
                        break
                    fpayload = frames_data[pos + 10 : pos + 10 + fsize]
                    pos += 10 + fsize
                    if fid == b"TXXX":
                        desc_low = _extract_id3_txxx_desc(fpayload).strip().lower()
                        if desc_low in replace_keys:
                            continue
                    if ver_major == 3 and fid in v23_legacy_ids:
                        continue
                    if fsize <= 0x0FFFFFFF:
                        preserved_frames.append(fid + _encode_id3_synchsafe(fsize) + fflags + fpayload)

    tag_bytes = _build_id3v24_tag(tags, extra_frames=preserved_frames)
    if not tag_bytes:
        return mp3_bytes
    return tag_bytes + audio_body


def _embed_flac_vorbis_metadata(flac_bytes: bytes, meta_bundle: dict | None) -> bytes:
    """Embed workflow/prompt into FLAC METADATA_BLOCK_VORBIS_COMMENT (type 4)."""
    import struct

    if not meta_bundle or not isinstance(meta_bundle, dict):
        return flac_bytes
    tags = meta_bundle.get("tags")
    if not isinstance(tags, dict) or not tags:
        return flac_bytes
    if len(flac_bytes) < 4 or flac_bytes[:4] != b"fLaC":
        return flac_bytes

    pos = 4
    blocks: list[tuple[int, bytes]] = []
    while pos + 4 <= len(flac_bytes):
        b0 = flac_bytes[pos]
        is_last = bool(b0 & 0x80)
        btype = b0 & 0x7F
        blen = int.from_bytes(flac_bytes[pos + 1 : pos + 4], "big")
        if pos + 4 + blen > len(flac_bytes):
            return flac_bytes
        blocks.append((btype, flac_bytes[pos + 4 : pos + 4 + blen]))
        pos += 4 + blen
        if is_last:
            break

    if not blocks:
        return flac_bytes
    audio_frames = flac_bytes[pos:]
    replace_keys = {str(k).strip().lower() for k in tags.keys()}

    vendor = b"ComfyUI-jvXnodes"
    kept_comments: list[bytes] = []
    vc_idx: int | None = None

    new_blocks: list[tuple[int, bytes]] = []
    for btype, payload in blocks:
        if btype == 4:
            if vc_idx is None:
                vc_idx = len(new_blocks)
                new_blocks.append((4, b""))
            if len(payload) >= 8:
                vlen = struct.unpack("<I", payload[0:4])[0]
                cpos = 4 + vlen
                if cpos + 4 <= len(payload):
                    if payload[4:cpos]:
                        vendor = payload[4:cpos]
                    num_c = struct.unpack("<I", payload[cpos : cpos + 4])[0]
                    cpos += 4
                    for _ in range(num_c):
                        if cpos + 4 > len(payload):
                            break
                        clen = struct.unpack("<I", payload[cpos : cpos + 4])[0]
                        cpos += 4
                        if cpos + clen > len(payload):
                            break
                        raw_c = payload[cpos : cpos + clen]
                        cpos += clen
                        eq_i = raw_c.find(b"=")
                        if eq_i > 0:
                            c_key = raw_c[:eq_i].decode("utf-8", errors="ignore").strip().lower()
                            if c_key in replace_keys:
                                continue
                        kept_comments.append(raw_c)
        else:
            new_blocks.append((btype, payload))

    all_comments = list(kept_comments)
    for k, v in tags.items():
        all_comments.append(f"{k}={v}".encode("utf-8"))

    vc_parts = [struct.pack("<I", len(vendor)), vendor, struct.pack("<I", len(all_comments))]
    for raw_c in all_comments:
        vc_parts.append(struct.pack("<I", len(raw_c)))
        vc_parts.append(raw_c)
    new_vc_payload = b"".join(vc_parts)

    # FLAC metadata block length is 24-bit big-endian (max 16 MiB - 1)
    if len(new_vc_payload) > 0xFFFFFF:
        return flac_bytes

    if vc_idx is not None:
        new_blocks[vc_idx] = (4, new_vc_payload)
    else:
        insert_at = 1 if len(new_blocks) >= 1 and new_blocks[0][0] == 0 else 0
        new_blocks.insert(insert_at, (4, new_vc_payload))

    out_parts = [b"fLaC"]
    last_i = len(new_blocks) - 1
    for i, (btype, payload) in enumerate(new_blocks):
        hdr_b0 = (btype & 0x7F) | (0x80 if i == last_i else 0x00)
        out_parts.append(bytes([hdr_b0]) + len(payload).to_bytes(3, "big") + payload)
    out_parts.append(audio_frames)
    return b"".join(out_parts)


def _embed_wav_metadata(wav_bytes: bytes, meta_bundle: dict | None) -> bytes:
    """Embed workflow/prompt into WAV via both RIFF LIST/INFO/ICMT and RIFF 'id3 ' (ID3v2.4 TXXX)."""
    import struct

    if not meta_bundle or not isinstance(meta_bundle, dict):
        return wav_bytes
    tags = meta_bundle.get("tags")
    combined_json = str(meta_bundle.get("combined_json") or "")
    if not isinstance(tags, dict) or not tags:
        return wav_bytes
    if len(wav_bytes) < 12 or wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        return wav_bytes

    pos = 12
    chunks: list[tuple[bytes, bytes]] = []
    other_info_subs: list[tuple[bytes, bytes]] = []

    while pos + 8 <= len(wav_bytes):
        cid = wav_bytes[pos : pos + 4]
        csize = struct.unpack("<I", wav_bytes[pos + 4 : pos + 8])[0]
        if pos + 8 + csize > len(wav_bytes):
            break
        payload = wav_bytes[pos + 8 : pos + 8 + csize]
        pos += 8 + csize + (csize & 1)

        if cid in (b"id3 ", b"ID3 "):
            continue
        if cid == b"LIST" and len(payload) >= 4 and payload[:4] == b"INFO":
            spos = 4
            while spos + 8 <= len(payload):
                scid = payload[spos : spos + 4]
                scsize = struct.unpack("<I", payload[spos + 4 : spos + 8])[0]
                if spos + 8 + scsize > len(payload):
                    break
                spayload = payload[spos + 8 : spos + 8 + scsize]
                spos += 8 + scsize + (scsize & 1)
                if scid != b"ICMT":
                    other_info_subs.append((scid, spayload))
            continue
        chunks.append((cid, payload))

    if not chunks:
        return wav_bytes

    # 1. RIFF LIST/INFO with ICMT containing combined JSON (compatible with ffprobe/ffmpeg comment tag)
    if combined_json:
        info_parts = [b"INFO"]
        for scid, spayload in other_info_subs:
            pad = b"\x00" if (len(spayload) & 1) == 1 else b""
            info_parts.append(scid + struct.pack("<I", len(spayload)) + spayload + pad)
        icmt_data = combined_json.encode("utf-8") + b"\x00"
        icmt_pad = b"\x00" if (len(icmt_data) & 1) == 1 else b""
        info_parts.append(b"ICMT" + struct.pack("<I", len(icmt_data)) + icmt_data + icmt_pad)
        chunks.append((b"LIST", b"".join(info_parts)))

    # 2. RIFF 'id3 ' chunk with ID3v2.4 UTF-8 TXXX frames (prompt, workflow, etc.)
    id3_bytes = _build_id3v24_tag(tags)
    if id3_bytes:
        chunks.append((b"id3 ", id3_bytes))

    body_parts = [b"WAVE"]
    for cid, payload in chunks:
        pad = b"\x00" if (len(payload) & 1) == 1 else b""
        body_parts.append(cid + struct.pack("<I", len(payload)) + payload + pad)
    body = b"".join(body_parts)
    if len(body) > 0xFFFFFFFF:
        return wav_bytes
    return b"RIFF" + struct.pack("<I", len(body)) + body


def _encode_audio_file_bytes(
    waveform_cs: np.ndarray,
    sample_rate: int,
    fmt: str = "wav",
    wav_codec: str = "pcm_s16le",
    flac_bit_depth: int = 16,
    flac_compression: int = 5,
    mp3_mode: str = "cbr",
    mp3_bitrate: str = "192k",
    mp3_vbr_quality: int = 2,
    metadata: dict | None = None,
) -> tuple[bytes, str, str, str]:
    import io
    import subprocess
    import threading

    f = str(fmt or "wav").strip().lower()
    if f not in ("wav", "flac", "mp3"):
        f = "wav"
    sr = max(8000, int(sample_rate or 44100))
    if f == "wav":
        data, label = _build_wav_bytes_ex(waveform_cs, sr, wav_codec=wav_codec)
        if metadata:
            data = _embed_wav_metadata(data, metadata)
        return data, "wav", "audio/wav", label

    fl_bits = 24 if int(flac_bit_depth or 16) >= 24 else 16
    fl_comp = max(0, min(8, int(flac_compression if flac_compression is not None else 5)))
    m_mode = "vbr" if str(mp3_mode or "cbr").strip().lower() == "vbr" else "cbr"
    valid_brs = {"128k": 128000, "160k": 160000, "192k": 192000, "256k": 256000, "320k": 320000}
    br_str = str(mp3_bitrate or "192k").strip().lower()
    if br_str not in valid_brs:
        br_str = "192k"
    vbr_q = max(0, min(9, int(mp3_vbr_quality if mp3_vbr_quality is not None else 2)))

    mp3_valid_srs = (8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000)
    mp3_target_sr = sr if sr in mp3_valid_srs else (48000 if sr > 44100 else 44100)
    detail_label = f"FLAC {fl_bits}-bit Lv{fl_comp}" if f == "flac" else (f"MP3 VBR V{vbr_q}" if m_mode == "vbr" else f"MP3 CBR {br_str}")
    mime_type = "audio/flac" if f == "flac" else "audio/mpeg"

    def _apply_meta(raw_bytes: bytes) -> bytes:
        if not metadata:
            return raw_bytes
        if f == "flac":
            return _embed_flac_vorbis_metadata(raw_bytes, metadata)
        return _embed_mp3_id3v2_metadata(raw_bytes, metadata)

    meta_tags = metadata.get("tags") if isinstance(metadata, dict) and isinstance(metadata.get("tags"), dict) else None

    ffmpeg_exe = _find_ffmpeg_executable()
    if ffmpeg_exe:
        cpu_threads = _get_ffmpeg_cpu_threads(4)
        in_wav_bytes, _ = _build_wav_bytes_ex(waveform_cs, sr, wav_codec="pcm_s24le" if (f == "flac" and fl_bits == 24) else "pcm_f32le")
        tmp_meta_path = _write_ffmetadata_temp_file(meta_tags) if (f == "mp3" and meta_tags) else None
        cmd = [ffmpeg_exe, "-y", "-hide_banner", "-loglevel", "error", "-threads", str(cpu_threads), "-f", "wav", "-i", "pipe:0"]
        if tmp_meta_path is not None:
            cmd.extend(["-f", "ffmetadata", "-i", tmp_meta_path])
        if f == "flac":
            cmd.extend(["-c:a", "flac", "-compression_level", str(fl_comp), "-sample_fmt", "s32" if fl_bits == 24 else "s16", "-f", "flac", "pipe:1"])
        else:
            cmd.extend([
                "-c:a", "libmp3lame",
                "-ar", str(mp3_target_sr),
                "-q:a" if m_mode == "vbr" else "-b:a",
                str(vbr_q) if m_mode == "vbr" else br_str,
                "-id3v2_version", "4",
                "-write_id3v1", "0",
            ])
            if tmp_meta_path is not None:
                cmd.extend(["-map_metadata", "1"])
            cmd.extend(["-f", "mp3", "pipe:1"])
        proc = None
        try:
            proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            out_chunks: list[bytes] = []
            err_chunks: list[bytes] = []

            def _rp(p, b):
                try:
                    d = p.read()
                    if d:
                        b.append(d)
                except Exception:
                    pass

            t_o = threading.Thread(target=_rp, args=(proc.stdout, out_chunks), daemon=True)
            t_e = threading.Thread(target=_rp, args=(proc.stderr, err_chunks), daemon=True)
            t_o.start()
            t_e.start()
            assert proc.stdin is not None
            proc.stdin.write(in_wav_bytes)
            proc.stdin.close()
            proc.wait(timeout=180)
            t_o.join(timeout=5)
            t_e.join(timeout=5)
            del in_wav_bytes
            encoded = b"".join(out_chunks)
            if proc.returncode == 0 and len(encoded) > 0:
                if f == "mp3" and tmp_meta_path is not None and encoded[:3] == b"ID3" and b"TXXX" in encoded[: min(len(encoded), 262144)]:
                    return encoded, f, mime_type, detail_label
                return _apply_meta(encoded), f, mime_type, detail_label
        except Exception:
            if proc is not None and proc.poll() is None:
                try:
                    proc.kill()
                except Exception:
                    pass
        finally:
            if tmp_meta_path and os.path.isfile(tmp_meta_path):
                try:
                    os.remove(tmp_meta_path)
                except Exception:
                    pass

    if HAS_AV and av is not None:
        arr = np.asarray(waveform_cs, dtype=np.float32)
        if arr.ndim == 1:
            arr = arr[np.newaxis, :]
        if arr.shape[0] > 2:
            arr = arr[:2, :]
        layout = "mono" if int(arr.shape[0]) == 1 else "stereo"
        total_samples = int(arr.shape[1])
        for codec_name in (("flac",) if f == "flac" else ("libmp3lame", "mp3")):
            buf = io.BytesIO()
            container = None
            try:
                container = av.open(buf, mode="w", format=f)
                if f == "mp3" and meta_tags:
                    for mk, mv in meta_tags.items():
                        container.metadata[str(mk)] = str(mv)
                out_sr = mp3_target_sr if f == "mp3" else sr
                stream = container.add_stream(codec_name, rate=out_sr)
                try:
                    stream.layout = layout
                except Exception:
                    pass
                if f == "flac":
                    stream.options = {"compression_level": str(fl_comp)}
                    resamp_fmt = "s32" if fl_bits == 24 else "s16"
                else:
                    if m_mode == "vbr":
                        stream.options = {"q:a": str(vbr_q)}
                    else:
                        stream.bit_rate = int(valid_brs[br_str])
                    resamp_fmt = "fltp"
                resampler = av.AudioResampler(format=resamp_fmt, layout=layout, rate=out_sr)
                a_chunk = max(1024, int(sr // 4))
                pts_cursor = 0
                for start_i in range(0, total_samples, a_chunk):
                    seg = np.ascontiguousarray(arr[:, start_i : start_i + a_chunk], dtype=np.float32)
                    af = av.AudioFrame.from_ndarray(seg, format="fltp", layout=layout)
                    af.sample_rate = sr
                    af.pts = pts_cursor
                    pts_cursor += int(seg.shape[1])
                    for r_af in resampler.resample(af):
                        for pkt in stream.encode(r_af):
                            container.mux(pkt)
                for r_af in resampler.resample(None):
                    for pkt in stream.encode(r_af):
                        container.mux(pkt)
                for pkt in stream.encode(None):
                    container.mux(pkt)
                container.close()
                container = None
                encoded = buf.getvalue()
                if len(encoded) > 0:
                    if f == "mp3" and meta_tags and encoded[:3] == b"ID3" and b"TXXX" in encoded[: min(len(encoded), 262144)]:
                        return encoded, f, mime_type, detail_label
                    return _apply_meta(encoded), f, mime_type, detail_label
            except Exception:
                if container is not None:
                    try:
                        container.close()
                    except Exception:
                        pass

    if f == "flac":
        try:
            import soundfile as sf
            buf = io.BytesIO()
            arr = np.asarray(waveform_cs, dtype=np.float32)
            if arr.ndim == 1:
                arr = arr[np.newaxis, :]
            sf.write(buf, arr.T, sr, format="FLAC", subtype="PCM_24" if fl_bits == 24 else "PCM_16")
            encoded = buf.getvalue()
            if len(encoded) > 0:
                return _apply_meta(encoded), "flac", mime_type, detail_label
        except Exception:
            pass

    raise RuntimeError(f"Unable to encode audio as {f.upper()} (neither ffmpeg nor PyAV codec available).")


def _register_audio_player_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_audio_player_routes_registered", False):
        return

    @routes.get("/jvx_audio_player/stream")
    async def jvx_audio_player_stream(request):
        cid = request.query.get("id", "").strip()
        entry = _AUDIO_PLAYER_CACHE.get(cid)
        if not entry:
            return web.Response(status=404, text="Audio preview cache expired")
        wav_bytes = entry.get("preview_wav")
        if not wav_bytes:
            wf_np = entry.get("waveform_np")
            sr = int(entry.get("sample_rate") or 44100)
            if wf_np is None:
                return web.Response(status=404, text="Audio data missing")
            wav_bytes, _ = await asyncio.to_thread(_build_wav_bytes_ex, wf_np, sr, "pcm_s16le")
            entry["preview_wav"] = wav_bytes
        total_len = len(wav_bytes)
        range_header = request.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            try:
                spec = range_header[6:].split(",")[0].strip()
                s_s, e_s = spec.split("-", 1)
                start = max(0, min(int(s_s) if s_s else 0, total_len - 1))
                end = max(start, min(int(e_s) if e_s else total_len - 1, total_len - 1))
                chunk = wav_bytes[start : end + 1]
                return web.Response(
                    status=206, body=chunk, content_type="audio/wav",
                    headers={"Accept-Ranges": "bytes", "Content-Range": f"bytes {start}-{end}/{total_len}", "Content-Length": str(len(chunk)), "Cache-Control": "public, max-age=3600"},
                )
            except Exception:
                pass
        return web.Response(body=wav_bytes, content_type="audio/wav", headers={"Accept-Ranges": "bytes", "Content-Length": str(total_len), "Cache-Control": "public, max-age=3600"})

    @routes.get("/jvx_audio_player/latest")
    async def jvx_audio_player_latest(request):
        req_nid = request.query.get("node_id", "").strip()
        force_any = request.query.get("any", "").strip().lower() in ("1", "true", "yes")
        chosen_cid, chosen_entry = None, None
        if req_nid and not force_any:
            for cid in reversed(_AUDIO_PLAYER_CACHE_ORDER):
                entry = _AUDIO_PLAYER_CACHE.get(cid)
                if not isinstance(entry, dict): continue
                enid = str(entry.get("node_id") or "").strip()
                if enid and (enid == req_nid or enid.endswith(f":{req_nid}") or req_nid.endswith(f":{enid}")):
                    chosen_cid, chosen_entry = cid, entry
                    break
        if chosen_entry is None and force_any:
            for cid in reversed(_AUDIO_PLAYER_CACHE_ORDER):
                entry = _AUDIO_PLAYER_CACHE.get(cid)
                if isinstance(entry, dict):
                    chosen_cid, chosen_entry = cid, entry
                    break
        if not chosen_cid or not chosen_entry:
            return web.json_response({"ok": False, "item": None})
        return web.json_response({"ok": True, "item": {
            "cache_id": chosen_cid,
            "sample_rate": int(chosen_entry.get("sample_rate") or 44100),
            "channels": int(chosen_entry.get("channels") or 1),
            "duration": float(chosen_entry.get("duration") or 0.0),
            "num_samples": int(chosen_entry.get("num_samples") or 0),
            "peaks": chosen_entry.get("peaks") or [],
        }}, headers={"Cache-Control": "no-store"})

    @routes.post("/jvx_audio_player/save")
    async def jvx_audio_player_save(request):
        try: payload = await request.json()
        except Exception: payload = {}
        cid = str(payload.get("cache_id") or "").strip()
        entry = _AUDIO_PLAYER_CACHE.get(cid)
        if not entry or entry.get("waveform_np") is None:
            return web.json_response({"ok": False, "error": "Audio cache expired. Re-run the workflow."}, status=404)
        try:
            meta_bundle = entry.get("metadata")
            encoded, ext, _, detail = await asyncio.to_thread(
                _encode_audio_file_bytes, entry["waveform_np"], int(entry.get("sample_rate") or 44100),
                str(payload.get("format") or "wav"), str(payload.get("wav_codec") or "pcm_s16le"),
                int(payload.get("flac_bit_depth") or 16), int(payload.get("flac_compression") if payload.get("flac_compression") is not None else 5),
                str(payload.get("mp3_mode") or "cbr"), str(payload.get("mp3_bitrate") or "192k"),
                int(payload.get("mp3_vbr_quality") if payload.get("mp3_vbr_quality") is not None else 2),
                meta_bundle,
            )
            if meta_bundle and ext in ("flac", "mp3"):
                detail = f"{detail} • wf"
            prefix = str(payload.get("filename_prefix") or "audio/jvx_audio").strip() or "audio/jvx_audio"
            full_folder, stem, counter, subfolder, _ = folder_paths.get_save_image_path(prefix, folder_paths.get_output_directory(), 0, 0)
            os.makedirs(full_folder, exist_ok=True)
            out_name = f"{stem}_{counter:05}_.{ext}"
            with open(os.path.join(full_folder, out_name), "wb") as fp:
                fp.write(encoded)
            sz = len(encoded)
            del encoded
            return web.json_response({"ok": True, "filename": out_name, "subfolder": subfolder, "size_bytes": sz, "format": ext, "detail": detail})
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=500)

    @routes.get("/jvx_audio_player/download")
    async def jvx_audio_player_download(request):
        cid = request.query.get("id", "").strip()
        entry = _AUDIO_PLAYER_CACHE.get(cid)
        if not entry or entry.get("waveform_np") is None:
            return web.Response(status=404, text="Audio cache expired")
        q = request.query
        raw_prefix = q.get("prefix", "jvx_audio").strip()
        base_stem = os.path.basename(raw_prefix.replace("\\", "/")) or "jvx_audio"
        safe_stem = "".join(ch if ch.isalnum() or ch in ("_", "-") else "_" for ch in base_stem).strip("_") or "jvx_audio"
        try:
            encoded, ext, mime_type, _ = await asyncio.to_thread(
                _encode_audio_file_bytes, entry["waveform_np"], int(entry.get("sample_rate") or 44100),
                q.get("format", "wav"), q.get("wav_codec", "pcm_s16le"),
                int(q.get("flac_bit_depth", "16") or 16), int(q.get("flac_compression", "5") or 5),
                q.get("mp3_mode", "cbr"), q.get("mp3_bitrate", "192k"), int(q.get("mp3_vbr_quality", "2") or 2),
                entry.get("metadata"),
            )
            dl_name = f"{safe_stem}_{cid[:6]}.{ext}"
            return web.Response(body=encoded, content_type=mime_type, headers={"Content-Disposition": f'attachment; filename="{dl_name}"', "Content-Length": str(len(encoded)), "Cache-Control": "no-store"})
        except Exception as e:
            return web.Response(status=500, text=str(e))

    @routes.post("/jvx_audio_player/open")
    async def jvx_audio_player_open(request):
        try: payload = await request.json()
        except Exception: payload = {}
        target = _resolve_saved_output_video_path(str(payload.get("filename") or "").strip(), str(payload.get("subfolder") or "").strip())
        if not target:
            return web.json_response({"ok": False, "error": "Invalid output path"}, status=400)
        ok, msg = _open_path_in_os(target, str(payload.get("action") or "player").strip().lower())
        return web.json_response({"ok": True} if ok else {"ok": False, "error": msg}, status=200 if ok else 404)

    routes.__jvx_audio_player_routes_registered = True


_register_audio_player_routes()


class AudioPlayerNode:
    CATEGORY = "jvX / Preview"
    FUNCTION = "play_audio"
    RETURN_TYPES = ()
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"audio": ("AUDIO",)},
            "hidden": {"unique_id": "UNIQUE_ID", "prompt": "PROMPT", "extra_pnginfo": "EXTRA_PNGINFO"},
        }

    def play_audio(self, audio, unique_id=None, prompt=None, extra_pnginfo=None):
        import uuid
        audio_np, audio_sr = _extract_audio_numpy(audio)
        if audio_np is None or audio_np.shape[1] <= 0:
            return {"ui": {"jvx_audio_player": []}}
        channels, num_samples = int(audio_np.shape[0]), int(audio_np.shape[1])
        duration = round(float(num_samples) / float(max(1, audio_sr)), 4)
        peaks = _compute_waveform_peaks_list(audio_np, bins=480)
        preview_wav, _ = _build_wav_bytes_ex(audio_np, audio_sr, wav_codec="pcm_s16le")
        saved_metadata = _collect_audio_player_metadata(prompt, extra_pnginfo)
        cache_id = uuid.uuid4().hex[:12]
        _store_audio_player_cache(cache_id, {
            "waveform_np": audio_np, "sample_rate": int(audio_sr), "channels": channels,
            "num_samples": num_samples, "duration": duration, "peaks": peaks,
            "preview_wav": preview_wav, "node_id": str(unique_id) if unique_id is not None else "",
            "metadata": saved_metadata,
        })
        return {"ui": {"jvx_audio_player": [{
            "cache_id": cache_id, "sample_rate": int(audio_sr), "channels": channels,
            "num_samples": num_samples, "duration": duration, "peaks": peaks,
        }]}}




# =============================================================================
# jvX-Image Saver (Preview-First Image/Vector Viewer & Multi-Format Exporter)
# =============================================================================

_IMAGE_SAVER_CACHE: dict[str, dict] = {}
_IMAGE_SAVER_CACHE_ORDER: list[str] = []
_IMAGE_SAVER_MAX_CACHE = 6
_IMAGE_SAVER_MAX_RAW_CACHE = 2
_IMAGE_SAVER_THUMB_MAX_DIM = 220
_IMAGE_SAVER_VIEW_MAX_DIM = 2048


def _store_image_saver_cache(cache_id: str, entry: dict) -> None:
    freed = False
    if cache_id in _IMAGE_SAVER_CACHE:
        freed = True
        try:
            _IMAGE_SAVER_CACHE_ORDER.remove(cache_id)
        except ValueError:
            pass
    _IMAGE_SAVER_CACHE[cache_id] = entry
    _IMAGE_SAVER_CACHE_ORDER.append(cache_id)
    while len(_IMAGE_SAVER_CACHE_ORDER) > _IMAGE_SAVER_MAX_CACHE:
        oldest = _IMAGE_SAVER_CACHE_ORDER.pop(0)
        _IMAGE_SAVER_CACHE.pop(oldest, None)
        freed = True
    if len(_IMAGE_SAVER_CACHE_ORDER) > _IMAGE_SAVER_MAX_RAW_CACHE:
        for older_id in _IMAGE_SAVER_CACHE_ORDER[:-_IMAGE_SAVER_MAX_RAW_CACHE]:
            older_entry = _IMAGE_SAVER_CACHE.get(older_id)
            if isinstance(older_entry, dict) and older_entry.get("images_f32") is not None:
                older_entry["images_f32"] = None
                freed = True
    if freed:
        gc.collect()


def _expand_image_prefix_tokens(prefix: str) -> str:
    """Expand %date:format% tokens in filename_prefix (compatible with ComfyUI SaveImage)."""
    import datetime
    import re

    text = str(prefix or "ComfyUI").strip() or "ComfyUI"
    now = datetime.datetime.now()

    def _repl(match):
        fmt = match.group(1) or "yyyy-MM-dd"
        out = fmt
        out = out.replace("yyyy", f"{now.year:04d}")
        out = out.replace("yy", f"{now.year % 100:02d}")
        out = out.replace("MM", f"{now.month:02d}")
        out = out.replace("dd", f"{now.day:02d}")
        out = out.replace("hh", f"{now.hour:02d}")
        out = out.replace("HH", f"{now.hour:02d}")
        out = out.replace("mm", f"{now.minute:02d}")
        out = out.replace("ss", f"{now.second:02d}")
        return out

    return re.sub(r"%date:([^%]+)%", _repl, text)


def _collect_image_saver_metadata(prompt, extra_pnginfo) -> dict | None:
    """Collect ASCII-safe ComfyUI workflow/prompt metadata respecting --disable-metadata."""
    disable_meta = False
    try:
        from comfy.cli_args import args as _comfy_cli_args
        disable_meta = bool(getattr(_comfy_cli_args, "disable_metadata", False))
    except Exception:
        disable_meta = False
    if disable_meta:
        return None

    tags: dict[str, str] = {}
    if isinstance(extra_pnginfo, dict):
        for k, v in extra_pnginfo.items():
            if v is None:
                continue
            key = str(k).strip()
            if not key:
                continue
            if isinstance(v, str):
                try:
                    parsed_v = json.loads(v)
                    tags[key] = json.dumps(parsed_v, ensure_ascii=True, separators=(",", ":"))
                except Exception:
                    tags[key] = v
            else:
                try:
                    tags[key] = json.dumps(v, ensure_ascii=True, separators=(",", ":"))
                except Exception:
                    pass

    if prompt is not None:
        if isinstance(prompt, str):
            try:
                parsed_p = json.loads(prompt)
                tags["prompt"] = json.dumps(parsed_p, ensure_ascii=True, separators=(",", ":"))
            except Exception:
                tags["prompt"] = prompt
        else:
            try:
                tags["prompt"] = json.dumps(prompt, ensure_ascii=True, separators=(",", ":"))
            except Exception:
                pass

    if not tags:
        return None

    return {
        "tags": tags,
        "prompt": prompt,
        "extra_pnginfo": extra_pnginfo if isinstance(extra_pnginfo, dict) else None,
    }


def _extract_svg_strings(svg_obj) -> list[str]:
    """Normalize ComfyUI SVG objects (with .data of BytesIO/bytes/str), strings, or lists into list[str]."""
    if svg_obj is None:
        return []

    if hasattr(svg_obj, "data"):
        raw_items = getattr(svg_obj, "data")
    elif isinstance(svg_obj, dict) and "data" in svg_obj:
        raw_items = svg_obj["data"]
    else:
        raw_items = svg_obj

    if not isinstance(raw_items, (list, tuple)):
        raw_items = [raw_items]

    out: list[str] = []
    for item in raw_items:
        if item is None:
            continue
        text = ""
        if hasattr(item, "getvalue"):
            try:
                val = item.getvalue()
                text = val.decode("utf-8", errors="replace") if isinstance(val, (bytes, bytearray)) else str(val)
            except Exception:
                text = ""
        elif hasattr(item, "read"):
            try:
                pos = item.tell() if hasattr(item, "tell") else None
                if hasattr(item, "seek"):
                    item.seek(0)
                val = item.read()
                if pos is not None and hasattr(item, "seek"):
                    item.seek(pos)
                text = val.decode("utf-8", errors="replace") if isinstance(val, (bytes, bytearray)) else str(val)
            except Exception:
                text = ""
        elif isinstance(item, (bytes, bytearray)):
            text = bytes(item).decode("utf-8", errors="replace")
        elif isinstance(item, str):
            text = item
        if text and "<svg" in text.lower():
            out.append(text)
    return out


def _probe_svg_dimensions(svg_text: str) -> tuple[int, int]:
    """Extract approximate width/height from SVG viewBox or width/height attributes."""
    import re

    m_vb = re.search(r'viewBox\s*=\s*["\']\s*[-+]?[\d.]+\s+[-+]?[\d.]+\s+([\d.]+)\s+([\d.]+)\s*["\']', svg_text, re.IGNORECASE)
    if m_vb:
        try:
            w = int(round(float(m_vb.group(1))))
            h = int(round(float(m_vb.group(2))))
            if w > 0 and h > 0:
                return w, h
        except ValueError:
            pass
    m_w = re.search(r'\bwidth\s*=\s*["\']\s*([\d.]+)', svg_text, re.IGNORECASE)
    m_h = re.search(r'\bheight\s*=\s*["\']\s*([\d.]+)', svg_text, re.IGNORECASE)
    if m_w and m_h:
        try:
            w = int(round(float(m_w.group(1))))
            h = int(round(float(m_h.group(1))))
            if w > 0 and h > 0:
                return w, h
        except ValueError:
            pass
    return 0, 0


def _embed_svg_workflow_metadata(svg_text: str, metadata: dict | None) -> str:
    """Embed workflow/prompt JSON inside an SVG <metadata> element safely using CDATA."""
    import re

    if not metadata or not isinstance(metadata, dict):
        return svg_text
    tags = metadata.get("tags")
    if not isinstance(tags, dict) or not tags:
        return svg_text
    try:
        payload = json.dumps(tags, ensure_ascii=True, separators=(",", ":"))
    except Exception:
        return svg_text
    safe_payload = payload.replace("]]>", "]]]]><![CDATA[>")
    meta_block = f'\n<metadata id="comfyui-metadata"><![CDATA[{safe_payload}]]></metadata>\n'

    cleaned = re.sub(r'\s*<metadata\s+id="comfyui-metadata"[^>]*>.*?</metadata>\s*', "\n", svg_text, flags=re.IGNORECASE | re.DOTALL)
    close_idx = cleaned.lower().rfind("</svg>")
    if close_idx >= 0:
        return cleaned[:close_idx] + meta_block + cleaned[close_idx:]
    return cleaned + meta_block


def _apply_image_channels_f32(img_hwc: np.ndarray, channels_mode: str = "auto") -> np.ndarray:
    """Adjust [H, W, C] float32 image to requested channel mode (auto / grayscale / RGB / RGBA)."""
    arr = np.asarray(img_hwc, dtype=np.float32)
    if arr.ndim == 2:
        arr = arr[:, :, np.newaxis]
    c = int(arr.shape[2])
    mode = str(channels_mode or "auto").strip().lower()
    if mode == "grayscale":
        if c == 1:
            return arr
        luma = 0.2126 * arr[:, :, 0] + 0.7152 * arr[:, :, 1] + 0.0722 * arr[:, :, 2]
        return luma[:, :, np.newaxis].astype(np.float32, copy=False)
    if mode == "rgb":
        if c >= 3:
            return arr[:, :, :3]
        return np.repeat(arr[:, :, :1], 3, axis=2)
    if mode == "rgba":
        if c >= 4:
            return arr[:, :, :4]
        rgb = arr[:, :, :3] if c >= 3 else np.repeat(arr[:, :, :1], 3, axis=2)
        alpha = np.ones((arr.shape[0], arr.shape[1], 1), dtype=np.float32)
        return np.concatenate([rgb, alpha], axis=2)
    if c in (1, 3, 4):
        return arr
    if c > 4:
        return arr[:, :, :4]
    return np.repeat(arr[:, :, :1], 3, axis=2)


def _inject_png_text_chunks(png_bytes: bytes, tags: dict[str, str] | None) -> bytes:
    """Insert or replace PNG tEXt chunks (prompt, workflow, etc.) cleanly with CRC32."""
    import struct
    import zlib

    if not tags or not isinstance(tags, dict):
        return png_bytes
    sig = b"\x89PNG\r\n\x1a\n"
    if len(png_bytes) < 24 or png_bytes[:8] != sig:
        return png_bytes

    replace_keys = {str(k).strip().lower() for k in tags.keys() if str(k).strip()}
    chunks: list[tuple[bytes, bytes]] = []
    pos = 8
    while pos + 12 <= len(png_bytes):
        clen = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
        ctype = png_bytes[pos + 4 : pos + 8]
        if pos + 12 + clen > len(png_bytes):
            return png_bytes
        cdata = png_bytes[pos + 8 : pos + 8 + clen]
        pos += 12 + clen
        if ctype == b"tEXt":
            nul = cdata.find(b"\x00")
            if nul > 0:
                k_low = cdata[:nul].decode("latin-1", errors="ignore").strip().lower()
                if k_low in replace_keys:
                    continue
        chunks.append((ctype, cdata))
        if ctype == b"IEND":
            break

    if not chunks or chunks[0][0] != b"IHDR":
        return png_bytes

    text_chunks: list[tuple[bytes, bytes]] = []
    for k, v in tags.items():
        key_s = str(k).strip()
        if not key_s:
            continue
        key_b = key_s.encode("latin-1", errors="ignore")[:79]
        if not key_b:
            continue
        val_b = str(v).encode("latin-1", errors="ignore")
        text_chunks.append((b"tEXt", key_b + b"\x00" + val_b))

    new_chunks = [chunks[0]] + text_chunks + chunks[1:]
    out_parts = [sig]
    for ctype, cdata in new_chunks:
        crc = zlib.crc32(ctype + cdata) & 0xFFFFFFFF
        out_parts.append(struct.pack(">I", len(cdata)) + ctype + cdata + struct.pack(">I", crc))
    return b"".join(out_parts)


def _encode_png_16bit_bytes(img_hwc: np.ndarray, tags: dict[str, str] | None = None, compress_level: int = 4) -> bytes:
    """Pure-Python 16-bit PNG encoder supporting L (1ch), RGB (3ch), and RGBA (4ch) with tEXt metadata."""
    import struct
    import zlib

    arr = np.clip(np.nan_to_num(img_hwc, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    h, w, c = int(arr.shape[0]), int(arr.shape[1]), int(arr.shape[2])
    if c == 1:
        color_type = 0
    elif c == 4:
        color_type = 6
    else:
        arr = arr[:, :, :3] if c >= 3 else np.repeat(arr[:, :, :1], 3, axis=2)
        c = 3
        color_type = 2

    u16_be = np.ascontiguousarray(np.rint(arr * 65535.0), dtype=">u2")
    raw_rows = u16_be.view(np.uint8).reshape(h, w * c * 2)
    filter_col = np.zeros((h, 1), dtype=np.uint8)
    scanlines = np.concatenate([filter_col, raw_rows], axis=1)
    compressed = zlib.compress(scanlines.tobytes(), level=max(0, min(9, int(compress_level))))

    def _chunk(ctype: bytes, cdata: bytes) -> bytes:
        crc = zlib.crc32(ctype + cdata) & 0xFFFFFFFF
        return struct.pack(">I", len(cdata)) + ctype + cdata + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", w, h, 16, color_type, 0, 0, 0)
    parts = [b"\x89PNG\r\n\x1a\n", _chunk(b"IHDR", ihdr)]
    if isinstance(tags, dict):
        for k, v in tags.items():
            key_s = str(k).strip()
            if not key_s:
                continue
            key_b = key_s.encode("latin-1", errors="ignore")[:79]
            if not key_b:
                continue
            val_b = str(v).encode("latin-1", errors="ignore")
            parts.append(_chunk(b"tEXt", key_b + b"\x00" + val_b))
    parts.append(_chunk(b"IDAT", compressed))
    parts.append(_chunk(b"IEND", b""))
    return b"".join(parts)


def _build_pil_exif_for_workflow(tags: dict[str, str] | None, max_bytes: int | None = None) -> bytes | None:
    """Build ComfyUI-compatible EXIF bytes (0x010f Prompt:..., 0x010e Workflow:...)."""
    if not isinstance(tags, dict) or not tags:
        return None
    try:
        exif = Image.Exif()
        has_any = False
        if "prompt" in tags:
            exif[0x010F] = f"Prompt:{tags['prompt']}"
            has_any = True
        if "workflow" in tags:
            exif[0x010E] = f"Workflow:{tags['workflow']}"
            has_any = True
        if not has_any:
            return None
        raw = exif.tobytes()
        if max_bytes is not None and len(raw) > max_bytes:
            return None
        return raw
    except Exception:
        return None


def _encode_preview_image_png_bytes(img_hwc: np.ndarray, max_dim: int = _IMAGE_SAVER_VIEW_MAX_DIM) -> bytes:
    """Encode [H, W, C] float32 image to fast preview PNG/JPEG bytes for browser display."""
    import io

    arr = np.clip(np.nan_to_num(img_hwc, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    if arr.ndim == 2:
        arr = arr[:, :, np.newaxis]
    h, w, c = int(arr.shape[0]), int(arr.shape[1]), int(arr.shape[2])
    u8 = np.ascontiguousarray(np.rint(arr * 255.0), dtype=np.uint8)
    if c == 1:
        pil_im = Image.fromarray(u8[:, :, 0], mode="L")
    elif c >= 4:
        pil_im = Image.fromarray(u8[:, :, :4], mode="RGBA")
    else:
        pil_im = Image.fromarray(u8[:, :, :3], mode="RGB")

    max_side = max(h, w)
    if max_dim > 0 and max_side > max_dim:
        scale = float(max_dim) / float(max_side)
        nw = max(1, int(round(w * scale)))
        nh = max(1, int(round(h * scale)))
        pil_im = pil_im.resize((nw, nh), Image.Resampling.LANCZOS if max_dim <= 300 else Image.Resampling.BILINEAR)

    buf = io.BytesIO()
    if pil_im.mode == "RGBA":
        pil_im.save(buf, format="PNG", compress_level=1)
    elif max_dim <= 300:
        pil_im.convert("RGB").save(buf, format="JPEG", quality=84)
    else:
        pil_im.save(buf, format="PNG", compress_level=1)
    return buf.getvalue()


def _encode_ico_bytes(img_hwc: np.ndarray, ico_sizes_mode: str = "multi") -> tuple[bytes, str, str, str, bool]:
    """Encode float32 [H, W, C] image to Windows ICO (multi-size 16-256 or single square size)."""
    import io

    arr = _apply_image_channels_f32(img_hwc, "rgba")
    arr_clamped = np.clip(np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    u8 = np.ascontiguousarray(np.rint(arr_clamped * 255.0), dtype=np.uint8)
    pil_im = Image.fromarray(u8[:, :, :4], mode="RGBA")

    w, h = pil_im.size
    if w != h:
        side = max(w, h)
        sq = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        sq.paste(pil_im, ((side - w) // 2, (side - h) // 2))
        pil_im = sq

    mode = str(ico_sizes_mode or "multi").strip().lower()
    single_map = {
        "256": [(256, 256)],
        "128": [(128, 128)],
        "64": [(64, 64)],
        "48": [(48, 48)],
        "32": [(32, 32)],
        "16": [(16, 16)],
    }
    if mode in single_map:
        sizes = single_map[mode]
        label = f"ICO {mode}px"
    else:
        sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
        label = "ICO 16–256px"

    max_sz = sizes[-1][0]
    if pil_im.size[0] != max_sz:
        pil_im = pil_im.resize((max_sz, max_sz), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    pil_im.save(buf, format="ICO", sizes=sizes)
    return buf.getvalue(), "ico", "image/x-icon", label, False


def _encode_animated_gif_bytes(
    frames_bhwc: torch.Tensor,
    indices: list[int],
    fps: float = 12.0,
    loop_count: int = 0,
) -> tuple[bytes, str, str, str, bool]:
    """Encode selected batch frames to an animated GIF."""
    import io

    safe_fps = max(0.5, min(60.0, float(fps or 12.0)))
    duration_ms = max(16, int(round(1000.0 / safe_fps)))
    safe_loop = max(0, min(1000, int(loop_count or 0)))

    pil_frames: list[Image.Image] = []
    for idx in indices:
        arr = np.clip(np.nan_to_num(frames_bhwc[idx].numpy(), nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
        if arr.ndim == 2:
            arr = arr[:, :, np.newaxis]
        rgb = arr[:, :, :3] if arr.shape[2] >= 3 else np.repeat(arr[:, :, :1], 3, axis=2)
        u8 = np.ascontiguousarray(np.rint(rgb * 255.0), dtype=np.uint8)
        pil_frames.append(Image.fromarray(u8, mode="RGB").convert("P", palette=Image.Palette.ADAPTIVE, colors=256))

    if not pil_frames:
        raise RuntimeError("No frames to encode as GIF.")

    buf = io.BytesIO()
    if len(pil_frames) == 1:
        pil_frames[0].save(buf, format="GIF", optimize=True)
        lbl = "GIF"
    else:
        pil_frames[0].save(
            buf,
            format="GIF",
            save_all=True,
            append_images=pil_frames[1:],
            duration=duration_ms,
            loop=safe_loop,
            disposal=2,
            optimize=False,
        )
        lbl = f"GIF {len(pil_frames)}f @ {safe_fps:g}fps"
    return buf.getvalue(), "gif", "image/gif", lbl, False


def _encode_single_image_bytes(
    img_hwc: np.ndarray,
    fmt: str = "png",
    bit_depth: str = "8-bit",
    input_color_space: str = "sRGB",
    channels: str = "auto",
    crf: int = 23,
    quality: int = 90,
    lossless: bool = False,
    ico_sizes: str = "multi",
    metadata: dict | None = None,
) -> tuple[bytes, str, str, str, bool]:
    """Encode a single [H, W, C] float32 image. Returns (bytes, ext, mime, detail, wf_embedded)."""
    import io

    f = str(fmt or "png").strip().lower()
    if f == "jpeg":
        f = "jpg"
    if f not in ("png", "exr", "avif", "webp", "jpg", "ico"):
        f = "png"
    tags = metadata.get("tags") if isinstance(metadata, dict) and isinstance(metadata.get("tags"), dict) else None
    arr = _apply_image_channels_f32(img_hwc, channels if f == "png" else "auto")
    arr_clamped = np.clip(np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)

    if f == "png":
        bd = str(bit_depth or "8-bit").strip().lower()
        if "16" in bd:
            raw = _encode_png_16bit_bytes(arr_clamped, tags=tags, compress_level=4)
            return raw, "png", "image/png", "PNG 16-bit", bool(tags)
        u8 = np.ascontiguousarray(np.rint(arr_clamped * 255.0), dtype=np.uint8)
        c = int(u8.shape[2])
        if c == 1:
            pil_im = Image.fromarray(u8[:, :, 0], mode="L")
        elif c == 4:
            pil_im = Image.fromarray(u8[:, :, :4], mode="RGBA")
        else:
            pil_im = Image.fromarray(u8[:, :, :3], mode="RGB")
        from PIL.PngImagePlugin import PngInfo
        pnginfo = None
        if tags:
            pnginfo = PngInfo()
            for k, v in tags.items():
                pnginfo.add_text(str(k), str(v))
        buf = io.BytesIO()
        pil_im.save(buf, format="PNG", pnginfo=pnginfo, compress_level=4)
        return buf.getvalue(), "png", "image/png", "PNG 8-bit", bool(tags)

    if f == "ico":
        return _encode_ico_bytes(img_hwc, ico_sizes_mode=ico_sizes)

    if f == "webp":
        u8 = np.ascontiguousarray(np.rint(arr_clamped * 255.0), dtype=np.uint8)
        c = int(u8.shape[2])
        pil_im = Image.fromarray(u8[:, :, :4], mode="RGBA") if c == 4 else Image.fromarray(u8[:, :, :3] if c >= 3 else np.repeat(u8[:, :, :1], 3, axis=2), mode="RGB")
        q = max(1, min(100, int(quality if quality is not None else 90)))
        is_ll = bool(lossless)
        exif_bytes = _build_pil_exif_for_workflow(tags)
        buf = io.BytesIO()
        save_kw = {"format": "WEBP", "lossless": is_ll, "quality": q, "method": 4}
        if exif_bytes:
            save_kw["exif"] = exif_bytes
        pil_im.save(buf, **save_kw)
        lbl = "WebP Lossless" if is_ll else f"WebP Q{q}"
        return buf.getvalue(), "webp", "image/webp", lbl, bool(exif_bytes)

    if f == "jpg":
        rgb = arr_clamped[:, :, :3] if arr_clamped.shape[2] >= 3 else np.repeat(arr_clamped[:, :, :1], 3, axis=2)
        u8 = np.ascontiguousarray(np.rint(rgb * 255.0), dtype=np.uint8)
        pil_im = Image.fromarray(u8, mode="RGB")
        q = max(1, min(100, int(quality if quality is not None else 92)))
        exif_bytes = _build_pil_exif_for_workflow(tags, max_bytes=60000)
        buf = io.BytesIO()
        save_kw = {"format": "JPEG", "quality": q, "subsampling": 0 if q >= 90 else 2}
        if exif_bytes:
            save_kw["exif"] = exif_bytes
        pil_im.save(buf, **save_kw)
        return buf.getvalue(), "jpg", "image/jpeg", f"JPG Q{q}", bool(exif_bytes)

    if f == "avif":
        rgb = arr_clamped[:, :, :3] if arr_clamped.shape[2] >= 3 else np.repeat(arr_clamped[:, :, :1], 3, axis=2)
        u8 = np.ascontiguousarray(np.rint(rgb * 255.0), dtype=np.uint8)
        pil_im = Image.fromarray(u8, mode="RGB")
        crf_val = max(0, min(63, int(crf if crf is not None else 23)))
        avif_q = max(1, min(100, int(round(100.0 - (crf_val / 63.0) * 90.0))))
        exif_bytes = _build_pil_exif_for_workflow(tags)
        buf = io.BytesIO()
        try:
            save_kw = {"format": "AVIF", "quality": avif_q}
            if exif_bytes:
                save_kw["exif"] = exif_bytes
            pil_im.save(buf, **save_kw)
            return buf.getvalue(), "avif", "image/avif", f"AVIF CRF{crf_val}", bool(exif_bytes)
        except Exception as exc:
            raise RuntimeError(f"AVIF encoding requires ComfyUI native SaveImageAdvanced or Pillow AVIF support: {exc}")

    if f == "exr":
        if HAS_CV2 and cv2 is not None:
            import tempfile
            os.environ.setdefault("OPENCV_IO_ENABLE_OPENEXR", "1")
            exr_arr = np.asarray(arr, dtype=np.float32)
            if str(input_color_space or "sRGB").strip().lower() == "srgb":
                exr_arr = np.where(exr_arr <= 0.04045, exr_arr / 12.92, np.power(np.maximum(0.0, (exr_arr + 0.055) / 1.055), 2.4)).astype(np.float32)
            if exr_arr.shape[2] >= 4:
                bgr_exr = cv2.cvtColor(exr_arr[:, :, :4], cv2.COLOR_RGBA2BGRA)
            elif exr_arr.shape[2] == 3:
                bgr_exr = cv2.cvtColor(exr_arr, cv2.COLOR_RGB2BGR)
            else:
                bgr_exr = exr_arr[:, :, 0]
            tmp_exr = None
            try:
                fd, tmp_exr = tempfile.mkstemp(prefix="jvx_exr_", suffix=".exr")
                os.close(fd)
                ok = cv2.imwrite(tmp_exr, bgr_exr)
                if ok and os.path.isfile(tmp_exr) and os.path.getsize(tmp_exr) > 0:
                    with open(tmp_exr, "rb") as ef:
                        raw = ef.read()
                    bd_lbl = "EXR 32f" if "32" in str(bit_depth) else "EXR 16f"
                    return raw, "exr", "image/x-exr", bd_lbl, False
            finally:
                if tmp_exr and os.path.isfile(tmp_exr):
                    try:
                        os.remove(tmp_exr)
                    except Exception:
                        pass
        raise RuntimeError("EXR encoding requires ComfyUI native SaveImageAdvanced or OpenEXR-enabled OpenCV.")

    raise RuntimeError(f"Unsupported format: {f}")


def _try_save_via_native_save_image_advanced(
    sub_tensor: torch.Tensor,
    filename_prefix: str,
    fmt: str,
    bit_depth: str,
    input_color_space: str,
    channels: str,
    crf: int,
    save_mode: str,
    fps: float,
    loop_count: int,
    metadata: dict | None,
) -> list[dict] | None:
    """Delegate PNG / EXR / AVIF saving to ComfyUI's built-in SaveImageAdvanced when available."""
    f = str(fmt or "png").strip().lower()
    if f not in ("png", "exr", "avif"):
        return None
    try:
        from comfy_extras.nodes_images import SaveImageAdvanced
    except Exception:
        return None

    try:
        if f == "png":
            fmt_payload = {
                "format": "png",
                "bit_depth": "16-bit" if "16" in str(bit_depth or "") else "8-bit",
                "input_color_space": "sRGB",
                "channels": str(channels or "auto"),
            }
        elif f == "exr":
            fmt_payload = {
                "format": "exr",
                "bit_depth": "32-bit float" if "32" in str(bit_depth or "") else "16-bit float",
                "input_color_space": str(input_color_space or "sRGB"),
            }
        else:
            sm = "animated" if str(save_mode or "").strip().lower() == "animated" else "still images"
            save_mode_obj: dict = {"save_mode": sm}
            if sm == "animated":
                save_mode_obj["fps"] = float(max(0.1, min(120.0, float(fps or 12.0))))
                save_mode_obj["loop_count"] = int(max(0, min(1000, int(loop_count or 0))))
            fmt_payload = {
                "format": "avif",
                "bit_depth": str(bit_depth or "auto"),
                "input_color_space": str(input_color_space or "sRGB"),
                "crf": int(max(0, min(63, int(crf if crf is not None else 23)))),
                "save_mode": save_mode_obj,
            }

        class _HiddenProxy:
            def __init__(self, p, e):
                self.prompt = p
                self.extra_pnginfo = e

        hidden_obj = (
            _HiddenProxy(metadata.get("prompt"), metadata.get("extra_pnginfo"))
            if metadata is not None
            else _HiddenProxy(None, None)
        )

        prev_hidden = getattr(SaveImageAdvanced, "hidden", None)
        try:
            SaveImageAdvanced.hidden = hidden_obj
            out = SaveImageAdvanced.execute(
                images=sub_tensor,
                filename_prefix=filename_prefix,
                format=fmt_payload,
            )
        finally:
            if prev_hidden is None:
                try:
                    delattr(SaveImageAdvanced, "hidden")
                except Exception:
                    pass
            else:
                SaveImageAdvanced.hidden = prev_hidden

        ui_dict = None
        if hasattr(out, "ui") and isinstance(out.ui, dict):
            ui_dict = out.ui
        elif isinstance(out, dict):
            ui_dict = out.get("ui") if isinstance(out.get("ui"), dict) else out

        img_list = ui_dict.get("images") if isinstance(ui_dict, dict) else None
        if not isinstance(img_list, list) or len(img_list) == 0:
            return None

        tags = metadata.get("tags") if isinstance(metadata, dict) and isinstance(metadata.get("tags"), dict) else None
        saved_items: list[dict] = []
        for item in img_list:
            if not isinstance(item, dict):
                continue
            fn = str(item.get("filename") or "").strip()
            sub = str(item.get("subfolder") or "").strip()
            if not fn:
                continue
            full_p = _resolve_saved_output_video_path(fn, sub)
            if not full_p or not os.path.isfile(full_p):
                continue
            if f == "png" and tags:
                try:
                    with open(full_p, "rb") as rf:
                        raw_png = rf.read()
                    if b"workflow\x00" not in raw_png and b"prompt\x00" not in raw_png:
                        patched = _inject_png_text_chunks(raw_png, tags)
                        with open(full_p, "wb") as wf:
                            wf.write(patched)
                except Exception:
                    pass
            saved_items.append({
                "filename": fn,
                "subfolder": sub,
                "size_bytes": os.path.getsize(full_p),
            })
        return saved_items if saved_items else None
    except Exception:
        return None


def _save_image_saver_batch(
    entry: dict,
    indices: list[int] | None,
    filename_prefix: str = "ComfyUI",
    fmt: str = "png",
    bit_depth: str = "8-bit",
    input_color_space: str = "sRGB",
    channels: str = "auto",
    crf: int = 23,
    save_mode: str = "still images",
    fps: float = 12.0,
    loop_count: int = 0,
    quality: int = 90,
    lossless: bool = False,
    ico_sizes: str = "multi",
    embed_workflow: bool = True,
) -> dict:
    is_vector = bool(entry.get("is_vector", False))
    resolved_prefix = _expand_image_prefix_tokens(filename_prefix or "ComfyUI")
    meta_to_use = entry.get("metadata") if bool(embed_workflow) else None

    f = str(fmt or ("svg" if is_vector else "png")).strip().lower()
    if f == "jpeg":
        f = "jpg"

    if is_vector or f == "svg":
        svg_list = entry.get("svg_list")
        if not isinstance(svg_list, list) or len(svg_list) == 0:
            raise RuntimeError("SVG format is only available when a vector (SVG) input is connected.")
        batch_size = len(svg_list)
        if indices is None or len(indices) == 0:
            sel_indices = list(range(batch_size))
        else:
            sel_indices = []
            seen: set[int] = set()
            for idx in indices:
                i = int(idx)
                if 0 <= i < batch_size and i not in seen:
                    seen.add(i)
                    sel_indices.append(i)
            if not sel_indices:
                sel_indices = [0]

        full_folder, stem, counter, subfolder, _ = folder_paths.get_save_image_path(
            resolved_prefix,
            folder_paths.get_output_directory(),
            int(entry.get("width") or 0),
            int(entry.get("height") or 0),
        )
        os.makedirs(full_folder, exist_ok=True)
        saved_items: list[dict] = []
        for offset, idx in enumerate(sel_indices):
            svg_txt = svg_list[idx]
            if meta_to_use:
                svg_txt = _embed_svg_workflow_metadata(svg_txt, meta_to_use)
            raw = svg_txt.encode("utf-8")
            out_name = f"{stem}_{counter + offset:05}_.svg"
            with open(os.path.join(full_folder, out_name), "wb") as fp:
                fp.write(raw)
            saved_items.append({
                "filename": out_name,
                "subfolder": subfolder,
                "size_bytes": len(raw),
            })
        total_bytes = sum(int(x.get("size_bytes") or 0) for x in saved_items)
        return {
            "ok": True,
            "files": saved_items,
            "count": len(saved_items),
            "filename": saved_items[0]["filename"],
            "subfolder": saved_items[0]["subfolder"],
            "size_bytes": total_bytes,
            "format": "svg",
            "detail": "SVG Vector",
            "wf_embedded": False,
        }

    images_f32 = entry.get("images_f32")
    if images_f32 is None or not isinstance(images_f32, torch.Tensor) or images_f32.shape[0] <= 0:
        raise RuntimeError("Image precision buffer expired. Re-run the workflow to save.")

    batch_size = int(images_f32.shape[0])
    if indices is None or len(indices) == 0:
        sel_indices = list(range(batch_size))
    else:
        sel_indices = []
        seen = set()
        for idx in indices:
            i = int(idx)
            if 0 <= i < batch_size and i not in seen:
                seen.add(i)
                sel_indices.append(i)
        if not sel_indices:
            sel_indices = [0]

    if f not in ("png", "exr", "avif", "webp", "jpg", "gif", "ico"):
        f = "png"

    if f == "gif":
        if batch_size <= 1:
            raise RuntimeError("GIF format is available for batch images (2+ frames).")
        h_px = int(images_f32.shape[1])
        w_px = int(images_f32.shape[2])
        full_folder, stem, counter, subfolder, _ = folder_paths.get_save_image_path(
            resolved_prefix,
            folder_paths.get_output_directory(),
            w_px,
            h_px,
        )
        os.makedirs(full_folder, exist_ok=True)
        gif_bytes, ext, _, detail_lbl, _ = _encode_animated_gif_bytes(
            images_f32,
            sel_indices,
            fps=fps,
            loop_count=loop_count,
        )
        out_name = f"{stem}_{counter:05}_.{ext}"
        with open(os.path.join(full_folder, out_name), "wb") as fp:
            fp.write(gif_bytes)
        sz = len(gif_bytes)
        del gif_bytes
        return {
            "ok": True,
            "files": [{"filename": out_name, "subfolder": subfolder, "size_bytes": sz}],
            "count": 1,
            "filename": out_name,
            "subfolder": subfolder,
            "size_bytes": sz,
            "format": "gif",
            "detail": detail_lbl,
            "wf_embedded": False,
        }

    if f in ("png", "exr", "avif"):
        sub_tensor = images_f32[sel_indices]
        native_saved = _try_save_via_native_save_image_advanced(
            sub_tensor=sub_tensor,
            filename_prefix=resolved_prefix,
            fmt=f,
            bit_depth=bit_depth,
            input_color_space=input_color_space,
            channels=channels,
            crf=crf,
            save_mode=save_mode,
            fps=fps,
            loop_count=loop_count,
            metadata=meta_to_use,
        )
        if native_saved:
            total_bytes = sum(int(x.get("size_bytes") or 0) for x in native_saved)
            if f == "png":
                detail = "PNG 16-bit" if "16" in str(bit_depth) else "PNG 8-bit"
            elif f == "exr":
                detail = f"EXR {'32f' if '32' in str(bit_depth) else '16f'} ({input_color_space})"
            else:
                detail = f"AVIF CRF{int(crf)}" + (" Anim" if str(save_mode).lower() == "animated" else "")
            wf_ok = bool(meta_to_use and f in ("png", "avif"))
            if wf_ok:
                detail = f"{detail} • wf"
            return {
                "ok": True,
                "files": native_saved,
                "count": len(native_saved),
                "filename": native_saved[0]["filename"],
                "subfolder": native_saved[0]["subfolder"],
                "size_bytes": total_bytes,
                "format": f,
                "detail": detail,
                "wf_embedded": wf_ok,
            }

    h_px = int(images_f32.shape[1])
    w_px = int(images_f32.shape[2])
    full_folder, stem, counter, subfolder, _ = folder_paths.get_save_image_path(
        resolved_prefix,
        folder_paths.get_output_directory(),
        w_px,
        h_px,
    )
    os.makedirs(full_folder, exist_ok=True)

    saved_items = []
    detail_label = f.upper()
    wf_any = False

    for offset, idx in enumerate(sel_indices):
        img_np = images_f32[idx].numpy()
        encoded, ext, _, detail_label, wf_ok = _encode_single_image_bytes(
            img_np,
            fmt=f,
            bit_depth=bit_depth,
            input_color_space=input_color_space,
            channels=channels,
            crf=crf,
            quality=quality,
            lossless=lossless,
            ico_sizes=ico_sizes,
            metadata=meta_to_use,
        )
        wf_any = wf_any or wf_ok
        out_name = f"{stem}_{counter + offset:05}_.{ext}"
        full_p = os.path.join(full_folder, out_name)
        with open(full_p, "wb") as fp:
            fp.write(encoded)
        saved_items.append({
            "filename": out_name,
            "subfolder": subfolder,
            "size_bytes": len(encoded),
        })
        del encoded

    if wf_any:
        detail_label = f"{detail_label} • wf"

    total_bytes = sum(int(x.get("size_bytes") or 0) for x in saved_items)
    return {
        "ok": True,
        "files": saved_items,
        "count": len(saved_items),
        "filename": saved_items[0]["filename"],
        "subfolder": saved_items[0]["subfolder"],
        "size_bytes": total_bytes,
        "format": f,
        "detail": detail_label,
        "wf_embedded": wf_any,
    }


def _register_image_saver_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_image_saver_routes_registered", False):
        return

    @routes.get("/jvx_image_saver/img")
    async def jvx_image_saver_img(request):
        cid = request.query.get("id", "").strip()
        idx_str = request.query.get("idx", "0").strip()
        is_thumb = request.query.get("thumb", "0").strip().lower() in ("1", "true", "yes")
        entry = _IMAGE_SAVER_CACHE.get(cid)
        if not entry:
            return web.Response(status=404, text="Image preview cache expired")
        try:
            idx = int(idx_str)
        except ValueError:
            return web.Response(status=400, text="Invalid image index")
        count = int(entry.get("count") or 0)
        if idx < 0 or idx >= count:
            return web.Response(status=404, text="Image index out of range")

        if entry.get("is_vector"):
            svg_list = entry.get("svg_list") or []
            if idx < len(svg_list):
                return web.Response(
                    body=svg_list[idx].encode("utf-8"),
                    content_type="image/svg+xml",
                    headers={"Cache-Control": "public, max-age=3600"},
                )
            return web.Response(status=404, text="SVG not found")

        cache_key = "thumbs" if is_thumb else "views"
        cached_list = entry.get(cache_key)
        if isinstance(cached_list, list) and idx < len(cached_list) and cached_list[idx] is not None:
            data = cached_list[idx]
            ctype = "image/jpeg" if (is_thumb and data[:2] == b"\xff\xd8") else "image/png"
            return web.Response(body=data, content_type=ctype, headers={"Cache-Control": "public, max-age=3600"})

        images_f32 = entry.get("images_f32")
        if images_f32 is None or idx >= int(images_f32.shape[0]):
            return web.Response(status=404, text="Image buffer expired")
        max_dim = _IMAGE_SAVER_THUMB_MAX_DIM if is_thumb else _IMAGE_SAVER_VIEW_MAX_DIM
        data = await asyncio.to_thread(_encode_preview_image_png_bytes, images_f32[idx].numpy(), max_dim)
        if isinstance(cached_list, list) and idx < len(cached_list):
            cached_list[idx] = data
        ctype = "image/jpeg" if (is_thumb and data[:2] == b"\xff\xd8") else "image/png"
        return web.Response(body=data, content_type=ctype, headers={"Cache-Control": "public, max-age=3600"})

    @routes.get("/jvx_image_saver/latest")
    async def jvx_image_saver_latest(request):
        req_nid = request.query.get("node_id", "").strip()
        force_any = request.query.get("any", "").strip().lower() in ("1", "true", "yes")
        chosen_cid, chosen_entry = None, None
        if req_nid and not force_any:
            for cid in reversed(_IMAGE_SAVER_CACHE_ORDER):
                entry = _IMAGE_SAVER_CACHE.get(cid)
                if not isinstance(entry, dict):
                    continue
                enid = str(entry.get("node_id") or "").strip()
                if enid and (enid == req_nid or enid.endswith(f":{req_nid}") or req_nid.endswith(f":{enid}")):
                    chosen_cid, chosen_entry = cid, entry
                    break
        if chosen_entry is None and force_any:
            for cid in reversed(_IMAGE_SAVER_CACHE_ORDER):
                entry = _IMAGE_SAVER_CACHE.get(cid)
                if isinstance(entry, dict):
                    chosen_cid, chosen_entry = cid, entry
                    break
        if not chosen_cid or not chosen_entry:
            return web.json_response({"ok": False, "item": None})
        is_vec = bool(chosen_entry.get("is_vector", False))
        can_save = bool(chosen_entry.get("svg_list")) if is_vec else bool(chosen_entry.get("images_f32") is not None)
        return web.json_response({
            "ok": True,
            "item": {
                "cache_id": chosen_cid,
                "count": int(chosen_entry.get("count") or 0),
                "width": int(chosen_entry.get("width") or 0),
                "height": int(chosen_entry.get("height") or 0),
                "channels": int(chosen_entry.get("channels") or 3),
                "is_vector": is_vec,
                "has_metadata": bool(chosen_entry.get("metadata") is not None),
                "can_save": can_save,
            },
        }, headers={"Cache-Control": "no-store"})

    @routes.post("/jvx_image_saver/save")
    async def jvx_image_saver_save(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        cid = str(payload.get("cache_id") or "").strip()
        entry = _IMAGE_SAVER_CACHE.get(cid)
        if not entry:
            return web.json_response({"ok": False, "error": "Preview cache expired. Re-run the workflow."}, status=404)
        raw_indices = payload.get("indices")
        indices_list = raw_indices if isinstance(raw_indices, list) else None
        try:
            res = await asyncio.to_thread(
                _save_image_saver_batch,
                entry,
                indices_list,
                str(payload.get("filename_prefix") or "ComfyUI"),
                str(payload.get("format") or ("svg" if entry.get("is_vector") else "png")),
                str(payload.get("bit_depth") or "8-bit"),
                str(payload.get("input_color_space") or "sRGB"),
                str(payload.get("channels") or "auto"),
                int(payload.get("crf") if payload.get("crf") is not None else 23),
                str(payload.get("save_mode") or "still images"),
                float(payload.get("fps") if payload.get("fps") is not None else 12.0),
                int(payload.get("loop_count") if payload.get("loop_count") is not None else 0),
                int(payload.get("quality") if payload.get("quality") is not None else 90),
                bool(payload.get("lossless", False)),
                str(payload.get("ico_sizes") or "multi"),
                bool(payload.get("embed_workflow", True)),
            )
            return web.json_response(res)
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=500)

    @routes.get("/jvx_image_saver/download")
    async def jvx_image_saver_download(request):
        q = request.query
        cid = q.get("id", "").strip()
        entry = _IMAGE_SAVER_CACHE.get(cid)
        if not entry:
            return web.Response(status=404, text="Preview cache expired")
        raw_prefix = _expand_image_prefix_tokens(q.get("prefix", "ComfyUI").strip() or "ComfyUI")
        base_stem = os.path.basename(raw_prefix.replace("\\", "/")) or "ComfyUI"
        safe_stem = "".join(ch if ch.isalnum() or ch in ("_", "-") else "_" for ch in base_stem).strip("_") or "ComfyUI"
        embed_wf = q.get("embed_workflow", "1").strip().lower() not in ("0", "false", "no")
        meta_to_use = entry.get("metadata") if embed_wf else None
        fmt = q.get("format", "svg" if entry.get("is_vector") else "png").strip().lower()

        if entry.get("is_vector") or fmt == "svg":
            svg_list = entry.get("svg_list") or []
            if not svg_list:
                return web.Response(status=400, text="SVG input not available")
            try:
                idx = max(0, min(len(svg_list) - 1, int(q.get("idx", "0") or 0)))
            except ValueError:
                idx = 0
            svg_txt = _embed_svg_workflow_metadata(svg_list[idx], meta_to_use) if meta_to_use else svg_list[idx]
            encoded = svg_txt.encode("utf-8")
            dl_name = f"{safe_stem}_{idx + 1:03d}.svg"
            return web.Response(
                body=encoded,
                content_type="image/svg+xml",
                headers={"Content-Disposition": f'attachment; filename="{dl_name}"', "Content-Length": str(len(encoded)), "Cache-Control": "no-store"},
            )

        images_f32 = entry.get("images_f32")
        if images_f32 is None or images_f32.shape[0] <= 0:
            return web.Response(status=404, text="Image buffer expired")

        if fmt == "gif":
            raw_idxs = q.get("indices", "").strip()
            sel = []
            if raw_idxs:
                for tok in raw_idxs.split(","):
                    try:
                        vi = int(tok.strip())
                        if 0 <= vi < int(images_f32.shape[0]):
                            sel.append(vi)
                    except ValueError:
                        pass
            if not sel:
                sel = list(range(int(images_f32.shape[0])))
            try:
                encoded, ext, mime_type, _, _ = await asyncio.to_thread(
                    _encode_animated_gif_bytes,
                    images_f32,
                    sel,
                    float(q.get("fps", "12.0") or 12.0),
                    int(q.get("loop_count", "0") or 0),
                )
                dl_name = f"{safe_stem}.{ext}"
                return web.Response(
                    body=encoded,
                    content_type=mime_type,
                    headers={"Content-Disposition": f'attachment; filename="{dl_name}"', "Content-Length": str(len(encoded)), "Cache-Control": "no-store"},
                )
            except Exception as e:
                return web.Response(status=500, text=str(e))

        try:
            idx = max(0, min(int(images_f32.shape[0]) - 1, int(q.get("idx", "0") or 0)))
        except ValueError:
            idx = 0
        try:
            encoded, ext, mime_type, _, _ = await asyncio.to_thread(
                _encode_single_image_bytes,
                images_f32[idx].numpy(),
                fmt,
                q.get("bit_depth", "8-bit"),
                q.get("input_color_space", "sRGB"),
                q.get("channels", "auto"),
                int(q.get("crf", "23") or 23),
                int(q.get("quality", "90") or 90),
                q.get("lossless", "0").strip().lower() in ("1", "true", "yes"),
                q.get("ico_sizes", "multi"),
                meta_to_use,
            )
            dl_name = f"{safe_stem}_{idx + 1:03d}.{ext}"
            return web.Response(
                body=encoded,
                content_type=mime_type,
                headers={"Content-Disposition": f'attachment; filename="{dl_name}"', "Content-Length": str(len(encoded)), "Cache-Control": "no-store"},
            )
        except Exception as e:
            return web.Response(status=500, text=str(e))

    @routes.post("/jvx_image_saver/open")
    async def jvx_image_saver_open(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        target = _resolve_saved_output_video_path(
            str(payload.get("filename") or "").strip(),
            str(payload.get("subfolder") or "").strip(),
        )
        if not target:
            return web.json_response({"ok": False, "error": "Invalid output path"}, status=400)
        ok, msg = _open_path_in_os(target, str(payload.get("action") or "player").strip().lower())
        return web.json_response({"ok": True} if ok else {"ok": False, "error": msg}, status=200 if ok else 404)

    routes.__jvx_image_saver_routes_registered = True


_register_image_saver_routes()


class ImageSaverNode:
    CATEGORY = "jvX / Output"
    FUNCTION = "preview_images"
    RETURN_TYPES = ("IMAGE", "SVG")
    RETURN_NAMES = ("images", "svg")
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {
                "images": ("IMAGE",),
                "svg": ("SVG",),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "prompt": "PROMPT",
                "extra_pnginfo": "EXTRA_PNGINFO",
            },
        }

    def preview_images(self, images=None, svg=None, unique_id=None, prompt=None, extra_pnginfo=None):
        import uuid

        saved_metadata = _collect_image_saver_metadata(prompt, extra_pnginfo)

        if isinstance(images, torch.Tensor) and images.numel() > 0:
            frames = images.detach()
            if frames.ndim == 3:
                frames = frames.unsqueeze(0)
            if frames.ndim == 4 and frames.shape[0] > 0:
                batch_count = int(frames.shape[0])
                h_px = int(frames.shape[1])
                w_px = int(frames.shape[2])
                ch = int(frames.shape[3])

                cpu_f32 = frames.to(device="cpu", dtype=torch.float32, copy=True).contiguous()
                views: list[bytes | None] = [None] * batch_count
                thumbs: list[bytes | None] = [None] * batch_count
                views[0] = _encode_preview_image_png_bytes(cpu_f32[0].numpy(), _IMAGE_SAVER_VIEW_MAX_DIM)
                if batch_count > 1:
                    for i in range(batch_count):
                        thumbs[i] = _encode_preview_image_png_bytes(cpu_f32[i].numpy(), _IMAGE_SAVER_THUMB_MAX_DIM)

                cache_id = uuid.uuid4().hex[:12]
                _store_image_saver_cache(cache_id, {
                    "is_vector": False,
                    "images_f32": cpu_f32,
                    "svg_list": None,
                    "views": views,
                    "thumbs": thumbs,
                    "count": batch_count,
                    "width": w_px,
                    "height": h_px,
                    "channels": ch,
                    "node_id": str(unique_id) if unique_id is not None else "",
                    "metadata": saved_metadata,
                })
                return {
                    "ui": {
                        "jvx_image_saver": [{
                            "cache_id": cache_id,
                            "count": batch_count,
                            "width": w_px,
                            "height": h_px,
                            "channels": ch,
                            "is_vector": False,
                            "has_metadata": bool(saved_metadata is not None),
                            "can_save": True,
                        }]
                    },
                    "result": (images, svg),
                }

        svg_list = _extract_svg_strings(svg)
        if svg_list:
            w_px, h_px = _probe_svg_dimensions(svg_list[0])
            cache_id = uuid.uuid4().hex[:12]
            _store_image_saver_cache(cache_id, {
                "is_vector": True,
                "images_f32": None,
                "svg_list": svg_list,
                "views": None,
                "thumbs": None,
                "count": len(svg_list),
                "width": w_px,
                "height": h_px,
                "channels": 0,
                "node_id": str(unique_id) if unique_id is not None else "",
                "metadata": saved_metadata,
            })
            return {
                "ui": {
                    "jvx_image_saver": [{
                        "cache_id": cache_id,
                        "count": len(svg_list),
                        "width": w_px,
                        "height": h_px,
                        "channels": 0,
                        "is_vector": True,
                        "has_metadata": bool(saved_metadata is not None),
                        "can_save": True,
                    }]
                },
                "result": (images, svg),
            }

        return {"ui": {"jvx_image_saver": []}, "result": (images, svg)}



# =============================================================================
# jvX-HF Downloader (Sidebar Persistent Background Hugging Face Model Downloader)
# =============================================================================

_HF_DL_JOBS: dict[str, dict] = {}
_HF_DL_ORDER: list[str] = []
_HF_DL_QUEUE: list[str] = []
_HF_DL_LOCK = _threading.Lock()
_HF_DL_WORKER_ACTIVE = False
_HF_DL_MAX_HISTORY = 40

_HF_MODEL_EXTS = (".safetensors", ".gguf", ".ckpt", ".pth", ".pt", ".bin", ".onnx", ".sft")
_HF_PREFERRED_FOLDERS = [
    "diffusion_models",
    "checkpoints",
    "loras",
    "vae",
    "text_encoders",
    "clip",
    "clip_vision",
    "controlnet",
    "upscale_models",
    "embeddings",
    "unet",
    "style_models",
    "ipadapter",
    "audio_encoders",
    "latent_upscale_models",
    "model_patches",
]


def _get_hf_config_path() -> str:
    base_dir = ""
    try:
        if hasattr(folder_paths, "get_user_directory"):
            u_dir = folder_paths.get_user_directory()
            if u_dir:
                base_dir = os.path.join(u_dir, "default")
    except Exception:
        base_dir = ""
    if not base_dir:
        base_dir = folder_paths.get_input_directory()
    os.makedirs(base_dir, exist_ok=True)
    return os.path.join(base_dir, "jvx_hf_downloader_config.json")


def _load_hf_saved_token() -> str:
    cfg_p = _get_hf_config_path()
    if not os.path.isfile(cfg_p):
        return ""
    try:
        with open(cfg_p, "r", encoding="utf-8") as fp:
            data = json.load(fp)
        return str(data.get("token") or "").strip() if isinstance(data, dict) else ""
    except Exception:
        return ""


def _save_hf_token(token: str) -> None:
    cfg_p = _get_hf_config_path()
    clean = str(token or "").strip()
    data = {}
    if os.path.isfile(cfg_p):
        try:
            with open(cfg_p, "r", encoding="utf-8") as fp:
                loaded = json.load(fp)
            if isinstance(loaded, dict):
                data = loaded
        except Exception:
            data = {}
    if clean:
        data["token"] = clean
    else:
        data.pop("token", None)
    with open(cfg_p, "w", encoding="utf-8", newline="\n") as fp:
        json.dump(data, fp, ensure_ascii=False, indent=2)


def _resolve_hf_token(req_token: str = "") -> str:
    t = str(req_token or "").strip()
    if t:
        return t
    saved = _load_hf_saved_token()
    if saved:
        return saved
    for env_key in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
        val = str(os.environ.get(env_key) or "").strip()
        if val:
            return val
    return ""


def _get_hf_token_status() -> dict:
    saved = _load_hf_saved_token()
    env_tok = ""
    for env_key in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
        val = str(os.environ.get(env_key) or "").strip()
        if val:
            env_tok = val
            break
    if saved:
        return {"has_token": True, "source": "saved", "masked": saved[:4] + "…" + saved[-4:] if len(saved) >= 10 else "****"}
    if env_tok:
        return {"has_token": True, "source": "env", "masked": env_tok[:4] + "…" + env_tok[-4:] if len(env_tok) >= 10 else "****"}
    return {"has_token": False, "source": "none", "masked": ""}


def _find_hf_cli_executable() -> tuple[str | None, str]:
    """Locate `hf` CLI (preferred) or `huggingface-cli` in PATH or current Python env."""
    import shutil
    import sys

    py_dir = os.path.dirname(os.path.abspath(sys.executable))
    search_dirs = [
        py_dir,
        os.path.join(py_dir, "Scripts"),
        os.path.join(py_dir, "bin"),
        os.path.join(os.path.dirname(py_dir), "Scripts"),
        os.path.join(os.path.dirname(py_dir), "bin"),
    ]

    for exe_base, label in (("hf", "hf CLI"), ("huggingface-cli", "huggingface-cli")):
        found = shutil.which(exe_base)
        if found and os.path.isfile(found):
            return found, label
        exts = (".exe", ".cmd", ".bat", "") if os.name == "nt" else ("",)
        for d in search_dirs:
            if not d or not os.path.isdir(d):
                continue
            for ext in exts:
                cand = os.path.join(d, exe_base + ext)
                if os.path.isfile(cand):
                    return cand, label
    return None, ""


def _detect_hf_backend_info() -> dict:
    import importlib.util

    cli_exe, cli_label = _find_hf_cli_executable()
    has_hub = importlib.util.find_spec("huggingface_hub") is not None
    has_xet = importlib.util.find_spec("hf_xet") is not None
    has_transfer = importlib.util.find_spec("hf_transfer") is not None
    if cli_exe:
        active = cli_label
    elif has_hub:
        active = "huggingface_hub"
    else:
        active = "HTTP stream"
    return {
        "active": active,
        "cli_path": cli_exe or "",
        "has_cli": bool(cli_exe),
        "has_hub": has_hub,
        "has_xet": has_xet,
        "has_transfer": has_transfer,
    }


def _parse_hf_input(raw_url: str, default_revision: str = "main") -> dict:
    """Parse Hugging Face URL or owner/repo into {repo_id, repo_type, revision, selected_file, subdir}."""
    from urllib.parse import unquote, urlparse

    text = str(raw_url or "").strip()
    if not text:
        raise ValueError("Please enter a Hugging Face repository URL or owner/repo.")

    rev = str(default_revision or "main").strip() or "main"
    repo_type = "model"
    selected_file = ""
    subdir = ""

    if text.startswith("http://") or text.startswith("https://"):
        parsed = urlparse(text)
        host = (parsed.netloc or "").lower()
        if "huggingface.co" not in host and "hf.co" not in host:
            raise ValueError("URL must be a huggingface.co or hf.co repository URL.")
        parts = [unquote(p) for p in parsed.path.strip("/").split("/") if p]
    else:
        clean = text.strip("/")
        if clean.startswith("huggingface.co/") or clean.startswith("hf.co/"):
            clean = clean.split("/", 1)[1]
        parts = [unquote(p) for p in clean.split("/") if p]

    if parts and parts[0].lower() in ("datasets", "spaces"):
        repo_type = "dataset" if parts[0].lower() == "datasets" else "space"
        parts = parts[1:]

    if len(parts) < 2:
        raise ValueError("Invalid Hugging Face repository format. Expected 'owner/repo' or full URL.")

    repo_id = f"{parts[0]}/{parts[1]}"
    rest = parts[2:]

    if len(rest) >= 2 and rest[0] in ("blob", "resolve", "raw"):
        rev = rest[1]
        if len(rest) >= 3:
            selected_file = "/".join(rest[2:])
    elif len(rest) >= 2 and rest[0] == "tree":
        rev = rest[1]
        if len(rest) >= 3:
            subdir = "/".join(rest[2:])

    return {
        "repo_id": repo_id,
        "repo_type": repo_type,
        "revision": rev,
        "selected_file": selected_file,
        "subdir": subdir,
    }


def _list_comfy_model_folders() -> list[dict]:
    """List available ComfyUI model categories and their directories (including extra_model_paths)."""
    fnp = getattr(folder_paths, "folder_names_and_paths", None)
    folders: list[dict] = []

    if isinstance(fnp, dict):
        for cat, entry in fnp.items():
            if not isinstance(cat, str) or not cat.strip():
                continue
            raw_paths = entry[0] if isinstance(entry, (list, tuple)) and len(entry) >= 1 else []
            valid_paths: list[str] = []
            for p in raw_paths:
                if isinstance(p, str) and p.strip():
                    norm = os.path.normpath(p.strip())
                    if norm not in valid_paths:
                        valid_paths.append(norm)
            if not valid_paths:
                continue
            folders.append({"category": cat, "paths": valid_paths})

    if not folders:
        models_dir = os.path.join(os.path.dirname(folder_paths.get_output_directory()), "models")
        for cat in _HF_PREFERRED_FOLDERS[:10]:
            folders.append({"category": cat, "paths": [os.path.normpath(os.path.join(models_dir, cat))]})

    pref_rank = {name: i for i, name in enumerate(_HF_PREFERRED_FOLDERS)}
    folders.sort(key=lambda item: (pref_rank.get(item["category"], 999), item["category"].lower()))
    return folders


def _resolve_target_model_dir(category: str, base_path: str = "", subdir: str = "") -> str:
    """Resolve and validate target directory inside registered ComfyUI model folders."""
    folders = _list_comfy_model_folders()
    cat_entry = None
    for item in folders:
        if item["category"] == category:
            cat_entry = item
            break
    if cat_entry is None:
        raise ValueError(f"Unknown model folder category: {category}")

    allowed_roots = [os.path.realpath(p) for p in cat_entry["paths"]]
    chosen_root = allowed_roots[0]
    if base_path:
        req_real = os.path.realpath(base_path)
        for root_p in allowed_roots:
            if req_real == root_p:
                chosen_root = root_p
                break

    sub_clean = str(subdir or "").strip().replace("\\", "/")
    sub_parts = [p.strip() for p in sub_clean.split("/") if p.strip() and p.strip() not in (".", "..")]
    safe_parts = []
    for p in sub_parts:
        s = "".join(ch for ch in p if ch not in '<>:"|?*' and ord(ch) >= 32).strip(" .")
        if s:
            safe_parts.append(s)

    target = os.path.realpath(os.path.join(chosen_root, *safe_parts)) if safe_parts else chosen_root
    if os.path.commonpath([chosen_root, target]) != chosen_root:
        raise ValueError("Invalid target subfolder path.")
    return target


def _guess_model_folder_for_file(repo_id: str, file_path: str, tags: list[str] | None = None, avail_cats: set[str] | None = None) -> str:
    """Heuristically suggest the best ComfyUI model folder for a Hugging Face file."""
    low_f = str(file_path or "").lower()
    low_r = str(repo_id or "").lower()
    low_all = f"{low_r} {low_f} {' '.join(str(t).lower() for t in (tags or []))}"

    def _pick(*cands: str) -> str:
        if not avail_cats:
            return cands[0]
        for c in cands:
            if c in avail_cats:
                return c
        return next(iter(avail_cats))

    if "lora" in low_f or "lycoris" in low_f or "lora" in low_r:
        return _pick("loras", "checkpoints")
    if "/vae" in low_f or "vae_" in low_f or "_vae" in low_f or "ae.safetensors" in low_f or "vae" in low_r.split("/")[-1]:
        return _pick("vae", "checkpoints")
    if "controlnet" in low_all or ("union" in low_f and "control" in low_all):
        return _pick("controlnet", "checkpoints")
    if "clip_vision" in low_all or "sigclip" in low_f or "siglip" in low_f:
        return _pick("clip_vision", "clip", "text_encoders")
    if "text_encoder" in low_f or "t5xxl" in low_f or "umt5" in low_f or "clip_l" in low_f or "clip_g" in low_f or ("qwen" in low_f and ("vl" in low_f or "encoder" in low_f)):
        return _pick("text_encoders", "clip")
    if "upscal" in low_all or "esrgan" in low_all or "4x_" in low_f or "2x_" in low_f:
        return _pick("upscale_models", "latent_upscale_models")
    if "audio_encoder" in low_f or "wav2vec" in low_all:
        return _pick("audio_encoders", "checkpoints")
    if "ip-adapter" in low_all or "ipadapter" in low_all:
        return _pick("ipadapter", "checkpoints")
    if "diffusion_models" in low_f or "unet" in low_f or low_f.endswith(".gguf") or "dit" in low_f:
        return _pick("diffusion_models", "unet", "checkpoints")
    return _pick("diffusion_models", "checkpoints")


def _hf_http_get_bytes(url: str, token: str = "", timeout: int = 25) -> bytes:
    import urllib.request

    headers = {"User-Agent": "ComfyUI-jvXnodes/hf-downloader"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def _strip_yaml_frontmatter(md_text: str) -> tuple[dict, str]:
    """Split optional YAML frontmatter from README markdown and extract simple metadata."""
    text = str(md_text or "")
    meta: dict = {}
    body = text
    if text.startswith("---"):
        lines = text.splitlines()
        end_idx = None
        for idx in range(1, min(len(lines), 120)):
            if lines[idx].strip() == "---":
                end_idx = idx
                break
        if end_idx is not None:
            fm_lines = lines[1:end_idx]
            body = "\n".join(lines[end_idx + 1 :]).strip()
            for fl in fm_lines:
                if ":" in fl and not fl.startswith(" ") and not fl.startswith("-"):
                    k, v = fl.split(":", 1)
                    k = k.strip().lower()
                    v = v.strip().strip('"').strip("'")
                    if k in ("license", "pipeline_tag", "base_model", "library_name") and v:
                        meta[k] = v
    return meta, body.strip()


def _inspect_hf_repo(raw_url: str, token: str = "", revision: str = "main") -> dict:
    from urllib.parse import quote
    import urllib.error

    parsed = _parse_hf_input(raw_url, default_revision=revision)
    repo_id = parsed["repo_id"]
    repo_type = parsed["repo_type"]
    rev = parsed["revision"]
    eff_token = _resolve_hf_token(token)

    api_prefix = "models" if repo_type == "model" else ("datasets" if repo_type == "dataset" else "spaces")
    meta_url = f"https://huggingface.co/api/{api_prefix}/{repo_id}"
    try:
        meta_raw = _hf_http_get_bytes(meta_url, token=eff_token, timeout=20)
        meta_json = json.loads(meta_raw.decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as he:
        if he.code in (401, 403):
            raise RuntimeError(f"Access denied (HTTP {he.code}). This repo may be gated or private — set a valid HF Token.")
        if he.code == 404:
            raise RuntimeError(f"Repository not found: {repo_id}")
        raise RuntimeError(f"Hugging Face API error: HTTP {he.code}")

    tree_url = f"https://huggingface.co/api/{api_prefix}/{repo_id}/tree/{quote(rev, safe='')}?recursive=true"
    tree_items = []
    try:
        tree_raw = _hf_http_get_bytes(tree_url, token=eff_token, timeout=25)
        loaded_tree = json.loads(tree_raw.decode("utf-8", errors="replace"))
        if isinstance(loaded_tree, list):
            tree_items = loaded_tree
    except Exception:
        sibs = meta_json.get("siblings") if isinstance(meta_json, dict) else []
        if isinstance(sibs, list):
            for s in sibs:
                if isinstance(s, dict) and s.get("rfilename"):
                    tree_items.append({"type": "file", "path": s["rfilename"], "size": int(s.get("size") or 0)})

    readme_raw_text = ""
    raw_prefix = "" if repo_type == "model" else f"{api_prefix}/"
    readme_url = f"https://huggingface.co/{raw_prefix}{repo_id}/raw/{quote(rev, safe='')}/README.md"
    try:
        readme_bytes = _hf_http_get_bytes(readme_url, token=eff_token, timeout=15)
        readme_raw_text = readme_bytes[:65536].decode("utf-8", errors="replace")
    except Exception:
        readme_raw_text = ""

    fm_meta, readme_body = _strip_yaml_frontmatter(readme_raw_text)
    if len(readme_body) > 12000:
        readme_body = readme_body[:12000] + "\n\n... (truncated)"

    tags = meta_json.get("tags") if isinstance(meta_json.get("tags"), list) else []
    card_data = meta_json.get("cardData") if isinstance(meta_json.get("cardData"), dict) else {}
    license_val = str(card_data.get("license") or fm_meta.get("license") or "").strip()
    if not license_val:
        for tg in tags:
            if isinstance(tg, str) and tg.startswith("license:"):
                license_val = tg.split(":", 1)[1]
                break

    folders = _list_comfy_model_folders()
    avail_cats = {f["category"] for f in folders}

    files_out: list[dict] = []
    subdir_filter = parsed["subdir"].strip("/")
    for item in tree_items:
        if not isinstance(item, dict):
            continue
        if item.get("type") not in (None, "file"):
            continue
        fpath = str(item.get("path") or "").strip()
        if not fpath:
            continue
        if subdir_filter and not (fpath == subdir_filter or fpath.startswith(subdir_filter + "/")):
            continue
        lfs_info = item.get("lfs") if isinstance(item.get("lfs"), dict) else {}
        fsize = int(lfs_info.get("size") or item.get("size") or 0)
        ext = os.path.splitext(fpath)[1].lower()
        is_model = ext in _HF_MODEL_EXTS
        suggested = _guess_model_folder_for_file(repo_id, fpath, tags=tags, avail_cats=avail_cats)
        files_out.append({
            "path": fpath,
            "name": os.path.basename(fpath),
            "size": fsize,
            "ext": ext,
            "is_model": is_model,
            "suggested_folder": suggested,
        })

    files_out.sort(key=lambda x: (0 if x["is_model"] else 1, x["path"].lower()))

    repo_url = f"https://huggingface.co/{raw_prefix}{repo_id}"
    return {
        "ok": True,
        "repo_id": repo_id,
        "repo_type": repo_type,
        "revision": rev,
        "repo_url": repo_url,
        "selected_file": parsed["selected_file"],
        "gated": bool(meta_json.get("gated", False)),
        "private": bool(meta_json.get("private", False)),
        "downloads": int(meta_json.get("downloads") or 0),
        "likes": int(meta_json.get("likes") or 0),
        "last_modified": str(meta_json.get("lastModified") or ""),
        "pipeline_tag": str(meta_json.get("pipeline_tag") or fm_meta.get("pipeline_tag") or ""),
        "license": license_val,
        "tags": [str(t) for t in tags[:24]],
        "readme": readme_body,
        "files": files_out,
    }


_HF_HTTP_SEGMENT_BYTES = 64 * 1024 * 1024  # 64 MiB Range segments (avoids single-stream 2 GiB caps)
_HF_HTTP_READ_BYTES = 1024 * 1024           # 1 MiB inner read buffer for responsive cancel
_HF_STALL_TIMEOUT_SEC = 45.0                # Auto-kill & fallback if 0 bytes progress for 45s
_HF_HTTP_MAX_RETRIES = 5


def _hf_make_staging_dir(target_dir: str, repo_id: str, file_path: str) -> tuple[str, str]:
    """Create a Windows MAX_PATH-safe staging directory inside target_dir/.jvx_hf_staging."""
    staging_root = os.path.join(target_dir, ".jvx_hf_staging")
    raw_slug = "".join(
        ch if ch.isalnum() or ch in ("_", "-") else "_"
        for ch in f"{repo_id}_{os.path.basename(file_path)}"
    )[:80]
    cand = os.path.join(staging_root, raw_slug)
    if len(cand) > 150:
        import hashlib
        digest = hashlib.sha1(f"{repo_id}:{file_path}".encode("utf-8", errors="ignore")).hexdigest()[:16]
        cand = os.path.join(staging_root, digest)
    return staging_root, cand


def _terminate_proc_tree(proc) -> None:
    """Forcefully terminate a subprocess and all its children (Windows hf.exe / cmd shim safe)."""
    import subprocess

    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
    except Exception:
        return

    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
        except Exception:
            pass
    try:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=3)
    except Exception:
        try:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2)
        except Exception:
            pass


def _finalize_downloaded_file(src_path: str, dest_path: str) -> None:
    """Atomically move src_path onto dest_path, overwriting any existing target safely."""
    import shutil

    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    try:
        os.replace(src_path, dest_path)
        return
    except OSError:
        pass
    if os.path.isfile(dest_path):
        os.remove(dest_path)
    shutil.move(src_path, dest_path)


def _scan_staging_downloaded_bytes(staging_dir: str, rel_file_path: str) -> int:
    """Measure currently downloaded bytes from target file or Hugging Face .incomplete cache file."""
    best = 0
    direct = os.path.join(staging_dir, *rel_file_path.split("/"))
    if os.path.isfile(direct):
        try:
            best = max(best, os.path.getsize(direct))
        except OSError:
            pass
    cache_dl = os.path.join(staging_dir, ".cache", "huggingface", "download")
    if os.path.isdir(cache_dl):
        for r_dir, _, fnames in os.walk(cache_dl):
            for fn in fnames:
                if fn.endswith(".incomplete"):
                    try:
                        best = max(best, os.path.getsize(os.path.join(r_dir, fn)))
                    except OSError:
                        pass
    return best


def _cleanup_empty_dirs(root_dir: str, stop_at: str) -> None:
    cur = os.path.realpath(root_dir)
    stop = os.path.realpath(stop_at)
    while cur != stop and os.path.commonpath([stop, cur]) == stop:
        try:
            if not os.listdir(cur):
                os.rmdir(cur)
                cur = os.path.dirname(cur)
            else:
                break
        except OSError:
            break


def _update_hf_job(job_id: str, **fields) -> None:
    with _HF_DL_LOCK:
        job = _HF_DL_JOBS.get(job_id)
        if job is not None:
            job.update(fields)


def _prune_hf_jobs() -> None:
    with _HF_DL_LOCK:
        while len(_HF_DL_ORDER) > _HF_DL_MAX_HISTORY:
            removed = False
            for jid in list(_HF_DL_ORDER):
                jb = _HF_DL_JOBS.get(jid)
                if jb and jb.get("status") not in ("queued", "running"):
                    _HF_DL_ORDER.remove(jid)
                    _HF_DL_JOBS.pop(jid, None)
                    removed = True
                    break
            if not removed:
                break


def _make_safe_hf_opener():
    """Build a urllib opener that strips Authorization when redirecting across origins
    (e.g. huggingface.co -> S3/CloudFront/Xet CDN presigned URLs), while preserving Range."""
    import urllib.request
    from urllib.parse import urlparse

    class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
            if new_req is None:
                return None
            old_p = urlparse(req.full_url)
            new_p = urlparse(newurl)
            if (old_p.scheme.lower(), old_p.netloc.lower()) != (new_p.scheme.lower(), new_p.netloc.lower()):
                new_req.remove_header("Authorization")
                if hasattr(new_req, "headers"):
                    for k in list(new_req.headers.keys()):
                        if k.lower() == "authorization":
                            del new_req.headers[k]
                if hasattr(new_req, "unredirected_hdrs"):
                    for k in list(new_req.unredirected_hdrs.keys()):
                        if k.lower() == "authorization":
                            del new_req.unredirected_hdrs[k]
            return new_req

    return urllib.request.build_opener(_SafeRedirectHandler())


def _parse_content_range_total(header_val: str) -> int:
    """Extract total byte length from 'Content-Range: bytes start-end/total'."""
    if not header_val:
        return 0
    s = str(header_val).strip()
    if "/" not in s:
        return 0
    tail = s.split("/", 1)[1].strip()
    if tail.isdigit():
        return int(tail)
    return 0


def _sleep_cancelable(seconds: float, cancel_ev: _threading.Event) -> bool:
    """Sleep up to `seconds`, returning True immediately if cancelled."""
    import time as _time

    end_t = _time.perf_counter() + max(0.0, float(seconds))
    while _time.perf_counter() < end_t:
        if cancel_ev.is_set():
            return True
        _time.sleep(min(0.2, max(0.01, end_t - _time.perf_counter())))
    return cancel_ev.is_set()


def _download_via_http_stream(
    job_id: str,
    repo_id: str,
    repo_type: str,
    file_path: str,
    revision: str,
    dest_path: str,
    token: str,
    expected_size: int,
    cancel_ev: _threading.Event,
    segment_bytes: int = _HF_HTTP_SEGMENT_BYTES,
    max_retries: int = _HF_HTTP_MAX_RETRIES,
    t0: float | None = None,
    _resolve_url_override: str = "",
) -> str:
    """Segmented Range-resumable HTTP downloader (64 MiB chunks by default).
    Avoids single-stream 2 GiB (2,147,483,648-byte) proxy/AV/hf_xet/hf_transfer stalls,
    strips Authorization on cross-origin CDN redirects, retries transient failures with
    fresh URL resolution, and verifies final exact file size before replacing dest_path."""
    from urllib.parse import quote
    import time as _time
    import urllib.error
    import urllib.request

    if t0 is None:
        t0 = _time.perf_counter()

    if _resolve_url_override:
        url = _resolve_url_override
    else:
        raw_prefix = "" if repo_type == "model" else ("datasets/" if repo_type == "dataset" else "spaces/")
        url = f"https://huggingface.co/{raw_prefix}{repo_id}/resolve/{quote(revision, safe='')}/{quote(file_path, safe='/')}"

    part_path = dest_path + ".part"
    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    opener = _make_safe_hf_opener()
    seg_size = max(1, int(segment_bytes))
    read_size = max(1024, min(_HF_HTTP_READ_BYTES, seg_size))

    existing = os.path.getsize(part_path) if os.path.isfile(part_path) else 0
    total = max(0, int(expected_size or 0))
    if total > 0 and existing > total:
        print(f"[jvX-HF Downloader] Existing .part ({existing:,} bytes) exceeds expected size ({total:,} bytes); restarting cleanly.")
        try:
            os.remove(part_path)
        except OSError:
            pass
        existing = 0

    if total > 0 and existing == total:
        _finalize_downloaded_file(part_path, dest_path)
        return "done"

    done = existing
    t_last = _time.perf_counter()
    bytes_last = done
    speed_ema = 0.0
    retries = 0
    server_supports_range = True

    def _emit_progress(force: bool = False):
        nonlocal t_last, bytes_last, speed_ema
        now = _time.perf_counter()
        dt = now - t_last
        if (not force) and dt < 0.35:
            return
        if dt > 1e-3 and done >= bytes_last:
            inst_speed = (done - bytes_last) / dt
            speed_ema = inst_speed if speed_ema <= 0 else (speed_ema * 0.65 + inst_speed * 0.35)
        rem = max(0, total - done) if total > 0 else 0
        eta = (rem / speed_ema) if (speed_ema > 1.0 and rem > 0) else 0.0
        prog = min(0.999, float(done) / float(total)) if total > 0 else 0.0
        _update_hf_job(
            job_id,
            downloaded_bytes=int(done),
            total_bytes=int(total),
            progress=round(prog, 4),
            speed_bps=round(speed_ema, 1),
            eta_sec=round(eta, 1),
            elapsed=round(now - t0, 1),
        )
        t_last = now
        bytes_last = done

    print(
        f"[jvX-HF Downloader] Segmented HTTP download: {repo_id}/{file_path} "
        f"(start={done:,} bytes, total={total:,} bytes, segment={seg_size // (1024 * 1024) or 1} MiB)"
    )

    while True:
        if cancel_ev.is_set():
            return "cancelled"
        if total > 0 and done >= total:
            break

        headers = {"User-Agent": "ComfyUI-jvXnodes/hf-downloader"}
        if token:
            headers["Authorization"] = f"Bearer {token}"

        if server_supports_range:
            seg_end = min(total - 1, done + seg_size - 1) if total > 0 else (done + seg_size - 1)
            headers["Range"] = f"bytes={done}-{seg_end}"

        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with opener.open(req, timeout=45) as resp:
                status = int(getattr(resp, "status", 200))
                cr_total = _parse_content_range_total(resp.headers.get("Content-Range") or "")
                linked_size_hdr = str(resp.headers.get("X-Linked-Size") or "").strip()
                if cr_total > 0:
                    total = cr_total
                elif linked_size_hdr.isdigit() and int(linked_size_hdr) > 0:
                    total = int(linked_size_hdr)

                if status == 206:
                    mode = "ab" if done > 0 else "wb"
                    seg_bytes_read = 0
                    with open(part_path, mode) as fp:
                        while True:
                            if cancel_ev.is_set():
                                return "cancelled"
                            chunk = resp.read(read_size)
                            if not chunk:
                                break
                            try:
                                fp.write(chunk)
                            except OSError as disk_err:
                                raise RuntimeError(
                                    f"Disk write error at {done:,} bytes ({disk_err}). "
                                    f"Check free space, permissions, filesystem limits, or antivirus locks."
                                ) from disk_err
                            done += len(chunk)
                            seg_bytes_read += len(chunk)
                            _emit_progress(force=False)
                        fp.flush()
                    if seg_bytes_read == 0:
                        raise RuntimeError(f"Empty HTTP 206 segment at byte offset {done:,}.")
                    retries = 0
                    _emit_progress(force=True)
                    if total > 0 and done >= total:
                        break
                    continue

                if status == 200:
                    # Server ignored Range and returned the full body
                    server_supports_range = False
                    clen = int(resp.headers.get("Content-Length") or 0)
                    if clen > 0:
                        total = clen
                    done = 0
                    bytes_last = 0
                    with open(part_path, "wb") as fp:
                        while True:
                            if cancel_ev.is_set():
                                return "cancelled"
                            chunk = resp.read(read_size)
                            if not chunk:
                                break
                            try:
                                fp.write(chunk)
                            except OSError as disk_err:
                                raise RuntimeError(
                                    f"Disk write error at {done:,} bytes ({disk_err}). "
                                    f"Check free space, permissions, filesystem limits, or antivirus locks."
                                ) from disk_err
                            done += len(chunk)
                            _emit_progress(force=False)
                        fp.flush()
                    _emit_progress(force=True)
                    if total > 0 and done < total:
                        server_supports_range = True
                        raise RuntimeError(f"Stream ended early at {done:,} / {total:,} bytes.")
                    break

                raise RuntimeError(f"Unexpected HTTP status {status} at byte offset {done:,}.")

        except urllib.error.HTTPError as he:
            code = int(getattr(he, "code", 0) or 0)
            if code == 416:
                cr_tot = _parse_content_range_total(he.headers.get("Content-Range") or "") if he.headers else 0
                if cr_tot > 0:
                    total = cr_tot
                if total > 0 and done >= total:
                    break
                if os.path.isfile(part_path):
                    try:
                        os.remove(part_path)
                    except OSError:
                        pass
                done = 0
                bytes_last = 0
                retries += 1
                if retries > max_retries:
                    raise RuntimeError(f"HTTP 416 Range mismatch persisted after {max_retries} retries.") from he
                continue
            if code in (401, 403, 404):
                raise RuntimeError(
                    f"HTTP {code} downloading {repo_id}/{file_path} at offset {done:,} bytes. "
                    f"Check repo access / HF Token."
                ) from he
            retries += 1
            wait_sec = min(12.0, float(2 ** min(retries - 1, 3)))
            print(
                f"[jvX-HF Downloader] HTTP {code} at {done:,} bytes "
                f"(retry {retries}/{max_retries} in {wait_sec:.0f}s)..."
            )
            if retries > max_retries:
                raise RuntimeError(
                    f"HTTP {code} persisted at byte offset {done:,} / {total:,} after {max_retries} retries."
                ) from he
            if _sleep_cancelable(wait_sec, cancel_ev):
                return "cancelled"

        except RuntimeError as rt_err:
            if "Disk write error" in str(rt_err):
                raise
            retries += 1
            wait_sec = min(12.0, float(2 ** min(retries - 1, 3)))
            print(
                f"[jvX-HF Downloader] {rt_err} (retry {retries}/{max_retries} in {wait_sec:.0f}s)..."
            )
            if retries > max_retries:
                raise
            if _sleep_cancelable(wait_sec, cancel_ev):
                return "cancelled"

        except Exception as net_err:
            retries += 1
            wait_sec = min(12.0, float(2 ** min(retries - 1, 3)))
            print(
                f"[jvX-HF Downloader] Network error at {done:,} bytes: {net_err} "
                f"(retry {retries}/{max_retries} in {wait_sec:.0f}s)..."
            )
            if retries > max_retries:
                raise RuntimeError(
                    f"Download failed at {done:,} / {total:,} bytes after {max_retries} retries: {net_err}"
                ) from net_err
            if _sleep_cancelable(wait_sec, cancel_ev):
                return "cancelled"

    if cancel_ev.is_set():
        return "cancelled"

    actual_size = os.path.getsize(part_path) if os.path.isfile(part_path) else 0
    if total > 0 and actual_size != total:
        raise RuntimeError(
            f"Incomplete file: received {actual_size:,} bytes, expected {total:,} bytes."
        )

    _finalize_downloaded_file(part_path, dest_path)
    return "done"


def _is_non_retryable_hf_error(err_text: str) -> bool:
    low = str(err_text or "").lower()
    return any(
        tok in low
        for tok in (
            "401",
            "403",
            "404",
            "unauthorized",
            "gatedrepo",
            "gated repo",
            "repositorynotfound",
            "repository not found",
            "invalid token",
            "access denied",
        )
    )


def _execute_single_hf_job(job_id: str) -> None:
    import shutil
    import subprocess
    import time as _time

    with _HF_DL_LOCK:
        job = _HF_DL_JOBS.get(job_id)
        if not job:
            return
        cancel_ev = job["cancel_event"]
        if cancel_ev.is_set():
            job["status"] = "cancelled"
            return
        repo_id = job["repo_id"]
        repo_type = job["repo_type"]
        file_path = job["file_path"]
        revision = job["revision"]
        target_dir = job["target_dir"]
        keep_subdir = bool(job["keep_subdir"])
        expected_size = int(job["total_bytes"] or 0)
        req_token = job.get("_token", "")

    t0 = _time.perf_counter()
    eff_token = _resolve_hf_token(req_token)
    os.makedirs(target_dir, exist_ok=True)

    if keep_subdir:
        rel_parts = [p for p in file_path.replace("\\", "/").split("/") if p and p not in (".", "..")]
        dest_path = os.path.join(target_dir, *rel_parts)
    else:
        dest_path = os.path.join(target_dir, os.path.basename(file_path))

    staging_root, staging_dir = _hf_make_staging_dir(target_dir, repo_id, file_path)
    cli_exe, cli_label = _find_hf_cli_executable()

    _update_hf_job(
        job_id,
        status="running",
        backend=cli_label if cli_exe else "HTTP Range (64MB)",
        dest_path=dest_path,
        elapsed=0.0,
    )

    try:
        need_http_fallback = not bool(cli_exe)
        fallback_reason = ""

        if cli_exe:
            os.makedirs(staging_dir, exist_ok=True)
            cmd = [
                cli_exe,
                "download",
                repo_id,
                file_path,
                "--local-dir", staging_dir,
                "--revision", revision,
            ]
            if repo_type in ("dataset", "space"):
                cmd.extend(["--repo-type", repo_type])
            if eff_token:
                cmd.extend(["--token", eff_token])

            env = os.environ.copy()
            if eff_token:
                env["HF_TOKEN"] = eff_token
            # Disable hf_xet by default to prevent 2 GiB (2,147,483,648-byte) stalls on Windows,
            # and do NOT force HF_HUB_ENABLE_HF_TRANSFER=1. Users can explicitly set HF_HUB_DISABLE_XET=0 to opt in.
            env.setdefault("HF_HUB_DISABLE_XET", "1")
            env.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
            env["HF_HUB_DISABLE_TELEMETRY"] = "1"
            env["PYTHONIOENCODING"] = "utf-8"

            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            with _HF_DL_LOCK:
                if job_id in _HF_DL_JOBS:
                    _HF_DL_JOBS[job_id]["proc"] = proc

            err_lines: list[str] = []

            def _drain(pipe, collect: bool):
                try:
                    for raw_l in iter(pipe.readline, b""):
                        if collect:
                            txt = raw_l.decode("utf-8", errors="replace").strip()
                            if txt:
                                err_lines.append(txt)
                                if len(err_lines) > 30:
                                    err_lines.pop(0)
                                print(f"[jvX-HF Downloader/{cli_label}] {txt}")
                except Exception:
                    pass

            t_out = _threading.Thread(target=_drain, args=(proc.stdout, False), daemon=True)
            t_err = _threading.Thread(target=_drain, args=(proc.stderr, True), daemon=True)
            t_out.start()
            t_err.start()

            t_last = _time.perf_counter()
            bytes_last = _scan_staging_downloaded_bytes(staging_dir, file_path)
            t_last_progress = t_last
            speed_ema = 0.0
            stalled = False

            while proc.poll() is None:
                if cancel_ev.is_set():
                    _terminate_proc_tree(proc)
                    _update_hf_job(job_id, status="cancelled", speed_bps=0.0, eta_sec=0.0, elapsed=round(_time.perf_counter() - t0, 1))
                    return
                _time.sleep(0.4)
                now = _time.perf_counter()
                cur_bytes = _scan_staging_downloaded_bytes(staging_dir, file_path)
                dt = max(1e-3, now - t_last)
                if cur_bytes > bytes_last:
                    t_last_progress = now
                    inst_sp = (cur_bytes - bytes_last) / dt
                    speed_ema = inst_sp if speed_ema <= 0 else (speed_ema * 0.65 + inst_sp * 0.35)
                elif (now - t_last_progress) >= _HF_STALL_TIMEOUT_SEC:
                    stalled = True
                    fallback_reason = (
                        f"{cli_label} stalled at {cur_bytes:,} bytes for {_HF_STALL_TIMEOUT_SEC:.0f}s"
                    )
                    print(f"[jvX-HF Downloader] {fallback_reason}; killing process tree and falling back to 64 MiB Range HTTP.")
                    _terminate_proc_tree(proc)
                    break
                else:
                    speed_ema = 0.0 if (now - t_last_progress) > 4.0 else (speed_ema * 0.65)
                t_last = now
                bytes_last = cur_bytes
                rem = max(0, expected_size - cur_bytes) if expected_size > 0 else 0
                eta = (rem / speed_ema) if (speed_ema > 1.0 and rem > 0) else 0.0
                prog = min(0.999, float(cur_bytes) / float(expected_size)) if expected_size > 0 else 0.0
                _update_hf_job(
                    job_id,
                    downloaded_bytes=int(cur_bytes),
                    progress=round(prog, 4),
                    speed_bps=round(speed_ema, 1),
                    eta_sec=round(eta, 1),
                    elapsed=round(now - t0, 1),
                )

            t_out.join(timeout=3)
            t_err.join(timeout=3)

            if cancel_ev.is_set():
                _update_hf_job(job_id, status="cancelled", speed_bps=0.0, eta_sec=0.0, elapsed=round(_time.perf_counter() - t0, 1))
                return

            if stalled:
                need_http_fallback = True
            elif proc.returncode != 0:
                err_msg = " | ".join(err_lines[-3:]) if err_lines else f"{cli_label} exited with code {proc.returncode}"
                if _is_non_retryable_hf_error(err_msg):
                    raise RuntimeError(err_msg)
                fallback_reason = f"{cli_label} failed ({err_msg})"
                print(f"[jvX-HF Downloader] {fallback_reason}; falling back to 64 MiB Range HTTP.")
                need_http_fallback = True
            else:
                staged_file = os.path.join(staging_dir, *file_path.split("/"))
                if not os.path.isfile(staged_file):
                    fallback_reason = f"{cli_label} finished but output file was missing in staging dir"
                    print(f"[jvX-HF Downloader] {fallback_reason}; falling back to 64 MiB Range HTTP.")
                    need_http_fallback = True
                else:
                    staged_size = os.path.getsize(staged_file)
                    if expected_size > 0 and staged_size != expected_size:
                        fallback_reason = (
                            f"{cli_label} returned truncated file ({staged_size:,} / {expected_size:,} bytes)"
                        )
                        print(f"[jvX-HF Downloader] {fallback_reason}; falling back to 64 MiB Range HTTP.")
                        need_http_fallback = True
                    else:
                        _finalize_downloaded_file(staged_file, dest_path)
                        try:
                            shutil.rmtree(staging_dir, ignore_errors=True)
                            _cleanup_empty_dirs(staging_root, target_dir)
                        except Exception:
                            pass

            if need_http_fallback:
                with _HF_DL_LOCK:
                    if job_id in _HF_DL_JOBS:
                        _HF_DL_JOBS[job_id]["proc"] = None
                try:
                    shutil.rmtree(staging_dir, ignore_errors=True)
                    _cleanup_empty_dirs(staging_root, target_dir)
                except Exception:
                    pass

        if need_http_fallback:
            _update_hf_job(
                job_id,
                backend="HTTP Range (64MB)",
                speed_bps=0.0,
                eta_sec=0.0,
                error="",
            )
            res = _download_via_http_stream(
                job_id, repo_id, repo_type, file_path, revision, dest_path, eff_token, expected_size, cancel_ev, t0=t0
            )
            if res == "cancelled":
                _update_hf_job(job_id, status="cancelled", speed_bps=0.0, eta_sec=0.0, elapsed=round(_time.perf_counter() - t0, 1))
                return

        final_size = os.path.getsize(dest_path) if os.path.isfile(dest_path) else expected_size
        elapsed_final = round(_time.perf_counter() - t0, 1)
        print(f"[jvX-HF Downloader] Downloaded {repo_id}/{file_path} -> {dest_path} ({final_size:,} bytes in {elapsed_final}s)")
        _update_hf_job(
            job_id,
            status="done",
            downloaded_bytes=int(final_size),
            total_bytes=int(final_size if final_size > 0 else expected_size),
            progress=1.0,
            speed_bps=0.0,
            eta_sec=0.0,
            elapsed=elapsed_final,
            dest_path=dest_path,
        )
    except Exception as exc:
        if cancel_ev.is_set():
            _update_hf_job(job_id, status="cancelled", speed_bps=0.0, eta_sec=0.0, elapsed=round(_time.perf_counter() - t0, 1))
        else:
            print(f"[jvX-HF Downloader] Error downloading {repo_id}/{file_path}: {exc}")
            _update_hf_job(
                job_id,
                status="error",
                error=str(exc),
                speed_bps=0.0,
                eta_sec=0.0,
                elapsed=round(_time.perf_counter() - t0, 1),
            )
    finally:
        with _HF_DL_LOCK:
            if job_id in _HF_DL_JOBS:
                _HF_DL_JOBS[job_id]["proc"] = None
                _HF_DL_JOBS[job_id].pop("_token", None)


def _hf_download_worker_loop() -> None:
    global _HF_DL_WORKER_ACTIVE
    while True:
        with _HF_DL_LOCK:
            if not _HF_DL_QUEUE:
                _HF_DL_WORKER_ACTIVE = False
                return
            next_id = _HF_DL_QUEUE.pop(0)
        _execute_single_hf_job(next_id)


def _enqueue_hf_download_job(
    repo_id: str,
    repo_type: str,
    file_path: str,
    revision: str,
    category: str,
    target_dir: str,
    keep_subdir: bool,
    total_bytes: int,
    token: str = "",
) -> dict:
    global _HF_DL_WORKER_ACTIVE
    import uuid

    job_id = uuid.uuid4().hex[:12]
    job_rec = {
        "job_id": job_id,
        "repo_id": repo_id,
        "repo_type": repo_type,
        "file_path": file_path,
        "filename": os.path.basename(file_path),
        "revision": revision,
        "category": category,
        "target_dir": target_dir,
        "dest_path": os.path.join(target_dir, *(file_path.split("/") if keep_subdir else [os.path.basename(file_path)])),
        "keep_subdir": bool(keep_subdir),
        "status": "queued",
        "backend": "",
        "downloaded_bytes": 0,
        "total_bytes": int(total_bytes or 0),
        "progress": 0.0,
        "speed_bps": 0.0,
        "eta_sec": 0.0,
        "elapsed": 0.0,
        "error": "",
        "cancel_event": _threading.Event(),
        "proc": None,
        "_token": str(token or ""),
    }
    with _HF_DL_LOCK:
        _HF_DL_JOBS[job_id] = job_rec
        _HF_DL_ORDER.append(job_id)
        _HF_DL_QUEUE.append(job_id)
        start_worker = not _HF_DL_WORKER_ACTIVE
        if start_worker:
            _HF_DL_WORKER_ACTIVE = True
    _prune_hf_jobs()
    if start_worker:
        th = _threading.Thread(target=_hf_download_worker_loop, daemon=True)
        th.start()
    return {k: v for k, v in job_rec.items() if k not in ("cancel_event", "proc", "_token")}


def _snapshot_hf_jobs() -> list[dict]:
    with _HF_DL_LOCK:
        out = []
        for jid in reversed(_HF_DL_ORDER):
            j = _HF_DL_JOBS.get(jid)
            if not j:
                continue
            out.append({
                "job_id": j["job_id"],
                "repo_id": j["repo_id"],
                "repo_type": j["repo_type"],
                "file_path": j["file_path"],
                "filename": j["filename"],
                "revision": j["revision"],
                "category": j["category"],
                "target_dir": j["target_dir"],
                "dest_path": j["dest_path"],
                "status": j["status"],
                "backend": j["backend"],
                "downloaded_bytes": j["downloaded_bytes"],
                "total_bytes": j["total_bytes"],
                "progress": j["progress"],
                "speed_bps": j["speed_bps"],
                "eta_sec": j["eta_sec"],
                "elapsed": j["elapsed"],
                "error": j["error"],
            })
        return out


def _register_hf_downloader_routes():
    if not HAS_AIOHTTP or web is None or not HAS_SERVER or PromptServer is None:
        return
    server_inst = getattr(PromptServer, "instance", None)
    if server_inst is None or not hasattr(server_inst, "routes"):
        return
    routes = server_inst.routes
    if getattr(routes, "__jvx_hf_downloader_routes_registered", False):
        return

    @routes.get("/jvx_hf_downloader/folders")
    async def jvx_hf_downloader_folders(request):
        return web.json_response({
            "ok": True,
            "folders": _list_comfy_model_folders(),
            "backend": _detect_hf_backend_info(),
            "token": _get_hf_token_status(),
        }, headers={"Cache-Control": "no-store"})

    @routes.post("/jvx_hf_downloader/token")
    async def jvx_hf_downloader_token(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        _save_hf_token(str(payload.get("token") or ""))
        return web.json_response({"ok": True, "token": _get_hf_token_status()})

    @routes.post("/jvx_hf_downloader/inspect")
    async def jvx_hf_downloader_inspect(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        raw_url = str(payload.get("url") or "").strip()
        revision = str(payload.get("revision") or "main").strip() or "main"
        token = str(payload.get("token") or "").strip()
        try:
            res = await asyncio.to_thread(_inspect_hf_repo, raw_url, token, revision)
            return web.json_response(res, headers={"Cache-Control": "no-store"})
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=400)

    @routes.post("/jvx_hf_downloader/download")
    async def jvx_hf_downloader_download(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        repo_id = str(payload.get("repo_id") or "").strip()
        repo_type = str(payload.get("repo_type") or "model").strip().lower()
        revision = str(payload.get("revision") or "main").strip() or "main"
        category = str(payload.get("category") or "diffusion_models").strip()
        base_path = str(payload.get("base_path") or "").strip()
        subdir = str(payload.get("subdir") or "").strip()
        keep_subdir = bool(payload.get("keep_subdir", False))
        token = str(payload.get("token") or "").strip()
        raw_files = payload.get("files") if isinstance(payload.get("files"), list) else []

        if not repo_id or not raw_files:
            return web.json_response({"ok": False, "error": "Repository ID and at least one file are required."}, status=400)
        try:
            target_dir = _resolve_target_model_dir(category, base_path=base_path, subdir=subdir)
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=400)

        created = []
        for item in raw_files:
            if isinstance(item, str):
                fp, fsz = item.strip(), 0
            elif isinstance(item, dict):
                fp = str(item.get("path") or "").strip()
                fsz = int(item.get("size") or 0)
            else:
                continue
            if not fp:
                continue
            created.append(_enqueue_hf_download_job(
                repo_id=repo_id,
                repo_type=repo_type,
                file_path=fp,
                revision=revision,
                category=category,
                target_dir=target_dir,
                keep_subdir=keep_subdir,
                total_bytes=fsz,
                token=token,
            ))

        return web.json_response({"ok": True, "jobs": created, "all_jobs": _snapshot_hf_jobs()})

    @routes.get("/jvx_hf_downloader/status")
    async def jvx_hf_downloader_status(request):
        return web.json_response({
            "ok": True,
            "jobs": _snapshot_hf_jobs(),
            "backend": _detect_hf_backend_info(),
            "token": _get_hf_token_status(),
        }, headers={"Cache-Control": "no-store"})

    @routes.post("/jvx_hf_downloader/cancel")
    async def jvx_hf_downloader_cancel(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        jid = str(payload.get("job_id") or "").strip()
        proc_to_kill = None
        with _HF_DL_LOCK:
            job = _HF_DL_JOBS.get(jid)
            if not job:
                return web.json_response({"ok": False, "error": "Job not found"}, status=404)
            job["cancel_event"].set()
            if job["status"] == "queued":
                job["status"] = "cancelled"
                try:
                    _HF_DL_QUEUE.remove(jid)
                except ValueError:
                    pass
            proc_to_kill = job.get("proc")
        if proc_to_kill is not None and proc_to_kill.poll() is None:
            _terminate_proc_tree(proc_to_kill)
        return web.json_response({"ok": True, "jobs": _snapshot_hf_jobs()})

    @routes.post("/jvx_hf_downloader/clear")
    async def jvx_hf_downloader_clear(request):
        with _HF_DL_LOCK:
            keep_order = []
            for jid in _HF_DL_ORDER:
                j = _HF_DL_JOBS.get(jid)
                if j and j.get("status") in ("queued", "running"):
                    keep_order.append(jid)
                else:
                    _HF_DL_JOBS.pop(jid, None)
            _HF_DL_ORDER[:] = keep_order
        return web.json_response({"ok": True, "jobs": _snapshot_hf_jobs()})

    @routes.post("/jvx_hf_downloader/open_folder")
    async def jvx_hf_downloader_open_folder(request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        req_path = str(payload.get("path") or "").strip()
        if not req_path:
            return web.json_response({"ok": False, "error": "Missing path"}, status=400)
        real_req = os.path.realpath(req_path)
        allowed = False
        for item in _list_comfy_model_folders():
            for root_p in item["paths"]:
                r_root = os.path.realpath(root_p)
                try:
                    if os.path.commonpath([r_root, real_req]) == r_root:
                        allowed = True
                        break
                except ValueError:
                    pass
            if allowed:
                break
        if not allowed:
            return web.json_response({"ok": False, "error": "Path outside model directories"}, status=403)
        ok, msg = _open_path_in_os(real_req, "folder")
        return web.json_response({"ok": True} if ok else {"ok": False, "error": msg}, status=200 if ok else 404)

    routes.__jvx_hf_downloader_routes_registered = True


_register_hf_downloader_routes()



class HFDownloaderNode:
    CATEGORY = "jvX / Loaders"
    DESCRIPTION = "Summons the single floating / top-bar-dockable jvX HF Downloader panel (auto-removes the trigger node so nothing stays on the canvas or blocks the queue)."
    FUNCTION = "noop"
    RETURN_TYPES = ()
    OUTPUT_NODE = False

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
        }

    def noop(self):
        return ()


NODE_CLASS_MAPPINGS = {
    "jvX_MultiImageLoader": MultiImageLoaderNode,
    "jvX_VideoLoader": VideoLoaderNode,
    "jvX_AudioLoader": AudioLoaderNode,
    "jvX_PipeIn": PipeInNode,
    "jvX_PipeOut": PipeOutNode,
    "jvX_BooleanGate": BooleanGateNode,
    "jvX_MultiSwitch": MultiSwitchNode,
    "jvX_PreviewVideo": PreviewVideoNode,
    "jvX_GroupController": GroupControllerNode,
    "jvX_LoraStack": LoraStackNode,
    "jvX_PromptListHub": PromptListHubNode,
    "jvX_PromptListReceiver": PromptListReceiverNode,
    "jvX_VideoSaver": VideoSaverNode,
    "jvX_VideoStudio": VideoStudioNode,
    "jvX_AudioPlayer": AudioPlayerNode,
    "jvX_ImageSaver": ImageSaverNode,
    "jvX_HFDownloader": HFDownloaderNode,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "jvX_MultiImageLoader": "jvX-Multi Image Loader",
    "jvX_VideoLoader": "jvX-Video Loader",
    "jvX_AudioLoader": "jvX-Audio Loader",
    "jvX_PipeIn": "jvX-Pipe In",
    "jvX_PipeOut": "jvX-Pipe Out",
    "jvX_BooleanGate": "jvX-Boolean Gate",
    "jvX_MultiSwitch": "jvX-Multi Switch",
    "jvX_PreviewVideo": "jvX-Preview Video",
    "jvX_GroupController": "jvX-Group Controller",
    "jvX_LoraStack": "jvX-LoRA Stack",
    "jvX_PromptListHub": "jvX-Prompt List Hub",
    "jvX_PromptListReceiver": "jvX-Prompt List Receiver",
    "jvX_VideoSaver": "jvX-Video Saver",
    "jvX_VideoStudio": "jvX-Video Studio",
    "jvX_AudioPlayer": "jvX-Audio Player",
    "jvX_ImageSaver": "jvX-Image Saver",
    "jvX_HFDownloader": "jvX-HF Downloader",
}
