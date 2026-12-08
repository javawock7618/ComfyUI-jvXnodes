import asyncio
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
        trim_s = max(0.0, min(0.99, float(state.get("trimStart", 0.0))))
        trim_e = max(trim_s + 0.01, min(1.0, float(state.get("trimEnd", 1.0))))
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
        frames_tensor = _apply_video_size_method(frames_tensor, width, height, multiple, method, resample)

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
        needs_reencode = is_cropped or is_resized or is_trimmed or is_fps_forced or audio_output_muted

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
    if cache_id in _PREVIEW_VIDEO_CACHE:
        _cleanup_preview_mp4(_PREVIEW_VIDEO_CACHE.get(cache_id))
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
    # Free uncompressed raw_frames on older entries beyond _PREVIEW_VIDEO_MAX_RAW_CACHE to bound RAM usage
    if len(_PREVIEW_VIDEO_CACHE_ORDER) > _PREVIEW_VIDEO_MAX_RAW_CACHE:
        for older_id in _PREVIEW_VIDEO_CACHE_ORDER[:-_PREVIEW_VIDEO_MAX_RAW_CACHE]:
            older_entry = _PREVIEW_VIDEO_CACHE.get(older_id)
            if isinstance(older_entry, dict) and older_entry.get("raw_frames") is not None:
                older_entry["raw_frames"] = None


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
                v_stream.options = {"crf": "18", "preset": "veryfast"}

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

    _, h, w, _ = frames_u8.shape
    ew = w - (w % 2) if w > 2 else max(2, w)
    eh = h - (h % 2) if h > 2 else max(2, h)
    tmp_wav = None
    tmp_meta = None
    try:
        cmd = [
            ffmpeg_exe,
            "-y",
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
        assert proc.stdin is not None
        for i in range(frames_u8.shape[0]):
            proc.stdin.write(np.ascontiguousarray(frames_u8[i, :eh, :ew, :]).tobytes())
        proc.stdin.close()
        proc.wait(timeout=180)
        return proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0
    except Exception:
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
            },
        }

    def preview_video(self, images: torch.Tensor, fps: float = 24.0, audio=None, prompt=None, extra_pnginfo=None):
        import uuid

        safe_fps = max(1.0, min(120.0, float(fps or 24.0)))
        if not isinstance(images, torch.Tensor) or images.numel() == 0:
            return {"ui": {"jvx_preview_video": []}}

        frames = images.detach()
        if frames.ndim == 3:
            frames = frames.unsqueeze(0)
        if frames.ndim != 4 or frames.shape[0] <= 0:
            return {"ui": {"jvx_preview_video": []}}

        _, orig_h, orig_w, c = frames.shape
        if c > 3:
            frames = frames[..., :3]
        elif c == 1:
            frames = frames.repeat(1, 1, 1, 3)

        frames_u8 = np.ascontiguousarray(
            (torch.clamp(frames.to(torch.float32), 0.0, 1.0) * 255.0).round().to(torch.uint8).cpu().numpy()
        )
        frame_count = int(frames_u8.shape[0])

        jpeg_frames = [_encode_frame_jpeg(frames_u8[i], quality=82) for i in range(frame_count)]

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
                "raw_frames": frames_u8,
                "audio_np": audio_np,
                "audio_sr": int(audio_sr),
                "wav": wav_bytes,
                "fps": float(safe_fps),
                "width": int(orig_w),
                "height": int(orig_h),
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


class PromptListHubNode:
    CATEGORY = "jvX / Prompt"
    FUNCTION = "build_list"
    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("prompts",)
    OUTPUT_IS_LIST = (True,)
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

        n = max(1, min(MAX_PROMPT_LIST_SLOTS, int(count or 1)))
        out_list = []
        for i in range(n):
            if i < len(raw_items) and isinstance(raw_items[i], dict):
                out_list.append(str(raw_items[i].get("prompt") or ""))
            else:
                out_list.append("")

        return (out_list,)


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
    allowed_exts = (".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".gif")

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

        saved_ok = False

        # 1. Try ComfyUI native VideoFromComponents + save_to (supports all native containers/codecs/bit_depth/color_space/chroma_subsampling/metadata)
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

        # 2. Fallback to PyAV / ffmpeg / OpenCV encoder (MP4/H.264) with workflow metadata embedded
        if not saved_ok:
            rgb_frames = frames[..., :3] if frames.shape[-1] > 3 else frames
            frames_u8 = np.ascontiguousarray(
                (torch.clamp(rgb_frames.to(torch.float32), 0.0, 1.0) * 255.0).round().to(torch.uint8).cpu().numpy()
            )
            audio_np, audio_sr = _extract_audio_numpy(audio)
            if ext != "mp4":
                file_name = f"{filename}_{counter:05}_.mp4"
                full_path = os.path.join(full_output_folder, file_name)
            saved_ok = _encode_preview_mp4_pyav(frames_u8, audio_np, audio_sr, safe_fps, full_path, metadata=saved_metadata)
            if not saved_ok:
                saved_ok = _encode_preview_mp4_ffmpeg(frames_u8, audio_np, audio_sr, safe_fps, full_path, metadata=saved_metadata)
            if not saved_ok:
                saved_ok = _encode_preview_mp4_cv2(frames_u8, safe_fps, full_path)

        if not saved_ok:
            raise RuntimeError(f"[jvX-Video Saver] Failed to save video to: {full_path}")

        if HAS_COMFY_UTILS and comfy is not None and hasattr(comfy.utils, "ProgressBar"):
            try:
                _pbar = comfy.utils.ProgressBar(1)
                _pbar.update_absolute(1, 1)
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
}
