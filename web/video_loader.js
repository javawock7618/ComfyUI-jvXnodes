import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { attachHorizontalDragNumber, clampNum, hideWidget, installCollapsibleIoSlots, installPersistentNodeSizing, isSizePair } from "./core_ui.js";

const EXT_NAME = "jvXnodes.VideoLoader";
const TARGET_NODE = "jvX_VideoLoader";
const PROP_KEY = "jvXVideoLoaderState";
const CHUNK_BYTES = 8 * 1024 * 1024;
const MIN_DOM_H = 210;

const BOUNDS = {
    minW: 360,
    minH: 260,
    maxW: 2600,
    maxH: 2400,
    defaultW: 680,
    defaultH: 600,
};

const COMPACT_VIDEO_WIDGETS = [
    "width",
    "height",
    "method",
    "resample",
    "multiple",
    "force_fps",
    "aspect_ratio",
    "video_state",
];

function ensureVideoLoaderLayoutStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById("jvx-video-loader-layout-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-video-loader-layout-styles";
    style.textContent = `
        /* ComfyUI Frontend 1.61+ (Nodes 2.0): full-flex DOM layout for jvX-Video Loader */
        .lg-node-widgets:has(.jvx-video-loader-root) {
            flex: 1 1 0% !important;
            min-height: 0px !important;
            gap: 0px !important;
            row-gap: 0px !important;
            padding: 0px !important;
            display: flex !important;
            flex-direction: column !important;
        }
        .lg-node-widget:has(.jvx-video-loader-root) {
            flex: 1 1 0% !important;
            height: auto !important;
            min-height: 0px !important;
            align-self: stretch !important;
            justify-content: flex-start !important;
            margin-top: 0px !important;
            padding-top: 0px !important;
            overflow: hidden !important;
        }
        .lg-node-widgets:has(.jvx-video-loader-root) > *:not(:has(.jvx-video-loader-root)) {
            display: none !important;
        }
    `;
    document.head.appendChild(style);
}

function cleanseNullMetaProps(node) {
    if (!node || !node.properties || typeof node.properties !== "object") return;
    for (const k of ["aux_id", "cnr_id", "ver"]) {
        if (node.properties[k] === null) {
            delete node.properties[k];
        }
    }
}

function hideCompactVideoWidget(node, name) {
    const w = hideWidget(node, name);
    if (!w) return null;
    w.hidden = true;
    if (!w.options) w.options = {};
    w.options.hidden = true;
    w.computeSize = () => [0, -4];
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    return w;
}

const COLOR_DEFAULTS = {
    enabled: false,
    exposure: 0.0,
    brightness: 0.0,
    contrast: 1.0,
    gamma: 1.0,
    saturation: 1.0,
    hue: 0.0,
    temperature: 0.0,
    tint: 0.0,
};

function normalizeColorConfig(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
        enabled: Boolean(src.enabled),
        exposure: clampNum(src.exposure, -2.0, 2.0, 0.0),
        brightness: clampNum(src.brightness, -1.0, 1.0, 0.0),
        contrast: clampNum(src.contrast, 0.0, 2.0, 1.0),
        gamma: clampNum(src.gamma, 0.2, 3.0, 1.0),
        saturation: clampNum(src.saturation, 0.0, 2.0, 1.0),
        hue: clampNum(src.hue, -180.0, 180.0, 0.0),
        temperature: clampNum(src.temperature, -1.0, 1.0, 0.0),
        tint: clampNum(src.tint, -1.0, 1.0, 0.0),
    };
}

function isColorConfigActive(cfg) {
    if (!cfg || !cfg.enabled) return false;
    return (
        Math.abs(cfg.exposure) > 1e-4 ||
        Math.abs(cfg.brightness) > 1e-4 ||
        Math.abs(cfg.contrast - 1.0) > 1e-4 ||
        Math.abs(cfg.gamma - 1.0) > 1e-4 ||
        Math.abs(cfg.saturation - 1.0) > 1e-4 ||
        Math.abs(cfg.hue) > 1e-3 ||
        Math.abs(cfg.temperature) > 1e-4 ||
        Math.abs(cfg.tint) > 1e-4
    );
}

const FRAME_SNAP_PRESETS = [
    { id: "free", label: "Free", step: 1, offset: 0 },
    { id: "minimax_h3", label: "MiniMax-H3 (17n+5)", step: 17, offset: 5 },
    { id: "wan_4n1", label: "Wan / Hunyuan (4n+1)", step: 4, offset: 1 },
    { id: "ltx_8n1", label: "LTX (8n+1)", step: 8, offset: 1 },
    { id: "mochi_6n1", label: "Mochi (6n+1)", step: 6, offset: 1 },
    { id: "custom", label: "Custom (An+B)", step: 17, offset: 5 },
];

const FRAME_SNAP_PRESET_MAP = new Map(FRAME_SNAP_PRESETS.map((p) => [p.id, p]));

function getFrameSnapSpec(st) {
    const preset = String(st?.frameSnapPreset || "free").trim().toLowerCase();
    if (preset === "free") {
        return { enabled: false, preset: "free", step: 1, offset: 0, tag: "" };
    }
    if (preset === "custom") {
        const step = Math.round(clampNum(st?.frameSnapStep, 1, 1024, 17));
        const offset = Math.round(clampNum(st?.frameSnapOffset, 0, 1023, 5));
        if (step === 1 && offset === 0) {
            return { enabled: false, preset: "custom", step: 1, offset: 0, tag: "" };
        }
        return {
            enabled: true,
            preset: "custom",
            step,
            offset,
            tag: offset > 0 ? `${step}n+${offset}` : `${step}n`,
        };
    }
    const found = FRAME_SNAP_PRESET_MAP.get(preset);
    if (found && !(found.step === 1 && found.offset === 0)) {
        return {
            enabled: true,
            preset: found.id,
            step: found.step,
            offset: found.offset,
            tag: found.offset > 0 ? `${found.step}n+${found.offset}` : `${found.step}n`,
        };
    }
    return { enabled: false, preset: "free", step: 1, offset: 0, tag: "" };
}

function snapFrameCountFloor(rawFrames, step, offset) {
    const raw = Math.max(1, Math.floor(Number(rawFrames) || 1));
    const st = Math.max(1, Math.round(Number(step) || 1));
    const off = Math.max(0, Math.round(Number(offset) || 0));
    if (st === 1 && off === 0) return raw;
    const minValid = off >= 1 ? off : st;
    if (raw < minValid) return raw;
    const n = Math.floor((raw - off) / st);
    let snapped = n * st + off;
    if (snapped < 1) return minValid;
    if (snapped > raw) snapped = Math.max(minValid, snapped - st);
    return snapped;
}

function getNextSnappedFrame(curF, maxAvailF, step, offset) {
    const cur = Math.max(1, Math.floor(Number(curF) || 1));
    const maxA = Math.max(1, Math.floor(Number(maxAvailF) || 1));
    const st = Math.max(1, Math.round(Number(step) || 1));
    const off = Math.max(0, Math.round(Number(offset) || 0));
    if (st === 1 && off === 0) return Math.min(maxA, cur + 1);
    const minValid = off >= 1 ? off : st;
    if (maxA < minValid) return Math.max(1, Math.min(maxA, cur + 1));
    const maxValid = snapFrameCountFloor(maxA, st, off);
    if (cur < minValid) return minValid;
    const n = Math.floor((cur - off) / st);
    let next = (n + 1) * st + off;
    if (next <= cur) next += st;
    return Math.min(next, maxValid);
}

function getPrevSnappedFrame(curF, maxAvailF, step, offset) {
    const cur = Math.max(1, Math.floor(Number(curF) || 1));
    const maxA = Math.max(1, Math.floor(Number(maxAvailF) || 1));
    const st = Math.max(1, Math.round(Number(step) || 1));
    const off = Math.max(0, Math.round(Number(offset) || 0));
    if (st === 1 && off === 0) return Math.max(1, cur - 1);
    const minValid = off >= 1 ? off : st;
    if (maxA < minValid) return Math.max(1, cur - 1);
    if (cur <= minValid) return minValid;
    const curSnapped = snapFrameCountFloor(Math.min(cur, maxA), st, off);
    if (curSnapped < cur) return Math.max(minValid, curSnapped);
    return Math.max(minValid, curSnapped - st);
}

function parseRatio(label) {
    if (!label || label === "Free") return null;
    const parts = String(label).split(":");
    if (parts.length !== 2) return null;
    const w = parseFloat(parts[0]);
    const h = parseFloat(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    return w / h;
}

function snapToMultipleAllowZero(val, multiple, minPos = 8, maxVal = 8192) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) {
        return 0;
    }
    const m = Math.max(1, Math.round(Number(multiple) || 1));
    if (m <= 1) {
        return Math.round(clampNum(num, minPos, maxVal, minPos));
    }
    const snapped = Math.round(num / m) * m;
    const minMult = Math.max(minPos, Math.ceil(minPos / m) * m);
    const maxMult = Math.max(minMult, Math.floor(maxVal / m) * m);
    return Math.round(clampNum(snapped, minMult, maxMult, minMult));
}

function setWidgetValueSilently(widget, val) {
    if (!widget) return;
    widget.__jSilentUpdate = true;
    try {
        widget.value = val;
        widget.__jLastVal = val;
        if (widget.inputEl) {
            widget.inputEl.value = String(val);
        }
    } finally {
        widget.__jSilentUpdate = false;
    }
}

function resolvePreviewUrl(source) {
    if (!source) return "";
    const raw = String(source).trim();
    if (!raw) return "";
    if (raw.startsWith("blob:")) return raw;
    if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("/")) {
        return api.apiURL(`/jvx_video_view?path=${encodeURIComponent(raw)}`);
    }
    const normalized = raw.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    const file = encodeURIComponent(segments.pop() || "");
    const sub = encodeURIComponent(segments.join("/"));
    return api.apiURL(`/view?filename=${file}&type=input${sub ? `&subfolder=${sub}` : ""}`);
}

function getLocalVideoBounds(stageEl, videoEl) {
    const cw = Math.max(1, stageEl.clientWidth || stageEl.offsetWidth || 1);
    const ch = Math.max(1, stageEl.clientHeight || stageEl.offsetHeight || 1);
    const vw = videoEl.videoWidth > 0 ? videoEl.videoWidth : cw;
    const vh = videoEl.videoHeight > 0 ? videoEl.videoHeight : ch;
    const scale = Math.min(cw / vw, ch / vh);
    const w = vw * scale;
    const h = vh * scale;
    const x = (cw - w) * 0.5;
    const y = (ch - h) * 0.5;
    return { x, y, w, h, vw, vh, cw, ch };
}

function clientToVideoNorm(clientX, clientY, stageEl, localBounds) {
    const rect = stageEl.getBoundingClientRect();
    const scaleX = rect.width / Math.max(1, localBounds.cw);
    const scaleY = rect.height / Math.max(1, localBounds.ch);
    const localX = (clientX - rect.left) / (scaleX || 1);
    const localY = (clientY - rect.top) / (scaleY || 1);
    return {
        x: (localX - localBounds.x) / Math.max(1, localBounds.w),
        y: (localY - localBounds.y) / Math.max(1, localBounds.h),
    };
}

function formatClock(sec) {
    const val = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(val / 60);
    const rem = val - mins * 60;
    return mins > 0 ? `${mins}:${rem.toFixed(1).padStart(4, "0")}s` : `${val.toFixed(2)}s`;
}

function formatTimeDisplay(sec) {
    const val = Math.max(0, Number(sec) || 0);
    if (val < 60) {
        return `${val.toFixed(2)}s`;
    }
    const hrs = Math.floor(val / 3600);
    const mins = Math.floor((val % 3600) / 60);
    const rem = val - hrs * 3600 - mins * 60;
    const remStr = rem.toFixed(2).padStart(5, "0");
    if (hrs > 0) {
        return `${hrs}:${String(mins).padStart(2, "0")}:${remStr}`;
    }
    return `${mins}:${remStr}`;
}

function parseTimeInputToSec(raw) {
    const text = String(raw ?? "").trim().replace(/s$/i, "").trim();
    if (!text) return NaN;
    if (text.includes(":")) {
        const parts = text.split(":").map((p) => Number(p.trim()));
        if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        return NaN;
    }
    const num = Number(text);
    return Number.isFinite(num) ? num : NaN;
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        slotsCollapsed: false,
        videoPath: "",
        videoName: "",
        duration: 0,
        fps: 24,
        trimStart: 0.0,
        trimEnd: 1.0,
        frameSnapPreset: "free",
        frameSnapStep: 17,
        frameSnapOffset: 5,
        trimInputUnit: "frame",
        crop: { x: 0.0, y: 0.0, w: 1.0, h: 1.0 },
        cropEnabled: true,
        filmstripEnabled: true,
        audioOutputMuted: false,
        colorPanelOpen: false,
        color: { ...COLOR_DEFAULTS },
        volume: 1.0,
        muted: false,
    };
}

function normalizeState(raw) {
    const def = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(src.uiSize)
        ? src.uiSize
        : (isSizePair(src.size) ? src.size : def.size);

    const trimStart = clampNum(src.trimStart, 0.0, 0.9999, 0.0);
    const trimEnd = clampNum(src.trimEnd, Math.min(1.0, trimStart + 0.0001), 1.0, 1.0);
    const rawSnapPreset = typeof src.frameSnapPreset === "string" ? src.frameSnapPreset.trim().toLowerCase() : "free";
    const frameSnapPreset = FRAME_SNAP_PRESET_MAP.has(rawSnapPreset) ? rawSnapPreset : "free";
    const frameSnapStep = Math.round(clampNum(src.frameSnapStep, 1, 1024, 17));
    const frameSnapOffset = Math.round(clampNum(src.frameSnapOffset, 0, 1023, 5));
    const trimInputUnit = src.trimInputUnit === "time" ? "time" : "frame";

    const c = src.crop && typeof src.crop === "object" ? src.crop : {};
    const w = clampNum(c.w, 0.05, 1.0, 1.0);
    const h = clampNum(c.h, 0.05, 1.0, 1.0);
    const x = clampNum(c.x, 0.0, 1.0 - w, 0.0);
    const y = clampNum(c.y, 0.0, 1.0 - h, 0.0);

    return {
        size: [
            Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
            Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
        ],
        slotsCollapsed: Boolean(src.slotsCollapsed),
        videoPath: typeof src.videoPath === "string" ? src.videoPath : "",
        videoName: typeof src.videoName === "string" ? src.videoName : "",
        duration: Math.max(0, Number(src.duration) || 0),
        fps: Math.max(1, Number(src.fps) || 24),
        trimStart,
        trimEnd,
        frameSnapPreset,
        frameSnapStep,
        frameSnapOffset,
        trimInputUnit,
        crop: { x, y, w, h },
        cropEnabled: src.cropEnabled !== undefined ? Boolean(src.cropEnabled) : true,
        filmstripEnabled: src.filmstripEnabled !== undefined ? Boolean(src.filmstripEnabled) : true,
        audioOutputMuted: Boolean(src.audioOutputMuted),
        colorPanelOpen: Boolean(src.colorPanelOpen),
        color: normalizeColorConfig(src.color),
        volume: clampNum(src.volume, 0.0, 1.0, 1.0),
        muted: Boolean(src.muted),
    };
}

function persistState(node, state) {
    node.properties = node.properties || {};
    cleanseNullMetaProps(node);
    const normColor = normalizeColorConfig(state.color);
    node.properties[PROP_KEY] = {
        ...state,
        size: [...state.size],
        crop: { ...state.crop },
        color: { ...normColor },
    };
    const w = node.widgets?.find((item) => item.name === "video_state");
    if (w) {
        w.value = JSON.stringify({
            uiSize: state.size,
            slotsCollapsed: Boolean(state.slotsCollapsed),
            videoPath: state.videoPath,
            videoName: state.videoName,
            duration: state.duration,
            fps: state.fps,
            trimStart: state.trimStart,
            trimEnd: state.trimEnd,
            frameSnapPreset: state.frameSnapPreset || "free",
            frameSnapStep: Math.round(clampNum(state.frameSnapStep, 1, 1024, 17)),
            frameSnapOffset: Math.round(clampNum(state.frameSnapOffset, 0, 1023, 5)),
            trimInputUnit: state.trimInputUnit === "time" ? "time" : "frame",
            crop: state.crop,
            cropEnabled: state.cropEnabled,
            filmstripEnabled: Boolean(state.filmstripEnabled),
            audioOutputMuted: Boolean(state.audioOutputMuted),
            colorPanelOpen: Boolean(state.colorPanelOpen),
            color: normColor,
            volume: state.volume,
            muted: state.muted,
        });
    }
}

async function sendLargeVideoChunked(file, onProgress) {
    const cleanName = `${(file.name || "video.mp4").replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    const totalParts = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));

    for (let idx = 0; idx < totalParts; idx++) {
        if (typeof onProgress === "function") {
            onProgress(Math.round((idx / totalParts) * 100));
        }
        const slice = file.slice(idx * CHUNK_BYTES, Math.min(file.size, (idx + 1) * CHUNK_BYTES));
        const body = new FormData();
        body.append("chunk", slice);
        body.append("filename", cleanName);
        body.append("part_index", String(idx));
        body.append("part_total", String(totalParts));

        const res = await api.fetchApi("/jvx_video_chunk", { method: "POST", body });
        if (!res.ok) {
            throw new Error(`Chunk upload failed (${res.status})`);
        }
        if (idx === totalParts - 1) {
            const payload = await res.json();
            return payload.path || payload.name || cleanName;
        }
    }
    return cleanName;
}

function installFlexibleDomWidgetSizing(domWidget, minHeight, minWidth = 240) {
    if (!domWidget) return;
    domWidget.computeSize = () => [minWidth, minHeight];
    domWidget.computeLayoutSize = function () {
        if (this.options?.hideOnZoom && app.canvas?.ds?.scale < 0.5) {
            return { minHeight: 0, maxHeight: 0, minWidth: 0 };
        }
        return {
            minHeight,
            maxHeight: undefined,
            minWidth,
            maxWidth: undefined,
        };
    };

    const origDraw = domWidget.draw;
    if (typeof origDraw === "function") {
        domWidget.draw = function (ctx, targetNode, widgetWidth, y, widgetHeight) {
            if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) return origDraw.apply(this, arguments);
            const nodeH = isSizePair(targetNode?.size) ? Number(targetNode.size[1]) || 0 : 0;
            if (nodeH > 0 && Number.isFinite(y)) {
                const availH = Math.max(minHeight, Math.round(nodeH - y - 10));
                this.computedHeight = availH;
                return origDraw.call(this, ctx, targetNode, widgetWidth, y, availH);
            }
            return origDraw.apply(this, arguments);
        };
    }
}

function attachVideoLoaderUI(node) {
    ensureVideoLoaderLayoutStyles();
    cleanseNullMetaProps(node);
    if (node && node.__jVideoLoaderUI) {
        try {
            node.__jVideoLoaderUI.refreshFromNode?.();
        } catch {}
        return;
    }
    try {
        Object.defineProperty(node, "imgs", {
            get() { return undefined; },
            set() {},
            configurable: true,
        });
    } catch {}

    let state = normalizeState(node.properties?.[PROP_KEY]);

    const root = document.createElement("div");
    root.className = "jvx-video-loader-root";
    root.dataset.jvxDomRoot = "1";
    root.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        min-height: ${MIN_DOM_H}px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 8px;
        background: #141820;
        border: 1px solid #2b3446;
        border-radius: 6px;
        color: #e6ecf5;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        user-select: none;
        overflow: hidden;
    `;

    const sourceBar = document.createElement("div");
    sourceBar.style.cssText = "display:flex;gap:5px;align-items:center;flex-shrink:0;";

    const pathBox = document.createElement("input");
    pathBox.type = "text";
    pathBox.placeholder = "Local path, input file, or drop video onto preview...";
    pathBox.value = state.videoPath || state.videoName || "";
    pathBox.style.cssText = `
        flex: 1;
        min-width: 0;
        height: 24px;
        padding: 0 7px;
        background: #0d1118;
        color: #f1f5f9;
        border: 1px solid #354157;
        border-radius: 4px;
        font-size: 10.5px;
        user-select: text;
    `;

    const toggleSlotsBtn = document.createElement("button");
    toggleSlotsBtn.type = "button";
    toggleSlotsBtn.title = "Collapse / expand I/O slots";
    toggleSlotsBtn.style.cssText = `
        height: 24px;
        padding: 0 7px;
        background: #202938;
        color: #93c5fd;
        border: 1px solid #38465e;
        border-radius: 4px;
        font-size: 9.5px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
    `;

    const browseBtn = document.createElement("button");
    browseBtn.type = "button";
    browseBtn.textContent = "📁 Browse";
    browseBtn.style.cssText = `
        height: 24px;
        padding: 0 8px;
        background: #202938;
        color: #e2e8f0;
        border: 1px solid #38465e;
        border-radius: 4px;
        font-size: 10px;
        cursor: pointer;
        flex-shrink: 0;
    `;

    const resetCropBtn = document.createElement("button");
    resetCropBtn.type = "button";
    resetCropBtn.textContent = "Reset Crop";
    resetCropBtn.style.cssText = `
        height: 24px;
        padding: 0 8px;
        background: #202938;
        color: #93c5fd;
        border: 1px solid #38465e;
        border-radius: 4px;
        font-size: 10px;
        cursor: pointer;
        flex-shrink: 0;
    `;

    const hiddenPicker = document.createElement("input");
    hiddenPicker.type = "file";
    hiddenPicker.accept = "video/*,.mp4,.mov,.webm,.mkv,.avi";
    hiddenPicker.style.display = "none";

    sourceBar.append(toggleSlotsBtn, pathBox, browseBtn, resetCropBtn, hiddenPicker);

    const previewStage = document.createElement("div");
    previewStage.style.cssText = `
        position: relative;
        flex: 1 1 0%;
        min-width: 0;
        min-height: 110px;
        background: #090c11;
        border: 1px solid #2b3446;
        border-radius: 5px;
        overflow: hidden;
        touch-action: none;
    `;

    const videoEl = document.createElement("video");
    videoEl.playsInline = true;
    videoEl.preload = "auto";
    videoEl.crossOrigin = "anonymous";
    videoEl.muted = state.muted;
    videoEl.volume = state.volume;
    videoEl.style.cssText = `
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        pointer-events: none;
    `;

    const cropBox = document.createElement("div");
    cropBox.style.cssText = `
        position: absolute;
        display: block;
        border: 2px solid #38bdf8;
        box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.48);
        cursor: move;
        box-sizing: border-box;
        touch-action: none;
        z-index: 3;
    `;

    const resizeHandle = document.createElement("div");
    resizeHandle.title = "Drag bottom-right corner to resize";
    resizeHandle.style.cssText = `
        position: absolute;
        right: -7px;
        bottom: -7px;
        width: 15px;
        height: 15px;
        background: #38bdf8;
        border: 2px solid #090c11;
        border-radius: 3px;
        cursor: nwse-resize;
        touch-action: none;
        z-index: 4;
    `;

    // Real-time GPU SVG color grading filter (sRGB math matched 1:1 with backend PyTorch)
    const SVG_NS = "http://www.w3.org/2000/svg";
    const svgFilterId = `jvx_vl_col_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const colorSvg = document.createElementNS(SVG_NS, "svg");
    colorSvg.setAttribute("width", "0");
    colorSvg.setAttribute("height", "0");
    colorSvg.setAttribute("aria-hidden", "true");
    colorSvg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;";

    const svgDefs = document.createElementNS(SVG_NS, "defs");
    const svgFilter = document.createElementNS(SVG_NS, "filter");
    svgFilter.setAttribute("id", svgFilterId);
    svgFilter.setAttribute("color-interpolation-filters", "sRGB");
    svgFilter.setAttribute("x", "0%");
    svgFilter.setAttribute("y", "0%");
    svgFilter.setAttribute("width", "100%");
    svgFilter.setAttribute("height", "100%");

    // Step 1: Exposure + Brightness + Contrast (linear affine)
    const feLinear = document.createElementNS(SVG_NS, "feComponentTransfer");
    const feLinR = document.createElementNS(SVG_NS, "feFuncR");
    const feLinG = document.createElementNS(SVG_NS, "feFuncG");
    const feLinB = document.createElementNS(SVG_NS, "feFuncB");
    for (const f of [feLinR, feLinG, feLinB]) {
        f.setAttribute("type", "linear");
        f.setAttribute("slope", "1");
        f.setAttribute("intercept", "0");
    }
    feLinear.append(feLinR, feLinG, feLinB);

    // Step 2: Gamma (power)
    const feGamma = document.createElementNS(SVG_NS, "feComponentTransfer");
    const feGamR = document.createElementNS(SVG_NS, "feFuncR");
    const feGamG = document.createElementNS(SVG_NS, "feFuncG");
    const feGamB = document.createElementNS(SVG_NS, "feFuncB");
    for (const f of [feGamR, feGamG, feGamB]) {
        f.setAttribute("type", "gamma");
        f.setAttribute("amplitude", "1");
        f.setAttribute("exponent", "1");
        f.setAttribute("offset", "0");
    }
    feGamma.append(feGamR, feGamG, feGamB);

    // Step 3: Temperature & Tint (RGB channel scale)
    const feWb = document.createElementNS(SVG_NS, "feComponentTransfer");
    const feWbR = document.createElementNS(SVG_NS, "feFuncR");
    const feWbG = document.createElementNS(SVG_NS, "feFuncG");
    const feWbB = document.createElementNS(SVG_NS, "feFuncB");
    for (const f of [feWbR, feWbG, feWbB]) {
        f.setAttribute("type", "linear");
        f.setAttribute("slope", "1");
        f.setAttribute("intercept", "0");
    }
    feWb.append(feWbR, feWbG, feWbB);

    // Step 4: Hue Rotate
    const feHue = document.createElementNS(SVG_NS, "feColorMatrix");
    feHue.setAttribute("type", "hueRotate");
    feHue.setAttribute("values", "0");

    // Step 5: Saturation
    const feSat = document.createElementNS(SVG_NS, "feColorMatrix");
    feSat.setAttribute("type", "saturate");
    feSat.setAttribute("values", "1");

    svgFilter.append(feLinear, feGamma, feWb, feHue, feSat);
    svgDefs.appendChild(svgFilter);
    colorSvg.appendChild(svgDefs);

    cropBox.append(resizeHandle);
    previewStage.append(colorSvg, videoEl, cropBox);

    const timelinePanel = document.createElement("div");
    timelinePanel.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px;
        background: #181e29;
        border: 1px solid #2a3344;
        border-radius: 5px;
        flex-shrink: 0;
    `;

    const summaryLine = document.createElement("div");
    summaryLine.style.cssText = `
        display: flex;
        justify-content: space-between;
        gap: 8px;
        font-size: 10px;
        color: #b8c7de;
        font-variant-numeric: tabular-nums;
        overflow: hidden;
    `;
    const summaryLeft = document.createElement("span");
    summaryLeft.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    const summaryRight = document.createElement("span");
    summaryRight.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex-shrink:0;";
    summaryLine.append(summaryLeft, summaryRight);

    const selectionLine = document.createElement("div");
    selectionLine.style.cssText = `
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 10.5px;
        line-height: 1.25;
        color: #cbd5e1;
        font-variant-numeric: tabular-nums;
        padding: 2px 5px;
        background: #101622;
        border: 1px solid #243044;
        border-radius: 3px;
        overflow: hidden;
    `;
    const selRangeWrap = document.createElement("div");
    selRangeWrap.style.cssText = "display:flex;align-items:center;gap:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;";
    const selPrefix = document.createElement("span");
    selPrefix.textContent = "Range:";
    selPrefix.style.cssText = "color:#94a3b8;font-size:9.5px;font-weight:600;";
    const selStartVal = document.createElement("span");
    selStartVal.style.cssText = "color:#4cc9f0;font-weight:700;";
    const selArrow = document.createElement("span");
    selArrow.textContent = "→";
    selArrow.style.cssText = "color:#64748b;";
    const selEndVal = document.createElement("span");
    selEndVal.style.cssText = "color:#f472b6;font-weight:700;";
    const selSep = document.createElement("span");
    selSep.textContent = "|";
    selSep.style.cssText = "color:#334155;margin:0 2px;";
    const selCountLbl = document.createElement("span");
    selCountLbl.textContent = "Length:";
    selCountLbl.style.cssText = "color:#94a3b8;font-size:9.5px;font-weight:600;";
    const selCountVal = document.createElement("span");
    selCountVal.style.cssText = "color:#f8fafc;font-weight:700;";
    selRangeWrap.append(selPrefix, selStartVal, selArrow, selEndVal, selSep, selCountLbl, selCountVal);

    const selSnapBadge = document.createElement("span");
    selSnapBadge.style.cssText = `
        display: none;
        padding: 0 5px;
        height: 15px;
        line-height: 15px;
        border-radius: 3px;
        font-size: 9px;
        font-weight: 700;
        color: #7dd3fc;
        background: rgba(56, 189, 248, 0.14);
        border: 1px solid rgba(56, 189, 248, 0.45);
        white-space: nowrap;
        flex-shrink: 0;
    `;
    selectionLine.append(selRangeWrap, selSnapBadge);

    const rulerTrack = document.createElement("div");
    rulerTrack.style.cssText = `
        position: relative;
        height: 14px;
        font-size: 9px;
        color: #94a3b8;
        font-variant-numeric: tabular-nums;
        overflow: hidden;
    `;
    const markStart = document.createElement("span");
    markStart.style.cssText = "position:absolute;left:0;top:0;color:#4cc9f0;";
    const markCurrent = document.createElement("span");
    markCurrent.style.cssText = "position:absolute;top:0;transform:translateX(-50%);color:#facc15;";
    const markEnd = document.createElement("span");
    markEnd.style.cssText = "position:absolute;right:0;top:0;color:#f472b6;";
    rulerTrack.append(markStart, markCurrent, markEnd);

    const stripContainer = document.createElement("div");
    stripContainer.style.cssText = `
        position: relative;
        height: 44px;
        background: #0c1017;
        border: 1px solid #303b4f;
        border-radius: 4px;
        overflow: hidden;
        cursor: pointer;
        touch-action: none;
    `;

    const stripCanvas = document.createElement("canvas");
    stripCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";

    const shadeLeft = document.createElement("div");
    shadeLeft.style.cssText = "position:absolute;top:0;bottom:0;left:0;background:rgba(4,6,10,0.72);pointer-events:none;";

    const shadeRight = document.createElement("div");
    shadeRight.style.cssText = "position:absolute;top:0;bottom:0;right:0;background:rgba(4,6,10,0.72);pointer-events:none;";

    const trimRangeBar = document.createElement("div");
    trimRangeBar.title = "Drag to slide selected range (click to seek)";
    trimRangeBar.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        border-top: 2px solid rgba(56, 189, 248, 0.55);
        border-bottom: 2px solid rgba(56, 189, 248, 0.55);
        box-sizing: border-box;
        cursor: grab;
        z-index: 3;
        touch-action: none;
    `;

    const trimInPin = document.createElement("div");
    trimInPin.style.cssText = "position:absolute;top:0;bottom:0;width:7px;background:#4cc9f0;cursor:ew-resize;z-index:4;";

    const trimOutPin = document.createElement("div");
    trimOutPin.style.cssText = "position:absolute;top:0;bottom:0;width:7px;background:#f472b6;cursor:ew-resize;z-index:4;";

    const scubberPin = document.createElement("div");
    scubberPin.title = "Drag to scrub playback position";
    scubberPin.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0%;
        width: 14px;
        margin-left: -7px;
        cursor: ew-resize;
        pointer-events: auto;
        touch-action: none;
        z-index: 6;
    `;

    const scrubberLine = document.createElement("div");
    scrubberLine.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        left: 50%;
        width: 1.5px;
        transform: translateX(-50%);
        background: #facc15;
        box-shadow: 0 0 4px rgba(250, 204, 21, 0.45);
        pointer-events: none;
    `;

    const scrubberHead = document.createElement("div");
    scrubberHead.style.cssText = `
        position: absolute;
        top: 0;
        left: 50%;
        width: 10px;
        height: 7px;
        transform: translateX(-50%);
        transform-origin: top center;
        background: #facc15;
        clip-path: polygon(0% 0%, 100% 0%, 50% 100%);
        filter: drop-shadow(0 1px 1.5px rgba(0, 0, 0, 0.8));
        transition: transform 0.08s ease, background 0.08s ease;
        pointer-events: none;
    `;

    const scrubberTip = document.createElement("div");
    scrubberTip.style.cssText = `
        position: absolute;
        top: 8px;
        left: 50%;
        transform: translateX(-50%);
        padding: 0 4px;
        line-height: 1.25;
        background: rgba(10, 14, 22, 0.92);
        border: 1px solid #facc15;
        border-radius: 3px;
        color: #fef08a;
        font-size: 8.5px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        pointer-events: none;
        display: none;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.6);
    `;

    scubberPin.append(scrubberLine, scrubberHead, scrubberTip);

    stripContainer.append(stripCanvas, shadeLeft, shadeRight, trimRangeBar, trimInPin, trimOutPin, scubberPin);

    const controlsBar = document.createElement("div");
    controlsBar.style.cssText = "display:flex;align-items:center;gap:6px;";

    const flatBtnCss = `
        height: 20px;
        padding: 0 7px;
        background: transparent;
        color: #cbd5e1;
        border: 1px solid #334155;
        border-radius: 3px;
        font-size: 10px;
        cursor: pointer;
        flex-shrink: 0;
    `;

    const playToggleBtn = document.createElement("button");
    playToggleBtn.type = "button";
    playToggleBtn.textContent = "▶";
    playToggleBtn.style.cssText = flatBtnCss;

    const positionSlider = document.createElement("input");
    positionSlider.type = "range";
    positionSlider.min = "0";
    positionSlider.max = "1000";
    positionSlider.step = "1";
    positionSlider.value = "0";
    positionSlider.style.cssText = "flex:1;min-width:60px;height:14px;cursor:pointer;accent-color:#64748b;";

    const speakerBtn = document.createElement("button");
    speakerBtn.type = "button";
    speakerBtn.style.cssText = flatBtnCss;

    const gainSlider = document.createElement("input");
    gainSlider.type = "range";
    gainSlider.min = "0";
    gainSlider.max = "100";
    gainSlider.step = "1";
    gainSlider.value = String(Math.round(state.volume * 100));
    gainSlider.style.cssText = "width:58px;height:14px;cursor:pointer;accent-color:#64748b;flex-shrink:0;";

    const filmstripBtn = document.createElement("button");
    filmstripBtn.type = "button";
    filmstripBtn.title = "Toggle timeline filmstrip thumbnails On / Off";
    filmstripBtn.style.cssText = flatBtnCss + "font-size:9.5px;font-weight:700;padding:0 6px;";
    filmstripBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    filmstripBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const audioOutMuteBtn = document.createElement("button");
    audioOutMuteBtn.type = "button";
    audioOutMuteBtn.title = "Mute audio output (outputs None as disconnected & removes audio track from video output)";
    audioOutMuteBtn.style.cssText = flatBtnCss + "font-size:9.5px;font-weight:700;padding:0 6px;";
    audioOutMuteBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    audioOutMuteBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const colorToggleBtn = document.createElement("button");
    colorToggleBtn.type = "button";
    colorToggleBtn.textContent = "🎨";
    colorToggleBtn.title = "Open / close real-time Color Grading panel";
    colorToggleBtn.style.cssText = flatBtnCss + "font-size:9.5px;font-weight:700;padding:0 6px;";
    colorToggleBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    colorToggleBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const trimInputRow = document.createElement("div");
    trimInputRow.style.cssText = "display:flex;align-items:center;gap:5px;flex-wrap:wrap;";

    const trimUnitBtn = document.createElement("button");
    trimUnitBtn.type = "button";
    trimUnitBtn.title = "Toggle Start / End input unit between Frames and Time (seconds / mm:ss)";
    trimUnitBtn.style.cssText = flatBtnCss + "font-size:9.5px;font-weight:700;padding:0 6px;min-width:56px;color:#7dd3fc;border-color:#38bdf8;background:rgba(56,189,248,0.12);";
    trimUnitBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    trimUnitBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const makeTrimInputBox = (labelText, labelColor, title, flexBasis = "108px", onStep = null) => {
        const wrap = document.createElement("div");
        wrap.title = title;
        wrap.style.cssText = `
            display: flex;
            align-items: center;
            gap: 4px;
            flex: 1 1 ${flexBasis};
            min-width: 0;
            height: 22px;
            padding: 0 2px 0 5px;
            background: #0f141d;
            border: 1px solid #2c374c;
            border-radius: 3px;
            box-sizing: border-box;
        `;
        const lbl = document.createElement("span");
        lbl.textContent = labelText;
        lbl.style.cssText = `font-size:9.5px;font-weight:700;color:${labelColor};white-space:nowrap;flex-shrink:0;`;
        const inp = document.createElement("input");
        inp.type = "text";
        inp.inputMode = "decimal";
        inp.spellcheck = false;
        inp.style.cssText = `
            flex: 1 1 0%;
            min-width: 28px;
            width: 100%;
            height: 18px;
            background: transparent;
            color: #e6ecf5;
            border: none;
            outline: none;
            font-size: 10px;
            font-variant-numeric: tabular-nums;
            text-align: right;
            padding: 0;
            user-select: text;
        `;
        const unitEl = document.createElement("span");
        unitEl.style.cssText = "font-size:9px;color:#64748b;flex-shrink:0;min-width:8px;";

        const stepCol = document.createElement("div");
        stepCol.style.cssText = `
            display: flex;
            flex-direction: column;
            width: 14px;
            height: 18px;
            margin-left: 1px;
            flex-shrink: 0;
            border-left: 1px solid #232d3f;
        `;

        const makeStepBtn = (symbol, dir, ariaLbl) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.tabIndex = -1;
            btn.textContent = symbol;
            btn.setAttribute("aria-label", ariaLbl);
            btn.title = `${ariaLbl} (Hold to repeat / Shift: ×5)`;
            btn.style.cssText = `
                width: 14px;
                height: 9px;
                padding: 0;
                margin: 0;
                border: none;
                background: transparent;
                color: #94a3b8;
                font-size: 6.5px;
                line-height: 9px;
                display: flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                user-select: none;
            `;
            btn.addEventListener("mouseenter", () => {
                if (!btn.disabled) {
                    btn.style.background = "rgba(148, 163, 184, 0.22)";
                    btn.style.color = "#f8fafc";
                }
            });
            btn.addEventListener("mouseleave", () => {
                btn.style.background = "transparent";
                btn.style.color = "#94a3b8";
            });

            let holdTimer = null;
            let repeatTimer = null;
            const stopRepeat = () => {
                if (holdTimer !== null) {
                    window.clearTimeout(holdTimer);
                    holdTimer = null;
                }
                if (repeatTimer !== null) {
                    window.clearInterval(repeatTimer);
                    repeatTimer = null;
                }
            };
            const onWinBlur = () => clearAllRepeat();
            const clearAllRepeat = () => {
                stopRepeat();
                window.removeEventListener("blur", onWinBlur);
            };

            btn.addEventListener("pointerdown", (e) => {
                if (e.button !== 0 || btn.disabled) return;
                e.stopPropagation();
                e.preventDefault();
                clearAllRepeat();
                try { btn.setPointerCapture(e.pointerId); } catch {}
                window.addEventListener("blur", onWinBlur);
                const isShift = Boolean(e.shiftKey);
                if (typeof onStep === "function") onStep(dir, isShift);
                holdTimer = window.setTimeout(() => {
                    holdTimer = null;
                    repeatTimer = window.setInterval(() => {
                        if (btn.disabled || !btn.isConnected) {
                            clearAllRepeat();
                            return;
                        }
                        if (typeof onStep === "function") onStep(dir, isShift);
                    }, 65);
                }, 360);
            });
            btn.addEventListener("pointerup", (e) => {
                e.stopPropagation();
                try { btn.releasePointerCapture(e.pointerId); } catch {}
                clearAllRepeat();
            });
            btn.addEventListener("pointercancel", (e) => {
                try { btn.releasePointerCapture(e.pointerId); } catch {}
                clearAllRepeat();
            });
            btn.addEventListener("mousedown", (e) => e.stopPropagation());
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (e.detail === 0 && !btn.disabled && typeof onStep === "function") {
                    onStep(dir, Boolean(e.shiftKey));
                }
            });
            return btn;
        };

        const btnUp = makeStepBtn("▲", 1, `Increase ${labelText}`);
        const btnDn = makeStepBtn("▼", -1, `Decrease ${labelText}`);
        stepCol.append(btnUp, btnDn);

        inp.addEventListener("pointerdown", (e) => e.stopPropagation());
        inp.addEventListener("mousedown", (e) => e.stopPropagation());
        inp.addEventListener("keydown", (e) => e.stopPropagation());
        wrap.append(lbl, inp, unitEl, stepCol);
        return { wrap, inp, unitEl, btnUp, btnDn };
    };

    const trimStartBox = makeTrimInputBox(
        "Start",
        "#4cc9f0",
        "Trim start (frames or seconds / mm:ss). ▲▼ / ↑↓ to step (Shift: ×5). When Snap is ON, preserves snapped duration.",
        "108px",
        (dir, shiftKey) => { stepTrimStart(dir, shiftKey); forceSyncTrimBoxInputs(); }
    );
    const trimEndBox = makeTrimInputBox(
        "End",
        "#f472b6",
        "Trim end (frames or seconds / mm:ss). ▲▼ / ↑↓ to step (Shift: ×5). Auto-snaps (floor) when Snap is active.",
        "108px",
        (dir, shiftKey) => { stepTrimEndOrDuration(dir, shiftKey); forceSyncTrimBoxInputs(); }
    );
    const trimDurBox = makeTrimInputBox(
        "Duration",
        "#fde047",
        "Selection length / duration (frames or seconds / mm:ss). ▲▼ / ↑↓ to step (Shift: ×5). Auto-snaps (floor) when Snap is active.",
        "122px",
        (dir, shiftKey) => { stepTrimEndOrDuration(dir, shiftKey); forceSyncTrimBoxInputs(); }
    );

    const trimResetBtn = document.createElement("button");
    trimResetBtn.type = "button";
    trimResetBtn.textContent = "Full";
    trimResetBtn.title = "Reset trim range to full video (auto-snaps if Snap is enabled)";
    trimResetBtn.style.cssText = flatBtnCss + "height:22px;font-size:9.5px;padding:0 6px;color:#94a3b8;";
    trimResetBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    trimResetBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    trimInputRow.append(trimUnitBtn, trimStartBox.wrap, trimEndBox.wrap, trimDurBox.wrap, trimResetBtn);
    trimUnitBtn.style.height = "22px";

    controlsBar.append(playToggleBtn, positionSlider, colorToggleBtn, filmstripBtn, audioOutMuteBtn, speakerBtn, gainSlider);
    timelinePanel.append(summaryLine, selectionLine, rulerTrack, stripContainer, trimInputRow, controlsBar);

    // Compact 2-row settings panel replacing 7 tall vertical native widgets
    const getVW = (name) => node.widgets?.find((item) => item.name === name) || null;
    const hideAllVideoWidgets = () => {
        for (const wName of COMPACT_VIDEO_WIDGETS) {
            hideCompactVideoWidget(node, wName);
        }
    };

    const settingsPanel = document.createElement("div");
    settingsPanel.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        flex-shrink: 0;
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 5px 6px;
        background: #171d28;
        border: 1px solid #2b3446;
        border-radius: 5px;
    `;

    const vRowStyle = `
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 5px;
        width: 100%;
    `;

    const vFieldStyle = `
        display: flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
        background: #0f141d;
        border: 1px solid #2c374c;
        border-radius: 4px;
        padding: 2px 5px;
        box-sizing: border-box;
    `;

    const vLabelStyle = `
        font-size: 9.5px;
        color: #8fa1bc;
        font-weight: 600;
        white-space: nowrap;
        flex-shrink: 0;
    `;

    const vControlStyle = `
        flex: 1 1 0%;
        min-width: 0;
        width: 100%;
        height: 18px;
        background: transparent;
        color: #e6ecf5;
        border: none;
        outline: none;
        font-size: 10px;
        font-variant-numeric: tabular-nums;
        padding: 0;
    `;

    const makeVField = (labelText, inputEl, flexBasis = "90px", title = "") => {
        const wrap = document.createElement("div");
        wrap.style.cssText = vFieldStyle;
        wrap.style.flex = `1 1 ${flexBasis}`;
        if (title) wrap.title = title;
        const lbl = document.createElement("span");
        lbl.textContent = labelText;
        lbl.style.cssText = vLabelStyle;
        inputEl.style.cssText = vControlStyle;
        inputEl.addEventListener("pointerdown", (e) => e.stopPropagation());
        inputEl.addEventListener("mousedown", (e) => e.stopPropagation());
        wrap.append(lbl, inputEl);
        return wrap;
    };

    const makeVSelect = (options, fallbackVal) => {
        const sel = document.createElement("select");
        sel.style.cursor = "pointer";
        for (const optVal of options) {
            const o = document.createElement("option");
            o.value = String(optVal);
            o.textContent = String(optVal);
            o.style.background = "#141820";
            o.style.color = "#e6ecf5";
            sel.appendChild(o);
        }
        if (fallbackVal !== undefined) sel.value = String(fallbackVal);
        return sel;
    };

    const makeVNum = (min, max, step, val) => {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = String(min);
        inp.max = String(max);
        inp.step = String(step);
        inp.value = String(val);
        return inp;
    };

    const wVWidth = getVW("width");
    const wVHeight = getVW("height");
    const wVMult = getVW("multiple");
    const wVFps = getVW("force_fps");
    const wVRatio = getVW("aspect_ratio");
    const wVMethod = getVW("method");
    const wVResample = getVW("resample");

    const ratioOpts = Array.isArray(wVRatio?.options?.values)
        ? wVRatio.options.values
        : ["Free", "1:1", "16:9", "9:16", "4:3", "3:4"];
    const vMethodOpts = Array.isArray(wVMethod?.options?.values)
        ? wVMethod.options.values
        : ["crop", "pad", "resize", "stretch"];
    const vResampleOpts = Array.isArray(wVResample?.options?.values)
        ? wVResample.options.values
        : ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"];

    const inpVWidth = makeVNum(0, 8192, wVMult?.value ?? 32, wVWidth?.value ?? 0);
    const inpVHeight = makeVNum(0, 8192, wVMult?.value ?? 32, wVHeight?.value ?? 0);
    const inpVMult = makeVNum(1, 4096, 1, wVMult?.value ?? 32);
    const inpVFps = makeVNum(0, 120, 0.5, wVFps?.value ?? 24.0);

    const selVRatio = makeVSelect(ratioOpts, wVRatio?.value ?? "Free");
    const selVMethod = makeVSelect(vMethodOpts, wVMethod?.value ?? "crop");
    const selVResample = makeVSelect(vResampleOpts, wVResample?.value ?? "lanczos");

    const fieldVWidth = makeVField("W", inpVWidth, "80px", "Output width (0 = auto)");
    const fieldVHeight = makeVField("H", inpVHeight, "80px", "Output height (0 = auto)");
    const fieldVMult = makeVField("×Mult", inpVMult, "76px", "Snap multiple");
    const fieldVFps = makeVField("FPS", inpVFps, "76px", "Force FPS (0 = native)");

    const fieldVRatio = makeVField("Ratio", selVRatio, "88px", "Crop aspect ratio lock");
    const fieldVMethod = makeVField("Fit", selVMethod, "88px", "Resize method");
    const fieldVResample = makeVField("Resample", selVResample, "112px", "Resampling filter");

    const vRow1 = document.createElement("div");
    vRow1.style.cssText = vRowStyle;
    vRow1.append(fieldVWidth, fieldVHeight, fieldVMult, fieldVFps);

    const selVSnap = document.createElement("select");
    selVSnap.style.cursor = "pointer";
    for (const p of FRAME_SNAP_PRESETS) {
        const o = document.createElement("option");
        o.value = p.id;
        o.textContent = p.label;
        o.style.background = "#141820";
        o.style.color = "#e6ecf5";
        selVSnap.appendChild(o);
    }
    selVSnap.value = state.frameSnapPreset || "free";

    const inpVSnapStep = makeVNum(1, 1024, 1, state.frameSnapStep ?? 17);
    const inpVSnapOff = makeVNum(0, 1023, 1, state.frameSnapOffset ?? 5);

    const fieldVSnap = makeVField("Snap", selVSnap, "126px", "Auto-snap trimmed frame count (floor) to model frame grid");
    const fieldVSnapStep = makeVField("Step", inpVSnapStep, "64px", "Custom frame step A in (A*n + B)");
    const fieldVSnapOff = makeVField("+Off", inpVSnapOff, "64px", "Custom frame offset B in (A*n + B)");
    fieldVSnapStep.style.flex = "0 1 70px";
    fieldVSnapOff.style.flex = "0 1 70px";

    const vRow2 = document.createElement("div");
    vRow2.style.cssText = vRowStyle;
    vRow2.append(fieldVRatio, fieldVMethod, fieldVResample, fieldVSnap, fieldVSnapStep, fieldVSnapOff);

    settingsPanel.append(vRow1, vRow2);

    function syncCompactVideoControls() {
        const curMult = getMultipleVal(wVMult);
        const curW = Number(wVWidth?.value ?? 0);
        const curH = Number(wVHeight?.value ?? 0);
        const curFps = Number(wVFps?.value ?? 24);

        inpVWidth.step = String(curMult);
        inpVHeight.step = String(curMult);
        if (document.activeElement !== inpVWidth) inpVWidth.value = String(curW);
        if (document.activeElement !== inpVHeight) inpVHeight.value = String(curH);
        if (document.activeElement !== inpVMult) inpVMult.value = String(curMult);
        if (document.activeElement !== inpVFps) inpVFps.value = String(curFps);

        selVRatio.value = String(wVRatio?.value ?? "Free");
        selVMethod.value = String(wVMethod?.value ?? "crop");
        selVResample.value = String(wVResample?.value ?? "lanczos");

        const hasResize = curW > 0 || curH > 0;
        fieldVMethod.style.opacity = hasResize ? "1" : "0.55";
        fieldVResample.style.opacity = hasResize ? "1" : "0.55";

        const curSnapPreset = state.frameSnapPreset || "free";
        if (selVSnap.value !== curSnapPreset) selVSnap.value = curSnapPreset;
        if (document.activeElement !== inpVSnapStep) inpVSnapStep.value = String(Math.round(clampNum(state.frameSnapStep, 1, 1024, 17)));
        if (document.activeElement !== inpVSnapOff) inpVSnapOff.value = String(Math.round(clampNum(state.frameSnapOffset, 0, 1023, 5)));
        const isCustomSnap = curSnapPreset === "custom";
        fieldVSnapStep.style.display = isCustomSnap ? "flex" : "none";
        fieldVSnapOff.style.display = isCustomSnap ? "flex" : "none";
        const snapSpecNow = getFrameSnapSpec(state);
        fieldVSnap.style.borderColor = snapSpecNow.enabled ? "#38bdf8" : "#2c374c";
    }

    const commitVWidget = (widget, val) => {
        if (!widget) return;
        widget.value = val;
        if (typeof widget.callback === "function") {
            widget.callback(val);
        }
        syncCompactVideoControls();
        node.setDirtyCanvas?.(true, true);
    };

    const applyVWidthFromInput = () => {
        const num = parseFloat(inpVWidth.value);
        commitVWidget(wVWidth, Number.isFinite(num) ? Math.max(0, num) : 0);
    };
    const applyVHeightFromInput = () => {
        const num = parseFloat(inpVHeight.value);
        commitVWidget(wVHeight, Number.isFinite(num) ? Math.max(0, num) : 0);
    };
    const applyVMultFromInput = () => {
        const num = parseFloat(inpVMult.value);
        commitVWidget(wVMult, Number.isFinite(num) ? Math.max(1, Math.round(num)) : 32);
    };
    const applyVFpsFromInput = () => {
        const num = parseFloat(inpVFps.value);
        commitVWidget(wVFps, Number.isFinite(num) ? clampNum(num, 0, 120, 24) : 24);
    };

    inpVWidth.addEventListener("change", applyVWidthFromInput);
    inpVHeight.addEventListener("change", applyVHeightFromInput);
    inpVMult.addEventListener("change", applyVMultFromInput);
    inpVFps.addEventListener("change", applyVFpsFromInput);

    attachHorizontalDragNumber(inpVWidth, {
        min: 0,
        max: Number(wVWidth?.options?.max ?? 8192),
        step: () => getMultipleVal(wVMult),
        pxPerStep: 8,
        onDragChange: (val) => {
            const mult = getMultipleVal(wVMult);
            const snapped = snapToMultipleAllowZero(val, mult, 8, Number(wVWidth?.options?.max ?? 8192));
            inpVWidth.value = String(snapped);
            if (!wVWidth) return;
            wVWidth.value = snapped;
            if (typeof wVWidth.callback === "function") wVWidth.callback(snapped);
            redrawOverlay();
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyVWidthFromInput,
    });
    attachHorizontalDragNumber(inpVHeight, {
        min: 0,
        max: Number(wVHeight?.options?.max ?? 8192),
        step: () => getMultipleVal(wVMult),
        pxPerStep: 8,
        onDragChange: (val) => {
            const mult = getMultipleVal(wVMult);
            const snapped = snapToMultipleAllowZero(val, mult, 8, Number(wVHeight?.options?.max ?? 8192));
            inpVHeight.value = String(snapped);
            if (!wVHeight) return;
            wVHeight.value = snapped;
            if (typeof wVHeight.callback === "function") wVHeight.callback(snapped);
            redrawOverlay();
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyVHeightFromInput,
    });
    attachHorizontalDragNumber(inpVMult, {
        min: 1,
        max: 4096,
        step: 1,
        pxPerStep: 6,
        onDragChange: (val) => {
            if (!wVMult) return;
            wVMult.value = val;
            if (typeof wVMult.callback === "function") wVMult.callback(val);
            redrawOverlay();
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyVMultFromInput,
    });
    attachHorizontalDragNumber(inpVFps, {
        min: 0,
        max: 120,
        step: 0.5,
        pxPerStep: 6,
        onDragChange: (val) => {
            if (!wVFps) return;
            wVFps.value = val;
            if (typeof wVFps.callback === "function") wVFps.callback(val);
            redrawOverlay();
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyVFpsFromInput,
    });
    selVRatio.addEventListener("change", () => commitVWidget(wVRatio, selVRatio.value));
    selVMethod.addEventListener("change", () => commitVWidget(wVMethod, selVMethod.value));
    selVResample.addEventListener("change", () => commitVWidget(wVResample, selVResample.value));

    function applyFrameSnapToTrim(anchor = "start") {
        const spec = getFrameSnapSpec(state);
        if (!spec.enabled) return;
        const dur = Math.max(0, state.duration || 0);
        if (dur <= 0) return;
        const fps = activeFps();
        const totalF = Math.max(1, Math.floor(dur * fps + 0.05));
        const minValid = spec.offset >= 1 ? spec.offset : spec.step;
        const maxSnappedTotal = snapFrameCountFloor(totalF, spec.step, spec.offset);

        if (anchor === "end") {
            const endSec = state.trimEnd * dur;
            const availF = Math.max(1, Math.floor(endSec * fps + 0.05));
            const rawSpanF = Math.max(1, Math.floor((state.trimEnd - state.trimStart) * dur * fps + 0.05));
            let targetF = snapFrameCountFloor(Math.min(rawSpanF, availF), spec.step, spec.offset);
            if (rawSpanF < minValid && availF >= minValid) targetF = minValid;
            targetF = Math.min(targetF, maxSnappedTotal);
            const newStartSec = Math.max(0, endSec - targetF / fps);
            state.trimStart = clampNum(newStartSec / dur, 0.0, Math.max(0.0, state.trimEnd - 1e-4), state.trimStart);
        } else {
            let startSec = state.trimStart * dur;
            let availF = Math.max(1, Math.floor((dur - startSec) * fps + 0.05));
            if (availF < minValid && totalF >= minValid) {
                startSec = Math.max(0, dur - minValid / fps);
                state.trimStart = clampNum(startSec / dur, 0.0, 0.9999, 0.0);
                availF = Math.max(1, Math.floor((dur - startSec) * fps + 0.05));
            }
            const rawSpanF = Math.max(1, Math.floor((state.trimEnd - state.trimStart) * dur * fps + 0.05));
            let targetF = snapFrameCountFloor(Math.min(rawSpanF, availF), spec.step, spec.offset);
            if (rawSpanF < minValid && availF >= minValid) targetF = minValid;
            targetF = Math.min(targetF, maxSnappedTotal);
            const newEndSec = Math.min(dur, startSec + targetF / fps);
            state.trimEnd = clampNum(newEndSec / dur, Math.min(1.0, state.trimStart + 1e-4), 1.0, state.trimEnd);
        }
    }

    const commitFrameSnapChange = () => {
        applyFrameSnapToTrim("start");
        redrawOverlay();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    };

    selVSnap.addEventListener("change", () => {
        const nextPreset = FRAME_SNAP_PRESET_MAP.has(selVSnap.value) ? selVSnap.value : "free";
        state.frameSnapPreset = nextPreset;
        if (nextPreset !== "free" && nextPreset !== "custom") {
            const p = FRAME_SNAP_PRESET_MAP.get(nextPreset);
            if (p) {
                state.frameSnapStep = p.step;
                state.frameSnapOffset = p.offset;
            }
        }
        commitFrameSnapChange();
    });

    const applySnapStepFromInput = () => {
        const num = parseFloat(inpVSnapStep.value);
        state.frameSnapStep = Math.round(clampNum(Number.isFinite(num) ? num : 17, 1, 1024, 17));
        inpVSnapStep.value = String(state.frameSnapStep);
        commitFrameSnapChange();
    };
    const applySnapOffFromInput = () => {
        const num = parseFloat(inpVSnapOff.value);
        state.frameSnapOffset = Math.round(clampNum(Number.isFinite(num) ? num : 5, 0, 1023, 5));
        inpVSnapOff.value = String(state.frameSnapOffset);
        commitFrameSnapChange();
    };

    inpVSnapStep.addEventListener("change", applySnapStepFromInput);
    inpVSnapOff.addEventListener("change", applySnapOffFromInput);

    attachHorizontalDragNumber(inpVSnapStep, {
        min: 1,
        max: 1024,
        step: 1,
        pxPerStep: 6,
        onDragChange: (val) => {
            state.frameSnapStep = Math.round(clampNum(val, 1, 1024, 17));
            inpVSnapStep.value = String(state.frameSnapStep);
            commitFrameSnapChange();
        },
        onDragEnd: applySnapStepFromInput,
    });
    attachHorizontalDragNumber(inpVSnapOff, {
        min: 0,
        max: 1023,
        step: 1,
        pxPerStep: 6,
        onDragChange: (val) => {
            state.frameSnapOffset = Math.round(clampNum(val, 0, 1023, 5));
            inpVSnapOff.value = String(state.frameSnapOffset);
            commitFrameSnapChange();
        },
        onDragEnd: applySnapOffFromInput,
    });

    // Collapsible Real-Time Color Grading Side Panel (beside preview)
    const colorPanel = document.createElement("div");
    colorPanel.style.cssText = `
        box-sizing: border-box;
        flex: 0 0 auto;
        width: clamp(172px, 32%, 216px);
        min-width: 160px;
        min-height: 0;
        display: none;
        flex-direction: column;
        gap: 4px;
        padding: 5px 6px;
        background: #171d28;
        border: 1px solid #2b3446;
        border-radius: 5px;
        overflow-y: auto;
        overflow-x: hidden;
    `;
    colorPanel.addEventListener(
        "wheel",
        (e) => {
            if (colorPanel.scrollHeight > colorPanel.clientHeight + 1) {
                e.stopPropagation();
            }
        },
        { passive: true }
    );

    const colorHeader = document.createElement("div");
    colorHeader.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:4px;flex-shrink:0;";

    const colorEnableBtn = document.createElement("button");
    colorEnableBtn.type = "button";
    colorEnableBtn.title = "Toggle Color Grading ON / OFF (Before / After comparison)";
    colorEnableBtn.style.cssText = flatBtnCss + "height:19px;font-size:9.5px;font-weight:700;padding:0 6px;";

    const colorResetBtn = document.createElement("button");
    colorResetBtn.type = "button";
    colorResetBtn.textContent = "↺ Reset";
    colorResetBtn.title = "Reset all color adjustments to default (or double-click any label)";
    colorResetBtn.style.cssText = flatBtnCss + "height:19px;font-size:9.5px;padding:0 6px;color:#93c5fd;";

    for (const b of [colorEnableBtn, colorResetBtn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }
    colorHeader.append(colorEnableBtn, colorResetBtn);

    const colorGrid = document.createElement("div");
    colorGrid.style.cssText = "display:flex;flex-direction:column;gap:4px;width:100%;";

    const COLOR_SLIDER_DEFS = [
        { key: "exposure", label: "Exp", min: -2.0, max: 2.0, step: 0.05, def: 0.0, fmt: (v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)), title: "Exposure (stops)" },
        { key: "brightness", label: "Brt", min: -1.0, max: 1.0, step: 0.02, def: 0.0, fmt: (v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)), title: "Brightness offset" },
        { key: "contrast", label: "Con", min: 0.0, max: 2.0, step: 0.02, def: 1.0, fmt: (v) => v.toFixed(2), title: "Contrast" },
        { key: "gamma", label: "Gam", min: 0.2, max: 3.0, step: 0.02, def: 1.0, fmt: (v) => v.toFixed(2), title: "Gamma (midtone brightness)" },
        { key: "saturation", label: "Sat", min: 0.0, max: 2.0, step: 0.02, def: 1.0, fmt: (v) => v.toFixed(2), title: "Saturation (0 = monochrome)" },
        { key: "hue", label: "Hue", min: -180, max: 180, step: 1, def: 0, fmt: (v) => `${Math.round(v)}°`, title: "Hue rotation (degrees)" },
        { key: "temperature", label: "Tmp", min: -1.0, max: 1.0, step: 0.02, def: 0.0, fmt: (v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)), title: "Color Temperature (cool ↔ warm)" },
        { key: "tint", label: "Tnt", min: -1.0, max: 1.0, step: 0.02, def: 0.0, fmt: (v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)), title: "Tint (green ↔ magenta)" },
    ];

    const colorSliderRefs = new Map();
    let lastColorFilterSig = "";

    function applyColorFilterToVideo() {
        const cfg = normalizeColorConfig(state.color);
        state.color = cfg;
        const active = isColorConfigActive(cfg);

        if (!active) {
            if (videoEl.style.filter) videoEl.style.filter = "";
        } else {
            const sig = `${cfg.exposure.toFixed(4)}|${cfg.brightness.toFixed(4)}|${cfg.contrast.toFixed(4)}|${cfg.gamma.toFixed(4)}|${cfg.saturation.toFixed(4)}|${cfg.hue.toFixed(2)}|${cfg.temperature.toFixed(4)}|${cfg.tint.toFixed(4)}`;
            if (lastColorFilterSig !== sig) {
                lastColorFilterSig = sig;
                const gain = Math.pow(2.0, cfg.exposure);
                const slope = gain * cfg.contrast;
                const intercept = (cfg.brightness - 0.5) * cfg.contrast + 0.5;
                const invGamma = 1.0 / Math.max(0.2, cfg.gamma);
                const rScale = 1.0 + cfg.temperature * 0.25 + cfg.tint * 0.12;
                const gScale = 1.0 - cfg.tint * 0.20;
                const bScale = 1.0 - cfg.temperature * 0.25 + cfg.tint * 0.12;

                for (const f of [feLinR, feLinG, feLinB]) {
                    f.setAttribute("slope", slope.toFixed(5));
                    f.setAttribute("intercept", intercept.toFixed(5));
                }
                for (const f of [feGamR, feGamG, feGamB]) {
                    f.setAttribute("exponent", invGamma.toFixed(5));
                }
                feWbR.setAttribute("slope", rScale.toFixed(5));
                feWbG.setAttribute("slope", gScale.toFixed(5));
                feWbB.setAttribute("slope", bScale.toFixed(5));
                feHue.setAttribute("values", cfg.hue.toFixed(2));
                feSat.setAttribute("values", cfg.saturation.toFixed(4));
            }
            const wantFilter = `url(#${svgFilterId})`;
            if (videoEl.style.filter !== wantFilter) {
                videoEl.style.filter = wantFilter;
            }
        }

        colorPanel.style.display = state.colorPanelOpen ? "flex" : "none";

        colorToggleBtn.textContent = active ? "🎨 ON" : "🎨";
        colorToggleBtn.style.borderColor = active ? "#f59e0b" : (state.colorPanelOpen ? "#38bdf8" : "#334155");
        colorToggleBtn.style.background = active
            ? "rgba(245, 158, 11, 0.22)"
            : (state.colorPanelOpen ? "rgba(56, 189, 248, 0.16)" : "transparent");
        colorToggleBtn.style.color = active ? "#fcd34d" : (state.colorPanelOpen ? "#7dd3fc" : "#cbd5e1");

        colorEnableBtn.textContent = cfg.enabled ? "Color: ON" : "Color: OFF";
        colorEnableBtn.style.borderColor = cfg.enabled ? "#f59e0b" : "#475569";
        colorEnableBtn.style.background = cfg.enabled ? "rgba(245, 158, 11, 0.22)" : "transparent";
        colorEnableBtn.style.color = cfg.enabled ? "#fcd34d" : "#94a3b8";

        for (const def of COLOR_SLIDER_DEFS) {
            const ref = colorSliderRefs.get(def.key);
            if (!ref) continue;
            const v = Number(cfg[def.key]);
            if (document.activeElement !== ref.slider) ref.slider.value = String(v);
            ref.valEl.textContent = def.fmt(v);
            const isMod = Math.abs(v - def.def) > 1e-4;
            ref.valEl.style.color = isMod ? "#fcd34d" : "#94a3b8";
            ref.lblEl.style.color = isMod ? "#e2e8f0" : "#8fa1bc";
        }
    }

    for (const def of COLOR_SLIDER_DEFS) {
        const row = document.createElement("div");
        row.title = `${def.title} (double-click label to reset)`;
        row.style.cssText = `
            display: flex;
            align-items: center;
            gap: 4px;
            background: #0f141d;
            border: 1px solid #263144;
            border-radius: 4px;
            padding: 1px 5px;
            min-width: 0;
        `;

        const lblEl = document.createElement("span");
        lblEl.textContent = def.label;
        lblEl.style.cssText = "width:24px;font-size:9px;font-weight:700;color:#8fa1bc;cursor:pointer;flex-shrink:0;";

        const slider = document.createElement("input");
        slider.type = "range";
        slider.min = String(def.min);
        slider.max = String(def.max);
        slider.step = String(def.step);
        slider.value = String(def.def);
        slider.style.cssText = "flex:1 1 0%;min-width:40px;height:13px;cursor:pointer;accent-color:#f59e0b;";
        slider.addEventListener("pointerdown", (e) => e.stopPropagation());
        slider.addEventListener("mousedown", (e) => e.stopPropagation());

        const valEl = document.createElement("span");
        valEl.textContent = def.fmt(def.def);
        valEl.style.cssText = "width:34px;text-align:right;font-size:9px;color:#94a3b8;font-variant-numeric:tabular-nums;cursor:pointer;flex-shrink:0;";

        slider.addEventListener("input", () => {
            const v = clampNum(parseFloat(slider.value), def.min, def.max, def.def);
            state.color[def.key] = v;
            if (!state.color.enabled && Math.abs(v - def.def) > 1e-4) {
                state.color.enabled = true;
            }
            applyColorFilterToVideo();
            persistState(node, state);
        });
        slider.addEventListener("change", () => {
            redrawOverlay();
            persistState(node, state);
            node.setDirtyCanvas?.(true, true);
        });

        const resetSingle = (e) => {
            e.stopPropagation();
            state.color[def.key] = def.def;
            applyColorFilterToVideo();
            redrawOverlay();
            persistState(node, state);
            node.setDirtyCanvas?.(true, true);
        };
        lblEl.addEventListener("dblclick", resetSingle);
        valEl.addEventListener("dblclick", resetSingle);

        row.append(lblEl, slider, valEl);
        colorGrid.appendChild(row);
        colorSliderRefs.set(def.key, { slider, valEl, lblEl });
    }

    colorToggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.colorPanelOpen = !state.colorPanelOpen;
        applyColorFilterToVideo();
        redrawOverlay();
        requestAnimationFrame(() => redrawOverlay());
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    });

    colorEnableBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.color.enabled = !state.color.enabled;
        applyColorFilterToVideo();
        redrawOverlay();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    });

    colorResetBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const wasEnabled = Boolean(state.color.enabled);
        state.color = { ...COLOR_DEFAULTS, enabled: wasEnabled };
        applyColorFilterToVideo();
        redrawOverlay();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    });

    const colorHint = document.createElement("div");
    colorHint.textContent = "Dbl-click label to reset";
    colorHint.style.cssText = "font-size:8.5px;color:#64748b;text-align:right;margin-top:auto;padding-top:2px;flex-shrink:0;";

    colorPanel.append(colorHeader, colorGrid, colorHint);

    const previewRow = document.createElement("div");
    previewRow.style.cssText = `
        display: flex;
        flex-direction: row;
        align-items: stretch;
        gap: 6px;
        flex: 1 1 0%;
        min-height: 110px;
        width: 100%;
        overflow: hidden;
    `;
    previewRow.append(previewStage, colorPanel);

    root.append(sourceBar, settingsPanel, previewRow, timelinePanel);

    function getMultipleVal(mWidget) {
        const minM = Number(mWidget?.options?.min ?? 1);
        const maxM = Math.max(Number(mWidget?.options?.max ?? 4096), 4096);
        return Math.round(clampNum(mWidget?.value ?? 32, minM, maxM, 32));
    }

    function syncDimsFromCropBox() {
        if (!(videoEl.videoWidth > 0 && videoEl.videoHeight > 0)) return;
        const wWidget = node.widgets?.find((item) => item.name === "width");
        const hWidget = node.widgets?.find((item) => item.name === "height");
        const mWidget = node.widgets?.find((item) => item.name === "multiple");
        if (!wWidget || !hWidget || !mWidget) return;

        const mult = getMultipleVal(mWidget);
        const maxW = Number(wWidget.options?.max ?? 8192);
        const maxH = Number(hWidget.options?.max ?? 8192);

        const rawPxW = Math.max(1, Math.round(state.crop.w * videoEl.videoWidth));
        const rawPxH = Math.max(1, Math.round(state.crop.h * videoEl.videoHeight));

        const snappedW = snapToMultipleAllowZero(rawPxW, mult, 8, maxW);
        const snappedH = snapToMultipleAllowZero(rawPxH, mult, 8, maxH);

        setWidgetValueSilently(wWidget, snappedW);
        setWidgetValueSilently(hWidget, snappedH);
        node.setDirtyCanvas?.(true, true);
    }

    function bindMultipleToDimensions() {
        const wWidget = node.widgets?.find((item) => item.name === "width");
        const hWidget = node.widgets?.find((item) => item.name === "height");
        const mWidget = node.widgets?.find((item) => item.name === "multiple");
        if (!wWidget || !hWidget || !mWidget) return;

        if (mWidget.options) {
            mWidget.options.max = Math.max(Number(mWidget.options.max ?? 0), 4096);
        }
        for (const dimW of [wWidget, hWidget]) {
            if (dimW.options) {
                dimW.options.min = 0;
                dimW.options.max = Math.max(Number(dimW.options.max ?? 0), 8192);
            }
        }

        const normalizeDimValue = (dimWidget, incomingVal, prevVal) => {
            const mult = getMultipleVal(mWidget);
            const maxV = Number(dimWidget.options?.max ?? 8192);
            const newNum = Number(incomingVal);
            if (!Number.isFinite(newNum) || newNum <= 0) {
                setWidgetValueSilently(dimWidget, 0);
                return 0;
            }

            const oldNum = Number.isFinite(Number(prevVal))
                ? Number(prevVal)
                : snapToMultipleAllowZero(dimWidget.value ?? 0, mult, 8, maxV);

            let target = newNum;
            if (oldNum > 0 && Math.abs(newNum - oldNum) > 0 && Math.abs(newNum - oldNum) < mult) {
                target = newNum > oldNum ? oldNum + mult : oldNum - mult;
            }
            if (target <= 0) {
                setWidgetValueSilently(dimWidget, 0);
                return 0;
            }

            const snapped = snapToMultipleAllowZero(target, mult, 8, maxV);
            setWidgetValueSilently(dimWidget, snapped);
            return snapped;
        };

        const syncAllDims = () => {
            const mult = getMultipleVal(mWidget);
            setWidgetValueSilently(mWidget, mult);

            for (const dimW of [wWidget, hWidget]) {
                const maxV = Number(dimW.options?.max ?? 8192);
                const snapped = snapToMultipleAllowZero(dimW.value ?? 0, mult, 8, maxV);
                setWidgetValueSilently(dimW, snapped);
            }
            node.setDirtyCanvas?.(true, true);
        };

        for (const dimW of [wWidget, hWidget]) {
            if (dimW.__jMultBound) continue;
            dimW.__jMultBound = true;
            dimW.__jLastVal = Number(dimW.value ?? 0);

            const origCb = dimW.callback;
            dimW.callback = function (val) {
                if (dimW.__jSilentUpdate) {
                    return origCb ? origCb.call(this, val) : val;
                }
                const prev = dimW.__jLastVal;
                const snapped = normalizeDimValue(dimW, val, prev);
                redrawOverlay();
                return origCb ? origCb.call(this, snapped) : snapped;
            };

            if (dimW.inputEl) {
                dimW.inputEl.addEventListener("change", () => {
                    if (dimW.__jSilentUpdate) return;
                    const prev = dimW.__jLastVal;
                    const snapped = normalizeDimValue(dimW, dimW.inputEl.value, prev);
                    redrawOverlay();
                    if (typeof origCb === "function") origCb.call(dimW, snapped);
                });
            }
        }

        if (!mWidget.__jMultBound) {
            mWidget.__jMultBound = true;
            mWidget.__jLastVal = Number(mWidget.value ?? 32);

            const origMCb = mWidget.callback;
            mWidget.callback = function (val) {
                if (mWidget.__jSilentUpdate) {
                    return origMCb ? origMCb.call(this, val) : val;
                }
                const minM = Number(this.options?.min ?? 1);
                const maxM = Math.max(Number(this.options?.max ?? 4096), 4096);
                const snappedM = Math.round(clampNum(val, minM, maxM, 32));
                setWidgetValueSilently(this, snappedM);
                syncAllDims();
                redrawOverlay();
                return origMCb ? origMCb.call(this, snappedM) : snappedM;
            };

            if (mWidget.inputEl) {
                mWidget.inputEl.addEventListener("change", () => {
                    if (mWidget.__jSilentUpdate) return;
                    const minM = Number(mWidget.options?.min ?? 1);
                    const maxM = Math.max(Number(mWidget.options?.max ?? 4096), 4096);
                    const snappedM = Math.round(clampNum(mWidget.inputEl.value, minM, maxM, 32));
                    setWidgetValueSilently(mWidget, snappedM);
                    syncAllDims();
                    redrawOverlay();
                    if (typeof origMCb === "function") origMCb.call(mWidget, snappedM);
                });
            }
        }

        syncAllDims();
    }

    function activeFps() {
        const w = node.widgets?.find((item) => item.name === "force_fps");
        const val = Number(w?.value ?? 24);
        return val > 0 ? val : (state.fps || 24);
    }

    function getLockedPixelRatio() {
        const w = node.widgets?.find((item) => item.name === "aspect_ratio");
        return parseRatio(w?.value || "Free");
    }

    function getNormalizedBoxRatio(localBounds, pixelRatio) {
        if (!pixelRatio) return null;
        const vidRatio = (localBounds.vw || localBounds.w) / Math.max(1, localBounds.vh || localBounds.h);
        return pixelRatio / Math.max(0.01, vidRatio);
    }

    function fitCropToRatioCentered(localBounds, pixelRatio, maximize = false) {
        const normRatio = getNormalizedBoxRatio(localBounds, pixelRatio);
        if (!normRatio) {
            if (maximize) {
                state.crop = { x: 0.0, y: 0.0, w: 1.0, h: 1.0 };
            }
            return;
        }

        const cx = maximize ? 0.5 : (state.crop.x + state.crop.w * 0.5);
        const cy = maximize ? 0.5 : (state.crop.y + state.crop.h * 0.5);

        let nw;
        let nh;
        if (maximize) {
            if (normRatio >= 1.0) {
                nw = 1.0;
                nh = 1.0 / normRatio;
            } else {
                nh = 1.0;
                nw = normRatio;
            }
        } else {
            nw = state.crop.w;
            nh = nw / normRatio;
            if (nh > 1.0) {
                nh = 1.0;
                nw = nh * normRatio;
            }
            if (nw > 1.0) {
                nw = 1.0;
                nh = nw / normRatio;
            }
            const minW = normRatio >= 1.0 ? 0.05 * normRatio : 0.05;
            if (nw < minW) {
                nw = Math.min(1.0, minW);
                nh = nw / normRatio;
            }
        }

        const nx = clampNum(cx - nw * 0.5, 0.0, Math.max(0.0, 1.0 - nw), 0.0);
        const ny = clampNum(cy - nh * 0.5, 0.0, Math.max(0.0, 1.0 - nh), 0.0);
        state.crop = { x: nx, y: ny, w: nw, h: nh };
    }

    function redrawOverlay() {
        videoEl.muted = Boolean(state.muted);
        videoEl.volume = clampNum(state.volume, 0, 1, 1);
        speakerBtn.textContent = state.muted || videoEl.volume === 0 ? "🔇" : "🔊";
        gainSlider.value = String(Math.round(videoEl.volume * 100));

        const fsOn = Boolean(state.filmstripEnabled);
        filmstripBtn.textContent = fsOn ? "🎞 ON" : "🎞 OFF";
        filmstripBtn.style.borderColor = fsOn ? "#38bdf8" : "#334155";
        filmstripBtn.style.background = fsOn ? "rgba(56, 189, 248, 0.16)" : "transparent";
        filmstripBtn.style.color = fsOn ? "#7dd3fc" : "#94a3b8";
        stripContainer.style.height = fsOn ? "44px" : "26px";

        const outMuted = Boolean(state.audioOutputMuted);
        audioOutMuteBtn.textContent = outMuted ? "Out: OFF" : "Out: ON";
        audioOutMuteBtn.style.borderColor = outMuted ? "#f87171" : "#10b981";
        audioOutMuteBtn.style.background = outMuted ? "rgba(239, 68, 68, 0.22)" : "rgba(16, 185, 129, 0.16)";
        audioOutMuteBtn.style.color = outMuted ? "#fca5a5" : "#6ee7b7";

        const info = getCurrentTrimInfo();
        const dur = info.dur;
        const fps = info.fps;
        const snapSpec = info.snapSpec;
        const allF = info.allF;
        const dispStartF = info.startF;
        const dispEndF = info.endF;
        const dispOutF = info.outF;
        const dispStartSec = info.startSec;
        const dispEndSec = info.endSec;
        const dispSpanSec = info.spanSec;
        const isFrameUnit = state.trimInputUnit !== "time";

        const nowSec = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
        const nowRatio = dur > 0 ? clampNum(nowSec / dur, 0, 1, 0) : 0;
        const nowF = dur > 0 ? clampNum(Math.round(nowSec * fps), 0, Math.max(0, allF), 0) : 0;

        applyColorFilterToVideo();
        const audioOutTag = state.audioOutputMuted ? " • AudioOut:OFF" : "";
        const colorTag = isColorConfigActive(state.color) ? " • Color" : "";
        const fpsText = Number.isInteger(fps) ? `${fps.toFixed(0)}fps` : `${fps.toFixed(2).replace(/0$/, "")}fps`;
        if (dur > 0) {
            const totalText = isFrameUnit ? `${allF}f` : formatTimeDisplay(dur);
            summaryLeft.textContent = `Total: ${totalText} • ${fpsText}${audioOutTag}${colorTag}`;
            if (isFrameUnit) {
                selStartVal.textContent = `${dispStartF}f`;
                selEndVal.textContent = `${dispEndF}f`;
                selCountVal.textContent = `${dispOutF}f`;
                markStart.textContent = `Start ${dispStartF}f`;
                markCurrent.textContent = `Now ${nowF}f`;
                markEnd.textContent = `End ${dispEndF}f`;
            } else {
                selStartVal.textContent = formatTimeDisplay(dispStartSec);
                selEndVal.textContent = formatTimeDisplay(dispEndSec);
                selCountVal.textContent = formatTimeDisplay(dispSpanSec);
                markStart.textContent = `Start ${formatTimeDisplay(dispStartSec)}`;
                markCurrent.textContent = `Now ${formatTimeDisplay(nowSec)}`;
                markEnd.textContent = `End ${formatTimeDisplay(dispEndSec)}`;
            }
        } else {
            summaryLeft.textContent = `Total: -- • ${fpsText}${audioOutTag}${colorTag}`;
            selStartVal.textContent = "--";
            selEndVal.textContent = "--";
            selCountVal.textContent = "--";
            markStart.textContent = "Start --";
            markCurrent.textContent = "Now --";
            markEnd.textContent = "End --";
        }
        if (snapSpec.enabled) {
            selSnapBadge.style.display = "inline-block";
            selSnapBadge.textContent = `Snap: ${snapSpec.tag}`;
        } else {
            selSnapBadge.style.display = "none";
            selSnapBadge.textContent = "";
        }
        markCurrent.style.left = `${clampNum(nowRatio * 100, 24, 76, 50)}%`;

        const ratioLabel = node.widgets?.find((item) => item.name === "aspect_ratio")?.value || "Free";
        const wVal = Number(node.widgets?.find((item) => item.name === "width")?.value ?? 0);
        const hVal = Number(node.widgets?.find((item) => item.name === "height")?.value ?? 0);
        const mVal = getMultipleVal(node.widgets?.find((item) => item.name === "multiple"));
        const outText = (wVal > 0 || hVal > 0) ? `${wVal || "auto"}×${hVal || "auto"} (x${mVal})` : "no resize";

        if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
            const pxW = Math.round(state.crop.w * videoEl.videoWidth);
            const pxH = Math.round(state.crop.h * videoEl.videoHeight);
            summaryRight.textContent = `Crop[${ratioLabel}] ${pxW}×${pxH} → ${outText}`;
        } else {
            summaryRight.textContent = `Crop[${ratioLabel}] ${Math.round(state.crop.w * 100)}%×${Math.round(state.crop.h * 100)}% → ${outText}`;
        }

        shadeLeft.style.width = `${state.trimStart * 100}%`;
        shadeRight.style.width = `${(1 - state.trimEnd) * 100}%`;
        trimRangeBar.style.left = `${state.trimStart * 100}%`;
        trimRangeBar.style.width = `${Math.max(0, state.trimEnd - state.trimStart) * 100}%`;
        trimRangeBar.style.cursor = (state.trimEnd - state.trimStart) < 0.999 ? "grab" : "pointer";
        trimInPin.style.left = `calc(${state.trimStart * 100}% - 3.5px)`;
        trimOutPin.style.left = `calc(${state.trimEnd * 100}% - 3.5px)`;

        trimUnitBtn.textContent = isFrameUnit ? "🎞 Frame" : "⏱ Time";
        trimStartBox.unitEl.textContent = isFrameUnit ? "f" : "s";
        trimEndBox.unitEl.textContent = isFrameUnit ? "f" : "s";
        trimDurBox.unitEl.textContent = isFrameUnit ? "f" : "s";
        const hasDur = dur > 0;
        for (const box of [trimStartBox, trimEndBox, trimDurBox]) {
            box.inp.disabled = !hasDur;
            box.btnUp.disabled = !hasDur;
            box.btnDn.disabled = !hasDur;
            box.wrap.style.opacity = hasDur ? "1" : "0.5";
            box.btnUp.style.cursor = hasDur ? "pointer" : "default";
            box.btnDn.style.cursor = hasDur ? "pointer" : "default";
        }
        trimResetBtn.disabled = !hasDur;
        if (hasDur) {
            if (document.activeElement !== trimStartBox.inp) {
                trimStartBox.inp.value = isFrameUnit ? String(dispStartF) : dispStartSec.toFixed(2);
            }
            if (document.activeElement !== trimEndBox.inp) {
                trimEndBox.inp.value = isFrameUnit ? String(dispEndF) : dispEndSec.toFixed(2);
            }
            if (document.activeElement !== trimDurBox.inp) {
                trimDurBox.inp.value = isFrameUnit ? String(dispOutF) : dispSpanSec.toFixed(2);
            }
        } else {
            if (document.activeElement !== trimStartBox.inp) trimStartBox.inp.value = isFrameUnit ? "0" : "0.00";
            if (document.activeElement !== trimEndBox.inp) trimEndBox.inp.value = isFrameUnit ? "0" : "0.00";
            if (document.activeElement !== trimDurBox.inp) trimDurBox.inp.value = isFrameUnit ? "0" : "0.00";
        }

        const b = getLocalVideoBounds(previewStage, videoEl);
        cropBox.style.display = "block";
        cropBox.style.left = `${b.x + state.crop.x * b.w}px`;
        cropBox.style.top = `${b.y + state.crop.y * b.h}px`;
        cropBox.style.width = `${state.crop.w * b.w}px`;
        cropBox.style.height = `${state.crop.h * b.h}px`;
        syncCompactVideoControls();
    }

    cropBox.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || e.target === resizeHandle) return;
        e.stopPropagation();
        e.preventDefault();
        try { cropBox.setPointerCapture(e.pointerId); } catch {}

        const localBounds = getLocalVideoBounds(previewStage, videoEl);
        const startPt = clientToVideoNorm(e.clientX, e.clientY, previewStage, localBounds);
        const origX = state.crop.x;
        const origY = state.crop.y;
        const boxW = state.crop.w;
        const boxH = state.crop.h;
        const maxX = Math.max(0.0, 1.0 - boxW);
        const maxY = Math.max(0.0, 1.0 - boxH);

        const onMove = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            const curPt = clientToVideoNorm(ev.clientX, ev.clientY, previewStage, localBounds);
            const nx = clampNum(origX + (curPt.x - startPt.x), 0.0, maxX, origX);
            const ny = clampNum(origY + (curPt.y - startPt.y), 0.0, maxY, origY);
            state.crop = { x: nx, y: ny, w: boxW, h: boxH };
            state.cropEnabled = true;
            redrawOverlay();
            persistState(node, state);
        };

        const onUp = (ev) => {
            try { cropBox.releasePointerCapture(ev.pointerId); } catch {}
            cropBox.removeEventListener("pointermove", onMove);
            cropBox.removeEventListener("pointerup", onUp);
            cropBox.removeEventListener("pointercancel", onUp);
        };

        cropBox.addEventListener("pointermove", onMove);
        cropBox.addEventListener("pointerup", onUp);
        cropBox.addEventListener("pointercancel", onUp);
    });

    resizeHandle.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        try { resizeHandle.setPointerCapture(e.pointerId); } catch {}

        const localBounds = getLocalVideoBounds(previewStage, videoEl);
        const normRatio = getNormalizedBoxRatio(localBounds, getLockedPixelRatio());
        const anchorX = state.crop.x;
        const anchorY = state.crop.y;
        const maxW = Math.max(0.05, 1.0 - anchorX);
        const maxH = Math.max(0.05, 1.0 - anchorY);

        const onMove = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            const pt = clientToVideoNorm(ev.clientX, ev.clientY, previewStage, localBounds);
            const rawW = Math.max(0.02, pt.x - anchorX);
            const rawH = Math.max(0.02, pt.y - anchorY);

            let nw;
            let nh;
            if (normRatio) {
                const t = (rawW * normRatio + rawH) / (normRatio * normRatio + 1.0);
                const limitW = Math.min(maxW, maxH * normRatio);
                const minW = Math.min(limitW, normRatio >= 1.0 ? 0.05 * normRatio : 0.05);
                nw = clampNum(t * normRatio, minW, limitW, limitW);
                nh = nw / normRatio;
            } else {
                nw = clampNum(rawW, 0.05, maxW, maxW);
                nh = clampNum(rawH, 0.05, maxH, maxH);
            }

            state.crop = { x: anchorX, y: anchorY, w: nw, h: nh };
            state.cropEnabled = true;
            syncDimsFromCropBox();
            redrawOverlay();
            persistState(node, state);
        };

        const onUp = (ev) => {
            try { resizeHandle.releasePointerCapture(ev.pointerId); } catch {}
            resizeHandle.removeEventListener("pointermove", onMove);
            resizeHandle.removeEventListener("pointerup", onUp);
            resizeHandle.removeEventListener("pointercancel", onUp);
        };

        resizeHandle.addEventListener("pointermove", onMove);
        resizeHandle.addEventListener("pointerup", onUp);
        resizeHandle.addEventListener("pointercancel", onUp);
    });

    resetCropBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.cropEnabled = true;
        const localBounds = getLocalVideoBounds(previewStage, videoEl);
        const locked = getLockedPixelRatio();
        fitCropToRatioCentered(localBounds, locked, true);
        const curW = Number(node.widgets?.find((item) => item.name === "width")?.value ?? 0);
        const curH = Number(node.widgets?.find((item) => item.name === "height")?.value ?? 0);
        if (curW > 0 || curH > 0 || locked) {
            syncDimsFromCropBox();
        }
        redrawOverlay();
        persistState(node, state);
    });

    const aspectWidget = node.widgets?.find((item) => item.name === "aspect_ratio");
    if (aspectWidget) {
        const origAspectCb = aspectWidget.callback;
        aspectWidget.callback = function (val) {
            const ret = origAspectCb ? origAspectCb.call(this, val) : val;
            const localBounds = getLocalVideoBounds(previewStage, videoEl);
            const pxRatio = parseRatio(val);
            if (pxRatio) {
                fitCropToRatioCentered(localBounds, pxRatio, false);
                syncDimsFromCropBox();
            } else {
                const curW = Number(node.widgets?.find((item) => item.name === "width")?.value ?? 0);
                const curH = Number(node.widgets?.find((item) => item.name === "height")?.value ?? 0);
                if (curW > 0 || curH > 0) {
                    syncDimsFromCropBox();
                }
            }
            state.cropEnabled = true;
            redrawOverlay();
            persistState(node, state);
            return ret;
        };
    }

    let filmstripTimer = null;
    let filmstripJobId = 0;
    function scheduleFilmstripDraw(delayMs = 80) {
        if (filmstripTimer) window.clearTimeout(filmstripTimer);
        filmstripTimer = window.setTimeout(() => {
            filmstripTimer = null;
            drawFilmstrip();
        }, delayMs);
    }

    async function drawFilmstrip() {
        const jobId = ++filmstripJobId;
        const cw = Math.max(100, Math.floor(stripContainer.clientWidth || 400));
        const ch = Math.max(20, Math.floor(stripContainer.clientHeight || (state.filmstripEnabled ? 44 : 26)));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        stripCanvas.width = cw * dpr;
        stripCanvas.height = ch * dpr;
        const ctx = stripCanvas.getContext("2d");
        if (!ctx) return;

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, cw, ch);

        if (!state.filmstripEnabled) {
            ctx.fillStyle = "#10151f";
            ctx.fillRect(0, 0, cw, ch);
            ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
            ctx.lineWidth = 1;
            const ticks = clampNum(Math.floor(cw / 32), 6, 30, 12);
            for (let i = 1; i < ticks; i++) {
                const tx = (cw / ticks) * i;
                ctx.beginPath();
                ctx.moveTo(tx, ch - 6);
                ctx.lineTo(tx, ch);
                ctx.stroke();
            }
            ctx.restore();
            return;
        }

        const count = clampNum(Math.floor(cw / 54), 4, 18, 8);
        const cellW = cw / count;
        for (let i = 0; i < count; i++) {
            ctx.fillStyle = i % 2 === 0 ? "#131924" : "#18202e";
            ctx.fillRect(i * cellW, 0, cellW, ch);
        }

        const dur = videoEl.duration;
        if (!videoEl.src || !Number.isFinite(dur) || dur <= 0 || !videoEl.videoWidth) {
            ctx.restore();
            return;
        }

        const sampler = document.createElement("video");
        sampler.muted = true;
        sampler.playsInline = true;
        sampler.preload = "auto";
        sampler.crossOrigin = "anonymous";
        sampler.src = videoEl.currentSrc || videoEl.src;

        await new Promise((resolve) => {
            if (sampler.readyState >= 1) return resolve();
            sampler.addEventListener("loadedmetadata", () => resolve(), { once: true });
            sampler.addEventListener("error", () => resolve(), { once: true });
            window.setTimeout(resolve, 1500);
        });

        for (let i = 0; i < count; i++) {
            if (jobId !== filmstripJobId || !state.filmstripEnabled) {
                break;
            }
            const ts = clampNum(((i + 0.5) / count) * dur, 0, Math.max(0, dur - 0.01), 0);
            sampler.currentTime = ts;
            await new Promise((resolve) => {
                sampler.addEventListener("seeked", () => resolve(), { once: true });
                sampler.addEventListener("error", () => resolve(), { once: true });
                window.setTimeout(resolve, 600);
            });
            if (jobId !== filmstripJobId || !state.filmstripEnabled) {
                break;
            }
            try {
                ctx.drawImage(sampler, i * cellW, 0, cellW, ch);
            } catch {}
        }
        sampler.removeAttribute("src");
        ctx.restore();
    }

    function applyVideoSource(value, resetFrameOnLoad = false) {
        const clean = (value || "").trim();
        state.videoPath = clean;
        state.videoName = clean.split(/[\\/]/).pop() || clean;
        pathBox.value = clean;
        videoEl.__jResetOnLoad = resetFrameOnLoad;
        if (!clean) {
            videoEl.removeAttribute("src");
            redrawOverlay();
            scheduleFilmstripDraw(20);
            persistState(node, state);
            return;
        }
        videoEl.src = resolvePreviewUrl(clean);
        persistState(node, state);
    }

    let activeVideoBlobUrl = null;
    function revokeVideoBlobUrl() {
        if (activeVideoBlobUrl) {
            try { URL.revokeObjectURL(activeVideoBlobUrl); } catch {}
            activeVideoBlobUrl = null;
        }
    }

    async function ingestVideoFile(file) {
        if (!file) return;
        revokeVideoBlobUrl();
        const previewBlob = URL.createObjectURL(file);
        activeVideoBlobUrl = previewBlob;
        state.videoName = file.name;
        videoEl.__jResetOnLoad = true;
        videoEl.src = previewBlob;

        if (typeof file.path === "string" && file.path.trim()) {
            state.videoPath = file.path.trim();
            pathBox.value = state.videoPath;
            persistState(node, state);
            return;
        }

        if (!state.videoPath) {
            state.videoPath = file.name;
            pathBox.value = state.videoPath;
        }

        try {
            const uploaded = await sendLargeVideoChunked(file, (pct) => {
                browseBtn.textContent = `${pct}%`;
            });
            state.videoPath = uploaded;
            pathBox.value = uploaded;
            persistState(node, state);
        } catch (err) {
            console.warn(`[${EXT_NAME}] chunk upload error:`, err);
        } finally {
            browseBtn.textContent = "📁 Browse";
        }
    }

    videoEl.addEventListener("loadedmetadata", () => {
        if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
            state.duration = videoEl.duration;
        }
        const localBounds = getLocalVideoBounds(previewStage, videoEl);
        const locked = getLockedPixelRatio();
        if (videoEl.__jResetOnLoad) {
            videoEl.__jResetOnLoad = false;
            fitCropToRatioCentered(localBounds, locked, true);
            const curW = Number(node.widgets?.find((item) => item.name === "width")?.value ?? 0);
            const curH = Number(node.widgets?.find((item) => item.name === "height")?.value ?? 0);
            if (curW > 0 || curH > 0 || locked) {
                syncDimsFromCropBox();
            }
        } else if (locked) {
            fitCropToRatioCentered(localBounds, locked, false);
        }
        if (getFrameSnapSpec(state).enabled) {
            applyFrameSnapToTrim("start");
        }
        redrawOverlay();
        scheduleFilmstripDraw(30);
        persistState(node, state);
    });

    videoEl.addEventListener("timeupdate", () => {
        const dur = Math.max(0.01, state.duration || videoEl.duration || 1);
        const ratio = clampNum((videoEl.currentTime || 0) / dur, 0, 1, 0);
        scubberPin.style.left = `${ratio * 100}%`;
        positionSlider.value = String(Math.round(ratio * 1000));
        if (!videoEl.paused && videoEl.currentTime >= state.trimEnd * dur) {
            videoEl.currentTime = state.trimStart * dur;
        }
        redrawOverlay();
    });

    playToggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!videoEl.src) return;
        if (videoEl.paused) {
            videoEl.play().catch(() => {});
            playToggleBtn.textContent = "❚❚";
        } else {
            videoEl.pause();
            playToggleBtn.textContent = "▶";
        }
    });

    positionSlider.addEventListener("input", () => {
        const ratio = clampNum((parseFloat(positionSlider.value) || 0) / 1000, 0, 1, 0);
        scubberPin.style.left = `${ratio * 100}%`;
        if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
            videoEl.currentTime = ratio * videoEl.duration;
        }
        redrawOverlay();
    });

    filmstripBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.filmstripEnabled = !state.filmstripEnabled;
        redrawOverlay();
        persistState(node, state);
        scheduleFilmstripDraw(10);
        node.setDirtyCanvas?.(true, true);
    });

    audioOutMuteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.audioOutputMuted = !state.audioOutputMuted;
        redrawOverlay();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    });

    speakerBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.muted = !state.muted;
        if (!state.muted && state.volume === 0) state.volume = 0.5;
        redrawOverlay();
        persistState(node, state);
    });

    gainSlider.addEventListener("input", () => {
        const v = clampNum((parseFloat(gainSlider.value) || 0) / 100, 0, 1, 1);
        state.volume = v;
        state.muted = v === 0;
        redrawOverlay();
        persistState(node, state);
    });

    const hookTrimPin = (isStart) => {
        const pin = isStart ? trimInPin : trimOutPin;
        pin.addEventListener("pointerdown", (e) => {
            e.stopPropagation();
            e.preventDefault();
            try { pin.setPointerCapture(e.pointerId); } catch {}
            const onMove = (ev) => {
                const rect = stripContainer.getBoundingClientRect();
                const ratio = clampNum((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
                const dur = Math.max(0, state.duration || 0);
                const fps = activeFps();
                const snapSpec = getFrameSnapSpec(state);

                if (snapSpec.enabled && dur > 0) {
                    const minValid = snapSpec.offset >= 1 ? snapSpec.offset : snapSpec.step;
                    if (isStart) {
                        const endSec = state.trimEnd * dur;
                        const rawStartSec = clampNum(ratio, 0, state.trimEnd, 0) * dur;
                        const availF = Math.max(1, Math.floor(endSec * fps + 0.05));
                        const rawSpanF = Math.max(0, Math.floor((endSec - rawStartSec) * fps + 1e-5));
                        let targetF;
                        if (availF < minValid) {
                            targetF = Math.max(1, Math.min(rawSpanF, availF));
                        } else if (rawSpanF < minValid) {
                            targetF = minValid;
                        } else {
                            targetF = snapFrameCountFloor(Math.min(rawSpanF, availF), snapSpec.step, snapSpec.offset);
                        }
                        const newStartSec = Math.max(0, endSec - targetF / fps);
                        state.trimStart = clampNum(newStartSec / dur, 0, Math.max(0, state.trimEnd - 1e-4), state.trimStart);
                    } else {
                        const startSec = state.trimStart * dur;
                        const rawEndSec = clampNum(ratio, state.trimStart, 1, 1) * dur;
                        const availF = Math.max(1, Math.floor((dur - startSec) * fps + 0.05));
                        const rawSpanF = Math.max(0, Math.floor((rawEndSec - startSec) * fps + 1e-5));
                        let targetF;
                        if (availF < minValid) {
                            targetF = Math.max(1, Math.min(rawSpanF, availF));
                        } else if (rawSpanF < minValid) {
                            targetF = minValid;
                        } else {
                            targetF = snapFrameCountFloor(Math.min(rawSpanF, availF), snapSpec.step, snapSpec.offset);
                        }
                        const newEndSec = Math.min(dur, startSec + targetF / fps);
                        state.trimEnd = clampNum(newEndSec / dur, Math.min(1, state.trimStart + 1e-4), 1, state.trimEnd);
                    }
                } else {
                    const minGap = dur > 0 ? Math.min(0.05, 1.0 / Math.max(1.0, dur * fps)) : 0.005;
                    if (isStart) {
                        state.trimStart = clampNum(ratio, 0, Math.max(0, state.trimEnd - minGap), state.trimStart);
                    } else {
                        state.trimEnd = clampNum(ratio, Math.min(1, state.trimStart + minGap), 1, state.trimEnd);
                    }
                }
                redrawOverlay();
                persistState(node, state);
            };
            const onUp = (ev) => {
                try { pin.releasePointerCapture(ev.pointerId); } catch {}
                pin.removeEventListener("pointermove", onMove);
                pin.removeEventListener("pointerup", onUp);
                pin.removeEventListener("pointercancel", onUp);
            };
            pin.addEventListener("pointermove", onMove);
            pin.addEventListener("pointerup", onUp);
            pin.addEventListener("pointercancel", onUp);
        });
    };
    hookTrimPin(true);
    hookTrimPin(false);

    function getCurrentTrimInfo() {
        const dur = Math.max(0, state.duration || 0);
        const fps = activeFps();
        const startSec = dur > 0 ? clampNum(state.trimStart * dur, 0, dur, 0) : 0;
        const rawEndSec = dur > 0 ? clampNum(state.trimEnd * dur, startSec, dur, dur) : 0;
        const rawSpanSec = Math.max(0, rawEndSec - startSec);
        const snapSpec = getFrameSnapSpec(state);
        const allF = dur > 0 ? Math.max(1, Math.round(dur * fps)) : 0;
        const totalFloorF = dur > 0 ? Math.max(1, Math.floor(dur * fps + 0.05)) : 0;
        const startF = dur > 0 ? clampNum(Math.round(startSec * fps), 0, Math.max(0, allF - 1), 0) : 0;

        let outF = 0;
        let endSec = rawEndSec;
        let endF = 0;
        if (dur > 0) {
            if (snapSpec.enabled) {
                outF = snapFrameCountFloor(Math.max(1, Math.floor(rawSpanSec * fps + 0.05)), snapSpec.step, snapSpec.offset);
                endSec = Math.min(dur, startSec + outF / fps);
                endF = Math.min(allF, startF + outF);
            } else {
                outF = Math.max(1, Math.round(rawSpanSec * fps));
                endF = Math.min(allF, Math.max(startF + 1, Math.round(rawEndSec * fps)));
            }
        }
        const spanSec = Math.max(0, endSec - startSec);
        return { dur, fps, snapSpec, allF, totalFloorF, startSec, endSec, spanSec, startF, endF, outF };
    }

    const forceSyncTrimBoxInputs = () => {
        const info = getCurrentTrimInfo();
        const isFrameUnit = state.trimInputUnit !== "time";
        if (info.dur > 0) {
            trimStartBox.inp.value = isFrameUnit ? String(info.startF) : info.startSec.toFixed(2);
            trimEndBox.inp.value = isFrameUnit ? String(info.endF) : info.endSec.toFixed(2);
            trimDurBox.inp.value = isFrameUnit ? String(info.outF) : info.spanSec.toFixed(2);
        }
    };

    const syncPlayheadInsideRange = (newStartSec, newEndSec, dur, preferStart = true) => {
        if (!Number.isFinite(videoEl.duration) || videoEl.duration <= 0 || dur <= 0) return;
        const curT = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
        if (curT < newStartSec || curT > newEndSec) {
            const targetT = preferStart ? newStartSec : clampNum(curT, newStartSec, newEndSec, newStartSec);
            videoEl.currentTime = targetT;
            const rNow = clampNum(targetT / dur, 0, 1, 0);
            scubberPin.style.left = `${rNow * 100}%`;
            positionSlider.value = String(Math.round(rNow * 1000));
        }
    };

    const commitTrimRangeSec = (newStartSec, newEndSec, dur, seekPreferStart = true) => {
        state.trimStart = clampNum(newStartSec / dur, 0, Math.max(0, 1 - 1e-4), 0);
        state.trimEnd = clampNum(newEndSec / dur, Math.min(1, state.trimStart + 1e-4), 1, 1);
        syncPlayheadInsideRange(newStartSec, newEndSec, dur, seekPreferStart);
        redrawOverlay();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    };

    const stepTrimStart = (dir, shiftKey = false) => {
        const info = getCurrentTrimInfo();
        if (info.dur <= 0) return;
        const isFrameUnit = state.trimInputUnit !== "time";
        const deltaSec = isFrameUnit
            ? ((dir * (shiftKey ? 5 : 1)) / info.fps)
            : (dir * (shiftKey ? 1.0 : 0.1));

        if (info.snapSpec.enabled) {
            const keepSpanSec = info.outF / info.fps;
            const maxStartSec = Math.max(0, info.dur - keepSpanSec);
            const newStartSec = clampNum(info.startSec + deltaSec, 0, maxStartSec, info.startSec);
            const newEndSec = Math.min(info.dur, newStartSec + keepSpanSec);
            commitTrimRangeSec(newStartSec, newEndSec, info.dur, true);
        } else {
            const minSecGap = Math.min(info.dur, 1.0 / Math.max(1.0, info.fps));
            const maxStartSec = Math.max(0, info.endSec - minSecGap);
            const newStartSec = clampNum(info.startSec + deltaSec, 0, maxStartSec, info.startSec);
            commitTrimRangeSec(newStartSec, info.endSec, info.dur, true);
        }
    };

    const stepTrimEndOrDuration = (dir, shiftKey = false) => {
        const info = getCurrentTrimInfo();
        if (info.dur <= 0) return;
        const isFrameUnit = state.trimInputUnit !== "time";
        const availF = Math.max(1, Math.floor((info.dur - info.startSec) * info.fps + 0.05));

        if (info.snapSpec.enabled) {
            let nextF = info.outF;
            const times = shiftKey ? 5 : 1;
            for (let k = 0; k < times; k++) {
                nextF = dir > 0
                    ? getNextSnappedFrame(nextF, availF, info.snapSpec.step, info.snapSpec.offset)
                    : getPrevSnappedFrame(nextF, availF, info.snapSpec.step, info.snapSpec.offset);
            }
            const newEndSec = Math.min(info.dur, info.startSec + nextF / info.fps);
            commitTrimRangeSec(info.startSec, newEndSec, info.dur, false);
        } else if (isFrameUnit) {
            const maxAvailF = Math.max(1, info.allF - info.startF);
            const nextF = clampNum(info.outF + dir * (shiftKey ? 5 : 1), 1, maxAvailF, info.outF);
            const newEndSec = Math.min(info.dur, info.startSec + nextF / info.fps);
            commitTrimRangeSec(info.startSec, newEndSec, info.dur, false);
        } else {
            const minSecGap = Math.min(info.dur, 1.0 / Math.max(1.0, info.fps));
            const deltaSec = dir * (shiftKey ? 1.0 : 0.1);
            const newEndSec = clampNum(info.endSec + deltaSec, Math.min(info.dur, info.startSec + minSecGap), info.dur, info.endSec);
            commitTrimRangeSec(info.startSec, newEndSec, info.dur, false);
        }
    };

    const applyTrimStartValue = (rawVal, seekToStart = true) => {
        const info = getCurrentTrimInfo();
        if (info.dur <= 0) return;
        const isFrameUnit = state.trimInputUnit !== "time";
        const parsed = isFrameUnit ? parseFloat(String(rawVal)) : parseTimeInputToSec(rawVal);
        if (!Number.isFinite(parsed)) {
            redrawOverlay();
            return;
        }

        const minValid = info.snapSpec.enabled ? (info.snapSpec.offset >= 1 ? info.snapSpec.offset : info.snapSpec.step) : 1;
        const prevSpanF = Math.max(minValid, info.outF);

        let newStartSec = isFrameUnit ? (Math.round(parsed) / info.fps) : parsed;
        const maxStartSec = Math.max(0, info.dur - Math.min(info.dur, minValid / info.fps));
        newStartSec = clampNum(newStartSec, 0, maxStartSec, 0);

        let newEndSec = info.endSec;
        if (info.snapSpec.enabled) {
            const availF = Math.max(1, Math.floor((info.dur - newStartSec) * info.fps + 0.05));
            const desiredF = Math.min(prevSpanF, availF);
            const targetF = availF < minValid
                ? Math.max(1, availF)
                : Math.max(minValid, snapFrameCountFloor(desiredF, info.snapSpec.step, info.snapSpec.offset));
            newEndSec = Math.min(info.dur, newStartSec + targetF / info.fps);
        } else {
            const minSecGap = Math.min(info.dur, 1.0 / Math.max(1.0, info.fps));
            if (newEndSec <= newStartSec + minSecGap * 0.5) {
                newEndSec = Math.min(info.dur, newStartSec + Math.max(minSecGap, info.spanSec));
            }
        }

        if (seekToStart) {
            commitTrimRangeSec(newStartSec, newEndSec, info.dur, true);
        } else {
            state.trimStart = clampNum(newStartSec / info.dur, 0, Math.max(0, 1 - 1e-4), 0);
            state.trimEnd = clampNum(newEndSec / info.dur, Math.min(1, state.trimStart + 1e-4), 1, 1);
            redrawOverlay();
            persistState(node, state);
            node.setDirtyCanvas?.(true, true);
        }
    };

    const applyTrimEndValue = (rawVal, seekToEnd = true) => {
        const info = getCurrentTrimInfo();
        if (info.dur <= 0) return;
        const isFrameUnit = state.trimInputUnit !== "time";
        const parsed = isFrameUnit ? parseFloat(String(rawVal)) : parseTimeInputToSec(rawVal);
        if (!Number.isFinite(parsed)) {
            redrawOverlay();
            return;
        }

        const minValid = info.snapSpec.enabled ? (info.snapSpec.offset >= 1 ? info.snapSpec.offset : info.snapSpec.step) : 1;
        let newStartSec = info.startSec;
        let rawEndSec = isFrameUnit ? (Math.round(parsed) / info.fps) : parsed;
        rawEndSec = clampNum(rawEndSec, Math.min(info.dur, 1.0 / Math.max(1.0, info.fps)), info.dur, info.dur);

        let newEndSec = rawEndSec;
        if (info.snapSpec.enabled) {
            if (rawEndSec <= newStartSec + 1e-4) {
                newStartSec = Math.max(0, rawEndSec - minValid / info.fps);
            }
            const availF = Math.max(1, Math.floor((info.dur - newStartSec) * info.fps + 0.05));
            const rawSpanF = Math.max(1, Math.floor((rawEndSec - newStartSec) * info.fps + 0.05));
            let targetF;
            if (availF < minValid) {
                targetF = Math.max(1, Math.min(rawSpanF, availF));
            } else if (rawSpanF < minValid) {
                targetF = minValid;
            } else {
                targetF = snapFrameCountFloor(Math.min(rawSpanF, availF), info.snapSpec.step, info.snapSpec.offset);
            }
            newEndSec = Math.min(info.dur, newStartSec + targetF / info.fps);
        } else {
            const minSecGap = Math.min(info.dur, 1.0 / Math.max(1.0, info.fps));
            if (rawEndSec <= newStartSec + minSecGap * 0.5) {
                newStartSec = Math.max(0, rawEndSec - minSecGap);
            }
            newEndSec = Math.min(info.dur, Math.max(newStartSec + minSecGap, rawEndSec));
        }

        if (seekToEnd) {
            commitTrimRangeSec(newStartSec, newEndSec, info.dur, false);
        } else {
            state.trimStart = clampNum(newStartSec / info.dur, 0, Math.max(0, 1 - 1e-4), 0);
            state.trimEnd = clampNum(newEndSec / info.dur, Math.min(1, state.trimStart + 1e-4), 1, 1);
            redrawOverlay();
            persistState(node, state);
            node.setDirtyCanvas?.(true, true);
        }
    };

    const applyTrimDurationValue = (rawVal, seekClamp = true) => {
        const info = getCurrentTrimInfo();
        if (info.dur <= 0) return;
        const isFrameUnit = state.trimInputUnit !== "time";
        const parsed = isFrameUnit ? parseFloat(String(rawVal)) : parseTimeInputToSec(rawVal);
        if (!Number.isFinite(parsed)) {
            redrawOverlay();
            return;
        }

        const availSec = Math.max(0, info.dur - info.startSec);
        const availF = Math.max(1, Math.floor(availSec * info.fps + 0.05));
        let newEndSec;
        if (info.snapSpec.enabled) {
            const minValid = info.snapSpec.offset >= 1 ? info.snapSpec.offset : info.snapSpec.step;
            const rawTargetF = isFrameUnit
                ? Math.max(1, Math.round(parsed))
                : Math.max(1, Math.floor(parsed * info.fps + 0.05));
            const clampedF = Math.min(rawTargetF, availF);
            let targetF;
            if (availF < minValid) {
                targetF = Math.max(1, clampedF);
            } else if (clampedF < minValid) {
                targetF = minValid;
            } else {
                targetF = snapFrameCountFloor(clampedF, info.snapSpec.step, info.snapSpec.offset);
            }
            newEndSec = Math.min(info.dur, info.startSec + targetF / info.fps);
        } else {
            const minSecGap = Math.min(info.dur, 1.0 / Math.max(1.0, info.fps));
            const targetSec = isFrameUnit
                ? (Math.max(1, Math.round(parsed)) / info.fps)
                : Math.max(minSecGap, parsed);
            newEndSec = Math.min(info.dur, Math.max(info.startSec + minSecGap, info.startSec + targetSec));
        }

        if (seekClamp) {
            commitTrimRangeSec(info.startSec, newEndSec, info.dur, false);
        } else {
            state.trimEnd = clampNum(newEndSec / info.dur, Math.min(1, state.trimStart + 1e-4), 1, 1);
            redrawOverlay();
            persistState(node, state);
            node.setDirtyCanvas?.(true, true);
        }
    };

    trimUnitBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.trimInputUnit = state.trimInputUnit === "time" ? "frame" : "time";
        redrawOverlay();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    });

    trimResetBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.trimStart = 0.0;
        state.trimEnd = 1.0;
        if (getFrameSnapSpec(state).enabled) {
            applyFrameSnapToTrim("start");
        }
        redrawOverlay();
        forceSyncTrimBoxInputs();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    });

    const bindTrimBoxEvents = (box, onApply, onStep) => {
        box.inp.addEventListener("change", () => onApply(box.inp.value, true));
        box.inp.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                onApply(box.inp.value, true);
                box.inp.blur();
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                onStep(1, Boolean(e.shiftKey));
                forceSyncTrimBoxInputs();
            } else if (e.key === "ArrowDown") {
                e.preventDefault();
                onStep(-1, Boolean(e.shiftKey));
                forceSyncTrimBoxInputs();
            }
        });
    };
    bindTrimBoxEvents(trimStartBox, applyTrimStartValue, stepTrimStart);
    bindTrimBoxEvents(trimEndBox, applyTrimEndValue, stepTrimEndOrDuration);
    bindTrimBoxEvents(trimDurBox, applyTrimDurationValue, stepTrimEndOrDuration);

    attachHorizontalDragNumber(trimStartBox.inp, {
        min: 0,
        max: 10000000,
        step: () => (state.trimInputUnit !== "time" ? 1 : 0.1),
        pxPerStep: 4,
        onDragChange: (val) => {
            if (document.activeElement === trimStartBox.inp) trimStartBox.inp.blur();
            applyTrimStartValue(val, true);
        },
        onDragEnd: () => applyTrimStartValue(trimStartBox.inp.value, true),
    });
    attachHorizontalDragNumber(trimEndBox.inp, {
        min: 0,
        max: 10000000,
        step: () => {
            const snapSpec = getFrameSnapSpec(state);
            if (state.trimInputUnit !== "time") {
                return snapSpec.enabled ? snapSpec.step : 1;
            }
            return snapSpec.enabled ? (snapSpec.step / Math.max(1, activeFps())) : 0.1;
        },
        pxPerStep: 5,
        onDragChange: (val) => {
            if (document.activeElement === trimEndBox.inp) trimEndBox.inp.blur();
            applyTrimEndValue(val, true);
        },
        onDragEnd: () => applyTrimEndValue(trimEndBox.inp.value, true),
    });
    attachHorizontalDragNumber(trimDurBox.inp, {
        min: 0,
        max: 10000000,
        step: () => {
            const snapSpec = getFrameSnapSpec(state);
            if (state.trimInputUnit !== "time") {
                return snapSpec.enabled ? snapSpec.step : 1;
            }
            return snapSpec.enabled ? (snapSpec.step / Math.max(1, activeFps())) : 0.1;
        },
        pxPerStep: 5,
        onDragChange: (val) => {
            if (document.activeElement === trimDurBox.inp) trimDurBox.inp.blur();
            applyTrimDurationValue(val, true);
        },
        onDragEnd: () => applyTrimDurationValue(trimDurBox.inp.value, true),
    });

        trimRangeBar.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        try { trimRangeBar.setPointerCapture(e.pointerId); } catch {}

        const rect = stripContainer.getBoundingClientRect();
        const startX = e.clientX;
        const origStart = state.trimStart;
        const origEnd = state.trimEnd;
        const span = Math.max(0.0001, origEnd - origStart);
        const canSlide = span < 0.999;
        let dragged = false;

        if (canSlide) {
            trimRangeBar.style.cursor = "grabbing";
        }

        const onMove = (ev) => {
            if (!canSlide) return;
            const dx = ev.clientX - startX;
            if (!dragged && Math.abs(dx) < 3) return;
            dragged = true;
            ev.stopPropagation();
            ev.preventDefault();

            const deltaRatio = dx / Math.max(1, rect.width);
            const newStart = clampNum(origStart + deltaRatio, 0, Math.max(0, 1 - span), origStart);
            const newEnd = clampNum(newStart + span, Math.min(1, span), 1, origEnd);
            state.trimStart = newStart;
            state.trimEnd = newEnd;

            const dur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : (state.duration || 0);
            if (dur > 0) {
                const curT = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
                const minT = newStart * dur;
                const maxT = newEnd * dur;
                if (curT < minT || curT > maxT) {
                    const clampedT = clampNum(curT, minT, maxT, minT);
                    videoEl.currentTime = clampedT;
                    const rNow = clampNum(clampedT / dur, 0, 1, newStart);
                    scubberPin.style.left = `${rNow * 100}%`;
                    positionSlider.value = String(Math.round(rNow * 1000));
                }
            }
            redrawOverlay();
            persistState(node, state);
        };

        const onUp = (ev) => {
            try { trimRangeBar.releasePointerCapture(ev.pointerId); } catch {}
            trimRangeBar.removeEventListener("pointermove", onMove);
            trimRangeBar.removeEventListener("pointerup", onUp);
            trimRangeBar.removeEventListener("pointercancel", onUp);
            trimRangeBar.style.cursor = (state.trimEnd - state.trimStart) < 0.999 ? "grab" : "pointer";

            if (!dragged) {
                const clickRatio = clampNum((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
                scubberPin.style.left = `${clickRatio * 100}%`;
                positionSlider.value = String(Math.round(clickRatio * 1000));
                if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
                    videoEl.currentTime = clickRatio * videoEl.duration;
                }
                redrawOverlay();
            }
        };

        trimRangeBar.addEventListener("pointermove", onMove);
        trimRangeBar.addEventListener("pointerup", onUp);
        trimRangeBar.addEventListener("pointercancel", onUp);
    });

    // Playhead Guide Mark & Line Drag Scrubbing
    scubberPin.addEventListener("pointerenter", () => {
        scrubberHead.style.transform = "translateX(-50%) scale(1.16)";
        scrubberHead.style.background = "#fde047";
    });
    scubberPin.addEventListener("pointerleave", () => {
        if (scrubberTip.style.display === "none") {
            scrubberHead.style.transform = "translateX(-50%)";
            scrubberHead.style.background = "#facc15";
        }
    });
    scubberPin.addEventListener("mousedown", (e) => e.stopPropagation());
    scubberPin.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        try { scubberPin.setPointerCapture(e.pointerId); } catch {}

        const wasPlaying = !videoEl.paused;
        if (wasPlaying) {
            try { videoEl.pause(); } catch {}
        }
        scrubberHead.style.transform = "translateX(-50%) scale(1.22)";
        scrubberHead.style.background = "#fef08a";
        scrubberTip.style.display = "block";

        const updateScrub = (ev) => {
            const rect = stripContainer.getBoundingClientRect();
            const ratio = clampNum((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
            const dur = (Number.isFinite(videoEl.duration) && videoEl.duration > 0)
                ? videoEl.duration
                : Math.max(0, state.duration || 0);
            const targetSec = dur > 0 ? ratio * dur : 0;

            scubberPin.style.left = `${ratio * 100}%`;
            positionSlider.value = String(Math.round(ratio * 1000));
            if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
                videoEl.currentTime = targetSec;
            }

            if (dur > 0) {
                if (state.trimInputUnit !== "time") {
                    const fps = activeFps();
                    const allF = Math.max(1, Math.round(dur * fps));
                    const curF = clampNum(Math.round(targetSec * fps), 0, allF, 0);
                    scrubberTip.textContent = `${curF}f`;
                } else {
                    scrubberTip.textContent = formatTimeDisplay(targetSec);
                }
            } else {
                scrubberTip.textContent = state.trimInputUnit !== "time" ? "0f" : "0.00s";
            }

            const pct = ratio * 100;
            if (pct < 12) {
                scrubberTip.style.right = "auto";
                scrubberTip.style.left = "0px";
                scrubberTip.style.transform = "none";
            } else if (pct > 88) {
                scrubberTip.style.left = "auto";
                scrubberTip.style.right = "0px";
                scrubberTip.style.transform = "none";
            } else {
                scrubberTip.style.right = "auto";
                scrubberTip.style.left = "50%";
                scrubberTip.style.transform = "translateX(-50%)";
            }
            redrawOverlay();
        };

        updateScrub(e);

        const onMove = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            updateScrub(ev);
        };
        const onUp = (ev) => {
            try { scubberPin.releasePointerCapture(ev.pointerId); } catch {}
            scubberPin.removeEventListener("pointermove", onMove);
            scubberPin.removeEventListener("pointerup", onUp);
            scubberPin.removeEventListener("pointercancel", onUp);
            scrubberTip.style.display = "none";
            scrubberHead.style.transform = "translateX(-50%)";
            scrubberHead.style.background = "#facc15";
            if (wasPlaying && videoEl.src) {
                videoEl.play().catch(() => {});
            }
        };

        scubberPin.addEventListener("pointermove", onMove);
        scubberPin.addEventListener("pointerup", onUp);
        scubberPin.addEventListener("pointercancel", onUp);
    });

    stripContainer.addEventListener("mousedown", (e) => e.stopPropagation());
    stripContainer.addEventListener("pointerdown", (e) => {
        if (
            e.target === scubberPin ||
            scubberPin.contains(e.target) ||
            e.target === trimInPin ||
            e.target === trimOutPin ||
            e.target === trimRangeBar
        ) {
            return;
        }
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        const rect = stripContainer.getBoundingClientRect();
        const ratio = clampNum((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
        scubberPin.style.left = `${ratio * 100}%`;
        positionSlider.value = String(Math.round(ratio * 1000));
        if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
            videoEl.currentTime = ratio * videoEl.duration;
        }
        redrawOverlay();
    });

    previewStage.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            e.stopPropagation();
        }
    });
    previewStage.addEventListener("drop", (e) => {
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        e.preventDefault();
        e.stopPropagation();
        ingestVideoFile(file);
    });

    pathBox.addEventListener("change", () => applyVideoSource(pathBox.value, true));
    browseBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hiddenPicker.click();
    });
    hiddenPicker.addEventListener("change", () => {
        const file = hiddenPicker.files?.[0];
        if (file) ingestVideoFile(file);
        hiddenPicker.value = "";
    });

    const fpsWidget = node.widgets?.find((item) => item.name === "force_fps");
    if (fpsWidget) {
        const prevFpsCb = fpsWidget.callback;
        fpsWidget.callback = function (val) {
            const ret = prevFpsCb ? prevFpsCb.call(this, val) : val;
            if (getFrameSnapSpec(state).enabled) {
                applyFrameSnapToTrim("start");
                persistState(node, state);
            }
            redrawOverlay();
            return ret;
        };
    }

    bindMultipleToDimensions();
    hideAllVideoWidgets();

    const domWidget = node.addDOMWidget("jvx_video_loader_ui", "JVX_VIDEO_LOADER_UI", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => MIN_DOM_H,
    });
    installFlexibleDomWidgetSizing(domWidget, MIN_DOM_H, 240);

    const sizing = installPersistentNodeSizing(node, {
        propKey: PROP_KEY,
        bounds: BOUNDS,
        getState: () => state,
        onPersist: (st) => persistState(node, st),
    });

    const ioCtrl = installCollapsibleIoSlots(node, {
        buttonEl: toggleSlotsBtn,
        getRoot: () => root,
        getCollapsed: () => Boolean(state.slotsCollapsed),
        setCollapsed: (v) => {
            state.slotsCollapsed = Boolean(v);
        },
        defaultW: BOUNDS.defaultW,
        slotPattern: /^(images|audio|video|duration|frame_count|fps)$/i,
        onAfterChange: () => {
            persistState(node, state);
        },
    });

    const prevOnResize = node.onResize;
    node.onResize = function (size) {
        const target = isSizePair(size) ? size : this.size;
        if (isSizePair(target) && !this.__jvxApplyingSavedSize) {
            const nw = Math.round(clampNum(target[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW));
            const nh = Math.round(clampNum(target[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH));
            if (isSizePair(this.size)) {
                this.size[0] = nw;
                this.size[1] = nh;
            }
            if (isSizePair(size)) {
                size[0] = nw;
                size[1] = nh;
            }
            state.size = [nw, nh];
            ioCtrl.refreshCanvasIfCollapsed();
            persistState(node, state);
        }
        const res = prevOnResize ? prevOnResize.call(this, this.size) : undefined;
        redrawOverlay();
        scheduleFilmstripDraw(120);
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function () {
        const res = prevOnConnectionsChange ? prevOnConnectionsChange.apply(this, arguments) : undefined;
        ioCtrl.updateButtonLabel();
        ioCtrl.refreshCanvasIfCollapsed();
        return res;
    };

    const previewObserver = new ResizeObserver(() => {
        redrawOverlay();
    });
    previewObserver.observe(previewStage);

    const stripObserver = new ResizeObserver(() => {
        scheduleFilmstripDraw(120);
    });
    stripObserver.observe(stripContainer);

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        revokeVideoBlobUrl();
        previewObserver.disconnect();
        stripObserver.disconnect();
        if (filmstripTimer) window.clearTimeout(filmstripTimer);
        if (prevOnRemoved) prevOnRemoved.apply(this, arguments);
    };

    const prevOnSerialize = node.onSerialize;
    node.onSerialize = function (o) {
        cleanseNullMetaProps(this);
        persistState(this, state);
        if (prevOnSerialize) return prevOnSerialize.apply(this, arguments);
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const ret = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        cleanseNullMetaProps(this);
        bindMultipleToDimensions();
        hideAllVideoWidgets();
        const w = node.widgets?.find((item) => item.name === "video_state");
        let parsed = null;
        if (typeof w?.value === "string" && w.value.trim()) {
            try {
                parsed = JSON.parse(w.value);
            } catch {
                parsed = null;
            }
        }
        const fallbackNodeSize = isSizePair(data?.size) ? [data.size[0], data.size[1]] : undefined;
        state = normalizeState({
            ...(fallbackNodeSize ? { size: fallbackNodeSize } : {}),
            ...(node.properties?.[PROP_KEY] || {}),
            ...(parsed && typeof parsed === "object" ? parsed : {}),
        });
        pathBox.value = state.videoPath || state.videoName || "";
        if (state.videoPath || state.videoName) {
            applyVideoSource(state.videoPath || state.videoName, false);
        }
        redrawOverlay();
        scheduleFilmstripDraw(50);
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        persistState(node, state);
        app.graph?.setDirtyCanvas(true, true);
        return ret;
    };

    const refreshFromNode = () => {
        bindMultipleToDimensions();
        hideAllVideoWidgets();
        const w = node.widgets?.find((item) => item.name === "video_state");
        let parsed = null;
        if (typeof w?.value === "string" && w.value.trim()) {
            try {
                parsed = JSON.parse(w.value);
            } catch {
                parsed = null;
            }
        }
        state = normalizeState({
            ...(node.properties?.[PROP_KEY] || {}),
            ...(parsed && typeof parsed === "object" ? parsed : {}),
        });
        if (root && !root.isConnected && domWidget) {
            domWidget.element = root;
        }
        if (domWidget && Array.isArray(node.widgets) && !node.widgets.includes(domWidget)) {
            node.widgets.push(domWidget);
        }
        pathBox.value = state.videoPath || state.videoName || "";
        if (state.videoPath || state.videoName) {
            applyVideoSource(state.videoPath || state.videoName, false);
        }
        redrawOverlay();
        scheduleFilmstripDraw(50);
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        persistState(node, state);
        app.graph?.setDirtyCanvas(true, true);
    };

    node.__jVideoLoaderUI = { refreshFromNode };

    refreshFromNode();
    requestAnimationFrame(() => {
        if (root && !root.isConnected && domWidget) {
            domWidget.element = root;
        }
        redrawOverlay();
        sizing.syncNow(true);
        ioCtrl.applyCollapse(false);
        app.graph?.setDirtyCanvas(true, true);
    });
}

app.registerExtension({
    name: EXT_NAME,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;
        const prevCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const ret = prevCreated ? prevCreated.apply(this, arguments) : undefined;
            if (!this.__jVideoLoaderAttached) {
                this.__jVideoLoaderAttached = true;
                attachVideoLoaderUI(this);
            } else {
                this.__jVideoLoaderUI?.refreshFromNode?.();
            }
            return ret;
        };
    },
});
