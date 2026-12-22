import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import {
    attachHorizontalDragNumber,
    clampNum,
    hideWidget,
    installPersistentNodeSizing,
    isLiveGraphNode,
    isSizePair,
} from "./core_ui.js";

const EXT_NAME = "jvXnodes.VideoStudio";
const TARGET_NODE = "jvX_VideoStudio";
const PROP_KEY = "jvXVideoStudioState";
const CHUNK_BYTES = 8 * 1024 * 1024;
const MIN_DOM_H = 360;
const TRACK_HEADER_W = 122;
const MIN_ZOOM_PX_PER_SEC = 0.25;
const MAX_ZOOM_PX_PER_SEC = 360;
const MAX_CANVAS_BACKING_PX = 8192;

const BOUNDS = {
    minW: 520,
    minH: 400,
    maxW: 2600,
    maxH: 2600,
    defaultW: 820,
    defaultH: 640,
};

const COMPACT_WIDGETS = [
    "width",
    "height",
    "method",
    "resample",
    "multiple",
    "fps",
    "studio_state",
];

const IMG_EXT_RE = /\.(png|jpe?g|webp|bmp|gif)$/i;
const AUD_EXT_RE = /\.(wav|mp3|flac|ogg|m4a|aac|opus)$/i;

const BLEND_MODES = [
    { value: "normal", label: "Normal", short: "", canvasOp: "source-over" },
    { value: "multiply", label: "Multiply", short: "MUL", canvasOp: "multiply" },
    { value: "screen", label: "Screen", short: "SCR", canvasOp: "screen" },
    { value: "add", label: "Add", short: "ADD", canvasOp: "lighter" },
    { value: "overlay", label: "Overlay", short: "OVR", canvasOp: "overlay" },
    { value: "soft_light", label: "Soft Light", short: "SFT", canvasOp: "soft-light" },
    { value: "hard_light", label: "Hard Light", short: "HRD", canvasOp: "hard-light" },
    { value: "darken", label: "Darken", short: "DRK", canvasOp: "darken" },
    { value: "lighten", label: "Lighten", short: "LGT", canvasOp: "lighten" },
    { value: "color_dodge", label: "Color Dodge", short: "DDG", canvasOp: "color-dodge" },
    { value: "color_burn", label: "Color Burn", short: "BRN", canvasOp: "color-burn" },
    { value: "difference", label: "Difference", short: "DIF", canvasOp: "difference" },
    { value: "exclusion", label: "Exclusion", short: "EXC", canvasOp: "exclusion" },
    { value: "subtract", label: "Subtract", short: "SUB", canvasOp: "subtract" },
];
const BLEND_MODE_MAP = new Map(BLEND_MODES.map((m) => [m.value, m]));

// OS Installed Fonts Cache & Dynamic FontFace Loader
let _systemFontsCache = null;
let _systemFontsPromise = null;
const _loadedFontFamilies = new Map(); // fontPath -> cssFamily

async function fetchSystemFonts(force = false) {
    if (!force && Array.isArray(_systemFontsCache)) return _systemFontsCache;
    if (!force && _systemFontsPromise) return _systemFontsPromise;
    _systemFontsPromise = (async () => {
        try {
            const resp = await api.fetchApi(`/jvx_font_list${force ? "?refresh=1" : ""}`);
            if (resp.ok) {
                const data = await resp.json();
                if (Array.isArray(data.fonts)) {
                    _systemFontsCache = data.fonts;
                    return _systemFontsCache;
                }
            }
        } catch {}
        _systemFontsCache = _systemFontsCache || [];
        return _systemFontsCache;
    })();
    return _systemFontsPromise;
}

function getCanvasFontFamily(fontPath, fontFamilyFallback, onReady) {
    const cleanPath = String(fontPath || "").trim();
    const fallbackQuoted = fontFamilyFallback ? `"${String(fontFamilyFallback).replace(/"/g, "")}", ` : "";
    if (!cleanPath) {
        return `${fallbackQuoted}sans-serif`;
    }
    const existing = _loadedFontFamilies.get(cleanPath);
    if (existing) {
        return existing.loaded
            ? `"${existing.cssName}", ${fallbackQuoted}sans-serif`
            : `${fallbackQuoted}sans-serif`;
    }
    const cssName = `jvxFont_${Math.abs(cleanPath.split("").reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0)).toString(36)}`;
    const entry = { cssName, loaded: false };
    _loadedFontFamilies.set(cleanPath, entry);

    if (typeof FontFace !== "undefined" && document?.fonts) {
        try {
            const url = api.apiURL(`/jvx_font_file?path=${encodeURIComponent(cleanPath)}`);
            const ff = new FontFace(cssName, `url("${url}")`);
            ff.load()
                .then((loadedFace) => {
                    document.fonts.add(loadedFace);
                    entry.loaded = true;
                    if (typeof onReady === "function") onReady();
                })
                .catch(() => {
                    // Fallback to OS local family name (e.g. .ttc collections)
                });
        } catch {}
    }
    return `${fallbackQuoted}sans-serif`;
}


function normalizeBlendMode(raw) {
    const k = String(raw || "normal").trim().toLowerCase();
    return BLEND_MODE_MAP.has(k) ? k : "normal";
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

function hasColorAdjustValues(cfg) {
    if (!cfg || typeof cfg !== "object") return false;
    return (
        Math.abs(Number(cfg.exposure) || 0) > 1e-4 ||
        Math.abs(Number(cfg.brightness) || 0) > 1e-4 ||
        Math.abs((cfg.contrast !== undefined ? Number(cfg.contrast) : 1.0) - 1.0) > 1e-4 ||
        Math.abs((cfg.gamma !== undefined ? Number(cfg.gamma) : 1.0) - 1.0) > 1e-4 ||
        Math.abs((cfg.saturation !== undefined ? Number(cfg.saturation) : 1.0) - 1.0) > 1e-4 ||
        Math.abs(Number(cfg.hue) || 0) > 1e-3 ||
        Math.abs(Number(cfg.temperature) || 0) > 1e-4 ||
        Math.abs(Number(cfg.tint) || 0) > 1e-4
    );
}

function isColorConfigActive(cfg) {
    return Boolean(cfg && cfg.enabled && hasColorAdjustValues(cfg));
}

function shouldSerializeColor(cfg) {
    return Boolean(cfg && (cfg.enabled || hasColorAdjustValues(cfg)));
}

function isVueNodesMode() {
    if (typeof window !== "undefined" && window.LiteGraph && window.LiteGraph.vueNodesMode) return true;
    if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) return true;
    return false;
}

/**
 * Compute effective CSS transform scale of an element (crucial under ComfyUI canvas zoom).
 */
function getElementScale(el) {
    if (!el) return 1;
    const rect = el.getBoundingClientRect();
    const ow = el.offsetWidth;
    if (rect.width > 0 && ow > 0) {
        const s = rect.width / ow;
        if (Number.isFinite(s) && s > 0.05) return s;
    }
    const dsScale = Number(app?.canvas?.ds?.scale);
    return Number.isFinite(dsScale) && dsScale > 0.05 ? dsScale : 1;
}

/**
 * Convert viewport clientX to logical CSS pixels relative to el's left edge.
 */
function getLocalX(el, clientX) {
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const scale = getElementScale(el);
    return (clientX - rect.left) / scale;
}

// Singleton keyboard shortcut dispatcher for live jvX-Video Studio instances
const _studioInstances = new Set();
let _studioKeyboardInstalled = false;
let _suppressedSpaceKey = false;

function isEditableElement(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.isContentEditable) return true;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
        const t = String(el.type || "text").toLowerCase();
        if (t !== "button" && t !== "submit" && t !== "reset" && t !== "checkbox" && t !== "radio") {
            return true;
        }
    }
    return false;
}

function isNodeSelectedInCanvas(node) {
    if (!node) return false;
    if (node.is_selected) return true;
    const sel = app?.canvas?.selected_nodes;
    if (!sel) return false;
    if (sel instanceof Map) return sel.has(node.id);
    if (Array.isArray(sel)) return sel.includes(node);
    return Boolean(sel[node.id] === node);
}

function pickActiveStudioInstance(forHistory = false) {
    const live = [];
    for (const inst of _studioInstances) {
        if (!isLiveGraphNode(inst.node) || !inst.root?.isConnected) {
            _studioInstances.delete(inst);
            continue;
        }
        if (forHistory ? (inst.canUndo?.() || inst.canRedo?.() || inst.hasClips()) : inst.hasClips()) {
            live.push(inst);
        }
    }
    if (!live.length) return null;

    const activeEl = document.activeElement;
    // Priority 1: DOM focus is inside this Video Studio UI
    const focused = live.find((inst) => activeEl && inst.root.contains(activeEl));
    if (focused) return focused;

    // Priority 2: Pointer is currently hovering over this Video Studio UI
    const hovered = live.find((inst) => inst.isHovered());
    if (hovered) return hovered;

    // Priority 3: Unambiguously selected single Video Studio node on canvas
    const selected = live.filter((inst) => isNodeSelectedInCanvas(inst.node));
    if (selected.length === 1) return selected[0];

    return null;
}

function ensureStudioKeyboardShortcuts() {
    if (_studioKeyboardInstalled || typeof window === "undefined") return;
    _studioKeyboardInstalled = true;

    window.addEventListener(
        "keydown",
        (e) => {
            if (e.altKey || e.isComposing) return;

            // Undo / Redo shortcuts (Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z)
            if (e.ctrlKey || e.metaKey) {
                const k = String(e.key || "").toLowerCase();
                const isUndo = k === "z" && !e.shiftKey;
                const isRedo = k === "y" || (k === "z" && e.shiftKey);
                if (!isUndo && !isRedo) return;
                if (isEditableElement(document.activeElement)) return;

                const inst = pickActiveStudioInstance(true);
                if (!inst) return;
                if (isUndo && !inst.canUndo?.()) return;
                if (isRedo && !inst.canRedo?.()) return;

                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                if (isUndo) inst.undo?.();
                else inst.redo?.();
                return;
            }

            const isSpace = e.code === "Space" || e.key === " ";
            const isLeft = e.key === "ArrowLeft";
            const isRight = e.key === "ArrowRight";
            if (!isSpace && !isLeft && !isRight) return;

            if (isEditableElement(document.activeElement)) return;

            const inst = pickActiveStudioInstance(false);
            if (!inst) return;

            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();

            if (isSpace) {
                _suppressedSpaceKey = true;
                if (!e.repeat) {
                    inst.togglePlay();
                }
            } else {
                const step = (e.shiftKey ? 5 : 1) * (isRight ? 1 : -1);
                inst.stepFrame(step);
            }
        },
        true
    );

    window.addEventListener(
        "keyup",
        (e) => {
            if (_suppressedSpaceKey && (e.code === "Space" || e.key === " ")) {
                _suppressedSpaceKey = false;
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
            }
        },
        true
    );
}

function ensureStudioLayoutStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById("jvx-video-studio-layout-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-video-studio-layout-styles";
    style.textContent = `
        /* ComfyUI Frontend 1.61+ (Nodes 2.0): zero-gap full-flex DOM layout for jvX-Video Studio */
        .lg-node-widgets:has(.jvx-video-studio-root) {
            flex: 1 1 0% !important;
            min-height: 0px !important;
            gap: 0px !important;
            row-gap: 0px !important;
            padding: 0px !important;
            display: flex !important;
            flex-direction: column !important;
        }
        .lg-node-widget:has(.jvx-video-studio-root) {
            flex: 1 1 0% !important;
            height: auto !important;
            min-height: 0px !important;
            align-self: stretch !important;
            justify-content: flex-start !important;
            margin-top: 0px !important;
            padding-top: 0px !important;
            overflow: hidden !important;
        }
        .lg-node-widgets:has(.jvx-video-studio-root) > *:not(:has(.jvx-video-studio-root)) {
            display: none !important;
        }
    `;
    document.head.appendChild(style);
}

function hideCompactWidget(node, name) {
    const w = hideWidget(node, name);
    if (!w) return null;
    w.hidden = true;
    if (!w.options) w.options = {};
    w.options.hidden = true;
    w.computeSize = () => [0, -4];
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    return w;
}

function cleanseNullMetaProps(node) {
    if (!node || !node.properties || typeof node.properties !== "object") return;
    for (const k of ["aux_id", "cnr_id", "ver"]) {
        if (node.properties[k] === null) {
            delete node.properties[k];
        }
    }
}

function formatClock(sec) {
    const val = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(val / 60);
    const rem = val - mins * 60;
    return mins > 0 ? `${mins}:${rem.toFixed(2).padStart(5, "0")}s` : `${val.toFixed(2)}s`;
}

function resolveMediaUrl(source, mediaType = "video") {
    if (!source) return "";
    const raw = String(source).trim();
    if (!raw) return "";
    if (raw.startsWith("blob:")) return raw;
    if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("/")) {
        const route = mediaType === "image" ? "/jvx_image_view" : "/jvx_video_view";
        return api.apiURL(`${route}?path=${encodeURIComponent(raw)}`);
    }
    const normalized = raw.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    const file = encodeURIComponent(segments.pop() || "");
    const sub = encodeURIComponent(segments.join("/"));
    return api.apiURL(`/view?filename=${file}&type=input${sub ? `&subfolder=${sub}` : ""}`);
}

function resolveAudioUrl(source) {
    if (!source) return "";
    const raw = String(source).trim();
    if (!raw || raw === "none") return "";
    if (raw.startsWith("blob:")) return raw;
    if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("/")) {
        return api.apiURL(`/jvx_audio_view?path=${encodeURIComponent(raw)}`);
    }
    const normalized = raw.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    const file = encodeURIComponent(segments.pop() || "");
    const sub = encodeURIComponent(segments.join("/"));
    return api.apiURL(`/view?filename=${file}&type=input${sub ? `&subfolder=${sub}` : ""}`);
}

function makeUid(prefix = "id") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeTrack(raw, idx = 0) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
        id: typeof src.id === "string" && src.id ? src.id : makeUid(`v${idx + 1}`),
        name: typeof src.name === "string" && src.name ? src.name : `V${idx + 1}`,
        visible: src.visible !== undefined ? Boolean(src.visible) : true,
        muted: Boolean(src.muted),
    };
}

function normalizeClip(raw, idx = 0, maxTrackIdx = 1, defaultFilmstrip = true) {
    const src = raw && typeof raw === "object" ? raw : {};
    const vPath = typeof src.videoPath === "string" ? src.videoPath : "";
    const vName = typeof src.videoName === "string" ? src.videoName : "";
    let mediaType = src.mediaType === "image" || src.mediaType === "video" || src.mediaType === "text" ? src.mediaType : "";
    if (!mediaType) {
        mediaType = IMG_EXT_RE.test(vPath || vName) ? "image" : "video";
    }
    const trimStart = clampNum(src.trimStart, 0.0, 0.99, 0.0);
    const trimEnd = clampNum(src.trimEnd, trimStart + 0.01, 1.0, 1.0);
    const rawAlign = String(src.textAlign || "center").toLowerCase();
    const textAlign = rawAlign === "left" || rawAlign === "right" ? rawAlign : "center";
    return {
        uid: typeof src.uid === "string" && src.uid ? src.uid : makeUid(`clip${idx}`),
        mediaType,
        trackIndex: Math.max(0, Math.min(maxTrackIdx, Math.round(Number(src.trackIndex) || 0))),
        startSec: Math.max(0, Number(src.startSec) || 0),
        videoPath: vPath,
        videoName: vName || (mediaType === "text" ? "Text" : ""),
        duration: Math.max(0, Number(src.duration) || 0),
        displayDuration: clampNum(src.displayDuration, 0.05, 600.0, 3.0),
        fps: Math.max(1, Number(src.fps) || 24),
        width: Math.max(0, Math.round(Number(src.width) || 0)),
        height: Math.max(0, Math.round(Number(src.height) || 0)),
        trimStart,
        trimEnd,
        opacity: clampNum(src.opacity, 0.0, 1.0, 1.0),
        scale: clampNum(src.scale, 0.05, 4.0, 1.0),
        posX: clampNum(src.posX, -2.0, 2.0, 0.0),
        posY: clampNum(src.posY, -2.0, 2.0, 0.0),
        blendMode: normalizeBlendMode(src.blendMode),
        color: normalizeColorConfig(src.color),
        audioMuted: Boolean(src.audioMuted),
        audioGain: clampNum(src.audioGain, 0.0, 3.0, 1.0),
        filmstrip: src.filmstrip !== undefined ? Boolean(src.filmstrip) : Boolean(defaultFilmstrip),
        bypass: Boolean(src.bypass),
        // Text clip properties
        text: typeof src.text === "string" ? src.text : (mediaType === "text" ? "Text" : ""),
        fontPath: typeof src.fontPath === "string" ? src.fontPath : "",
        fontName: typeof src.fontName === "string" ? src.fontName : "",
        fontFamily: typeof src.fontFamily === "string" ? src.fontFamily : "",
        fontSize: clampNum(src.fontSize, 8, 600, 64),
        textColor: typeof src.textColor === "string" && src.textColor ? src.textColor : "#ffffff",
        strokeColor: typeof src.strokeColor === "string" && src.strokeColor ? src.strokeColor : "#000000",
        strokeWidth: clampNum(src.strokeWidth, 0, 40, 3),
        textAlign,
        bgColor: typeof src.bgColor === "string" && src.bgColor ? src.bgColor : "#000000",
        bgOpacity: clampNum(src.bgOpacity, 0, 1, 0),
    };
}

function normalizeAudioLayer(raw, idx = 0) {
    const src = raw && typeof raw === "object" ? raw : {};
    const trimStart = clampNum(src.trimStart, 0.0, 0.99, 0.0);
    const trimEnd = clampNum(src.trimEnd, trimStart + 0.01, 1.0, 1.0);
    return {
        uid: typeof src.uid === "string" && src.uid ? src.uid : makeUid(`aud${idx}`),
        audioPath: typeof src.audioPath === "string" ? src.audioPath : "",
        audioName: typeof src.audioName === "string" ? src.audioName : "",
        duration: Math.max(0, Number(src.duration) || 0),
        offsetSec: Math.max(0, Number(src.offsetSec) || 0),
        trimStart,
        trimEnd,
        gain: clampNum(src.gain, 0.0, 3.0, 1.0),
        loop: Boolean(src.loop),
        enabled: src.enabled !== undefined ? Boolean(src.enabled) : true,
    };
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        zoomPxPerSec: 0,
        selectedClipUid: "",
        volume: 1.0,
        muted: false,
        origAudioEnabled: true,
        origAudioGain: 1.0,
        exportPrefix: "video/jvx_studio",
        exportCodec: "h264",
        videoTracks: [
            { id: "v1", name: "V1", visible: true, muted: false },
            { id: "v2", name: "V2", visible: true, muted: false },
        ],
        clips: [],
        audioLayers: [],
    };
}

function normalizeState(raw) {
    const def = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(src.uiSize)
        ? src.uiSize
        : (isSizePair(src.size) ? src.size : def.size);

    const rawTracks = Array.isArray(src.videoTracks) && src.videoTracks.length > 0
        ? src.videoTracks.map((t, i) => normalizeTrack(t, i))
        : def.videoTracks.map((t, i) => normalizeTrack(t, i));

    const maxTrackIdx = Math.max(0, rawTracks.length - 1);
    const legacyFilmstrip = src.filmstripEnabled !== undefined ? Boolean(src.filmstripEnabled) : true;
    const clips = Array.isArray(src.clips) ? src.clips.map((c, i) => normalizeClip(c, i, maxTrackIdx, legacyFilmstrip)) : [];
    const audioLayers = Array.isArray(src.audioLayers) ? src.audioLayers.map((a, i) => normalizeAudioLayer(a, i)) : [];

    let selectedClipUid = typeof src.selectedClipUid === "string" ? src.selectedClipUid : "";
    if (selectedClipUid && !clips.some((c) => c.uid === selectedClipUid)) {
        selectedClipUid = clips[0]?.uid || "";
    } else if (!selectedClipUid && clips.length > 0) {
        selectedClipUid = clips[0].uid;
    }

    return {
        size: [
            Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
            Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
        ],
        zoomPxPerSec: Math.max(0, Number(src.zoomPxPerSec) || 0),
        selectedClipUid,
        volume: clampNum(src.volume, 0.0, 1.0, 1.0),
        muted: Boolean(src.muted),
        origAudioEnabled: src.origAudioEnabled !== undefined ? Boolean(src.origAudioEnabled) : true,
        origAudioGain: clampNum(src.origAudioGain, 0.0, 3.0, 1.0),
        exportPrefix: typeof src.exportPrefix === "string" && src.exportPrefix.trim() ? src.exportPrefix.trim() : "video/jvx_studio",
        exportCodec: src.exportCodec === "hevc" ? "hevc" : "h264",
        videoTracks: rawTracks,
        clips,
        audioLayers,
    };
}

function serializeForBackend(state) {
    return {
        uiSize: [...state.size],
        zoomPxPerSec: state.zoomPxPerSec,
        selectedClipUid: state.selectedClipUid,
        volume: state.volume,
        muted: Boolean(state.muted),
        origAudioEnabled: Boolean(state.origAudioEnabled),
        origAudioGain: state.origAudioGain,
        exportPrefix: typeof state.exportPrefix === "string" && state.exportPrefix.trim() ? state.exportPrefix.trim() : "video/jvx_studio",
        exportCodec: state.exportCodec === "hevc" ? "hevc" : "h264",
        videoTracks: state.videoTracks.map((t, i) => ({
            id: t.id,
            name: t.name || `V${i + 1}`,
            visible: Boolean(t.visible),
            muted: Boolean(t.muted),
        })),
        clips: state.clips.map((c) => ({
            uid: c.uid,
            mediaType: c.mediaType,
            trackIndex: c.trackIndex,
            startSec: Math.round(Math.max(0, c.startSec) * 1000000) / 1000000,
            videoPath: c.videoPath,
            videoName: c.videoName,
            duration: c.duration,
            displayDuration: Math.round(Math.max(0.05, c.displayDuration) * 1000000) / 1000000,
            fps: c.fps,
            width: c.width,
            height: c.height,
            trimStart: c.trimStart,
            trimEnd: c.trimEnd,
            opacity: c.opacity,
            scale: c.scale,
            posX: c.posX,
            posY: c.posY,
            blendMode: normalizeBlendMode(c.blendMode),
            ...(c.mediaType !== "text" && shouldSerializeColor(c.color) ? { color: normalizeColorConfig(c.color) } : {}),
            audioMuted: Boolean(c.audioMuted),
            audioGain: c.audioGain,
            filmstrip: c.filmstrip !== false,
            bypass: Boolean(c.bypass),
            ...(c.mediaType === "text" ? {
                text: String(c.text || ""),
                fontPath: String(c.fontPath || ""),
                fontName: String(c.fontName || ""),
                fontFamily: String(c.fontFamily || ""),
                fontSize: clampNum(c.fontSize, 8, 600, 64),
                textColor: String(c.textColor || "#ffffff"),
                strokeColor: String(c.strokeColor || "#000000"),
                strokeWidth: clampNum(c.strokeWidth, 0, 40, 3),
                textAlign: String(c.textAlign || "center"),
                bgColor: String(c.bgColor || "#000000"),
                bgOpacity: clampNum(c.bgOpacity, 0, 1, 0),
            } : {}),
        })),
        audioLayers: state.audioLayers.map((a) => ({
            uid: a.uid,
            audioPath: a.audioPath,
            audioName: a.audioName,
            duration: a.duration,
            offsetSec: Math.round(Math.max(0, a.offsetSec) * 1000) / 1000,
            trimStart: a.trimStart,
            trimEnd: a.trimEnd,
            gain: a.gain,
            loop: Boolean(a.loop),
            enabled: Boolean(a.enabled),
        })),
    };
}

function persistState(node, state) {
    const serialized = serializeForBackend(state);
    node.properties = node.properties || {};
    cleanseNullMetaProps(node);
    node.properties[PROP_KEY] = {
        ...serialized,
        size: [...state.size],
    };
    const w = node.widgets?.find((item) => item && item.name === "studio_state");
    if (w) {
        w.value = JSON.stringify(serialized);
    }
}

async function sendChunkedFile(file, endpoint, fallbackName, onProgress) {
    const cleanName = `${(file.name || fallbackName).replace(/[^a-zA-Z0-9._-]/g, "_")}`;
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

        const res = await api.fetchApi(endpoint, { method: "POST", body });
        if (!res.ok) {
            throw new Error(`Upload failed (${res.status})`);
        }
        if (idx === totalParts - 1) {
            const payload = await res.json();
            return payload.path || payload.name || cleanName;
        }
    }
    return cleanName;
}

async function uploadImageFile(file) {
    const body = new FormData();
    body.append("image", file, file.name);
    body.append("type", "input");
    body.append("overwrite", "true");
    const res = await api.fetchApi("/upload/image", { method: "POST", body });
    if (!res.ok) throw new Error(`Image upload failed (${res.status})`);
    const data = await res.json();
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

function installFlexibleDomWidgetSizing(domWidget, minHeight, minWidth = 340) {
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
            if (isVueNodesMode()) {
                return origDraw.apply(this, arguments);
            }
            const nodeH = isSizePair(targetNode?.size) ? Number(targetNode.size[1]) || 0 : 0;
            if (nodeH > 0 && Number.isFinite(y)) {
                const availH = Math.max(minHeight, Math.round(nodeH - Math.max(0, y) - 10));
                this.computedHeight = availH;
                return origDraw.call(this, ctx, targetNode, widgetWidth, y, availH);
            }
            return origDraw.apply(this, arguments);
        };
    }
}

// Shared Audio Peak Cache (backend /jvx_media_peaks + WebAudio fallback)
const audioPeaksCache = new Map();
let sharedAudioCtx = null;
function getAudioContext() {
    if (!sharedAudioCtx && typeof window !== "undefined") {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) sharedAudioCtx = new Ctx();
    }
    return sharedAudioCtx;
}

async function decodePeaksViaWebAudio(url) {
    if (!url) return null;
    try {
        const resp = await fetch(url);
        if (!resp.ok) return null;
        const buf = await resp.arrayBuffer();
        const ctx = getAudioContext();
        if (!ctx) return null;
        const decoded = await ctx.decodeAudioData(buf);
        const ch0 = decoded.getChannelData(0);
        const bins = 240;
        const blockSize = Math.max(1, Math.floor(ch0.length / bins));
        const peaks = new Float32Array(bins);
        for (let i = 0; i < bins; i++) {
            const start = i * blockSize;
            const end = Math.min(ch0.length, start + blockSize);
            let maxVal = 0;
            for (let j = start; j < end; j++) {
                const v = Math.abs(ch0[j]);
                if (v > maxVal) maxVal = v;
            }
            peaks[i] = maxVal;
        }
        return { hasAudio: true, peaks, duration: decoded.duration };
    } catch {
        return null;
    }
}

async function getMediaAudioPeaks(rawPath, previewUrl) {
    const pathKey = String(rawPath || "").trim();
    const urlKey = String(previewUrl || "").trim();
    const cacheKey = pathKey && !urlKey.startsWith("blob:") ? `path:${pathKey}` : `url:${urlKey || pathKey}`;
    if (!cacheKey || cacheKey === "url:") return null;
    if (audioPeaksCache.has(cacheKey)) return audioPeaksCache.get(cacheKey);

    const promise = (async () => {
        // 1. Prefer lightweight backend /jvx_media_peaks for server-side video/audio files
        if (pathKey && !pathKey.startsWith("blob:")) {
            try {
                const resp = await api.fetchApi(`/jvx_media_peaks?path=${encodeURIComponent(pathKey)}&bins=240`);
                if (resp.ok) {
                    const data = await resp.json();
                    if (data && data.has_audio && Array.isArray(data.peaks) && data.peaks.length > 0) {
                        return {
                            hasAudio: true,
                            peaks: Float32Array.from(data.peaks),
                            duration: Number(data.duration) || 0,
                        };
                    }
                    if (data && data.has_audio === false && !urlKey.startsWith("blob:")) {
                        return { hasAudio: false, peaks: new Float32Array(0), duration: Number(data.duration) || 0 };
                    }
                }
            } catch {}
        }
        // 2. Fallback to browser WebAudio decode (ideal for newly dropped local Blob files)
        if (urlKey) {
            const localRes = await decodePeaksViaWebAudio(urlKey);
            if (localRes) return localRes;
        }
        return { hasAudio: false, peaks: new Float32Array(0), duration: 0 };
    })();

    audioPeaksCache.set(cacheKey, promise);
    return promise;
}

function drawWaveformCanvas(canvasEl, peaks, opts) {
    if (!canvasEl || !peaks || !peaks.length) return;
    const {
        widthPx,
        heightPx,
        trimStart = 0,
        trimEnd = 1,
        gain = 1,
        loop = false,
        oneSegPx = 0,
        color = "rgba(52, 211, 153, 0.82)",
        centerLineColor = "rgba(148, 163, 184, 0.22)",
    } = opts || {};

    const cw = Math.max(12, Math.floor(widthPx));
    const ch = Math.max(14, Math.floor(heightPx));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const backingW = Math.min(MAX_CANVAS_BACKING_PX, Math.max(12, Math.floor(cw * dpr)));
    const backingH = Math.min(MAX_CANVAS_BACKING_PX, Math.max(14, Math.floor(ch * dpr)));
    canvasEl.width = backingW;
    canvasEl.height = backingH;
    const ctx = canvasEl.getContext("2d");
    if (!ctx) return;

    ctx.save();
    ctx.scale(backingW / cw, backingH / ch);
    ctx.clearRect(0, 0, cw, ch);

    const midY = ch * 0.5;
    ctx.fillStyle = centerLineColor;
    ctx.fillRect(0, Math.round(midY), cw, 1);

    ctx.fillStyle = color;
    const pLen = peaks.length;
    const startBin = clampNum(Math.floor(trimStart * pLen), 0, pLen - 1, 0);
    const endBin = clampNum(Math.ceil(trimEnd * pLen), startBin + 1, pLen, pLen);
    const spanBins = Math.max(1, endBin - startBin);
    const stepPx = Math.max(2, cw / 4096);
    const bars = Math.max(4, Math.floor(cw / stepPx));
    const barW = Math.max(1.35, stepPx * 0.68);
    const segPx = Math.max(10, oneSegPx || cw);

    for (let i = 0; i < bars; i++) {
        const xPx = i * stepPx;
        const frac = loop ? ((xPx % segPx) / segPx) : (xPx / Math.max(1, cw));
        const bIdx = Math.min(pLen - 1, startBin + Math.floor(frac * spanBins));
        const amp = clampNum(peaks[bIdx] * gain, 0, 1.35, 0);
        const bh = Math.max(2, Math.min(ch - 6, amp * (ch - 6)));
        ctx.fillRect(xPx, midY - bh * 0.5, barW, bh);
    }
    ctx.restore();
}

function getClipEffectiveDuration(clip) {
    if (!clip) return 0;
    if (clip.mediaType === "image" || clip.mediaType === "text") {
        return Math.max(0.05, Number(clip.displayDuration) || 3.0);
    }
    const base = clip.duration > 0 ? clip.duration : 2.0;
    return Math.max(0.04, base * Math.max(0.01, clip.trimEnd - clip.trimStart));
}

function roundTimeMs(sec) {
    const v = Number(sec);
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.round(v * 1000000) / 1000000;
}

/**
 * Find the closest preceding clip end and following clip start on the same track.
 */
function getClipTrackBounds(clips, clip) {
    let prevEnd = 0;
    let nextStart = Infinity;
    if (!clip || !Array.isArray(clips)) return { prevEnd, nextStart };
    const cStart = Math.max(0, Number(clip.startSec) || 0);
    const cEnd = cStart + getClipEffectiveDuration(clip);
    for (const other of clips) {
        if (!other || other.uid === clip.uid || other.trackIndex !== clip.trackIndex) continue;
        const oStart = Math.max(0, Number(other.startSec) || 0);
        const oEnd = oStart + getClipEffectiveDuration(other);
        if (oEnd <= cStart + 1e-3) {
            if (oEnd > prevEnd) prevEnd = oEnd;
        } else if (oStart >= cEnd - 1e-3) {
            if (oStart < nextStart) nextStart = oStart;
        }
    }
    return {
        prevEnd: roundTimeMs(prevEnd),
        nextStart: Number.isFinite(nextStart) ? roundTimeMs(nextStart) : Infinity,
    };
}

/**
 * Resolve a non-overlapping startSec for a clip of length `dur` on `trackIdx`,
 * with magnetic edge snapping and hard collision against neighboring clips.
 */
function resolveClipPositionOnTrack(clips, trackIdx, desiredStart, dur, excludeUid, opts = {}) {
    const safeDur = Math.max(0.04, Number(dur) || 0.04);
    const desired = Math.max(0, Number(desiredStart) || 0);
    const snapThresholdSec = Math.max(0, Number(opts.snapThresholdSec) || 0);
    const extraSnapPoints = Array.isArray(opts.extraSnapPoints) ? opts.extraSnapPoints : [];
    const preferredStart = Number.isFinite(opts.preferredStart) ? opts.preferredStart : null;
    const quantizeStep = Math.max(0, Number(opts.quantizeStep) || 0);

    const rawOthers = [];
    for (const other of clips || []) {
        if (!other || other.uid === excludeUid || other.trackIndex !== trackIdx) continue;
        const s = Math.max(0, Number(other.startSec) || 0);
        const e = s + getClipEffectiveDuration(other);
        if (e > s) rawOthers.push({ s, e });
    }
    rawOthers.sort((a, b) => a.s - b.s || a.e - b.e);

    const occupied = [];
    for (const iv of rawOthers) {
        if (!occupied.length || iv.s > occupied[occupied.length - 1].e) {
            occupied.push({ s: iv.s, e: iv.e });
        } else {
            occupied[occupied.length - 1].e = Math.max(occupied[occupied.length - 1].e, iv.e);
        }
    }

    const validRanges = [];
    let cursor = 0;
    for (const occ of occupied) {
        if (occ.s - cursor + 1e-4 >= safeDur) {
            validRanges.push({
                min: cursor,
                max: Math.max(cursor, occ.s - safeDur),
                leftEdge: cursor > 0 ? cursor : null,
                rightEdge: occ.s,
            });
        }
        cursor = Math.max(cursor, occ.e);
    }
    validRanges.push({
        min: cursor,
        max: Infinity,
        leftEdge: cursor > 0 ? cursor : null,
        rightEdge: null,
    });

    let bestRange = validRanges[0];
    let bestClamped = Math.max(0, bestRange.min);
    let bestDist = Infinity;

    for (const r of validRanges) {
        const clamped = Number.isFinite(r.max)
            ? clampNum(desired, r.min, r.max, r.min)
            : Math.max(r.min, desired);
        const dist = Math.abs(desired - clamped);
        if (dist < bestDist - 1e-5) {
            bestDist = dist;
            bestRange = r;
            bestClamped = clamped;
        } else if (Math.abs(dist - bestDist) <= 1e-5 && preferredStart !== null) {
            if (Math.abs(clamped - preferredStart) < Math.abs(bestClamped - preferredStart)) {
                bestRange = r;
                bestClamped = clamped;
            }
        }
    }

    let finalStart = bestClamped;
    let snapped = false;
    let snapEdgeSec = null;

    // Hard collision against neighbor clip edge
    if (desired < bestRange.min - 1e-5 && bestRange.leftEdge !== null) {
        finalStart = bestRange.min;
        snapped = true;
        snapEdgeSec = bestRange.leftEdge;
    } else if (Number.isFinite(bestRange.max) && desired > bestRange.max + 1e-5 && bestRange.rightEdge !== null) {
        finalStart = bestRange.max;
        snapped = true;
        snapEdgeSec = bestRange.rightEdge;
    } else if (snapThresholdSec > 0) {
        // Magnetic attraction to same-track neighbor edges (or 0.0s timeline start)
        const dLeft = Math.abs(desired - bestRange.min);
        const dRight = bestRange.rightEdge !== null ? Math.abs(desired - bestRange.max) : Infinity;
        if (dLeft <= snapThresholdSec && dLeft <= dRight) {
            finalStart = bestRange.min;
            snapped = true;
            snapEdgeSec = bestRange.leftEdge !== null ? bestRange.leftEdge : 0;
        } else if (bestRange.rightEdge !== null && dRight <= snapThresholdSec) {
            finalStart = bestRange.max;
            snapped = true;
            snapEdgeSec = bestRange.rightEdge;
        }
    }

    // Optional extra snap targets (e.g. Shift-snap to playhead or clips on other tracks)
    if (!snapped && snapThresholdSec > 0 && extraSnapPoints.length > 0) {
        let bestExtraDist = snapThresholdSec;
        let bestExtraStart = null;
        let bestExtraEdge = null;
        for (const pt of extraSnapPoints) {
            const p = Number(pt);
            if (!Number.isFinite(p) || p < 0) continue;
            // Snap clip's left edge to pt
            const dL = Math.abs(desired - p);
            if (dL <= bestExtraDist && p >= bestRange.min - 1e-5 && (!Number.isFinite(bestRange.max) || p <= bestRange.max + 1e-5)) {
                bestExtraDist = dL;
                bestExtraStart = p;
                bestExtraEdge = p;
            }
            // Snap clip's right edge to pt
            const startForR = p - safeDur;
            const dR = Math.abs(desired - startForR);
            if (dR <= bestExtraDist && startForR >= bestRange.min - 1e-5 && (!Number.isFinite(bestRange.max) || startForR <= bestRange.max + 1e-5)) {
                bestExtraDist = dR;
                bestExtraStart = startForR;
                bestExtraEdge = p;
            }
        }
        if (bestExtraStart !== null) {
            finalStart = bestExtraStart;
            snapped = true;
            snapEdgeSec = bestExtraEdge;
        }
    }

    if (!snapped && quantizeStep > 0) {
        finalStart = Math.round(finalStart / quantizeStep) * quantizeStep;
    }

    // Re-clamp strictly inside validRange and round to microsecond precision without introducing sub-frame gaps
    const minBound = bestRange.min;
    const maxBound = bestRange.max;
    finalStart = Number.isFinite(maxBound)
        ? clampNum(finalStart, minBound, maxBound, minBound)
        : Math.max(minBound, finalStart);

    let rounded = roundTimeMs(finalStart);
    if (rounded < minBound) {
        rounded = roundTimeMs(minBound);
    }
    if (Number.isFinite(maxBound) && rounded > maxBound) {
        rounded = roundTimeMs(maxBound);
    }
    rounded = Math.max(0, rounded);

    return {
        startSec: rounded,
        snapped,
        snapEdgeSec: snapEdgeSec !== null ? roundTimeMs(snapEdgeSec) : null,
    };
}

/**
 * Push overlapping clips on `trackIdx` flush to the right so zero overlap remains.
 */
function resolveTrackOverlaps(clips, trackIdx) {
    if (!Array.isArray(clips)) return false;
    const onTrack = clips
        .map((c, idx) => ({ c, idx }))
        .filter((item) => item.c && item.c.trackIndex === trackIdx)
        .sort((a, b) => (a.c.startSec - b.c.startSec) || (a.idx - b.idx));

    let changed = false;
    let cursor = 0;
    for (const { c } of onTrack) {
        const s = Math.max(0, Number(c.startSec) || 0);
        if (s < cursor - 1e-4) {
            c.startSec = roundTimeMs(cursor);
            changed = true;
        }
        cursor = (Number(c.startSec) || 0) + getClipEffectiveDuration(c);
    }
    return changed;
}

function attachVideoStudioUI(node) {
    ensureStudioLayoutStyles();
    cleanseNullMetaProps(node);

    if (node && node.__jVideoStudioUI) {
        try {
            node.__jVideoStudioUI.refreshFromNode?.();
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
    const clipBlobUrls = new Map(); // uid -> blobUrl
    const audioBlobUrls = new Map(); // uid -> blobUrl
    const mediaElements = new Map(); // uid -> HTMLVideoElement | HTMLImageElement
    const filmstripJobIds = new Map(); // uid -> jobId
    const filmstripCanvasCache = new Map(); // url|ts|te|count -> HTMLCanvasElement
    let inputAudioFiles = [];

    // Unified playback clock state
    let globalTimeSec = 0;
    let isPlayingTimeline = false;
    let playSessionId = 0;
    let lastRafTs = 0;
    let rafId = null;
    let activeMixAudios = [];
    let activeMixTimers = [];
    let lastMeasuredVpW = 0;
    let vpResizeObserver = null;

    const getW = (name) => node.widgets?.find((item) => item && item.name === name) || null;
    const hideAllWidgets = () => {
        for (const wName of COMPACT_WIDGETS) {
            hideCompactWidget(node, wName);
        }
    };

    function getClipPreviewUrl(clip) {
        if (!clip || clip.mediaType === "text") return "";
        if (clipBlobUrls.has(clip.uid)) return clipBlobUrls.get(clip.uid);
        return resolveMediaUrl(clip.videoPath || clip.videoName, clip.mediaType);
    }

    function getLayerAudioUrl(layer) {
        if (!layer) return "";
        if (audioBlobUrls.has(layer.uid)) return audioBlobUrls.get(layer.uid);
        return resolveAudioUrl(layer.audioPath || layer.audioName);
    }

    function getSelectedClip() {
        if (!state.clips.length) return null;
        return state.clips.find((c) => c.uid === state.selectedClipUid) || state.clips[0] || null;
    }

    function ensureMediaElement(clip) {
        if (!clip || clip.mediaType === "text") return null;
        const url = getClipPreviewUrl(clip);
        if (!url) return null;
        const existing = mediaElements.get(clip.uid);
        if (existing && existing.dataset.srcUrl === url) {
            return existing;
        }
        if (existing) {
            try {
                if (existing.tagName === "VIDEO") {
                    existing.pause();
                    existing.removeAttribute("src");
                    existing.load();
                }
            } catch {}
            mediaElements.delete(clip.uid);
        }

        if (clip.mediaType === "image" || clip.mediaType === "text") {
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.dataset.srcUrl = url;
            img.onload = () => {
                let changed = false;
                if (img.naturalWidth > 0 && clip.width !== img.naturalWidth) {
                    clip.width = img.naturalWidth;
                    changed = true;
                }
                if (img.naturalHeight > 0 && clip.height !== img.naturalHeight) {
                    clip.height = img.naturalHeight;
                    changed = true;
                }
                if (changed) persistSilent();
                drawCompositeMonitor();
            };
            img.src = url;
            mediaElements.set(clip.uid, img);
            return img;
        } else {
            const v = document.createElement("video");
            v.playsInline = true;
            v.preload = "auto";
            v.crossOrigin = "anonymous";
            v.muted = true;
            v.dataset.srcUrl = url;
            v.addEventListener("loadedmetadata", () => {
                let changed = false;
                if (Number.isFinite(v.duration) && v.duration > 0 && (!clip.duration || Math.abs(clip.duration - v.duration) > 0.05)) {
                    clip.duration = v.duration;
                    changed = true;
                }
                if (v.videoWidth > 0 && clip.width !== v.videoWidth) {
                    clip.width = v.videoWidth;
                    changed = true;
                }
                if (v.videoHeight > 0 && clip.height !== v.videoHeight) {
                    clip.height = v.videoHeight;
                    changed = true;
                }
                if (changed) {
                    resolveTrackOverlaps(state.clips, clip.trackIndex);
                    persistSilent();
                    renderTimeline();
                }
                if (!isPlayingTimeline) {
                    syncVideosToTime(globalTimeSec, false);
                }
            });
            v.addEventListener("seeked", () => {
                if (!isPlayingTimeline) drawCompositeMonitor();
            });
            v.addEventListener("loadeddata", () => {
                if (!isPlayingTimeline) drawCompositeMonitor();
            });
            v.src = url;
            v.load();
            mediaElements.set(clip.uid, v);
            return v;
        }
    }

    function releaseClipMedia(uid, keepBlob = false) {
        const el = mediaElements.get(uid);
        if (el) {
            try {
                if (el.tagName === "VIDEO") {
                    el.pause();
                    el.removeAttribute("src");
                    el.load();
                }
            } catch {}
            mediaElements.delete(uid);
        }
        removeClipSvgFilter(uid);
        if (!keepBlob) {
            const blob = clipBlobUrls.get(uid);
            if (blob) {
                try { URL.revokeObjectURL(blob); } catch {}
                clipBlobUrls.delete(uid);
            }
        }
    }

    async function refreshInputAudioList() {
        try {
            const resp = await api.fetchApi("/jvx_audio_list");
            if (resp.ok) {
                const data = await resp.json();
                if (Array.isArray(data.files)) {
                    inputAudioFiles = data.files;
                }
            }
        } catch {}
    }

    // =========================================================================
    // Root DOM Container
    // =========================================================================
    const root = document.createElement("div");
    root.className = "jvx-video-studio-root";
    root.dataset.jvxDomRoot = "1";
    root.tabIndex = 0;
    let isPointerInsideRoot = false;
    root.addEventListener("pointerenter", () => { isPointerInsideRoot = true; });
    root.addEventListener("pointerleave", () => { isPointerInsideRoot = false; });
    root.addEventListener(
        "pointerdown",
        (e) => {
            const tag = (e.target?.tagName || "").toUpperCase();
            if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && tag !== "OPTION") {
                try { root.focus({ preventScroll: true }); } catch {}
            }
        },
        true
    );
    root.style.cssText = `
        outline: none;
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        min-height: ${MIN_DOM_H}px;
        display: flex;
        flex-direction: column;
        gap: 5px;
        padding: 7px;
        background: #141820;
        border: 1px solid #2b3446;
        border-radius: 6px;
        color: #e6ecf5;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        user-select: none;
        overflow: hidden;
    `;

    const flatBtnCss = `
        height: 22px;
        padding: 0 7px;
        background: #202938;
        color: #e2e8f0;
        border: 1px solid #38465e;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 3px;
    `;

    // =========================================================================
    // 1. Main Workspace Row: Left = Wide Preview Monitor, Right = Side Controls
    // =========================================================================
    const workspaceRow = document.createElement("div");
    workspaceRow.style.cssText = `
        display: flex;
        flex-direction: row;
        align-items: stretch;
        gap: 6px;
        flex: 1 1 0%;
        min-height: 170px;
        overflow: hidden;
    `;

    // ---- Shared compact field / control builders ----
    const fieldStyle = `
        display: flex;
        align-items: center;
        gap: 3px;
        min-width: 0;
        background: #0f141d;
        border: 1px solid #2c374c;
        border-radius: 4px;
        padding: 1px 4px;
        box-sizing: border-box;
    `;
    const labelStyle = "font-size:8.5px;color:#8fa1bc;font-weight:600;white-space:nowrap;flex-shrink:0;";
    const controlStyle = `
        flex: 1 1 0%;
        min-width: 0;
        width: 100%;
        height: 18px;
        background: transparent;
        color: #e6ecf5;
        border: none;
        outline: none;
        font-size: 9.5px;
        font-variant-numeric: tabular-nums;
        padding: 0;
    `;

    const makeField = (labelText, inputEl, flexSpec = "", title = "") => {
        const wrap = document.createElement("div");
        wrap.style.cssText = fieldStyle;
        if (flexSpec) wrap.style.flex = flexSpec;
        if (title) wrap.title = title;
        const lbl = document.createElement("span");
        lbl.textContent = labelText;
        lbl.style.cssText = labelStyle;
        inputEl.style.cssText = controlStyle;
        inputEl.addEventListener("pointerdown", (e) => e.stopPropagation());
        inputEl.addEventListener("mousedown", (e) => e.stopPropagation());
        inputEl.addEventListener("keydown", (e) => e.stopPropagation());
        wrap.append(lbl, inputEl);
        return wrap;
    };

    const makeSelect = (options, fallbackVal) => {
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

    const makeNum = (min, max, step, val) => {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = String(min);
        inp.max = String(max);
        inp.step = String(step);
        inp.value = String(val);
        return inp;
    };

    const makeSideSection = (titleText) => {
        const sec = document.createElement("div");
        sec.style.cssText = `
            display: flex;
            flex-direction: column;
            gap: 4px;
            padding: 5px;
            background: #171d28;
            border: 1px solid #2b3446;
            border-radius: 5px;
            flex-shrink: 0;
            box-sizing: border-box;
        `;
        if (titleText) {
            const hdr = document.createElement("div");
            hdr.textContent = titleText;
            hdr.style.cssText = "font-size:8.5px;font-weight:700;letter-spacing:0.04em;color:#7f92b0;text-transform:uppercase;";
            sec.appendChild(hdr);
        }
        return sec;
    };

    const tBtnCss = `
        height: 20px;
        min-width: 24px;
        padding: 0 5px;
        background: #1b2330;
        color: #e2e8f0;
        border: 1px solid #334155;
        border-radius: 3px;
        font-size: 10px;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    `;

    // =========================================================================
    // 1A. Left Pane: Wide Multi-Layer Canvas Monitor + Slim Transport Bar
    // =========================================================================
    const previewWrap = document.createElement("div");
    previewWrap.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 4px;
        flex: 1 1 0%;
        min-width: 0;
        min-height: 0;
        background: #0d1118;
        border: 1px solid #2b3446;
        border-radius: 5px;
        padding: 5px;
        overflow: hidden;
        box-sizing: border-box;
    `;

    const stage = document.createElement("div");
    stage.style.cssText = `
        position: relative;
        width: 100%;
        flex: 1 1 0%;
        min-height: 110px;
        background: #05070b;
        border: 1px solid #232c3d;
        border-radius: 4px;
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
    `;

    const stagePlaceholder = document.createElement("div");
    stagePlaceholder.textContent = "Drop videos or images here, or click + Media";
    stagePlaceholder.style.cssText = `
        color: #64748b;
        font-size: 11px;
        text-align: center;
        padding: 10px;
        pointer-events: none;
        z-index: 2;
    `;

    const monitorCanvas = document.createElement("canvas");
    monitorCanvas.style.cssText = `
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        display: none;
        pointer-events: none;
    `;
    const monitorCtx = monitorCanvas.getContext("2d", { willReadFrequently: true });
    const scratchCanvas = document.createElement("canvas");
    const scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true });

    const stageHud = document.createElement("div");
    stageHud.style.cssText = `
        position: absolute;
        top: 5px;
        left: 6px;
        right: 6px;
        display: none;
        justify-content: space-between;
        gap: 6px;
        pointer-events: none;
        z-index: 4;
    `;
    const stageHudLeft = document.createElement("span");
    stageHudLeft.style.cssText = "padding:1px 6px;background:rgba(9,12,17,0.82);border:1px solid #334155;border-radius:3px;font-size:9.5px;color:#e2e8f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    const stageHudRight = document.createElement("span");
    stageHudRight.style.cssText = "padding:1px 6px;background:rgba(9,12,17,0.82);border:1px solid #334155;border-radius:3px;font-size:9.5px;color:#facc15;font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;";
    stageHud.append(stageHudLeft, stageHudRight);

    const transformOverlay = document.createElement("div");
    transformOverlay.style.cssText = `
        position: absolute;
        inset: 0;
        pointer-events: none;
        z-index: 5;
        overflow: hidden;
    `;

    const selBoxEl = document.createElement("div");
    selBoxEl.style.cssText = `
        position: absolute;
        display: none;
        border: 1.5px solid #38bdf8;
        box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.72), inset 0 0 0 1px rgba(56, 189, 248, 0.28);
        pointer-events: none;
        box-sizing: border-box;
    `;

    const makeCornerHandle = (corner, cursor) => {
        const h = document.createElement("div");
        h.dataset.corner = corner;
        h.title = "Drag corner to resize";
        const isTop = corner.includes("n");
        const isLeft = corner.includes("w");
        h.style.cssText = `
            position: absolute;
            width: 9px;
            height: 9px;
            ${isTop ? "top: -5px;" : "bottom: -5px;"}
            ${isLeft ? "left: -5px;" : "right: -5px;"}
            background: #e0f2fe;
            border: 1.5px solid #0284c7;
            border-radius: 2px;
            box-shadow: 0 1px 3px rgba(0,0,0,0.75);
            cursor: ${cursor};
            pointer-events: auto;
            box-sizing: border-box;
        `;
        return h;
    };

    const handleNW = makeCornerHandle("nw", "nwse-resize");
    const handleNE = makeCornerHandle("ne", "nesw-resize");
    const handleSW = makeCornerHandle("sw", "nesw-resize");
    const handleSE = makeCornerHandle("se", "nwse-resize");
    selBoxEl.append(handleNW, handleNE, handleSW, handleSE);
    transformOverlay.appendChild(selBoxEl);

    // Per-clip GPU SVG color grading filter registry (sRGB math matched 1:1 with backend PyTorch)
    const SVG_NS = "http://www.w3.org/2000/svg";
    const studioFilterPrefix = `jvx_vs_col_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}_`;
    const studioColorSvg = document.createElementNS(SVG_NS, "svg");
    studioColorSvg.setAttribute("width", "0");
    studioColorSvg.setAttribute("height", "0");
    studioColorSvg.setAttribute("aria-hidden", "true");
    studioColorSvg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;";
    const studioColorDefs = document.createElementNS(SVG_NS, "defs");
    studioColorSvg.appendChild(studioColorDefs);
    const clipSvgFilters = new Map();

    function removeClipSvgFilter(uid) {
        const entry = clipSvgFilters.get(uid);
        if (!entry) return;
        try { entry.filterEl.remove(); } catch {}
        clipSvgFilters.delete(uid);
    }

    function ensureClipSvgFilter(clip) {
        if (!clip || clip.mediaType === "text") return "none";
        const cfg = normalizeColorConfig(clip.color);
        if (!isColorConfigActive(cfg)) return "none";

        let entry = clipSvgFilters.get(clip.uid);
        if (!entry) {
            const safeUid = String(clip.uid || "clip").replace(/[^a-zA-Z0-9_-]/g, "_");
            const id = `${studioFilterPrefix}${safeUid}`;
            const filterEl = document.createElementNS(SVG_NS, "filter");
            filterEl.setAttribute("id", id);
            filterEl.setAttribute("color-interpolation-filters", "sRGB");
            filterEl.setAttribute("x", "0%");
            filterEl.setAttribute("y", "0%");
            filterEl.setAttribute("width", "100%");
            filterEl.setAttribute("height", "100%");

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

            const feHue = document.createElementNS(SVG_NS, "feColorMatrix");
            feHue.setAttribute("type", "hueRotate");
            feHue.setAttribute("values", "0");

            const feSat = document.createElementNS(SVG_NS, "feColorMatrix");
            feSat.setAttribute("type", "saturate");
            feSat.setAttribute("values", "1");

            filterEl.append(feLinear, feGamma, feWb, feHue, feSat);
            studioColorDefs.appendChild(filterEl);
            entry = { id, filterEl, feLinR, feLinG, feLinB, feGamR, feGamG, feGamB, feWbR, feWbG, feWbB, feHue, feSat, lastSig: "" };
            clipSvgFilters.set(clip.uid, entry);
        }

        const sig = `${cfg.exposure.toFixed(4)}|${cfg.brightness.toFixed(4)}|${cfg.contrast.toFixed(4)}|${cfg.gamma.toFixed(4)}|${cfg.saturation.toFixed(4)}|${cfg.hue.toFixed(2)}|${cfg.temperature.toFixed(4)}|${cfg.tint.toFixed(4)}`;
        if (entry.lastSig !== sig) {
            entry.lastSig = sig;
            const gain = Math.pow(2.0, cfg.exposure);
            const slope = gain * cfg.contrast;
            const intercept = (cfg.brightness - 0.5) * cfg.contrast + 0.5;
            const invGamma = 1.0 / Math.max(0.2, cfg.gamma);
            const rScale = 1.0 + cfg.temperature * 0.25 + cfg.tint * 0.12;
            const gScale = 1.0 - cfg.tint * 0.20;
            const bScale = 1.0 - cfg.temperature * 0.25 + cfg.tint * 0.12;

            for (const f of [entry.feLinR, entry.feLinG, entry.feLinB]) {
                f.setAttribute("slope", slope.toFixed(5));
                f.setAttribute("intercept", intercept.toFixed(5));
            }
            for (const f of [entry.feGamR, entry.feGamG, entry.feGamB]) {
                f.setAttribute("exponent", invGamma.toFixed(5));
            }
            entry.feWbR.setAttribute("slope", rScale.toFixed(5));
            entry.feWbG.setAttribute("slope", gScale.toFixed(5));
            entry.feWbB.setAttribute("slope", bScale.toFixed(5));
            entry.feHue.setAttribute("values", cfg.hue.toFixed(2));
            entry.feSat.setAttribute("values", cfg.saturation.toFixed(4));
        }
        return `url(#${entry.id})`;
    }

    stage.append(studioColorSvg, stagePlaceholder, monitorCanvas, transformOverlay, stageHud);

    // Slim transport bar directly below monitor: [⏮][◀|][▶][|▶][⏭] | [[In][Out]][↺Trim] | <time> | [🔊][vol]
    const transportBar = document.createElement("div");
    transportBar.style.cssText = "display:flex;align-items:center;flex-wrap:wrap;gap:3px;flex-shrink:0;min-width:0;";

    const jumpStartBtn = document.createElement("button");
    jumpStartBtn.type = "button";
    jumpStartBtn.textContent = "⏮";
    jumpStartBtn.title = "Jump to timeline start (0.00s)";
    jumpStartBtn.style.cssText = tBtnCss;

    const stepBackBtn = document.createElement("button");
    stepBackBtn.type = "button";
    stepBackBtn.textContent = "◀|";
    stepBackBtn.title = "Step backward 1 frame (← / Shift+←: 5f)";
    stepBackBtn.style.cssText = tBtnCss + "color:#7dd3fc;";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.textContent = "▶";
    playBtn.title = "Play / Pause multi-layer timeline + audio mix (Space)";
    playBtn.style.cssText = tBtnCss + "background:#19342c;border-color:#10b981;color:#6ee7b7;";

    const stepFwdBtn = document.createElement("button");
    stepFwdBtn.type = "button";
    stepFwdBtn.textContent = "|▶";
    stepFwdBtn.title = "Step forward 1 frame (→ / Shift+→: 5f)";
    stepFwdBtn.style.cssText = tBtnCss + "color:#7dd3fc;";

    const jumpEndBtn = document.createElement("button");
    jumpEndBtn.type = "button";
    jumpEndBtn.textContent = "⏭";
    jumpEndBtn.title = "Jump to timeline end";
    jumpEndBtn.style.cssText = tBtnCss;

    const trimDivider = document.createElement("span");
    trimDivider.style.cssText = "width:1px;height:14px;background:#2d3a4f;margin:0 1px;flex-shrink:0;";

    const setInBtn = document.createElement("button");
    setInBtn.type = "button";
    setInBtn.textContent = "[In";
    setInBtn.title = "Trim In selected clip at playhead";
    setInBtn.style.cssText = tBtnCss + "min-width:24px;padding:0 5px;color:#4cc9f0;font-size:9px;font-weight:700;";

    const setOutBtn = document.createElement("button");
    setOutBtn.type = "button";
    setOutBtn.textContent = "Out]";
    setOutBtn.title = "Trim Out selected clip at playhead";
    setOutBtn.style.cssText = tBtnCss + "min-width:26px;padding:0 5px;color:#f472b6;font-size:9px;font-weight:700;";

    const resetClipTrimBtn = document.createElement("button");
    resetClipTrimBtn.type = "button";
    resetClipTrimBtn.textContent = "↺Trim";
    resetClipTrimBtn.title = "Reset Trim of selected clip";
    resetClipTrimBtn.style.cssText = tBtnCss + "min-width:30px;padding:0 5px;color:#cbd5e1;font-size:9px;";

    const timeReadout = document.createElement("span");
    timeReadout.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        text-align: center;
        font-size: 9.5px;
        color: #b8c7de;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    `;

    const speakerBtn = document.createElement("button");
    speakerBtn.type = "button";
    speakerBtn.title = "Mute / Unmute monitor audio";
    speakerBtn.style.cssText = tBtnCss;

    const volSlider = document.createElement("input");
    volSlider.type = "range";
    volSlider.min = "0";
    volSlider.max = "100";
    volSlider.step = "1";
    volSlider.value = String(Math.round(state.volume * 100));
    volSlider.title = "Monitor volume";
    volSlider.style.cssText = "width:44px;height:14px;cursor:pointer;accent-color:#38bdf8;flex-shrink:0;";

    for (const el of [jumpStartBtn, stepBackBtn, playBtn, stepFwdBtn, jumpEndBtn, setInBtn, setOutBtn, resetClipTrimBtn, speakerBtn, volSlider]) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    transportBar.append(
        jumpStartBtn,
        stepBackBtn,
        playBtn,
        stepFwdBtn,
        jumpEndBtn,
        trimDivider,
        setInBtn,
        setOutBtn,
        resetClipTrimBtn,
        timeReadout,
        speakerBtn,
        volSlider
    );
    previewWrap.append(stage, transportBar);

    // =========================================================================
    // 1B. Right Side Panel: Media/Track Buttons, Filmstrip Toggle, Output & Clip Inspector
    // =========================================================================
    const sidePanel = document.createElement("div");
    sidePanel.style.cssText = `
        flex: 0 0 auto;
        width: clamp(190px, 27%, 224px);
        min-width: 184px;
        min-height: 0;
        display: flex;
        flex-direction: column;
        gap: 5px;
        overflow-y: auto;
        overflow-x: hidden;
        box-sizing: border-box;
    `;
    sidePanel.addEventListener(
        "wheel",
        (e) => {
            if (sidePanel.scrollHeight > sidePanel.clientHeight + 1) {
                e.stopPropagation();
            }
        },
        { passive: true }
    );

    // --- Side Section 1: Media & Layer Add Buttons ---
    const actionsSection = makeSideSection("");

    const mediaBtnRow = document.createElement("div");
    mediaBtnRow.style.cssText = "display:grid;grid-template-columns:1.25fr 1fr;gap:4px;";

    const addMediaBtn = document.createElement("button");
    addMediaBtn.type = "button";
    addMediaBtn.textContent = "+ Media";
    addMediaBtn.title = "Add videos or images onto the timeline";
    addMediaBtn.style.cssText = flatBtnCss + "width:100%;background:#1e3a5f;border-color:#38bdf8;color:#bae6fd;";

    const addTextBtn = document.createElement("button");
    addTextBtn.type = "button";
    addTextBtn.textContent = "+ Text";
    addTextBtn.title = "Add a text clip (supports OS installed fonts)";
    addTextBtn.style.cssText = flatBtnCss + "width:100%;background:#12352f;border-color:#14b8a6;color:#99f6e4;";
    mediaBtnRow.append(addMediaBtn, addTextBtn);

    const layerBtnRow = document.createElement("div");
    layerBtnRow.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:4px;";

    const addVTrackBtn = document.createElement("button");
    addVTrackBtn.type = "button";
    addVTrackBtn.textContent = "+ V-Layer";
    addVTrackBtn.title = "Add a foreground overlay track below existing layers (V3, V4...)";
    addVTrackBtn.style.cssText = flatBtnCss + "width:100%;background:#222444;border-color:#818cf8;color:#c7d2fe;";

    const addAudioBtn = document.createElement("button");
    addAudioBtn.type = "button";
    addAudioBtn.textContent = "+ Audio";
    addAudioBtn.title = "Add a custom audio layer (BGM / SFX / Voiceover)";
    addAudioBtn.style.cssText = flatBtnCss + "width:100%;background:#2c2416;border-color:#f59e0b;color:#fcd34d;";
    layerBtnRow.append(addVTrackBtn, addAudioBtn);

    const projectBtnRow = document.createElement("div");
    projectBtnRow.style.cssText = "display:grid;grid-template-columns:1fr 1fr 1fr;gap:3px;";

    const newProjBtn = document.createElement("button");
    newProjBtn.type = "button";
    newProjBtn.textContent = "📄 New";
    newProjBtn.title = "New project — clear timeline & reset output settings (confirmation dialog)";
    newProjBtn.style.cssText = flatBtnCss + "width:100%;height:20px;padding:0 3px;background:#261a22;border-color:#64404d;color:#fecdd3;font-size:9px;";

    const saveProjBtn = document.createElement("button");
    saveProjBtn.type = "button";
    saveProjBtn.textContent = "💾 Save";
    saveProjBtn.title = "Save timeline & settings as a lightweight .jvxstudio.json project file";
    saveProjBtn.style.cssText = flatBtnCss + "width:100%;height:20px;padding:0 3px;background:#192536;border-color:#475569;color:#cbd5e1;font-size:9px;";

    const loadProjBtn = document.createElement("button");
    loadProjBtn.type = "button";
    loadProjBtn.textContent = "📂 Load";
    loadProjBtn.title = "Load a .jvxstudio.json project file (or drag & drop onto node)";
    loadProjBtn.style.cssText = flatBtnCss + "width:100%;height:20px;padding:0 3px;background:#192536;border-color:#475569;color:#cbd5e1;font-size:9px;";
    projectBtnRow.append(newProjBtn, saveProjBtn, loadProjBtn);

    const hiddenMediaPicker = document.createElement("input");
    hiddenMediaPicker.type = "file";
    hiddenMediaPicker.multiple = true;
    hiddenMediaPicker.accept = "video/*,image/*,.mp4,.mov,.webm,.mkv,.avi,.m4v,.png,.jpg,.jpeg,.webp,.bmp,.gif";
    hiddenMediaPicker.style.display = "none";

    const hiddenProjectPicker = document.createElement("input");
    hiddenProjectPicker.type = "file";
    hiddenProjectPicker.multiple = false;
    hiddenProjectPicker.accept = ".jvxstudio.json,.json,application/json";
    hiddenProjectPicker.style.display = "none";

    const exportMp4Btn = document.createElement("button");
    exportMp4Btn.type = "button";
    exportMp4Btn.textContent = "🎬 Export MP4 (Stream)";
    exportMp4Btn.title = "Directly stream-export timeline to MP4 in low RAM (no IMAGE tensor expansion, ideal for long 720p/1080p videos)";
    exportMp4Btn.style.cssText = flatBtnCss + "width:100%;height:22px;background:#102c26;border-color:#10b981;color:#6ee7b7;font-size:10px;";

    for (const b of [addMediaBtn, addTextBtn, addVTrackBtn, addAudioBtn, newProjBtn, saveProjBtn, loadProjBtn, exportMp4Btn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    actionsSection.append(mediaBtnRow, layerBtnRow, projectBtnRow, exportMp4Btn, hiddenMediaPicker, hiddenProjectPicker);

    // --- Side Section 2: Output Settings (2-Column Grid) ---
    const settingsPanel = makeSideSection("Output");
    const settingsGrid = document.createElement("div");
    settingsGrid.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:3px;";

    const wWidth = getW("width");
    const wHeight = getW("height");
    const wMult = getW("multiple");
    const wFps = getW("fps");
    const wMethod = getW("method");
    const wResample = getW("resample");

    const methodOpts = Array.isArray(wMethod?.options?.values) ? wMethod.options.values : ["crop", "pad", "resize", "stretch"];
    const resampleOpts = Array.isArray(wResample?.options?.values) ? wResample.options.values : ["lanczos", "bicubic", "bilinear", "area", "nearest-exact"];

    const inpWidth = makeNum(0, 8192, wMult?.value ?? 32, wWidth?.value ?? 0);
    const inpHeight = makeNum(0, 8192, wMult?.value ?? 32, wHeight?.value ?? 0);
    const inpMult = makeNum(1, 4096, 1, wMult?.value ?? 32);
    const inpFps = makeNum(1, 120, 0.5, wFps?.value ?? 24.0);
    const selMethod = makeSelect(methodOpts, wMethod?.value ?? "crop");
    const selResample = makeSelect(resampleOpts, wResample?.value ?? "lanczos");

    const fieldW = makeField("W", inpWidth, "", "Output width (0 = auto from first clip)");
    const fieldH = makeField("H", inpHeight, "", "Output height (0 = auto from first clip)");
    const fieldMult = makeField("×M", inpMult, "", "Snap multiple (default 32)");
    const fieldFps = makeField("FPS", inpFps, "", "Output FPS");
    const fieldMethod = makeField("Fit", selMethod, "", "Fit method (crop / pad / resize / stretch)");
    const fieldResample = makeField("Res", selResample, "", "Resampling filter");

    settingsGrid.append(fieldW, fieldH, fieldMult, fieldFps, fieldMethod, fieldResample);
    settingsPanel.appendChild(settingsGrid);

    // --- Side Section 3: Selected Clip Inspector (2-Column Grid) ---
    const inspectorBar = makeSideSection("");
    inspectorBar.style.display = "none";

    const inspHeader = document.createElement("div");
    inspHeader.style.cssText = "display:flex;align-items:center;gap:4px;";

    const inspTag = document.createElement("span");
    inspTag.style.cssText = "flex:1 1 0%;min-width:0;font-size:9px;font-weight:700;color:#7dd3fc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

    const resetXformBtn = document.createElement("button");
    resetXformBtn.type = "button";
    resetXformBtn.textContent = "↺";
    resetXformBtn.title = "Reset Blend / Opacity / Scale / X / Y";
    resetXformBtn.style.cssText = tBtnCss + "height:17px;min-width:20px;padding:0 4px;font-size:9.5px;";
    resetXformBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    inspHeader.append(inspTag, resetXformBtn);

    const selClipBlend = document.createElement("select");
    selClipBlend.style.cursor = "pointer";
    for (const bm of BLEND_MODES) {
        const o = document.createElement("option");
        o.value = bm.value;
        o.textContent = bm.label;
        o.style.background = "#141820";
        o.style.color = "#e6ecf5";
        selClipBlend.appendChild(o);
    }
    selClipBlend.value = "normal";

    const inpClipStart = makeNum(0, 3600, 0.05, 0);
    const inpClipDur = makeNum(0.04, 600, 0.05, 3.0);
    const inpClipOp = makeNum(0, 100, 1, 100);
    const inpClipScale = makeNum(5, 400, 1, 100);
    const inpClipX = makeNum(-100, 100, 1, 0);
    const inpClipY = makeNum(-100, 100, 1, 0);

    const fClipBlend = makeField("Blend", selClipBlend, "", "Layer blend mode (Normal / Multiply / Screen / Add / Overlay / etc.)");
    fClipBlend.style.gridColumn = "1 / -1";
    const fClipStart = makeField("Start", inpClipStart, "", "Clip start time on timeline (s)");
    const fClipDur = makeField("Dur", inpClipDur, "", "Image display duration (s)");
    const fClipOp = makeField("Op%", inpClipOp, "", "Layer opacity (0–100%)");
    const fClipScale = makeField("Sc%", inpClipScale, "", "Layer scale (5–400%)");
    const fClipX = makeField("X%", inpClipX, "", "Horizontal position offset (-100..100%)");
    const fClipY = makeField("Y%", inpClipY, "", "Vertical position offset (-100..100%)");

    const inspGrid = document.createElement("div");
    inspGrid.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:3px;";
    inspGrid.append(fClipBlend, fClipStart, fClipDur, fClipOp, fClipScale, fClipX, fClipY);

    // Text-specific inspector controls (visible only when a text clip is selected)
    const textInspBox = document.createElement("div");
    textInspBox.style.cssText = "display:none;flex-direction:column;gap:3px;padding-top:3px;border-top:1px solid #263144;";

    const inpClipText = document.createElement("textarea");
    inpClipText.rows = 2;
    inpClipText.placeholder = "Enter text...";
    inpClipText.style.cssText = `
        width: 100%;
        min-height: 36px;
        max-height: 90px;
        resize: vertical;
        box-sizing: border-box;
        background: #0f141d;
        color: #e6ecf5;
        border: 1px solid #2c374c;
        border-radius: 4px;
        padding: 3px 5px;
        font-size: 10px;
        font-family: system-ui, -apple-system, sans-serif;
        outline: none;
    `;
    inpClipText.addEventListener("pointerdown", (e) => e.stopPropagation());
    inpClipText.addEventListener("mousedown", (e) => e.stopPropagation());
    inpClipText.addEventListener("keydown", (e) => e.stopPropagation());

    const inpFontSearch = document.createElement("input");
    inpFontSearch.type = "text";
    inpFontSearch.placeholder = "Filter OS fonts...";
    const fFontSearch = makeField("🔍", inpFontSearch, "", "Filter installed OS fonts by name");

    const selClipFont = document.createElement("select");
    selClipFont.style.cursor = "pointer";
    const fClipFont = makeField("Font", selClipFont, "", "OS installed font");

    const textStyleGrid = document.createElement("div");
    textStyleGrid.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:3px;";

    const inpTextSize = makeNum(8, 600, 1, 64);
    const selTextAlign = makeSelect(["center", "left", "right"], "center");

    const inpTextColor = document.createElement("input");
    inpTextColor.type = "color";
    inpTextColor.value = "#ffffff";
    inpTextColor.style.cssText = "flex:1 1 0%;min-width:0;height:18px;background:transparent;border:none;padding:0;cursor:pointer;";
    inpTextColor.addEventListener("pointerdown", (e) => e.stopPropagation());
    inpTextColor.addEventListener("mousedown", (e) => e.stopPropagation());

    const inpStrokeColor = document.createElement("input");
    inpStrokeColor.type = "color";
    inpStrokeColor.value = "#000000";
    inpStrokeColor.style.cssText = "width:18px;height:16px;background:transparent;border:none;padding:0;cursor:pointer;flex-shrink:0;";
    inpStrokeColor.addEventListener("pointerdown", (e) => e.stopPropagation());
    inpStrokeColor.addEventListener("mousedown", (e) => e.stopPropagation());

    const inpStrokeWidth = makeNum(0, 40, 1, 3);
    const fStrokeWrap = makeField("Strk", inpStrokeWidth, "", "Outline color & width (px)");
    fStrokeWrap.insertBefore(inpStrokeColor, inpStrokeWidth);

    const inpBgColor = document.createElement("input");
    inpBgColor.type = "color";
    inpBgColor.value = "#000000";
    inpBgColor.style.cssText = "width:18px;height:16px;background:transparent;border:none;padding:0;cursor:pointer;flex-shrink:0;";
    inpBgColor.addEventListener("pointerdown", (e) => e.stopPropagation());
    inpBgColor.addEventListener("mousedown", (e) => e.stopPropagation());

    const inpBgOp = makeNum(0, 100, 5, 0);
    const fBgWrap = makeField("BG%", inpBgOp, "", "Background box color & opacity (0–100%)");
    fBgWrap.insertBefore(inpBgColor, inpBgOp);

    const fTextSize = makeField("Size", inpTextSize, "", "Font size in px at output resolution (drag horizontally)");
    const fTextAlign = makeField("Aln", selTextAlign, "", "Text alignment");
    const fTextColor = document.createElement("div");
    fTextColor.style.cssText = fieldStyle;
    fTextColor.title = "Text color";
    const lblTextCol = document.createElement("span");
    lblTextCol.textContent = "Col";
    lblTextCol.style.cssText = labelStyle;
    fTextColor.append(lblTextCol, inpTextColor);

    textStyleGrid.append(fTextSize, fTextAlign, fTextColor, fStrokeWrap, fBgWrap);
    fBgWrap.style.gridColumn = "1 / -1";

    textInspBox.append(inpClipText, fFontSearch, fClipFont, textStyleGrid);

    let lastFontSelectKey = "";
    function populateFontSelect(filterStr = "", selectedPath = "") {
        const fonts = Array.isArray(_systemFontsCache) ? _systemFontsCache : [];
        const q = String(filterStr || "").trim().toLowerCase();
        const selKey = `${fonts.length}|${q}|${selectedPath || ""}`;
        if (selKey === lastFontSelectKey && selClipFont.options.length > 0) {
            if (selClipFont.value !== (selectedPath || "")) {
                selClipFont.value = selectedPath || "";
            }
            return;
        }
        lastFontSelectKey = selKey;

        const terms = q ? q.split(/\s+/).filter(Boolean) : [];
        const frag = document.createDocumentFragment();
        const defOpt = document.createElement("option");
        defOpt.value = "";
        defOpt.textContent = "(Default System Font)";
        defOpt.style.background = "#141820";
        defOpt.style.color = "#e6ecf5";
        frag.appendChild(defOpt);

        let matchedSelected = !selectedPath;
        for (const f of fonts) {
            const hay = `${f.name} ${f.family} ${f.file}`.toLowerCase();
            if (terms.length && !terms.every((t) => hay.includes(t)) && f.path !== selectedPath) continue;
            const o = document.createElement("option");
            o.value = f.path;
            o.textContent = f.name;
            o.dataset.family = f.family || "";
            o.style.background = "#141820";
            o.style.color = "#e6ecf5";
            frag.appendChild(o);
            if (f.path === selectedPath) matchedSelected = true;
        }
        if (selectedPath && !matchedSelected) {
            const o = document.createElement("option");
            o.value = selectedPath;
            o.textContent = selectedPath.split(/[\\/]/).pop() || selectedPath;
            o.style.background = "#141820";
            o.style.color = "#e6ecf5";
            frag.appendChild(o);
        }
        selClipFont.innerHTML = "";
        selClipFont.appendChild(frag);
        selClipFont.value = selectedPath || "";
    }

    // Per-clip collapsible Color Grading inspector (visible for video & image clips)
    let colorInspOpen = false;
    const colorInspBox = document.createElement("div");
    colorInspBox.style.cssText = "display:none;flex-direction:column;gap:3px;padding-top:3px;border-top:1px solid #263144;";

    const colorInspHeader = document.createElement("div");
    colorInspHeader.style.cssText = "display:flex;align-items:center;gap:3px;";

    const colorInspToggleBtn = document.createElement("button");
    colorInspToggleBtn.type = "button";
    colorInspToggleBtn.title = "Expand / collapse per-clip Color Grading sliders";
    colorInspToggleBtn.style.cssText = tBtnCss + "flex:1 1 0%;min-width:0;height:18px;padding:0 5px;font-size:9px;font-weight:700;justify-content:flex-start;";

    const colorInspEnableBtn = document.createElement("button");
    colorInspEnableBtn.type = "button";
    colorInspEnableBtn.title = "Toggle Color Grading ON / OFF for this clip (Before / After)";
    colorInspEnableBtn.style.cssText = tBtnCss + "height:18px;min-width:28px;padding:0 5px;font-size:8.5px;font-weight:700;";

    const colorInspResetBtn = document.createElement("button");
    colorInspResetBtn.type = "button";
    colorInspResetBtn.textContent = "↺";
    colorInspResetBtn.title = "Reset all color adjustments for this clip";
    colorInspResetBtn.style.cssText = tBtnCss + "height:18px;min-width:20px;padding:0 4px;font-size:9.5px;color:#93c5fd;";

    for (const b of [colorInspToggleBtn, colorInspEnableBtn, colorInspResetBtn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }
    colorInspHeader.append(colorInspToggleBtn, colorInspEnableBtn, colorInspResetBtn);

    const colorInspBody = document.createElement("div");
    colorInspBody.style.cssText = "display:none;flex-direction:column;gap:3px;";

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

    const colorInspRefs = new Map();

    for (const def of COLOR_SLIDER_DEFS) {
        const row = document.createElement("div");
        row.title = `${def.title} (double-click label to reset)`;
        row.style.cssText = `
            display: flex;
            align-items: center;
            gap: 3px;
            background: #0f141d;
            border: 1px solid #263144;
            border-radius: 4px;
            padding: 1px 4px;
            min-width: 0;
        `;

        const lblEl = document.createElement("span");
        lblEl.textContent = def.label;
        lblEl.style.cssText = "width:22px;font-size:8.5px;font-weight:700;color:#8fa1bc;cursor:pointer;flex-shrink:0;";

        const slider = document.createElement("input");
        slider.type = "range";
        slider.min = String(def.min);
        slider.max = String(def.max);
        slider.step = String(def.step);
        slider.value = String(def.def);
        slider.style.cssText = "flex:1 1 0%;min-width:36px;height:12px;cursor:pointer;accent-color:#f59e0b;";
        slider.addEventListener("pointerdown", (e) => e.stopPropagation());
        slider.addEventListener("mousedown", (e) => e.stopPropagation());
        slider.addEventListener("pointerup", () => { try { slider.blur(); root.focus({ preventScroll: true }); } catch {} });

        const valEl = document.createElement("span");
        valEl.textContent = def.fmt(def.def);
        valEl.style.cssText = "width:32px;text-align:right;font-size:8.5px;color:#94a3b8;font-variant-numeric:tabular-nums;cursor:pointer;flex-shrink:0;";

        slider.addEventListener("input", () => {
            const v = clampNum(parseFloat(slider.value), def.min, def.max, def.def);
            updateSelectedClipProp((c) => {
                if (c.mediaType === "text") return;
                if (!c.color || typeof c.color !== "object") c.color = { ...COLOR_DEFAULTS };
                c.color[def.key] = v;
                if (!c.color.enabled && Math.abs(v - def.def) > 1e-4) {
                    c.color.enabled = true;
                }
            }, false, `col_${def.key}`);
        });
        slider.addEventListener("change", () => {
            try { slider.blur(); root.focus({ preventScroll: true }); } catch {}
            renderTimeline();
        });

        const resetSingle = (e) => {
            e.stopPropagation();
            updateSelectedClipProp((c) => {
                if (c.mediaType === "text") return;
                if (!c.color || typeof c.color !== "object") c.color = { ...COLOR_DEFAULTS };
                c.color[def.key] = def.def;
            }, true);
        };
        lblEl.addEventListener("dblclick", resetSingle);
        valEl.addEventListener("dblclick", resetSingle);

        row.append(lblEl, slider, valEl);
        colorInspBody.appendChild(row);
        colorInspRefs.set(def.key, { slider, valEl, lblEl });
    }

    colorInspToggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        colorInspOpen = !colorInspOpen;
        syncInspectorBar();
    });

    colorInspEnableBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") return;
            if (!c.color || typeof c.color !== "object") c.color = { ...COLOR_DEFAULTS };
            c.color.enabled = !c.color.enabled;
        }, true);
    });

    colorInspResetBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") return;
            const wasEnabled = Boolean(c.color?.enabled);
            c.color = { ...COLOR_DEFAULTS, enabled: wasEnabled };
        }, true);
    });

    colorInspBox.append(colorInspHeader, colorInspBody);

    inspectorBar.append(inspHeader, inspGrid, textInspBox, colorInspBox);

    sidePanel.append(actionsSection, settingsPanel, inspectorBar);
    workspaceRow.append(previewWrap, sidePanel);

    // =========================================================================
    // 2. Compact Multi-Track Free Timeline + Top Zoom Bar (Zero Wasted Space)
    // =========================================================================
    const timelineSection = document.createElement("div");
    timelineSection.style.cssText = `
        display: flex;
        flex-direction: column;
        flex: 0 1 auto;
        max-height: 46%;
        min-height: 0px;
        background: #0c1018;
        border: 1px solid #2b3446;
        border-radius: 5px;
        overflow: hidden;
        box-sizing: border-box;
    `;

    const timelineToolbar = document.createElement("div");
    timelineToolbar.style.cssText = `
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 3px 6px;
        background: #151b26;
        border-bottom: 1px solid #253044;
        flex-shrink: 0;
        box-sizing: border-box;
    `;

    const zoomLbl = document.createElement("span");
    zoomLbl.textContent = "Zoom";
    zoomLbl.style.cssText = "font-size:8.5px;font-weight:700;color:#8fa1bc;letter-spacing:0.03em;text-transform:uppercase;";

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.title = "Zoom out timeline";
    zoomOutBtn.style.cssText = tBtnCss + "height:18px;min-width:22px;padding:0 4px;";

    const zoomFitBtn = document.createElement("button");
    zoomFitBtn.type = "button";
    zoomFitBtn.textContent = "Fit";
    zoomFitBtn.title = "Auto-fit timeline width (no horizontal scrollbar)";
    zoomFitBtn.style.cssText = tBtnCss + "height:18px;min-width:28px;padding:0 6px;font-size:9px;font-weight:600;";

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "Zoom in timeline";
    zoomInBtn.style.cssText = tBtnCss + "height:18px;min-width:22px;padding:0 4px;";

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.textContent = "↶";
    undoBtn.title = "Undo (Ctrl+Z)";
    undoBtn.disabled = true;
    undoBtn.style.cssText = tBtnCss + "height:18px;min-width:22px;padding:0 5px;font-size:11px;opacity:0.4;cursor:default;";

    const redoBtn = document.createElement("button");
    redoBtn.type = "button";
    redoBtn.textContent = "↷";
    redoBtn.title = "Redo (Ctrl+Y / Ctrl+Shift+Z)";
    redoBtn.disabled = true;
    redoBtn.style.cssText = tBtnCss + "height:18px;min-width:22px;padding:0 5px;font-size:11px;opacity:0.4;cursor:default;";

    const histDivider = document.createElement("span");
    histDivider.style.cssText = "width:1px;height:12px;background:#2d3a4f;margin:0 2px;flex-shrink:0;";

    const totalSummarySpan = document.createElement("span");
    totalSummarySpan.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        text-align: left;
        font-size: 9px;
        color: #9fb0c9;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    `;

    for (const b of [undoBtn, redoBtn, zoomOutBtn, zoomFitBtn, zoomInBtn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    timelineToolbar.append(totalSummarySpan, undoBtn, redoBtn, histDivider, zoomLbl, zoomOutBtn, zoomFitBtn, zoomInBtn);

    // =========================================================================
    // Undo / Redo History Manager (Up to 50 steps, smart coalescing for drags/typing)
    // =========================================================================
    const MAX_HISTORY = 50;
    const undoStack = [];
    const redoStack = [];
    let currentHistoryJson = "";
    let lastHistoryKey = "";
    let lastHistoryTs = 0;

    function updateHistoryButtons() {
        const canU = undoStack.length > 0;
        const canR = redoStack.length > 0;
        undoBtn.disabled = !canU;
        undoBtn.style.opacity = canU ? "1" : "0.4";
        undoBtn.style.cursor = canU ? "pointer" : "default";
        undoBtn.style.borderColor = canU ? "#38465e" : "#253044";
        undoBtn.title = canU ? `Undo (${undoStack.length}) • Ctrl+Z` : "Undo (Ctrl+Z)";

        redoBtn.disabled = !canR;
        redoBtn.style.opacity = canR ? "1" : "0.4";
        redoBtn.style.cursor = canR ? "pointer" : "default";
        redoBtn.style.borderColor = canR ? "#38465e" : "#253044";
        redoBtn.title = canR ? `Redo (${redoStack.length}) • Ctrl+Y` : "Redo (Ctrl+Y / Ctrl+Shift+Z)";
    }

    function captureHistorySnapshot() {
        const ser = serializeForBackend(state);
        return JSON.stringify({
            origAudioEnabled: ser.origAudioEnabled,
            origAudioGain: ser.origAudioGain,
            videoTracks: ser.videoTracks,
            clips: ser.clips,
            audioLayers: ser.audioLayers,
            selectedClipUid: ser.selectedClipUid,
            output: {
                width: Math.max(0, Math.round(Number(wWidth?.value ?? 0))),
                height: Math.max(0, Math.round(Number(wHeight?.value ?? 0))),
                multiple: Math.max(1, Math.round(Number(wMult?.value ?? 32))),
                fps: clampNum(Number(wFps?.value ?? 24.0), 1, 120, 24.0),
                method: String(wMethod?.value ?? "crop"),
                resample: String(wResample?.value ?? "lanczos"),
            },
        });
    }

    function syncHistoryBaseline() {
        currentHistoryJson = captureHistorySnapshot();
        updateHistoryButtons();
    }

    function resetHistory() {
        undoStack.length = 0;
        redoStack.length = 0;
        lastHistoryKey = "";
        lastHistoryTs = 0;
        syncHistoryBaseline();
    }

    function recordHistory(coalesceKey = "") {
        const nextJson = captureHistorySnapshot();
        if (!currentHistoryJson) {
            currentHistoryJson = nextJson;
            updateHistoryButtons();
            return;
        }
        if (nextJson === currentHistoryJson) return;

        const now = performance.now();
        const canCoalesce = Boolean(coalesceKey) && coalesceKey === lastHistoryKey && (now - lastHistoryTs) < 500;
        if (!canCoalesce) {
            undoStack.push(currentHistoryJson);
            if (undoStack.length > MAX_HISTORY) undoStack.shift();
        }
        redoStack.length = 0;
        currentHistoryJson = nextJson;
        lastHistoryKey = coalesceKey;
        lastHistoryTs = now;
        updateHistoryButtons();
    }

    function persistEdit(coalesceKey = "") {
        persistState(node, state);
        recordHistory(coalesceKey);
    }

    function persistSilent() {
        persistState(node, state);
        syncHistoryBaseline();
    }

    function applyHistorySnapshot(snapJson) {
        if (!snapJson) return;
        let snap;
        try {
            snap = JSON.parse(snapJson);
        } catch {
            return;
        }
        if (isPlayingTimeline) stopTimelinePlayback();

        const keepSize = isSizePair(state.size) ? [...state.size] : [BOUNDS.defaultW, BOUNDS.defaultH];
        const keepZoom = state.zoomPxPerSec;
        const keepVol = state.volume;
        const keepMuted = state.muted;

        state = normalizeState({
            ...snap,
            uiSize: keepSize,
            size: keepSize,
            zoomPxPerSec: keepZoom,
            volume: keepVol,
            muted: keepMuted,
        });

        const out = snap.output && typeof snap.output === "object" ? snap.output : null;
        if (out) {
            const setWVal = (widget, val) => {
                if (!widget) return;
                widget.value = val;
                if (typeof widget.callback === "function") {
                    try { widget.callback(val); } catch {}
                }
            };
            if (Number.isFinite(Number(out.width))) setWVal(wWidth, Math.max(0, Math.round(Number(out.width))));
            if (Number.isFinite(Number(out.height))) setWVal(wHeight, Math.max(0, Math.round(Number(out.height))));
            if (Number.isFinite(Number(out.multiple))) setWVal(wMult, Math.max(1, Math.round(Number(out.multiple))));
            if (Number.isFinite(Number(out.fps))) setWVal(wFps, clampNum(Number(out.fps), 1, 120, 24.0));
            if (typeof out.method === "string" && methodOpts.includes(out.method)) setWVal(wMethod, out.method);
            if (typeof out.resample === "string" && resampleOpts.includes(out.resample)) setWVal(wResample, out.resample);
        }

        const validUids = new Set(state.clips.map((c) => c.uid));
        for (const uid of [...mediaElements.keys()]) {
            if (!validUids.has(uid)) {
                releaseClipMedia(uid, true);
            }
        }
        for (const c of state.clips) {
            ensureMediaElement(c);
        }

        persistState(node, state);
        renderTimeline();
        syncVideosToTime(globalTimeSec, false);
        syncHeaderAndPlayhead();
        drawCompositeMonitor();
        node.setDirtyCanvas?.(true, true);
    }

    function performUndo() {
        if (!undoStack.length) return;
        const prevJson = undoStack.pop();
        if (currentHistoryJson) {
            redoStack.push(currentHistoryJson);
            if (redoStack.length > MAX_HISTORY) redoStack.shift();
        }
        currentHistoryJson = prevJson;
        lastHistoryKey = "";
        applyHistorySnapshot(prevJson);
        updateHistoryButtons();
    }

    function performRedo() {
        if (!redoStack.length) return;
        const nextJson = redoStack.pop();
        if (currentHistoryJson) {
            undoStack.push(currentHistoryJson);
            if (undoStack.length > MAX_HISTORY) undoStack.shift();
        }
        currentHistoryJson = nextJson;
        lastHistoryKey = "";
        applyHistorySnapshot(nextJson);
        updateHistoryButtons();
    }

    undoBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        performUndo();
    });
    redoBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        performRedo();
    });

    const timelineViewport = document.createElement("div");
    timelineViewport.style.cssText = `
        position: relative;
        flex: 1 1 auto;
        min-height: 0px;
        background: #0c1018;
        overflow-x: auto;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
    `;
    timelineViewport.addEventListener(
        "wheel",
        (e) => {
            if (e.ctrlKey) {
                e.preventDefault();
                e.stopPropagation();
                const curPx = getTimelineLayoutMetrics().pxPerSec;
                const factor = e.deltaY < 0 ? 1.25 : 0.78;
                state.zoomPxPerSec = clampNum(curPx * factor, MIN_ZOOM_PX_PER_SEC, MAX_ZOOM_PX_PER_SEC, curPx);
                persistState(node, state);
                renderTimeline();
                return;
            }
            if (e.shiftKey && timelineViewport.scrollWidth > timelineViewport.clientWidth + 1) {
                e.preventDefault();
                e.stopPropagation();
                timelineViewport.scrollLeft += e.deltaY;
                return;
            }
            if (
                timelineViewport.scrollHeight > timelineViewport.clientHeight + 1 ||
                timelineViewport.scrollWidth > timelineViewport.clientWidth + 1
            ) {
                e.stopPropagation();
            }
        },
        { passive: false }
    );

    let activeRulerRedraw = null;
    timelineViewport.addEventListener(
        "scroll",
        () => {
            if (typeof activeRulerRedraw === "function") activeRulerRedraw();
        },
        { passive: true }
    );

    const timelineInner = document.createElement("div");
    timelineInner.style.cssText = `
        position: relative;
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
    `;

    const globalPlayhead = document.createElement("div");
    globalPlayhead.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        width: 2px;
        background: #facc15;
        pointer-events: none;
        z-index: 30;
        display: none;
    `;
    const playheadCap = document.createElement("div");
    playheadCap.style.cssText = `
        position: absolute;
        top: 0;
        left: -4px;
        width: 10px;
        height: 8px;
        background: #facc15;
        clip-path: polygon(0 0, 100% 0, 50% 100%);
    `;
    globalPlayhead.appendChild(playheadCap);

    const exportStatusBar = document.createElement("div");
    exportStatusBar.style.cssText = `
        display: none;
        flex-direction: column;
        gap: 3px;
        padding: 4px 6px;
        background: #101925;
        border-bottom: 1px solid #253449;
        flex-shrink: 0;
        box-sizing: border-box;
    `;
    const exportStatusRow = document.createElement("div");
    exportStatusRow.style.cssText = "display:flex;align-items:center;gap:5px;min-width:0;";

    const exportStatusText = document.createElement("span");
    exportStatusText.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        font-size: 9.5px;
        color: #cbd5e1;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    `;

    const exportCancelBtn = document.createElement("button");
    exportCancelBtn.type = "button";
    exportCancelBtn.textContent = "✕ Cancel";
    exportCancelBtn.style.cssText = tBtnCss + "height:18px;padding:0 6px;background:#3a1920;border-color:#ef4444;color:#fecdd3;font-size:9px;display:none;";

    const exportOpenBtn = document.createElement("button");
    exportOpenBtn.type = "button";
    exportOpenBtn.textContent = "▶ Open";
    exportOpenBtn.title = "Open exported MP4 in external player";
    exportOpenBtn.style.cssText = tBtnCss + "height:18px;padding:0 6px;background:#102c26;border-color:#10b981;color:#6ee7b7;font-size:9px;display:none;";

    const exportFolderBtn = document.createElement("button");
    exportFolderBtn.type = "button";
    exportFolderBtn.textContent = "📁 Folder";
    exportFolderBtn.title = "Reveal exported MP4 in folder";
    exportFolderBtn.style.cssText = tBtnCss + "height:18px;padding:0 6px;background:#192638;border-color:#38bdf8;color:#7dd3fc;font-size:9px;display:none;";

    const exportDismissBtn = document.createElement("button");
    exportDismissBtn.type = "button";
    exportDismissBtn.textContent = "×";
    exportDismissBtn.title = "Dismiss status bar";
    exportDismissBtn.style.cssText = tBtnCss + "height:18px;min-width:18px;padding:0 4px;font-size:10px;display:none;";

    for (const b of [exportCancelBtn, exportOpenBtn, exportFolderBtn, exportDismissBtn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    exportStatusRow.append(exportStatusText, exportCancelBtn, exportOpenBtn, exportFolderBtn, exportDismissBtn);

    const exportProgTrack = document.createElement("div");
    exportProgTrack.style.cssText = "width:100%;height:3px;background:#1e293b;border-radius:2px;overflow:hidden;";
    const exportProgFill = document.createElement("div");
    exportProgFill.style.cssText = "width:0%;height:100%;background:#10b981;transition:width 0.2s ease;";
    exportProgTrack.appendChild(exportProgFill);

    exportStatusBar.append(exportStatusRow, exportProgTrack);

    timelineViewport.appendChild(timelineInner);
    timelineSection.append(timelineToolbar, exportStatusBar, timelineViewport);
    root.append(workspaceRow, timelineSection);

    // =========================================================================
    // Timeline Stats & Exact Fit-Width Geometry
    // =========================================================================
    function getOutputFps() {
        const val = Number(wFps?.value ?? 24);
        return val > 0 ? clampNum(val, 1, 120, 24) : 24;
    }

    function getMonitorOutputDims() {
        const reqW = Math.max(0, Math.round(Number(wWidth?.value ?? 0)));
        const reqH = Math.max(0, Math.round(Number(wHeight?.value ?? 0)));
        const mult = Math.max(1, Math.round(Number(wMult?.value ?? 32)));
        const snap = (v) => Math.max(mult, Math.round(v / mult) * mult);

        let refW = 1280;
        let refH = 720;
        for (const c of state.clips) {
            if (!c.bypass && c.width > 0 && c.height > 0) {
                refW = c.width;
                refH = c.height;
                break;
            }
        }
        let ow, oh;
        if (reqW > 0 && reqH > 0) {
            ow = snap(reqW);
            oh = snap(reqH);
        } else if (reqW > 0) {
            ow = snap(reqW);
            oh = snap(Math.max(1, Math.round(refH * (ow / Math.max(1, refW)))));
        } else if (reqH > 0) {
            oh = snap(reqH);
            ow = snap(Math.max(1, Math.round(refW * (oh / Math.max(1, refH)))));
        } else {
            ow = snap(refW);
            oh = snap(refH);
        }
        return { ow, oh };
    }

    function computeTimelineStats() {
        const outFps = getOutputFps();
        let totalSec = 0;
        let activeCount = 0;

        for (const c of state.clips) {
            const tr = state.videoTracks[c.trackIndex];
            const hasContent = c.mediaType === "text" ? Boolean(String(c.text || "").trim()) : Boolean(c.videoPath || c.videoName);
            if (c.bypass || (tr && !tr.visible) || !hasContent) continue;
            const dur = getClipEffectiveDuration(c);
            const endS = c.startSec + dur;
            if (endS > totalSec) totalSec = endS;
            activeCount++;
        }

        let maxDisplaySec = totalSec;
        for (const c of state.clips) {
            const endS = c.startSec + getClipEffectiveDuration(c);
            if (endS > maxDisplaySec) maxDisplaySec = endS;
        }
        for (const l of state.audioLayers) {
            if (!l.enabled) continue;
            const lDur = (l.duration > 0 ? l.duration : 3.0) * Math.max(0.01, l.trimEnd - l.trimStart);
            const endS = l.loop ? totalSec : (l.offsetSec + lDur);
            if (endS > maxDisplaySec) maxDisplaySec = endS;
        }

        const totalFrames = totalSec > 0 ? Math.max(1, Math.round(totalSec * outFps)) : 0;
        const displaySec = Math.max(maxDisplaySec, 4.0);
        return { outFps, totalSec, totalFrames, activeCount, displaySec };
    }

    function getTimelineLayoutMetrics(stats = null) {
        const st = stats || computeTimelineStats();
        const vpClientW = Math.floor(timelineViewport.clientWidth || 0);
        const fallbackW = Math.max(360, (state.size?.[0] || BOUNDS.defaultW) - 20);
        const vpW = vpClientW > TRACK_HEADER_W + 60 ? vpClientW : fallbackW;
        const fitLaneW = Math.max(160, vpW - TRACK_HEADER_W);

        let pxPerSec;
        let laneW;
        if (state.zoomPxPerSec > 0) {
            pxPerSec = clampNum(state.zoomPxPerSec, MIN_ZOOM_PX_PER_SEC, MAX_ZOOM_PX_PER_SEC, 60);
            const neededW = Math.ceil(st.displaySec * pxPerSec) + 20;
            laneW = Math.max(fitLaneW, neededW);
        } else {
            // Fit mode: zero excess width -> no stray horizontal scrollbar even on long videos
            const usableW = Math.max(100, fitLaneW - 10);
            pxPerSec = Math.max(MIN_ZOOM_PX_PER_SEC, usableW / Math.max(1.0, st.displaySec));
            laneW = fitLaneW;
        }
        return {
            vpW,
            fitLaneW,
            laneW,
            totalRowW: TRACK_HEADER_W + laneW,
            pxPerSec,
        };
    }

    function getActiveClipsAtTime(tSec) {
        const hits = [];
        for (let orderIdx = 0; orderIdx < state.clips.length; orderIdx++) {
            const c = state.clips[orderIdx];
            const hasContent = c.mediaType === "text" ? Boolean(String(c.text || "").trim()) : Boolean(c.videoPath || c.videoName);
            if (c.bypass || !hasContent) continue;
            const tr = state.videoTracks[c.trackIndex];
            if (tr && !tr.visible) continue;
            const dur = getClipEffectiveDuration(c);
            if (tSec >= c.startSec - 1e-5 && tSec < c.startSec + dur - 1e-5) {
                const offsetInClip = Math.max(0, tSec - c.startSec);
                const localSec = c.mediaType === "video"
                    ? (c.duration || dur) * c.trimStart + offsetInClip
                    : 0;
                hits.push({ clip: c, track: tr, orderIdx, offsetInClip, localSec, dur });
            }
        }
        hits.sort((a, b) => (a.clip.trackIndex - b.clip.trackIndex) || (a.clip.startSec - b.clip.startSec) || (a.orderIdx - b.orderIdx));
        return hits;
    }

    // =========================================================================
    // Multi-Layer Canvas Compositor, Interactive Transform Overlay & Playback
    // =========================================================================
    let lastRenderedBoxes = []; // [{ clip, x, y, w, h, cx, cy, cw, ch }]

    function getStageCanvasDisplayRect() {
        const sw = stage.clientWidth || 1;
        const sh = stage.clientHeight || 1;
        const cw = monitorCanvas.width || 1;
        const ch = monitorCanvas.height || 1;
        const scale = Math.min(sw / cw, sh / ch);
        const dispW = cw * scale;
        const dispH = ch * scale;
        return {
            left: (sw - dispW) * 0.5,
            top: (sh - dispH) * 0.5,
            width: dispW,
            height: dispH,
            scale,
            cw,
            ch,
        };
    }

    function updateTransformOverlay() {
        if (!state.clips.length || !state.selectedClipUid) {
            selBoxEl.style.display = "none";
            return;
        }
        const hit = lastRenderedBoxes.find((b) => b.clip.uid === state.selectedClipUid);
        if (!hit) {
            selBoxEl.style.display = "none";
            return;
        }
        const disp = getStageCanvasDisplayRect();
        const x = disp.left + hit.x * disp.scale;
        const y = disp.top + hit.y * disp.scale;
        const w = Math.max(12, hit.w * disp.scale);
        const h = Math.max(12, hit.h * disp.scale);
        selBoxEl.style.display = "block";
        selBoxEl.style.left = `${x}px`;
        selBoxEl.style.top = `${y}px`;
        selBoxEl.style.width = `${w}px`;
        selBoxEl.style.height = `${h}px`;
    }

    function drawTextLayer(ctx2d, clip, cw, ch, previewScale) {
        const rawText = String(clip.text || "");
        if (!rawText.trim()) return null;
        const sc = clampNum(clip.scale, 0.05, 4.0, 1.0);
        const pxSize = Math.max(6, clampNum(clip.fontSize, 8, 600, 64) * previewScale);
        const sw = Math.max(0, clampNum(clip.strokeWidth, 0, 40, 3) * previewScale);
        const align = clip.textAlign === "left" || clip.textAlign === "right" ? clip.textAlign : "center";
        const bgOp = clampNum(clip.bgOpacity, 0, 1, 0);
        const fontFam = getCanvasFontFamily(clip.fontPath, clip.fontFamily, () => {
            drawCompositeMonitor();
        });

        ctx2d.save();
        ctx2d.font = `${pxSize}px ${fontFam}`;
        const lines = rawText.split(/\r?\n/);
        const lineH = pxSize * 1.22;
        let maxW = 1;
        for (const ln of lines) {
            const m = ctx2d.measureText(ln || " ");
            if (m.width > maxW) maxW = m.width;
        }
        const textBlockH = Math.max(pxSize, lines.length * lineH);
        const padX = Math.max(6 * previewScale, sw + (bgOp > 0.001 ? pxSize * 0.35 : 4 * previewScale));
        const padY = Math.max(6 * previewScale, sw + (bgOp > 0.001 ? pxSize * 0.22 : 4 * previewScale));
        const boxW = maxW + padX * 2;
        const boxH = textBlockH + padY * 2;

        const cx = cw * 0.5 + (clip.posX || 0) * cw;
        const cy = ch * 0.5 + (clip.posY || 0) * ch;

        ctx2d.translate(cx, cy);
        ctx2d.scale(sc, sc);

        if (bgOp > 0.001) {
            ctx2d.save();
            ctx2d.globalAlpha *= bgOp;
            ctx2d.fillStyle = clip.bgColor || "#000000";
            const rad = Math.min(boxH * 0.25, pxSize * 0.18);
            const x0 = -boxW * 0.5;
            const y0 = -boxH * 0.5;
            if (typeof ctx2d.roundRect === "function") {
                ctx2d.beginPath();
                ctx2d.roundRect(x0, y0, boxW, boxH, rad);
                ctx2d.fill();
            } else {
                ctx2d.fillRect(x0, y0, boxW, boxH);
            }
            ctx2d.restore();
        }

        ctx2d.textBaseline = "middle";
        ctx2d.textAlign = align;
        ctx2d.lineJoin = "round";
        const anchorX = align === "left" ? (-boxW * 0.5 + padX) : (align === "right" ? (boxW * 0.5 - padX) : 0);
        const startY = -textBlockH * 0.5 + lineH * 0.5;

        for (let i = 0; i < lines.length; i++) {
            const ly = startY + i * lineH;
            if (sw > 0) {
                ctx2d.lineWidth = sw * 2;
                ctx2d.strokeStyle = clip.strokeColor || "#000000";
                ctx2d.strokeText(lines[i], anchorX, ly);
            }
            ctx2d.fillStyle = clip.textColor || "#ffffff";
            ctx2d.fillText(lines[i], anchorX, ly);
        }
        ctx2d.restore();

        const finalW = boxW * sc;
        const finalH = boxH * sc;
        return {
            clip,
            x: cx - finalW * 0.5,
            y: cy - finalH * 0.5,
            w: finalW,
            h: finalH,
            cx,
            cy,
            cw,
            ch,
        };
    }

    function drawCompositeMonitor() {
        const stats = computeTimelineStats();
        const hasAnyClip = state.clips.length > 0;
        lastRenderedBoxes = [];
        if (!hasAnyClip) {
            stagePlaceholder.style.display = "block";
            monitorCanvas.style.display = "none";
            stageHud.style.display = "none";
            selBoxEl.style.display = "none";
            return;
        }

        stagePlaceholder.style.display = "none";
        monitorCanvas.style.display = "block";

        const { ow, oh } = getMonitorOutputDims();
        const maxSide = Math.max(ow, oh);
        const previewScale = maxSide > 960 ? (960 / maxSide) : 1.0;
        const cw = Math.max(64, Math.round(ow * previewScale));
        const ch = Math.max(64, Math.round(oh * previewScale));
        if (monitorCanvas.width !== cw || monitorCanvas.height !== ch) {
            monitorCanvas.width = cw;
            monitorCanvas.height = ch;
        }
        if (!monitorCtx) return;

        monitorCtx.save();
        monitorCtx.globalAlpha = 1.0;
        monitorCtx.fillStyle = "#000000";
        monitorCtx.fillRect(0, 0, cw, ch);

        const fitMethod = String(wMethod?.value || "crop").toLowerCase();
        const activeHits = getActiveClipsAtTime(globalTimeSec);

        for (const h of activeHits) {
            const c = h.clip;
            const op = clampNum(c.opacity, 0, 1, 1);
            if (op <= 0.001) continue;

            const bMode = normalizeBlendMode(c.blendMode);
            const bmDef = BLEND_MODE_MAP.get(bMode) || BLEND_MODES[0];

            let drawLayerTo = null;
            let clipBox = null;

            if (c.mediaType === "text") {
                drawLayerTo = (ctx2d) => {
                    const b = drawTextLayer(ctx2d, c, cw, ch, previewScale);
                    if (b) clipBox = b;
                };
            } else {
                const el = ensureMediaElement(c);
                if (!el) continue;

                const isImg = c.mediaType === "image";
                const srcW = isImg ? el.naturalWidth : el.videoWidth;
                const srcH = isImg ? el.naturalHeight : el.videoHeight;
                if (!srcW || !srcH) continue;
                if (!isImg && el.readyState < 2) continue;

                const sc = clampNum(c.scale, 0.05, 4.0, 1.0);
                const targetW = cw * sc;
                const targetH = ch * sc;
                const dstLeft = (cw - targetW) * 0.5 + (c.posX || 0) * cw;
                const dstTop = (ch - targetH) * 0.5 + (c.posY || 0) * ch;
                clipBox = {
                    clip: c,
                    x: dstLeft,
                    y: dstTop,
                    w: targetW,
                    h: targetH,
                    cx: dstLeft + targetW * 0.5,
                    cy: dstTop + targetH * 0.5,
                    cw,
                    ch,
                };

                drawLayerTo = (ctx2d) => {
                    if (fitMethod === "resize" || fitMethod === "stretch") {
                        ctx2d.drawImage(el, 0, 0, srcW, srcH, dstLeft, dstTop, targetW, targetH);
                    } else if (fitMethod === "pad") {
                        const s = Math.min(targetW / srcW, targetH / srcH);
                        const dw = srcW * s;
                        const dh = srcH * s;
                        const dx = dstLeft + (targetW - dw) * 0.5;
                        const dy = dstTop + (targetH - dh) * 0.5;
                        ctx2d.drawImage(el, 0, 0, srcW, srcH, dx, dy, dw, dh);
                    } else {
                        const s = Math.max(targetW / srcW, targetH / srcH);
                        const cropW = targetW / s;
                        const cropH = targetH / s;
                        const sx = (srcW - cropW) * 0.5;
                        const sy = (srcH - cropH) * 0.5;
                        ctx2d.drawImage(el, sx, sy, cropW, cropH, dstLeft, dstTop, targetW, targetH);
                    }
                };
            }

            const colorFilterStr = c.mediaType !== "text" ? ensureClipSvgFilter(c) : "none";

            if (bMode === "subtract" && scratchCtx) {
                if (scratchCanvas.width !== cw || scratchCanvas.height !== ch) {
                    scratchCanvas.width = cw;
                    scratchCanvas.height = ch;
                }
                scratchCtx.clearRect(0, 0, cw, ch);
                scratchCtx.save();
                scratchCtx.globalAlpha = op;
                scratchCtx.filter = colorFilterStr;
                drawLayerTo(scratchCtx);
                scratchCtx.restore();

                try {
                    const dstImg = monitorCtx.getImageData(0, 0, cw, ch);
                    const srcImg = scratchCtx.getImageData(0, 0, cw, ch);
                    const d = dstImg.data;
                    const s = srcImg.data;
                    for (let p = 0; p < d.length; p += 4) {
                        const a = s[p + 3] * (1 / 255);
                        if (a <= 0) continue;
                        d[p] = Math.max(0, Math.round(d[p] - s[p] * a));
                        d[p + 1] = Math.max(0, Math.round(d[p + 1] - s[p + 1] * a));
                        d[p + 2] = Math.max(0, Math.round(d[p + 2] - s[p + 2] * a));
                    }
                    monitorCtx.putImageData(dstImg, 0, 0);
                } catch {}
            } else {
                monitorCtx.save();
                monitorCtx.globalAlpha = op;
                monitorCtx.globalCompositeOperation = bmDef.canvasOp || "source-over";
                monitorCtx.filter = colorFilterStr;
                drawLayerTo(monitorCtx);
                monitorCtx.restore();
            }

            if (clipBox) {
                lastRenderedBoxes.push(clipBox);
            }
        }
        monitorCtx.restore();

        updateTransformOverlay();

        stageHud.style.display = "flex";
        if (activeHits.length === 0) {
            stageHudLeft.textContent = `Gap (Black) • ${ow}×${oh}`;
            stageHudRight.textContent = `${formatClock(globalTimeSec)} / ${formatClock(stats.totalSec)}`;
        } else {
            const topHit = activeHits[activeHits.length - 1];
            const layersTag = activeHits.length > 1 ? ` [${activeHits.length} layers]` : "";
            const tName = state.videoTracks[topHit.clip.trackIndex]?.name || `V${topHit.clip.trackIndex + 1}`;
            const labelName = topHit.clip.mediaType === "text"
                ? `T: ${(topHit.clip.text || "Text").split(/\r?\n/)[0].slice(0, 22)}`
                : topHit.clip.videoName;
            stageHudLeft.textContent = `${tName} • ${labelName}${layersTag} (${ow}×${oh})`;
            stageHudRight.textContent = `${formatClock(globalTimeSec)} / ${formatClock(stats.totalSec)}`;
        }
    }

    function syncVideosToTime(tSec, playing) {
        const activeHits = getActiveClipsAtTime(tSec);
        const activeUids = new Set(activeHits.map((h) => h.clip.uid));

        for (const [uid, el] of mediaElements.entries()) {
            if (el.tagName === "VIDEO" && !activeUids.has(uid)) {
                if (!el.paused) {
                    try { el.pause(); } catch {}
                }
            }
        }

        for (const h of activeHits) {
            const c = h.clip;
            const el = ensureMediaElement(c);
            if (!el || c.mediaType !== "video") continue;

            const trackMuted = Boolean(h.track?.muted);
            const clipMuted = Boolean(state.muted) || !state.origAudioEnabled || trackMuted || Boolean(c.audioMuted);
            el.muted = clipMuted;
            el.volume = clampNum(state.volume * state.origAudioGain * (c.audioGain ?? 1), 0, 1, 1);

            const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (c.duration || h.dur);
            const safeLocal = clampNum(h.localSec, 0, Math.max(0, dur - 0.01), 0);

            if (playing) {
                if (Math.abs((el.currentTime || 0) - safeLocal) > 0.18) {
                    try { el.currentTime = safeLocal; } catch {}
                }
                if (el.paused) {
                    el.play().catch(() => {});
                }
            } else {
                if (!el.paused) {
                    try { el.pause(); } catch {}
                }
                if (Math.abs((el.currentTime || 0) - safeLocal) > 0.002) {
                    try { el.currentTime = safeLocal; } catch {}
                }
            }
        }
        drawCompositeMonitor();
    }

    function stopMixAudio() {
        for (const tid of activeMixTimers) {
            window.clearTimeout(tid);
        }
        activeMixTimers = [];
        for (const a of activeMixAudios) {
            try {
                a.pause();
                a.removeAttribute("src");
            } catch {}
        }
        activeMixAudios = [];
    }

    function stopTimelinePlayback() {
        isPlayingTimeline = false;
        playSessionId++;
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        stopMixAudio();
        for (const el of mediaElements.values()) {
            if (el.tagName === "VIDEO" && !el.paused) {
                try { el.pause(); } catch {}
            }
        }
        playBtn.textContent = "▶";
        playBtn.style.borderColor = "#10b981";
        syncHeaderAndPlayhead();
        drawCompositeMonitor();
    }

    function startCustomAudioLayersFrom(startGlobalSec, sessionId) {
        stopMixAudio();
        for (const layer of state.audioLayers) {
            if (!layer.enabled || layer.gain <= 0) continue;
            const url = getLayerAudioUrl(layer);
            if (!url) continue;

            const a = new Audio(url);
            a.muted = Boolean(state.muted);
            a.volume = clampNum(layer.gain * state.volume, 0, 1, 1);
            a.loop = Boolean(layer.loop);

            const startLayerAudio = () => {
                if (sessionId !== playSessionId || !isPlayingTimeline) return;
                const aDur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : (layer.duration || 0);
                const trimS = aDur * layer.trimStart;
                const trimE = Math.max(trimS + 0.01, aDur * layer.trimEnd);
                const segLen = Math.max(0.05, trimE - trimS);

                if (startGlobalSec >= layer.offsetSec) {
                    const elapsed = startGlobalSec - layer.offsetSec;
                    if (!layer.loop && elapsed >= segLen) return;
                    const seekPos = trimS + (layer.loop ? (elapsed % segLen) : elapsed);
                    try { a.currentTime = clampNum(seekPos, 0, Math.max(0, aDur - 0.01), 0); } catch {}
                    a.play().catch(() => {});
                } else {
                    try { a.currentTime = trimS; } catch {}
                    const delayMs = Math.round((layer.offsetSec - startGlobalSec) * 1000);
                    const tid = window.setTimeout(() => {
                        if (sessionId === playSessionId && isPlayingTimeline) {
                            a.play().catch(() => {});
                        }
                    }, delayMs);
                    activeMixTimers.push(tid);
                }
            };

            if (a.readyState >= 1) {
                startLayerAudio();
            } else {
                a.addEventListener("loadedmetadata", startLayerAudio, { once: true });
                a.load();
            }
            activeMixAudios.push(a);
        }
    }

    function updatePlayheadOnly(stats = null) {
        const st = stats || computeTimelineStats();
        if (st.totalSec > 0) {
            const curFrame = Math.min(st.totalFrames, Math.floor(globalTimeSec * st.outFps) + 1);
            timeReadout.textContent = `${formatClock(globalTimeSec)} / ${formatClock(st.totalSec)} (${curFrame}/${st.totalFrames}f)`;
        } else {
            timeReadout.textContent = "0.00s / 0.00s";
        }
        const metrics = getTimelineLayoutMetrics(st);
        if (state.clips.length > 0 || state.audioLayers.length > 0) {
            globalPlayhead.style.display = "block";
            globalPlayhead.style.left = `${TRACK_HEADER_W + globalTimeSec * metrics.pxPerSec}px`;
        } else {
            globalPlayhead.style.display = "none";
        }
    }

    function playbackTick(nowTs) {
        if (!isPlayingTimeline) return;
        const stats = computeTimelineStats();
        if (stats.totalSec <= 0) {
            stopTimelinePlayback();
            return;
        }
        const dt = lastRafTs > 0 ? Math.min(0.1, Math.max(0, (nowTs - lastRafTs) / 1000)) : 0;
        lastRafTs = nowTs;
        globalTimeSec += dt;

        if (globalTimeSec >= stats.totalSec) {
            globalTimeSec = stats.totalSec;
            updatePlayheadOnly(stats);
            stopTimelinePlayback();
            return;
        }

        syncVideosToTime(globalTimeSec, true);
        updatePlayheadOnly(stats);
        rafId = requestAnimationFrame(playbackTick);
    }

    function startTimelinePlayback() {
        const stats = computeTimelineStats();
        if (stats.totalSec <= 0) return;
        if (globalTimeSec >= stats.totalSec - 0.03) {
            globalTimeSec = 0;
        }
        isPlayingTimeline = true;
        playSessionId++;
        const sid = playSessionId;
        playBtn.textContent = "❚❚";
        playBtn.style.borderColor = "#f59e0b";

        startCustomAudioLayersFrom(globalTimeSec, sid);
        syncVideosToTime(globalTimeSec, true);
        lastRafTs = performance.now();
        rafId = requestAnimationFrame(playbackTick);
    }

    function seekGlobalTimeline(targetSec) {
        const stats = computeTimelineStats();
        const maxT = Math.max(stats.totalSec, stats.displaySec);
        globalTimeSec = clampNum(targetSec, 0, Math.max(0, maxT), 0);
        syncVideosToTime(globalTimeSec, false);
        syncHeaderAndPlayhead();
    }

    function stepTimelineFrame(deltaFrames) {
        if (isPlayingTimeline) stopTimelinePlayback();
        const stats = computeTimelineStats();
        if (stats.totalSec <= 0) return;
        const fps = Math.max(1, stats.outFps);
        const maxFrameIdx = Math.max(0, stats.totalFrames - 1);
        const curIdx = clampNum(Math.floor(globalTimeSec * fps + 1e-4), 0, maxFrameIdx, 0);
        const nextIdx = clampNum(curIdx + deltaFrames, 0, maxFrameIdx, 0);
        const targetSec = nextIdx === 0 ? 0 : Math.min(Math.max(0, stats.totalSec - 0.0005), (nextIdx + 0.001) / fps);
        seekGlobalTimeline(targetSec);
    }

    function syncInspectorBar() {
        const clip = getSelectedClip();
        if (!clip) {
            inspectorBar.style.display = "none";
            return;
        }
        inspectorBar.style.display = "flex";
        const tName = state.videoTracks[clip.trackIndex]?.name || `V${clip.trackIndex + 1}`;
        const icon = clip.mediaType === "text" ? "T" : (clip.mediaType === "image" ? "🖼" : "🎬");
        const dispTitle = clip.mediaType === "text"
            ? ((clip.text || "Text").split(/\r?\n/)[0] || "Text")
            : (clip.videoName || "Clip");
        inspTag.textContent = `${tName} ${icon} ${dispTitle}`;
        inspTag.title = `${tName}: ${dispTitle}`;

        selClipBlend.value = normalizeBlendMode(clip.blendMode);
        if (document.activeElement !== inpClipStart) inpClipStart.value = Number(clip.startSec || 0).toFixed(2);
        const effDur = getClipEffectiveDuration(clip);
        if (document.activeElement !== inpClipDur) inpClipDur.value = effDur.toFixed(2);
        inpClipDur.disabled = false;
        fClipDur.style.opacity = "1";
        fClipDur.title = clip.mediaType === "video"
            ? "Video trimmed duration in seconds — adjusts Out point (drag horizontally)"
            : "Display duration in seconds (drag horizontally)";

        if (document.activeElement !== inpClipOp) inpClipOp.value = String(Math.round((clip.opacity ?? 1) * 100));
        if (document.activeElement !== inpClipScale) inpClipScale.value = String(Math.round((clip.scale ?? 1) * 100));
        if (document.activeElement !== inpClipX) inpClipX.value = String(Math.round((clip.posX ?? 0) * 100));
        if (document.activeElement !== inpClipY) inpClipY.value = String(Math.round((clip.posY ?? 0) * 100));

        if (clip.mediaType === "text") {
            textInspBox.style.display = "flex";
            if (document.activeElement !== inpClipText) inpClipText.value = clip.text || "";
            if (document.activeElement !== selClipFont) {
                populateFontSelect(inpFontSearch.value, clip.fontPath || "");
            }
            if (document.activeElement !== inpTextSize) inpTextSize.value = String(Math.round(clip.fontSize || 64));
            selTextAlign.value = clip.textAlign || "center";
            inpTextColor.value = clip.textColor || "#ffffff";
            inpStrokeColor.value = clip.strokeColor || "#000000";
            if (document.activeElement !== inpStrokeWidth) inpStrokeWidth.value = String(Math.round(clip.strokeWidth ?? 3));
            inpBgColor.value = clip.bgColor || "#000000";
            if (document.activeElement !== inpBgOp) inpBgOp.value = String(Math.round((clip.bgOpacity ?? 0) * 100));
            colorInspBox.style.display = "none";
        } else {
            textInspBox.style.display = "none";
            colorInspBox.style.display = "flex";
            const cfg = normalizeColorConfig(clip.color);
            clip.color = cfg;
            const colActive = isColorConfigActive(cfg);

            colorInspBody.style.display = colorInspOpen ? "flex" : "none";
            colorInspToggleBtn.textContent = `${colorInspOpen ? "▾" : "▸"} 🎨 Color`;
            colorInspToggleBtn.style.borderColor = colActive ? "#f59e0b" : (colorInspOpen ? "#38bdf8" : "#334155");
            colorInspToggleBtn.style.color = colActive ? "#fcd34d" : (colorInspOpen ? "#7dd3fc" : "#cbd5e1");
            colorInspToggleBtn.style.background = colActive ? "rgba(245, 158, 11, 0.18)" : "#1b2330";

            colorInspEnableBtn.textContent = cfg.enabled ? "ON" : "OFF";
            colorInspEnableBtn.style.borderColor = cfg.enabled ? "#f59e0b" : "#475569";
            colorInspEnableBtn.style.background = cfg.enabled ? "rgba(245, 158, 11, 0.22)" : "#1b2330";
            colorInspEnableBtn.style.color = cfg.enabled ? "#fcd34d" : "#94a3b8";

            for (const def of COLOR_SLIDER_DEFS) {
                const ref = colorInspRefs.get(def.key);
                if (!ref) continue;
                const v = Number(cfg[def.key]);
                if (document.activeElement !== ref.slider) ref.slider.value = String(v);
                ref.valEl.textContent = def.fmt(v);
                const isMod = Math.abs(v - def.def) > 1e-4;
                ref.valEl.style.color = isMod ? "#fcd34d" : "#94a3b8";
                ref.lblEl.style.color = isMod ? "#e2e8f0" : "#8fa1bc";
            }
        }
    }

    function syncHeaderAndPlayhead() {
        zoomFitBtn.style.borderColor = state.zoomPxPerSec === 0 ? "#38bdf8" : "#38465e";
        zoomFitBtn.style.color = state.zoomPxPerSec === 0 ? "#7dd3fc" : "#e2e8f0";

        speakerBtn.textContent = state.muted || state.volume === 0 ? "🔇" : "🔊";
        volSlider.value = String(Math.round(state.volume * 100));

        const curMult = Math.max(1, Math.round(Number(wMult?.value ?? 32)));
        inpWidth.step = String(curMult);
        inpHeight.step = String(curMult);
        if (document.activeElement !== inpWidth) inpWidth.value = String(Number(wWidth?.value ?? 0));
        if (document.activeElement !== inpHeight) inpHeight.value = String(Number(wHeight?.value ?? 0));
        if (document.activeElement !== inpMult) inpMult.value = String(curMult);
        if (document.activeElement !== inpFps) inpFps.value = String(Number(wFps?.value ?? 24.0));
        selMethod.value = String(wMethod?.value ?? "crop");
        selResample.value = String(wResample?.value ?? "lanczos");

        const stats = computeTimelineStats();
        totalSummarySpan.textContent = `${stats.totalSec.toFixed(2)}s (${stats.totalFrames}f @ ${stats.outFps.toFixed(1)}fps) • ${stats.activeCount} clip${stats.activeCount === 1 ? "" : "s"}`;

        if (stats.totalSec > 0) {
            const curFrame = Math.min(stats.totalFrames, Math.floor(globalTimeSec * stats.outFps) + 1);
            timeReadout.textContent = `${formatClock(globalTimeSec)} / ${formatClock(stats.totalSec)} (${curFrame}/${stats.totalFrames}f)`;
        } else {
            timeReadout.textContent = "0.00s / 0.00s";
        }

        const metrics = getTimelineLayoutMetrics(stats);
        if (state.clips.length > 0 || state.audioLayers.length > 0) {
            globalPlayhead.style.display = "block";
            globalPlayhead.style.left = `${TRACK_HEADER_W + globalTimeSec * metrics.pxPerSec}px`;
        } else {
            globalPlayhead.style.display = "none";
        }
        syncInspectorBar();
    }

    function highlightSelectedClipBlock() {
        const blocks = timelineInner.querySelectorAll("[data-clip-uid]");
        blocks.forEach((b) => {
            const uid = b.dataset.clipUid;
            const c = state.clips.find((x) => x.uid === uid);
            if (!c) return;
            const isSel = uid === state.selectedClipUid;
            const baseCol = c.mediaType === "text" ? "#0f766e" : (c.mediaType === "image" ? "#6d28d9" : "#2f3d56");
            b.style.borderColor = isSel ? "#38bdf8" : (c.bypass ? "#334155" : baseCol);
            b.style.zIndex = isSel ? "8" : "4";
        });
        updateTransformOverlay();
    }

    // =========================================================================
    // Filmstrip / Image Thumbnail Renderer for Clip Blocks
    // =========================================================================
    async function renderClipStripCanvas(clip, canvasEl, widthPx, heightPx) {
        if (!clip || !canvasEl) return;
        const jobId = (filmstripJobIds.get(clip.uid) || 0) + 1;
        filmstripJobIds.set(clip.uid, jobId);

        const cw = Math.max(24, Math.floor(widthPx));
        const ch = Math.max(20, Math.floor(heightPx));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const backingW = Math.min(MAX_CANVAS_BACKING_PX, Math.max(24, Math.floor(cw * dpr)));
        const backingH = Math.min(MAX_CANVAS_BACKING_PX, Math.max(20, Math.floor(ch * dpr)));
        canvasEl.width = backingW;
        canvasEl.height = backingH;
        const ctx = canvasEl.getContext("2d");
        if (!ctx) return;

        ctx.save();
        ctx.scale(backingW / cw, backingH / ch);
        ctx.clearRect(0, 0, cw, ch);

        if (clip.mediaType === "text") {
            ctx.fillStyle = "#102826";
            ctx.fillRect(0, 0, cw, ch);
            ctx.restore();
            return;
        }

        if (clip.filmstrip === false) {
            ctx.fillStyle = clip.mediaType === "image" ? "#1d1530" : "#121a28";
            ctx.fillRect(0, 0, cw, ch);
            ctx.restore();
            return;
        }

        const url = getClipPreviewUrl(clip);
        if (!url) {
            ctx.restore();
            return;
        }

        if (clip.mediaType === "image" || clip.mediaType === "text") {
            const img = ensureMediaElement(clip);
            const drawTiled = () => {
                if (filmstripJobIds.get(clip.uid) !== jobId || clip.filmstrip === false) return;
                if (!img || !img.naturalWidth || !img.naturalHeight) return;
                const baseThumbW = Math.max(24, Math.round(ch * (img.naturalWidth / img.naturalHeight)));
                const count = clampNum(Math.ceil(cw / baseThumbW), 1, 64, 1);
                const drawW = cw / count;
                for (let i = 0; i < count; i++) {
                    try {
                        ctx.drawImage(img, i * drawW, 0, drawW, ch);
                    } catch {}
                }
            };
            if (img && img.complete && img.naturalWidth > 0) {
                drawTiled();
            } else if (img) {
                img.addEventListener("load", drawTiled, { once: true });
            }
            ctx.restore();
            return;
        }

        const count = clampNum(Math.ceil(cw / 56), 1, 20, 4);
        const cacheKey = `${url}|${Number(clip.trimStart || 0).toFixed(4)}|${Number(clip.trimEnd || 1).toFixed(4)}|${count}`;
        const cachedStrip = filmstripCanvasCache.get(cacheKey);
        if (cachedStrip) {
            // Refresh LRU recency
            filmstripCanvasCache.delete(cacheKey);
            filmstripCanvasCache.set(cacheKey, cachedStrip);
            try {
                ctx.drawImage(cachedStrip, 0, 0, cw, ch);
            } catch {}
            ctx.restore();
            return;
        }

        const cellW = cw / count;
        for (let i = 0; i < count; i++) {
            ctx.fillStyle = i % 2 === 0 ? "#131924" : "#18202e";
            ctx.fillRect(i * cellW, 0, cellW, ch);
        }

        const sampler = document.createElement("video");
        sampler.muted = true;
        sampler.playsInline = true;
        sampler.preload = "auto";
        sampler.crossOrigin = "anonymous";
        sampler.src = url;

        await new Promise((resolve) => {
            if (sampler.readyState >= 1) return resolve();
            sampler.addEventListener("loadedmetadata", () => resolve(), { once: true });
            sampler.addEventListener("error", () => resolve(), { once: true });
            window.setTimeout(resolve, 1500);
        });

        const dur = sampler.duration;
        if (Number.isFinite(dur) && dur > 0) {
            const needLayoutRefresh = !clip.duration || Math.abs(clip.duration - dur) > 0.05;
            if (needLayoutRefresh) {
                clip.duration = dur;
                clip.width = sampler.videoWidth || clip.width;
                clip.height = sampler.videoHeight || clip.height;
                resolveTrackOverlaps(state.clips, clip.trackIndex);
                persistSilent();
                sampler.removeAttribute("src");
                ctx.restore();
                renderTimeline();
                return;
            }
            const offCellW = 72;
            const offH = 56;
            const offCanvas = document.createElement("canvas");
            offCanvas.width = count * offCellW;
            offCanvas.height = offH;
            const offCtx = offCanvas.getContext("2d");
            let completedAll = true;

            const t0 = dur * clip.trimStart;
            const t1 = Math.max(t0 + 0.01, dur * clip.trimEnd);
            for (let i = 0; i < count; i++) {
                if (filmstripJobIds.get(clip.uid) !== jobId || clip.filmstrip === false) {
                    completedAll = false;
                    break;
                }
                const ts = clampNum(t0 + ((i + 0.5) / count) * (t1 - t0), 0, Math.max(0, dur - 0.01), 0);
                sampler.currentTime = ts;
                await new Promise((resolve) => {
                    sampler.addEventListener("seeked", () => resolve(), { once: true });
                    sampler.addEventListener("error", () => resolve(), { once: true });
                    window.setTimeout(resolve, 450);
                });
                if (filmstripJobIds.get(clip.uid) !== jobId || clip.filmstrip === false) {
                    completedAll = false;
                    break;
                }
                try {
                    ctx.drawImage(sampler, i * cellW, 0, cellW, ch);
                    if (offCtx) offCtx.drawImage(sampler, i * offCellW, 0, offCellW, offH);
                } catch {}
            }
            if (completedAll && offCtx) {
                filmstripCanvasCache.set(cacheKey, offCanvas);
                if (filmstripCanvasCache.size > 48) {
                    const oldestKey = filmstripCanvasCache.keys().next().value;
                    if (oldestKey !== undefined) filmstripCanvasCache.delete(oldestKey);
                }
            }
        }
        sampler.removeAttribute("src");
        ctx.restore();
    }

    // Helper: bind click + drag scrubbing on any lane background using scale-compensated coordinates
    function bindLaneScrub(laneEl, pxPerSec, requireSelfTarget = false) {
        laneEl.addEventListener("pointerdown", (e) => {
            if (requireSelfTarget && e.target !== laneEl) return;
            e.stopPropagation();
            e.preventDefault();
            if (isPlayingTimeline) stopTimelinePlayback();
            try { laneEl.setPointerCapture(e.pointerId); } catch {}
            const scrubAt = (ev) => {
                const x = Math.max(0, getLocalX(laneEl, ev.clientX));
                seekGlobalTimeline(x / pxPerSec);
            };
            scrubAt(e);
            const onMove = (ev) => scrubAt(ev);
            const onUp = (ev) => {
                try { laneEl.releasePointerCapture(ev.pointerId); } catch {}
                laneEl.removeEventListener("pointermove", onMove);
                laneEl.removeEventListener("pointerup", onUp);
                laneEl.removeEventListener("pointercancel", onUp);
            };
            laneEl.addEventListener("pointermove", onMove);
            laneEl.addEventListener("pointerup", onUp);
            laneEl.addEventListener("pointercancel", onUp);
        });
    }

    // =========================================================================
    // Render Multi-Track Free Timeline
    // =========================================================================
    function renderTimeline() {
        timelineInner.innerHTML = "";
        const stats = computeTimelineStats();
        const metrics = getTimelineLayoutMetrics(stats);
        const { laneW, totalRowW, pxPerSec } = metrics;
        lastMeasuredVpW = Math.floor(timelineViewport.clientWidth || 0);
        timelineInner.style.width = `${totalRowW}px`;

        const makeRow = (heightCss, borderBottom = true) => {
            const r = document.createElement("div");
            r.style.cssText = `
                display: flex;
                align-items: stretch;
                width: ${totalRowW}px;
                height: ${heightCss};
                ${borderBottom ? "border-bottom: 1px solid #222c3e;" : ""}
                flex-shrink: 0;
                box-sizing: border-box;
            `;
            return r;
        };

        const makeStickyHeader = (bg = "#141a24") => {
            const h = document.createElement("div");
            h.style.cssText = `
                position: sticky;
                left: 0;
                z-index: 20;
                width: ${TRACK_HEADER_W}px;
                min-width: ${TRACK_HEADER_W}px;
                box-sizing: border-box;
                background: ${bg};
                border-right: 1px solid #2b3446;
                padding: 2px 4px;
                display: flex;
                flex-direction: column;
                justify-content: center;
                gap: 2px;
                flex-shrink: 0;
            `;
            return h;
        };

        // ---------------------------------------------------------------------
        // ROW 0: Time Ruler
        // ---------------------------------------------------------------------
        const rulerRow = makeRow("18px");
        const rulerHdr = makeStickyHeader("#161d28");
        rulerHdr.innerHTML = `<span style="font-size:8.5px;font-weight:700;color:#8fa1bc;">TIMELINE</span>`;

        const rulerLane = document.createElement("div");
        rulerLane.title = "Click or drag to scrub global playhead";
        rulerLane.style.cssText = `
            position: relative;
            width: ${laneW}px;
            height: 18px;
            background: #10151f;
            cursor: ew-resize;
            overflow: hidden;
        `;

        const rulerCanvas = document.createElement("canvas");
        rulerCanvas.style.cssText = "position:absolute;top:0;left:0;height:18px;pointer-events:none;";
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const rulerSteps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600];
        let majorStep = rulerSteps[rulerSteps.length - 1];
        for (const s of rulerSteps) {
            if (s * pxPerSec >= 52) {
                majorStep = s;
                break;
            }
        }
        const minorDiv = (majorStep === 15 || majorStep === 30) ? 3 : (majorStep === 60 || majorStep === 120) ? 4 : 5;
        const minorStep = majorStep / minorDiv;
        const formatRulerLabel = (secVal) => {
            if (majorStep < 1) return `${secVal.toFixed(1)}s`;
            const s = Math.round(secVal);
            if (s < 60) return `${s}s`;
            const h = Math.floor(s / 3600);
            const m = Math.floor((s % 3600) / 60);
            const rem = s % 60;
            if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
            return `${m}:${String(rem).padStart(2, "0")}`;
        };

        const drawRulerViewport = () => {
            if (activeRulerRedraw !== drawRulerViewport) return;
            const visibleLaneW = Math.max(metrics.fitLaneW, Math.floor((timelineViewport.clientWidth || 0) - TRACK_HEADER_W));
            const viewW = Math.min(laneW, Math.min(Math.floor(MAX_CANVAS_BACKING_PX / dpr), Math.max(160, visibleLaneW + 64)));
            const maxScrollX = Math.max(0, laneW - viewW);
            const scrollX = Math.max(0, Math.min(maxScrollX, Math.floor(timelineViewport.scrollLeft || 0)));

            rulerCanvas.style.left = `${scrollX}px`;
            rulerCanvas.style.width = `${viewW}px`;
            const targetW = Math.max(1, Math.floor(viewW * dpr));
            const targetH = Math.max(1, Math.floor(18 * dpr));
            if (rulerCanvas.width !== targetW || rulerCanvas.height !== targetH) {
                rulerCanvas.width = targetW;
                rulerCanvas.height = targetH;
            }
            const rCtx = rulerCanvas.getContext("2d");
            if (!rCtx) return;

            rCtx.save();
            rCtx.scale(dpr, dpr);
            rCtx.clearRect(0, 0, viewW, 18);
            rCtx.font = "8.5px system-ui, sans-serif";
            rCtx.fillStyle = "#8fa1bc";

            const safePps = Math.max(MIN_ZOOM_PX_PER_SEC, pxPerSec);
            const startSec = Math.max(0, (scrollX - 64) / safePps);
            const endSec = (scrollX + viewW + 64) / safePps;
            const kStart = Math.max(0, Math.floor(startSec / minorStep));
            const kEnd = Math.ceil(endSec / minorStep);

            for (let k = kStart; k <= kEnd; k++) {
                const t = k * minorStep;
                const globalX = t * pxPerSec;
                if (globalX > laneW) break;
                const localX = Math.round(globalX - scrollX) + 0.5;
                if (localX < -60) continue;
                if (localX > viewW + 2) break;
                const isMajor = (k % minorDiv) === 0;
                rCtx.strokeStyle = isMajor ? "#475569" : "#243044";
                rCtx.beginPath();
                rCtx.moveTo(localX, isMajor ? 7 : 13);
                rCtx.lineTo(localX, 18);
                rCtx.stroke();
                if (isMajor) {
                    rCtx.fillText(formatRulerLabel(t), localX + 2, 9);
                }
            }
            rCtx.restore();
        };

        rulerLane.appendChild(rulerCanvas);
        bindLaneScrub(rulerLane, pxPerSec, false);

        rulerRow.append(rulerHdr, rulerLane);
        timelineInner.appendChild(rulerRow);
        activeRulerRedraw = drawRulerViewport;
        drawRulerViewport();

        // ---------------------------------------------------------------------
        // VIDEO / IMAGE / TEXT LAYER TRACKS (Top = V1 Base/最下層 down to Vn Overlay/最前面)
        // ---------------------------------------------------------------------
        const vLaneRefs = []; // { trackIdx, laneEl }
        const vRowRefs = []; // { trackIdx, rowEl }
        const a0SegByUid = new Map(); // uid -> DOM element for synced trim gray-out

        const reorderVideoTrack = (fromIdx, toIdx) => {
            const maxIdx = state.videoTracks.length - 1;
            const src = Math.max(0, Math.min(maxIdx, fromIdx));
            const dst = Math.max(0, Math.min(maxIdx, toIdx));
            if (src === dst) return;
            if (isPlayingTimeline) stopTimelinePlayback();
            const [moved] = state.videoTracks.splice(src, 1);
            state.videoTracks.splice(dst, 0, moved);
            for (const c of state.clips) {
                if (c.trackIndex === src) {
                    c.trackIndex = dst;
                } else if (src < dst && c.trackIndex > src && c.trackIndex <= dst) {
                    c.trackIndex -= 1;
                } else if (src > dst && c.trackIndex >= dst && c.trackIndex < src) {
                    c.trackIndex += 1;
                }
            }
            state.videoTracks.forEach((tr, i) => { tr.name = `V${i + 1}`; });
            persistEdit();
            renderTimeline();
            drawCompositeMonitor();
        };

        for (let tIdx = 0; tIdx < state.videoTracks.length; tIdx++) {
            const track = state.videoTracks[tIdx];
            const trackClips = state.clips.filter((c) => c.trackIndex === tIdx);
            const hasFilmstripOnTrack = trackClips.some((c) => c.mediaType !== "text" && c.filmstrip !== false);
            const trackH = trackClips.length === 0 ? 34 : (hasFilmstripOnTrack ? 50 : 34);
            const tRow = makeRow(`${trackH}px`);
            const tHdr = makeStickyHeader(tIdx === 0 ? "#131b27" : "#16192a");
            vRowRefs.push({ trackIdx: tIdx, rowEl: tRow });

            const hTop = document.createElement("div");
            hTop.style.cssText = "display:flex;align-items:center;gap:3px;";

            const canReorder = state.videoTracks.length > 1;
            const dragGrip = document.createElement("span");
            dragGrip.textContent = "⋮⋮";
            dragGrip.title = canReorder ? "Drag to reorder layer (top = background, bottom = foreground)" : "Layer grip";
            dragGrip.style.cssText = `
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 12px;
                height: 16px;
                font-size: 10px;
                line-height: 1;
                letter-spacing: -1.5px;
                color: ${canReorder ? "#8fa1bc" : "#3b475e"};
                cursor: ${canReorder ? "grab" : "default"};
                flex-shrink: 0;
                user-select: none;
            `;
            dragGrip.addEventListener("pointerdown", (e) => {
                e.stopPropagation();
                if (!canReorder || e.button !== 0) return;
                e.preventDefault();
                try { dragGrip.setPointerCapture(e.pointerId); } catch {}

                dragGrip.style.cursor = "grabbing";
                dragGrip.style.color = "#38bdf8";
                tRow.style.opacity = "0.52";
                tHdr.style.outline = "1px solid #38bdf8";

                const dropGuide = document.createElement("div");
                dropGuide.style.cssText = `
                    position: absolute;
                    left: 0;
                    right: 0;
                    height: 2px;
                    background: #38bdf8;
                    box-shadow: 0 0 6px #38bdf8;
                    pointer-events: none;
                    z-index: 45;
                    display: none;
                `;
                timelineInner.appendChild(dropGuide);

                let insertSlot = tIdx;

                const updateGuide = (clientY) => {
                    const innerRect = timelineInner.getBoundingClientRect();
                    const scale = getElementScale(timelineInner);
                    let slot = vRowRefs.length;
                    let guideScreenY = 0;

                    for (let i = 0; i < vRowRefs.length; i++) {
                        const r = vRowRefs[i].rowEl.getBoundingClientRect();
                        const midY = (r.top + r.bottom) * 0.5;
                        if (clientY < midY) {
                            slot = i;
                            guideScreenY = r.top;
                            break;
                        }
                        guideScreenY = r.bottom;
                    }
                    insertSlot = slot;
                    const localTop = (guideScreenY - innerRect.top) / Math.max(0.05, scale);
                    dropGuide.style.top = `${Math.max(0, Math.round(localTop) - 1)}px`;
                    dropGuide.style.display = "block";
                };

                updateGuide(e.clientY);

                const onMove = (ev) => {
                    updateGuide(ev.clientY);
                };

                const onUp = (ev) => {
                    dragGrip.style.cursor = "grab";
                    dragGrip.style.color = "#8fa1bc";
                    tRow.style.opacity = "1";
                    tHdr.style.outline = "";
                    dropGuide.remove();
                    try { dragGrip.releasePointerCapture(ev.pointerId); } catch {}
                    dragGrip.removeEventListener("pointermove", onMove);
                    dragGrip.removeEventListener("pointerup", onUp);
                    dragGrip.removeEventListener("pointercancel", onUp);

                    const toIdx = insertSlot > tIdx ? insertSlot - 1 : insertSlot;
                    if (toIdx !== tIdx) {
                        reorderVideoTrack(tIdx, toIdx);
                    }
                };

                dragGrip.addEventListener("pointermove", onMove);
                dragGrip.addEventListener("pointerup", onUp);
                dragGrip.addEventListener("pointercancel", onUp);
            });

            const tBadge = document.createElement("span");
            tBadge.textContent = track.name || `V${tIdx + 1}`;
            tBadge.style.cssText = `font-size:9.5px;font-weight:800;color:${tIdx === 0 ? "#38bdf8" : "#a5b4fc"};min-width:19px;`;

            const visBtn = document.createElement("button");
            visBtn.type = "button";
            visBtn.textContent = track.visible ? "👁" : "🚫";
            visBtn.title = track.visible ? "Hide track" : "Show track";
            visBtn.style.cssText = `
                height: 16px;
                min-width: 19px;
                padding: 0 2px;
                background: #1c2636;
                color: ${track.visible ? "#7dd3fc" : "#94a3b8"};
                border: 1px solid ${track.visible ? "#38bdf8" : "#334155"};
                border-radius: 2px;
                font-size: 8.5px;
                cursor: pointer;
            `;
            visBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            visBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                track.visible = !track.visible;
                persistEdit();
                renderTimeline();
                drawCompositeMonitor();
            });

            const tMuteBtn = document.createElement("button");
            tMuteBtn.type = "button";
            tMuteBtn.textContent = track.muted ? "🔇" : "🔊";
            tMuteBtn.title = "Mute / unmute audio for all video clips on this track";
            tMuteBtn.style.cssText = `
                height: 16px;
                min-width: 19px;
                padding: 0 2px;
                background: #1c2636;
                color: ${track.muted ? "#fca5a5" : "#6ee7b7"};
                border: 1px solid ${track.muted ? "#ef4444" : "#10b981"};
                border-radius: 2px;
                font-size: 8.5px;
                cursor: pointer;
            `;
            tMuteBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            tMuteBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                track.muted = !track.muted;
                persistEdit();
                renderTimeline();
            });

            hTop.append(dragGrip, tBadge, visBtn, tMuteBtn);

            if (state.videoTracks.length > 1) {
                const delTrackBtn = document.createElement("button");
                delTrackBtn.type = "button";
                delTrackBtn.textContent = "×";
                delTrackBtn.title = `Remove track ${track.name}`;
                delTrackBtn.style.cssText = "margin-left:auto;height:16px;min-width:16px;padding:0;background:rgba(48,20,29,0.9);color:#fca5a5;border:1px solid #57333d;border-radius:2px;font-size:9.5px;font-weight:700;cursor:pointer;";
                delTrackBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                delTrackBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (isPlayingTimeline) stopTimelinePlayback();
                    const targetIdx = Math.max(0, tIdx - 1);
                    for (const c of state.clips) {
                        if (c.trackIndex === tIdx) c.trackIndex = targetIdx;
                        else if (c.trackIndex > tIdx) c.trackIndex -= 1;
                    }
                    state.videoTracks.splice(tIdx, 1);
                    state.videoTracks.forEach((tr, i) => { tr.name = `V${i + 1}`; });
                    resolveTrackOverlaps(state.clips, targetIdx);
                    persistEdit();
                    renderTimeline();
                    drawCompositeMonitor();
                });
                hTop.appendChild(delTrackBtn);
            }

            if (trackH >= 44) {
                const tSub = document.createElement("div");
                tSub.textContent = tIdx === 0
                    ? `Base • ${trackClips.length} clip${trackClips.length === 1 ? "" : "s"}`
                    : `Overlay • ${trackClips.length} clip${trackClips.length === 1 ? "" : "s"}`;
                tSub.style.cssText = "font-size:8px;color:#64748b;";
                tHdr.append(hTop, tSub);
            } else {
                tHdr.append(hTop);
            }

            const tLane = document.createElement("div");
            tLane.dataset.vTrackIdx = String(tIdx);
            tLane.style.cssText = `
                position: relative;
                width: ${laneW}px;
                height: 100%;
                background: ${tIdx % 2 === 0 ? "#0a0e15" : "#0c101a"};
                opacity: ${track.visible ? "1" : "0.42"};
                box-sizing: border-box;
                overflow: hidden;
            `;
            vLaneRefs.push({ trackIdx: tIdx, laneEl: tLane });

            if (trackClips.length === 0) {
                const hint = document.createElement("div");
                hint.textContent = tIdx === 0
                    ? "Drop videos or images here (free drag, gaps allowed)"
                    : `Overlay layer ${track.name} — drop video/image or drag clip here`;
                hint.style.cssText = `
                    position: absolute;
                    inset: 4px 8px;
                    border: 1px dashed #253044;
                    border-radius: 4px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    color: #52627c;
                    font-size: 9.5px;
                    pointer-events: none;
                `;
                tLane.appendChild(hint);
            }

            // Clicking/dragging empty area in lane scrubs global playhead accurately
            bindLaneScrub(tLane, pxPerSec, true);

            // Drop files directly onto this track at scale-compensated timestamp
            tLane.addEventListener("dragover", (e) => {
                if (e.dataTransfer?.types?.includes("Files")) {
                    e.preventDefault();
                    e.stopPropagation();
                    tLane.style.background = "rgba(56, 189, 248, 0.12)";
                }
            });
            tLane.addEventListener("dragleave", () => {
                tLane.style.background = tIdx % 2 === 0 ? "#0a0e15" : "#0c101a";
            });
            tLane.addEventListener("drop", async (e) => {
                tLane.style.background = tIdx % 2 === 0 ? "#0a0e15" : "#0c101a";
                const files = e.dataTransfer?.files;
                if (!files || !files.length) return;
                e.preventDefault();
                e.stopPropagation();
                const localDropX = Math.max(0, getLocalX(tLane, e.clientX));
                const dropSec = Math.max(0, Math.round((localDropX / pxPerSec) * 20) / 20);
                await handleDroppedFiles(files, tIdx, dropSec);
            });

            // Render clips on this track
            for (const clip of trackClips) {
                const effDur = getClipEffectiveDuration(clip);
                const leftPx = Math.round(clip.startSec * pxPerSec);
                const blockW = Math.max(10, Math.round(effDur * pxPerSec));
                const isSel = clip.uid === state.selectedClipUid;
                const isImg = clip.mediaType === "image";
                const isTxt = clip.mediaType === "text";
                const isStatic = isImg || isTxt;
                const clipLabel = isTxt ? ((clip.text || "Text").split(/\r?\n/)[0] || "Text") : (clip.videoName || (isImg ? "Image" : "Video"));

                const block = document.createElement("div");
                block.dataset.clipUid = clip.uid;
                block.title = `${clipLabel} • Start: ${clip.startSec.toFixed(2)}s • Dur: ${effDur.toFixed(2)}s\nDrag body to move freely • Drag left/right edges to trim`;
                block.style.cssText = `
                    position: absolute;
                    top: 3px;
                    bottom: 3px;
                    left: ${leftPx}px;
                    width: ${blockW}px;
                    box-sizing: border-box;
                    background: ${isTxt ? "#102826" : (isImg ? "#1c1530" : "#141b27")};
                    border: 1.5px solid ${isSel ? "#38bdf8" : (clip.bypass ? "#334155" : (isTxt ? "#0f766e" : (isImg ? "#6d28d9" : "#2f3d56")))};
                    border-radius: 4px;
                    overflow: hidden;
                    opacity: ${clip.bypass ? "0.42" : "1"};
                    cursor: grab;
                    z-index: ${isSel ? "8" : "4"};
                `;

                const fsCanvas = document.createElement("canvas");
                fsCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
                block.appendChild(fsCanvas);

                const topOverlay = document.createElement("div");
                topOverlay.style.cssText = `
                    position: relative;
                    z-index: 4;
                    display: flex;
                    align-items: center;
                    gap: 3px;
                    padding: 2px 8px;
                    background: linear-gradient(180deg, rgba(8,12,18,0.88) 0%, rgba(8,12,18,0.45) 100%);
                `;

                const kindIcon = document.createElement("span");
                kindIcon.textContent = isTxt ? "T" : (isImg ? "🖼" : "🎬");
                kindIcon.style.cssText = `font-size:8.5px;font-weight:800;color:${isTxt ? "#5eead4" : "inherit"};flex-shrink:0;`;

                const titleEl = document.createElement("span");
                titleEl.dataset.clipTitleUid = clip.uid;
                titleEl.textContent = clipLabel;
                titleEl.style.cssText = "flex:1 1 0%;min-width:0;font-size:9px;font-weight:700;color:#e6ecf5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

                const microBtnCss = `
                    height: 14px;
                    min-width: 14px;
                    padding: 0 3px;
                    background: rgba(15,23,36,0.88);
                    color: #cbd5e1;
                    border: 1px solid #38465e;
                    border-radius: 2px;
                    font-size: 8px;
                    line-height: 1;
                    cursor: pointer;
                    flex-shrink: 0;
                `;

                topOverlay.append(kindIcon, titleEl);

                if (!isStatic) {
                    const fsOn = clip.filmstrip !== false;
                    const fsClipBtn = document.createElement("button");
                    fsClipBtn.type = "button";
                    fsClipBtn.textContent = "🎞";
                    fsClipBtn.title = fsOn ? "Filmstrip: ON (click to hide)" : "Filmstrip: OFF (click to show)";
                    fsClipBtn.style.cssText = microBtnCss + (fsOn ? "border-color:#38bdf8;color:#7dd3fc;" : "border-color:#38465e;color:#64748b;opacity:0.65;");
                    fsClipBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                    fsClipBtn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        clip.filmstrip = clip.filmstrip === false;
                        persistEdit();
                        renderTimeline();
                    });

                    const muteClipBtn = document.createElement("button");
                    muteClipBtn.type = "button";
                    muteClipBtn.textContent = clip.audioMuted ? "🔇" : "🔊";
                    muteClipBtn.title = "Mute / unmute clip audio";
                    muteClipBtn.style.cssText = microBtnCss + (clip.audioMuted ? "border-color:#ef4444;color:#fca5a5;" : "border-color:#10b981;color:#6ee7b7;");
                    muteClipBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                    muteClipBtn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        clip.audioMuted = !clip.audioMuted;
                        persistEdit();
                        renderTimeline();
                    });
                    topOverlay.append(fsClipBtn, muteClipBtn);
                }

                const bypClipBtn = document.createElement("button");
                bypClipBtn.type = "button";
                bypClipBtn.textContent = clip.bypass ? "OFF" : "ON";
                bypClipBtn.title = "Enable / bypass clip";
                bypClipBtn.style.cssText = microBtnCss + (clip.bypass ? "color:#94a3b8;" : "border-color:#38bdf8;color:#7dd3fc;");
                bypClipBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                bypClipBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    clip.bypass = !clip.bypass;
                    persistEdit();
                    renderTimeline();
                    drawCompositeMonitor();
                });

                const delClipBtn = document.createElement("button");
                delClipBtn.type = "button";
                delClipBtn.textContent = "×";
                delClipBtn.title = "Remove clip";
                delClipBtn.style.cssText = microBtnCss + "border-color:#57333d;color:#fca5a5;font-weight:800;";
                delClipBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                delClipBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (isPlayingTimeline) stopTimelinePlayback();
                    releaseClipMedia(clip.uid, true);
                    const cIdx = state.clips.indexOf(clip);
                    if (cIdx >= 0) state.clips.splice(cIdx, 1);
                    if (state.selectedClipUid === clip.uid) {
                        state.selectedClipUid = state.clips[0]?.uid || "";
                    }
                    persistEdit();
                    renderTimeline();
                    drawCompositeMonitor();
                });

                topOverlay.append(bypClipBtn, delClipBtn);
                block.appendChild(topOverlay);

                const bmInfo = BLEND_MODE_MAP.get(normalizeBlendMode(clip.blendMode));
                const bmShort = bmInfo && bmInfo.short ? `[${bmInfo.short}] ` : "";
                const colMark = !isTxt && isColorConfigActive(clip.color) ? "🎨 " : "";
                const botBadge = document.createElement("div");
                botBadge.textContent = clip.bypass
                    ? "OFF"
                    : `${colMark}${bmShort}${clip.startSec.toFixed(2)}s • ${effDur.toFixed(2)}s`;
                botBadge.style.cssText = `
                    position: absolute;
                    bottom: 2px;
                    right: 8px;
                    z-index: 4;
                    padding: 0 4px;
                    background: rgba(8,12,18,0.82);
                    border-radius: 2px;
                    font-size: 8px;
                    color: ${isTxt ? "#5eead4" : (isImg ? "#d8b4fe" : "#93c5fd")};
                    font-variant-numeric: tabular-nums;
                    pointer-events: none;
                `;
                block.appendChild(botBadge);

                // Left & Right Trim Handles
                const trimL = document.createElement("div");
                trimL.title = isStatic ? "Drag to trim/extend Start & Duration" : "Drag to trim In point (gray-out preview, release to cut)";
                trimL.style.cssText = `
                    position: absolute;
                    top: 0;
                    bottom: 0;
                    left: 0;
                    width: ${Math.min(6, Math.max(2, Math.floor(blockW / 4)))}px;
                    background: ${isTxt ? "rgba(20,184,166,0.9)" : (isImg ? "rgba(167,139,250,0.9)" : "rgba(76,201,240,0.88)")};
                    cursor: ew-resize;
                    z-index: 9;
                `;

                const trimR = document.createElement("div");
                trimR.title = isStatic ? "Drag to trim/extend Duration" : "Drag to trim Out point (gray-out preview, release to cut)";
                trimR.style.cssText = `
                    position: absolute;
                    top: 0;
                    bottom: 0;
                    right: 0;
                    width: ${Math.min(6, Math.max(2, Math.floor(blockW / 4)))}px;
                    background: ${isTxt ? "rgba(45,212,191,0.9)" : (isImg ? "rgba(192,132,252,0.9)" : "rgba(244,114,182,0.88)")};
                    cursor: ew-resize;
                    z-index: 9;
                `;

                // Gray-out overlay trimming: keeps filmstrip rock-steady while dragging, clamps against neighbor clips on same track!
                const hookTrim = (handleEl, isStart) => {
                    handleEl.addEventListener("pointerdown", (e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        if (isPlayingTimeline) stopTimelinePlayback();
                        state.selectedClipUid = clip.uid;
                        highlightSelectedClipBlock();
                        try { handleEl.setPointerCapture(e.pointerId); } catch {}

                        const startClientX = e.clientX;
                        const dragScale = getElementScale(tLane);
                        const origStartSec = clip.startSec;
                        const origTrimStart = clip.trimStart;
                        const origTrimEnd = clip.trimEnd;
                        const origDispDur = clip.displayDuration;
                        const origEffDur = getClipEffectiveDuration(clip);
                        const nativeDur = Math.max(0.1, clip.duration || 2.0);
                        const origRightEdgeSec = origStartSec + origEffDur;
                        const { prevEnd, nextStart } = getClipTrackBounds(state.clips, clip);
                        const edgeSnapThresh = Math.min(2.5, 9 / Math.max(MIN_ZOOM_PX_PER_SEC, pxPerSec));
                        const guideColor = isStart
                            ? (isTxt ? "#14b8a6" : (isImg ? "#a78bfa" : "#4cc9f0"))
                            : (isTxt ? "#2dd4bf" : (isImg ? "#c084fc" : "#f472b6"));

                        let pendStartSec = origStartSec;
                        let pendTrimStart = origTrimStart;
                        let pendTrimEnd = origTrimEnd;
                        let pendDispDur = origDispDur;

                        // Gray-out mask inside clip block (for cutting shorter)
                        const cutMask = document.createElement("div");
                        cutMask.style.cssText = `
                            position: absolute;
                            top: 0;
                            bottom: 0;
                            width: 0px;
                            background: repeating-linear-gradient(
                                -45deg,
                                rgba(7, 10, 16, 0.80) 0px,
                                rgba(7, 10, 16, 0.80) 5px,
                                rgba(30, 41, 59, 0.72) 5px,
                                rgba(30, 41, 59, 0.72) 10px
                            );
                            pointer-events: none;
                            z-index: 7;
                            display: none;
                            box-sizing: border-box;
                            ${isStart ? `left: 0; border-right: 2px solid ${guideColor};` : `right: 0; border-left: 2px solid ${guideColor};`}
                        `;
                        block.appendChild(cutMask);

                        // Synced gray-out mask on A0 Orig audio segment if this is a video clip
                        const a0Seg = a0SegByUid.get(clip.uid) || null;
                        let a0CutMask = null;
                        if (a0Seg) {
                            a0CutMask = document.createElement("div");
                            a0CutMask.style.cssText = `
                                position: absolute;
                                top: 0;
                                bottom: 0;
                                width: 0px;
                                background: rgba(7, 10, 16, 0.78);
                                pointer-events: none;
                                z-index: 6;
                                display: none;
                                ${isStart ? `left: 0; border-right: 2px solid ${guideColor};` : `right: 0; border-left: 2px solid ${guideColor};`}
                            `;
                            a0Seg.appendChild(a0CutMask);
                        }

                        // Dashed extension preview on lane (when extending outward beyond current clip edges)
                        const extGhost = document.createElement("div");
                        extGhost.style.cssText = `
                            position: absolute;
                            top: 3px;
                            bottom: 3px;
                            width: 0px;
                            background: rgba(56, 189, 248, 0.16);
                            border: 1.5px dashed ${guideColor};
                            border-radius: 3px;
                            pointer-events: none;
                            z-index: 7;
                            display: none;
                            box-sizing: border-box;
                        `;
                        tLane.appendChild(extGhost);

                        const trimSnapLine = document.createElement("div");
                        trimSnapLine.style.cssText = `
                            position: absolute;
                            top: 0;
                            bottom: 0;
                            width: 2px;
                            background: #38bdf8;
                            box-shadow: 0 0 6px #38bdf8;
                            pointer-events: none;
                            z-index: 25;
                            display: none;
                        `;
                        tLane.appendChild(trimSnapLine);

                        const onMove = (ev) => {
                            const dxLogicalPx = (ev.clientX - startClientX) / Math.max(0.05, dragScale);
                            const dxSec = dxLogicalPx / Math.max(MIN_ZOOM_PX_PER_SEC, pxPerSec);

                            let cutSec = 0;
                            let extSec = 0;
                            let previewGlobalSec = origStartSec;
                            let bumpedEdgeSec = null;

                            if (isStatic) {
                                if (isStart) {
                                    let targetStart = origStartSec + dxSec;
                                    const maxStart = Math.max(prevEnd, origRightEdgeSec - 0.05);
                                    if (targetStart <= prevEnd + edgeSnapThresh && dxSec < 0) {
                                        targetStart = prevEnd;
                                        if (prevEnd > 0) bumpedEdgeSec = prevEnd;
                                    }
                                    const newStart = clampNum(targetStart, prevEnd, maxStart, origStartSec);
                                    pendStartSec = bumpedEdgeSec !== null ? prevEnd : roundTimeMs(Math.round(newStart * 100) / 100);
                                    if (pendStartSec < prevEnd) pendStartSec = prevEnd;
                                    pendDispDur = Math.max(0.05, roundTimeMs(origRightEdgeSec - pendStartSec));
                                    const delta = pendStartSec - origStartSec;
                                    if (delta > 0) cutSec = delta;
                                    else extSec = -delta;
                                    previewGlobalSec = pendStartSec;
                                } else {
                                    const maxDur = Number.isFinite(nextStart)
                                        ? Math.max(0.05, Math.min(600, nextStart - origStartSec))
                                        : 600;
                                    let targetDur = origDispDur + dxSec;
                                    if (Number.isFinite(nextStart) && origStartSec + targetDur >= nextStart - edgeSnapThresh && dxSec > 0) {
                                        targetDur = maxDur;
                                        bumpedEdgeSec = nextStart;
                                    }
                                    pendDispDur = bumpedEdgeSec !== null
                                        ? roundTimeMs(maxDur)
                                        : clampNum(Math.round(targetDur * 100) / 100, 0.05, maxDur, origDispDur);
                                    const delta = pendDispDur - origDispDur;
                                    if (delta < 0) cutSec = -delta;
                                    else extSec = delta;
                                    previewGlobalSec = pendStartSec + pendDispDur;
                                }
                            } else {
                                if (isStart) {
                                    const maxTrimInSec = (origTrimEnd - 0.01) * nativeDur;
                                    const origTrimInSec = origTrimStart * nativeDur;
                                    const minDxByNeighbor = prevEnd - origStartSec;
                                    const minDx = Math.max(-origStartSec, -origTrimInSec, minDxByNeighbor);
                                    const maxDx = maxTrimInSec - origTrimInSec;
                                    let rawDx = dxSec;
                                    if (rawDx <= minDxByNeighbor + edgeSnapThresh && rawDx < 0 && minDxByNeighbor >= -origTrimInSec - 1e-4) {
                                        rawDx = minDxByNeighbor;
                                        if (prevEnd > 0) bumpedEdgeSec = prevEnd;
                                    }
                                    const clampedDx = clampNum(rawDx, minDx, maxDx, 0);
                                    if (Math.abs(clampedDx - minDxByNeighbor) <= 1e-4 && prevEnd > 0 && rawDx <= minDxByNeighbor + 1e-4) {
                                        bumpedEdgeSec = prevEnd;
                                    }
                                    pendStartSec = bumpedEdgeSec !== null
                                        ? prevEnd
                                        : Math.max(prevEnd, roundTimeMs(Math.round((origStartSec + clampedDx) * 100) / 100));
                                    pendTrimStart = clampNum((origTrimInSec + (pendStartSec - origStartSec)) / nativeDur, 0, origTrimEnd - 0.01, origTrimStart);
                                    if (clampedDx > 0) cutSec = clampedDx;
                                    else extSec = -clampedDx;
                                    previewGlobalSec = pendStartSec;
                                } else {
                                    const minTrimOutSec = (origTrimStart + 0.01) * nativeDur;
                                    const origTrimInSec = origTrimStart * nativeDur;
                                    const origTrimOutSec = origTrimEnd * nativeDur;
                                    const minDx = minTrimOutSec - origTrimOutSec;
                                    const maxDxByNative = nativeDur - origTrimOutSec;
                                    const maxDxByNeighbor = Number.isFinite(nextStart)
                                        ? Math.max(minDx, (origTrimInSec + (nextStart - origStartSec)) - origTrimOutSec)
                                        : Infinity;
                                    const maxDx = Math.min(maxDxByNative, maxDxByNeighbor);
                                    let rawDx = dxSec;
                                    if (Number.isFinite(nextStart) && rawDx >= maxDxByNeighbor - edgeSnapThresh && rawDx > 0 && maxDxByNeighbor <= maxDxByNative + 1e-4) {
                                        rawDx = maxDxByNeighbor;
                                        bumpedEdgeSec = nextStart;
                                    }
                                    const clampedDx = clampNum(rawDx, minDx, maxDx, 0);
                                    if (Number.isFinite(nextStart) && Math.abs(clampedDx - maxDxByNeighbor) <= 1e-4 && rawDx >= maxDxByNeighbor - 1e-4) {
                                        bumpedEdgeSec = nextStart;
                                    }
                                    pendTrimEnd = clampNum((origTrimOutSec + clampedDx) / nativeDur, origTrimStart + 0.01, 1.0, origTrimEnd);
                                    if (clampedDx < 0) cutSec = -clampedDx;
                                    else extSec = clampedDx;
                                    previewGlobalSec = origStartSec + nativeDur * (pendTrimEnd - origTrimStart);
                                }
                            }

                            const pendDur = isStatic ? pendDispDur : Math.max(0.04, nativeDur * (pendTrimEnd - pendTrimStart));
                            botBadge.textContent = `✂ ${pendStartSec.toFixed(2)}s • ${pendDur.toFixed(2)}s`;

                            if (bumpedEdgeSec !== null) {
                                trimSnapLine.style.display = "block";
                                trimSnapLine.style.left = `${Math.round(bumpedEdgeSec * pxPerSec)}px`;
                            } else {
                                trimSnapLine.style.display = "none";
                            }

                            if (cutSec > 0.005) {
                                const cutPx = Math.min(blockW - 4, Math.max(2, Math.round(cutSec * pxPerSec)));
                                cutMask.style.display = "block";
                                cutMask.style.width = `${cutPx}px`;
                                if (a0CutMask) {
                                    a0CutMask.style.display = "block";
                                    a0CutMask.style.width = `${cutPx}px`;
                                }
                                extGhost.style.display = "none";
                            } else if (extSec > 0.005) {
                                cutMask.style.display = "none";
                                if (a0CutMask) a0CutMask.style.display = "none";
                                const extPx = Math.max(2, Math.round(extSec * pxPerSec));
                                extGhost.style.display = "block";
                                extGhost.style.width = `${extPx}px`;
                                extGhost.style.left = isStart ? `${Math.max(0, leftPx - extPx)}px` : `${leftPx + blockW}px`;
                            } else {
                                cutMask.style.display = "none";
                                if (a0CutMask) a0CutMask.style.display = "none";
                                extGhost.style.display = "none";
                            }

                            // Live preview exact cut frame & track yellow playhead along guide!
                            globalTimeSec = Math.max(0, previewGlobalSec);
                            if (!isStatic) {
                                const el = ensureMediaElement(clip);
                                if (el && el.tagName === "VIDEO") {
                                    const localTarget = isStart ? pendTrimStart * nativeDur : pendTrimEnd * nativeDur;
                                    try { el.currentTime = clampNum(localTarget, 0, Math.max(0, nativeDur - 0.01), 0); } catch {}
                                }
                            }
                            syncHeaderAndPlayhead();
                            drawCompositeMonitor();
                        };

                        const onUp = (ev) => {
                            try { handleEl.releasePointerCapture(ev.pointerId); } catch {}
                            handleEl.removeEventListener("pointermove", onMove);
                            handleEl.removeEventListener("pointerup", onUp);
                            handleEl.removeEventListener("pointercancel", onUp);
                            cutMask.remove();
                            a0CutMask?.remove();
                            extGhost.remove();
                            trimSnapLine.remove();

                            clip.startSec = pendStartSec;
                            clip.trimStart = pendTrimStart;
                            clip.trimEnd = pendTrimEnd;
                            clip.displayDuration = pendDispDur;
                            persistEdit();
                            renderTimeline();
                            seekGlobalTimeline(isStart ? clip.startSec : Math.max(clip.startSec, clip.startSec + getClipEffectiveDuration(clip) - 0.01));
                        };

                        handleEl.addEventListener("pointermove", onMove);
                        handleEl.addEventListener("pointerup", onUp);
                        handleEl.addEventListener("pointercancel", onUp);
                    });
                };

                hookTrim(trimL, true);
                hookTrim(trimR, false);
                block.append(trimL, trimR);

                // FREE DRAG of clip body with non-overlapping magnetic collision on target track
                block.addEventListener("pointerdown", (e) => {
                    if (e.target === trimL || e.target === trimR || e.target.tagName === "BUTTON") return;
                    e.stopPropagation();
                    e.preventDefault();
                    if (isPlayingTimeline) stopTimelinePlayback();

                    state.selectedClipUid = clip.uid;
                    highlightSelectedClipBlock();
                    syncInspectorBar();
                    try { block.setPointerCapture(e.pointerId); } catch {}

                    const startX = e.clientX;
                    const startY = e.clientY;
                    const dragScale = getElementScale(tLane);
                    const origStartSec = clip.startSec;
                    const origTrackIdx = clip.trackIndex;
                    const snapThreshSec = Math.min(2.5, 10 / Math.max(MIN_ZOOM_PX_PER_SEC, pxPerSec));
                    let dragged = false;
                    let hoveredTrackIdx = origTrackIdx;

                    // Vertical magnetic snap / collision indicator line
                    const snapLine = document.createElement("div");
                    snapLine.style.cssText = `
                        position: absolute;
                        top: 0;
                        bottom: 0;
                        width: 2px;
                        background: #38bdf8;
                        box-shadow: 0 0 6px #38bdf8;
                        pointer-events: none;
                        z-index: 25;
                        display: none;
                    `;
                    let snapLineParent = null;

                    const hideSnapLine = () => {
                        snapLine.style.display = "none";
                    };
                    const showSnapLine = (laneEl, edgeSec) => {
                        if (!laneEl || edgeSec === null || edgeSec === undefined) {
                            hideSnapLine();
                            return;
                        }
                        if (snapLineParent !== laneEl) {
                            laneEl.appendChild(snapLine);
                            snapLineParent = laneEl;
                        }
                        snapLine.style.left = `${Math.round(edgeSec * pxPerSec)}px`;
                        snapLine.style.display = "block";
                    };

                    const onMove = (ev) => {
                        const dxScreen = ev.clientX - startX;
                        const dyScreen = ev.clientY - startY;
                        if (!dragged && (Math.abs(dxScreen) > 3 || Math.abs(dyScreen) > 3)) {
                            dragged = true;
                            block.style.cursor = "grabbing";
                            block.style.opacity = "0.86";
                            block.style.zIndex = "18";
                        }
                        if (!dragged) return;

                        // Detect vertical track hover first so collision resolves against the destination track
                        hoveredTrackIdx = origTrackIdx;
                        let targetLaneEl = tLane;
                        for (const ref of vLaneRefs) {
                            const r = ref.laneEl.getBoundingClientRect();
                            if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
                                hoveredTrackIdx = ref.trackIdx;
                                targetLaneEl = ref.laneEl;
                                ref.laneEl.style.outline = ref.trackIdx !== origTrackIdx ? "1.5px dashed #38bdf8" : "";
                            } else {
                                ref.laneEl.style.outline = "";
                            }
                        }

                        const dxLogical = dxScreen / Math.max(0.05, dragScale);
                        const desiredSec = Math.max(0, origStartSec + dxLogical / Math.max(MIN_ZOOM_PX_PER_SEC, pxPerSec));

                        const extraSnapPoints = [globalTimeSec];
                        if (ev.shiftKey) {
                            for (const other of state.clips) {
                                if (other.uid === clip.uid || other.trackIndex === hoveredTrackIdx) continue;
                                extraSnapPoints.push(other.startSec, other.startSec + getClipEffectiveDuration(other));
                            }
                        }

                        const resolved = resolveClipPositionOnTrack(
                            state.clips,
                            hoveredTrackIdx,
                            desiredSec,
                            effDur,
                            clip.uid,
                            {
                                snapThresholdSec: snapThreshSec,
                                extraSnapPoints,
                                preferredStart: clip.startSec,
                                quantizeStep: 0.02,
                            }
                        );

                        clip.startSec = resolved.startSec;
                        const newLeftPx = Math.round(clip.startSec * pxPerSec);
                        block.style.left = `${newLeftPx}px`;
                        botBadge.textContent = `${colMark}${bmShort}${clip.startSec.toFixed(2)}s • ${effDur.toFixed(2)}s`;

                        if (resolved.snapped && resolved.snapEdgeSec !== null) {
                            showSnapLine(targetLaneEl, resolved.snapEdgeSec);
                        } else {
                            hideSnapLine();
                        }

                        // Also move linked A0 Orig waveform segment live while dragging!
                        const a0Seg = a0SegByUid.get(clip.uid);
                        if (a0Seg) a0Seg.style.left = `${newLeftPx}px`;

                        syncInspectorBar();
                    };

                    const onUp = (ev) => {
                        block.style.cursor = "grab";
                        block.style.opacity = clip.bypass ? "0.42" : "1";
                        for (const ref of vLaneRefs) ref.laneEl.style.outline = "";
                        snapLine.remove();
                        try { block.releasePointerCapture(ev.pointerId); } catch {}
                        block.removeEventListener("pointermove", onMove);
                        block.removeEventListener("pointerup", onUp);
                        block.removeEventListener("pointercancel", onUp);

                        if (dragged) {
                            const finalResolved = resolveClipPositionOnTrack(
                                state.clips,
                                hoveredTrackIdx,
                                clip.startSec,
                                effDur,
                                clip.uid,
                                { preferredStart: clip.startSec }
                            );
                            clip.trackIndex = hoveredTrackIdx;
                            clip.startSec = finalResolved.startSec;
                            persistEdit();
                            renderTimeline();
                            drawCompositeMonitor();
                        } else {
                            // Simple click: scrub playhead exactly to clicked X
                            const xInLane = Math.max(0, getLocalX(tLane, ev.clientX));
                            seekGlobalTimeline(xInLane / pxPerSec);
                        }
                    };

                    block.addEventListener("pointermove", onMove);
                    block.addEventListener("pointerup", onUp);
                    block.addEventListener("pointercancel", onUp);
                });

                tLane.appendChild(block);
                renderClipStripCanvas(clip, fsCanvas, blockW, trackH - 6);
            }

            tRow.append(tHdr, tLane);
            timelineInner.appendChild(tRow);
        }

        // ---------------------------------------------------------------------
        // A0 ORIGINAL AUDIO TRACK (With Real Audio Waveform!)
        // ---------------------------------------------------------------------
        const hasVideoClipsForA0 = state.clips.some((c) => c.mediaType === "video");
        const a0RowH = hasVideoClipsForA0 ? 28 : 22;
        const a0Row = makeRow(`${a0RowH}px`, state.audioLayers.length > 0);
        const a0Hdr = makeStickyHeader("#121a22");
        const a0Top = document.createElement("div");
        a0Top.style.cssText = "display:flex;align-items:center;gap:4px;";

        const origMuteBtn = document.createElement("button");
        origMuteBtn.type = "button";
        origMuteBtn.textContent = state.origAudioEnabled ? "🔊" : "🔇";
        origMuteBtn.title = "Enable / mute Original Audio from video clips";
        origMuteBtn.style.cssText = `
            height: 16px;
            min-width: 20px;
            padding: 0 3px;
            background: #1c2636;
            color: ${state.origAudioEnabled ? "#6ee7b7" : "#fca5a5"};
            border: 1px solid ${state.origAudioEnabled ? "#10b981" : "#ef4444"};
            border-radius: 3px;
            font-size: 9px;
            cursor: pointer;
        `;
        origMuteBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        origMuteBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            state.origAudioEnabled = !state.origAudioEnabled;
            persistEdit();
            renderTimeline();
        });

        const a0Lbl = document.createElement("span");
        a0Lbl.textContent = "A0 Orig";
        a0Lbl.style.cssText = "font-size:9.5px;font-weight:700;color:#6ee7b7;flex:1;white-space:nowrap;";

        const a0Gain = document.createElement("input");
        a0Gain.type = "range";
        a0Gain.min = "0";
        a0Gain.max = "200";
        a0Gain.step = "5";
        a0Gain.value = String(Math.round(state.origAudioGain * 100));
        a0Gain.title = `Original Audio gain (${Math.round(state.origAudioGain * 100)}%)`;
        a0Gain.style.cssText = "width:34px;height:10px;cursor:pointer;accent-color:#10b981;";
        a0Gain.addEventListener("pointerdown", (e) => e.stopPropagation());
        a0Gain.addEventListener("pointerup", () => { try { a0Gain.blur(); root.focus({ preventScroll: true }); } catch {} });
    a0Gain.addEventListener("change", () => { try { a0Gain.blur(); root.focus({ preventScroll: true }); } catch {} });
        a0Gain.addEventListener("input", () => {
            state.origAudioGain = clampNum((parseFloat(a0Gain.value) || 0) / 100, 0, 2, 1);
            a0Gain.title = `Original Audio gain (${Math.round(state.origAudioGain * 100)}%)`;
            persistEdit("a0Gain");
            renderTimeline();
        });

        a0Top.append(origMuteBtn, a0Lbl, a0Gain);
        a0Hdr.appendChild(a0Top);

        const a0Lane = document.createElement("div");
        a0Lane.style.cssText = `
            position: relative;
            width: ${laneW}px;
            height: 100%;
            background: #0b1117;
            opacity: ${state.origAudioEnabled ? "1" : "0.4"};
            overflow: hidden;
        `;
        bindLaneScrub(a0Lane, pxPerSec, true);

        for (const clip of state.clips) {
            if (clip.mediaType !== "video") continue;
            const tr = state.videoTracks[clip.trackIndex];
            const effDur = getClipEffectiveDuration(clip);
            const leftPx = Math.round(clip.startSec * pxPerSec);
            const segW = Math.max(8, Math.round(effDur * pxPerSec));
            const muted = clip.bypass || clip.audioMuted || Boolean(tr?.muted) || (tr && !tr.visible) || !state.origAudioEnabled;

            const seg = document.createElement("div");
            seg.dataset.a0ClipUid = clip.uid;
            seg.title = `Original audio: ${clip.videoName} (${clip.startSec.toFixed(2)}s)`;
            seg.style.cssText = `
                position: absolute;
                top: 2px;
                bottom: 2px;
                left: ${leftPx}px;
                width: ${segW}px;
                box-sizing: border-box;
                background: ${muted ? "rgba(239,68,68,0.14)" : "rgba(16,185,129,0.14)"};
                border: 1px solid ${muted ? "rgba(239,68,68,0.45)" : "rgba(16,185,129,0.52)"};
                border-radius: 3px;
                overflow: hidden;
                cursor: pointer;
            `;

            const wfCanvas = document.createElement("canvas");
            wfCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
            seg.appendChild(wfCanvas);

            const segLbl = document.createElement("span");
            segLbl.textContent = muted ? `🔇 ${clip.videoName}` : `♪ ${clip.videoName}`;
            segLbl.style.cssText = `
                position: absolute;
                top: 1px;
                left: 4px;
                right: 4px;
                font-size: 8px;
                font-weight: 600;
                color: ${muted ? "#fca5a5" : "#d1fae5"};
                text-shadow: 0 1px 2px rgba(0,0,0,0.9);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                pointer-events: none;
                z-index: 2;
            `;
            seg.appendChild(segLbl);

            seg.addEventListener("pointerdown", (e) => {
                e.stopPropagation();
                if (isPlayingTimeline) stopTimelinePlayback();
                state.selectedClipUid = clip.uid;
                highlightSelectedClipBlock();
                syncInspectorBar();
                const xInLane = Math.max(0, getLocalX(a0Lane, e.clientX));
                seekGlobalTimeline(xInLane / pxPerSec);
            });

            a0SegByUid.set(clip.uid, seg);
            a0Lane.appendChild(seg);

            // Async waveform render for A0 Orig clip
            (async () => {
                const info = await getMediaAudioPeaks(clip.videoPath || clip.videoName, getClipPreviewUrl(clip));
                if (!info || !seg.isConnected) return;
                if (!info.hasAudio || !info.peaks || info.peaks.length === 0) {
                    segLbl.textContent = `No audio • ${clip.videoName}`;
                    segLbl.style.color = "#64748b";
                    return;
                }
                drawWaveformCanvas(wfCanvas, info.peaks, {
                    widthPx: segW,
                    heightPx: a0RowH - 4,
                    trimStart: clip.trimStart,
                    trimEnd: clip.trimEnd,
                    gain: (clip.audioGain ?? 1) * (state.origAudioGain ?? 1),
                    loop: false,
                    color: muted ? "rgba(248, 113, 113, 0.42)" : "rgba(52, 211, 153, 0.85)",
                });
            })();
        }

        a0Row.append(a0Hdr, a0Lane);
        timelineInner.appendChild(a0Row);

        // ---------------------------------------------------------------------
        // A1..An CUSTOM AUDIO LAYER TRACKS (With Waveform + Gray-out Trim!)
        // ---------------------------------------------------------------------
        state.audioLayers.forEach((layer, lIdx) => {
            const aRowH = 36;
            const aRow = makeRow(`${aRowH}px`, lIdx < state.audioLayers.length - 1);
            const aHdr = makeStickyHeader("#161a24");

            const hRow1 = document.createElement("div");
            hRow1.style.cssText = "display:flex;align-items:center;gap:3px;";

            const lMuteBtn = document.createElement("button");
            lMuteBtn.type = "button";
            lMuteBtn.textContent = layer.enabled ? "🔊" : "🔇";
            lMuteBtn.title = "Enable / mute custom audio layer";
            lMuteBtn.style.cssText = `
                height: 16px;
                min-width: 19px;
                padding: 0 2px;
                background: #1c2636;
                color: ${layer.enabled ? "#fcd34d" : "#fca5a5"};
                border: 1px solid ${layer.enabled ? "#f59e0b" : "#ef4444"};
                border-radius: 2px;
                font-size: 8.5px;
                cursor: pointer;
            `;
            lMuteBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            lMuteBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                layer.enabled = !layer.enabled;
                persistEdit();
                renderTimeline();
            });

            const lTag = document.createElement("span");
            lTag.textContent = `A${lIdx + 1}`;
            lTag.style.cssText = "font-size:9px;font-weight:800;color:#fbbf24;flex-shrink:0;";

            const lBrowseBtn = document.createElement("button");
            lBrowseBtn.type = "button";
            lBrowseBtn.textContent = "📁";
            lBrowseBtn.title = "Browse custom audio file";
            lBrowseBtn.style.cssText = "height:16px;padding:0 3px;background:#202938;color:#e2e8f0;border:1px solid #38465e;border-radius:2px;font-size:8.5px;cursor:pointer;";
            const lPicker = document.createElement("input");
            lPicker.type = "file";
            lPicker.accept = "audio/*,.wav,.mp3,.flac,.ogg,.m4a,.aac,.opus";
            lPicker.style.display = "none";
            lBrowseBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            lBrowseBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                lPicker.click();
            });
            lPicker.addEventListener("change", async () => {
                const f = lPicker.files?.[0];
                if (f) await ingestAudioFileToLayer(f, layer);
                lPicker.value = "";
            });

            const loopBtn = document.createElement("button");
            loopBtn.type = "button";
            loopBtn.textContent = "🔁";
            loopBtn.title = layer.loop ? "Looping ON" : "Looping OFF";
            loopBtn.style.cssText = `
                height: 16px;
                padding: 0 3px;
                background: ${layer.loop ? "rgba(245,158,11,0.25)" : "#1e2636"};
                color: ${layer.loop ? "#fcd34d" : "#64748b"};
                border: 1px solid ${layer.loop ? "#f59e0b" : "#354259"};
                border-radius: 2px;
                font-size: 8.5px;
                cursor: pointer;
            `;
            loopBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            loopBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                layer.loop = !layer.loop;
                persistEdit();
                renderTimeline();
            });

            const delLayerBtn = document.createElement("button");
            delLayerBtn.type = "button";
            delLayerBtn.textContent = "×";
            delLayerBtn.title = "Remove audio layer";
            delLayerBtn.style.cssText = "margin-left:auto;height:16px;min-width:16px;padding:0;background:rgba(48,20,29,0.9);color:#fca5a5;border:1px solid #57333d;border-radius:2px;font-size:9.5px;font-weight:700;cursor:pointer;";
            delLayerBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            delLayerBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                state.audioLayers.splice(lIdx, 1);
                persistEdit();
                renderTimeline();
            });

            hRow1.append(lMuteBtn, lTag, lBrowseBtn, loopBtn, delLayerBtn, lPicker);

            const hRow2 = document.createElement("div");
            hRow2.style.cssText = "display:flex;align-items:center;gap:3px;";

            const lSelect = document.createElement("select");
            lSelect.title = layer.audioPath || "Select audio file";
            lSelect.style.cssText = `
                flex: 1 1 0%;
                min-width: 0;
                height: 16px;
                padding: 0 2px;
                background: #0d1118;
                color: #e6ecf5;
                border: 1px solid #354157;
                border-radius: 2px;
                font-size: 8.5px;
                cursor: pointer;
            `;
            const optsSet = new Set(["", ...inputAudioFiles]);
            if (layer.audioPath) optsSet.add(layer.audioPath);
            for (const optVal of optsSet) {
                const o = document.createElement("option");
                o.value = optVal;
                o.textContent = optVal ? optVal.split(/[\\/]/).pop() : "(Drop/Select)";
                o.style.background = "#141820";
                lSelect.appendChild(o);
            }
            lSelect.value = layer.audioPath || "";
            lSelect.addEventListener("pointerdown", (e) => e.stopPropagation());
            lSelect.addEventListener("change", () => {
                layer.audioPath = lSelect.value;
                layer.audioName = lSelect.value.split(/[\\/]/).pop() || "";
                layer.duration = 0;
                persistEdit();
                renderTimeline();
            });

            const lGainSlider = document.createElement("input");
            lGainSlider.type = "range";
            lGainSlider.min = "0";
            lGainSlider.max = "200";
            lGainSlider.step = "5";
            lGainSlider.value = String(Math.round(layer.gain * 100));
            lGainSlider.title = `Gain: ${Math.round(layer.gain * 100)}%`;
            lGainSlider.style.cssText = "width:34px;height:10px;cursor:pointer;accent-color:#f59e0b;flex-shrink:0;";
            lGainSlider.addEventListener("pointerdown", (e) => e.stopPropagation());
            lGainSlider.addEventListener("pointerup", () => { try { lGainSlider.blur(); root.focus({ preventScroll: true }); } catch {} });
    lGainSlider.addEventListener("change", () => { try { lGainSlider.blur(); root.focus({ preventScroll: true }); } catch {} });
            lGainSlider.addEventListener("input", () => {
                layer.gain = clampNum((parseFloat(lGainSlider.value) || 0) / 100, 0, 2, 1);
                lGainSlider.title = `Gain: ${Math.round(layer.gain * 100)}%`;
                persistEdit(`aGain_${layer.uid}`);
                renderTimeline();
            });

            hRow2.append(lSelect, lGainSlider);
            aHdr.append(hRow1, hRow2);

            const aLane = document.createElement("div");
            aLane.style.cssText = `
                position: relative;
                width: ${laneW}px;
                height: 100%;
                background: #0d111a;
                opacity: ${layer.enabled ? "1" : "0.42"};
                overflow: hidden;
            `;
            bindLaneScrub(aLane, pxPerSec, true);

            const audDur = layer.duration > 0 ? layer.duration : 3.0;
            const trimmedDur = Math.max(0.05, audDur * Math.max(0.01, layer.trimEnd - layer.trimStart));
            const visualDur = layer.loop ? Math.max(trimmedDur, stats.totalSec - layer.offsetSec) : trimmedDur;
            const blockLeftPx = Math.round((layer.offsetSec || 0) * pxPerSec);
            const blockW = Math.max(10, Math.round(visualDur * pxPerSec));

            const aBlock = document.createElement("div");
            aBlock.title = `Drag horizontally to move offset (${(layer.offsetSec || 0).toFixed(2)}s) • Drag edges to trim`;
            aBlock.style.cssText = `
                position: absolute;
                top: 2px;
                bottom: 2px;
                left: ${blockLeftPx}px;
                width: ${blockW}px;
                box-sizing: border-box;
                background: rgba(245, 158, 11, 0.16);
                border: 1px solid #f59e0b;
                border-radius: 3px;
                overflow: hidden;
                cursor: grab;
            `;

            const wCanvas = document.createElement("canvas");
            wCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
            aBlock.appendChild(wCanvas);

            const aLblOverlay = document.createElement("span");
            aLblOverlay.textContent = `${layer.audioName || "Audio"} (+${(layer.offsetSec || 0).toFixed(2)}s)`;
            aLblOverlay.style.cssText = `
                position: absolute;
                top: 1px;
                left: 8px;
                right: 8px;
                font-size: 8.5px;
                font-weight: 700;
                color: #fef3c7;
                text-shadow: 0 1px 2px #000;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                pointer-events: none;
                z-index: 2;
            `;
            aBlock.appendChild(aLblOverlay);

            const aTrimL = document.createElement("div");
            aTrimL.title = "Drag to trim audio start (gray-out preview, release to cut)";
            aTrimL.style.cssText = "position:absolute;top:0;bottom:0;left:0;width:6px;background:rgba(251,191,36,0.85);cursor:ew-resize;z-index:6;";
            const aTrimR = document.createElement("div");
            aTrimR.title = "Drag to trim audio end (gray-out preview, release to cut)";
            aTrimR.style.cssText = "position:absolute;top:0;bottom:0;right:0;width:6px;background:rgba(251,191,36,0.85);cursor:ew-resize;z-index:6;";
            aBlock.append(aTrimL, aTrimR);

            // Scale-compensated drag for custom audio offsetSec
            aBlock.addEventListener("pointerdown", (e) => {
                if (e.target === aTrimL || e.target === aTrimR) return;
                e.stopPropagation();
                e.preventDefault();
                try { aBlock.setPointerCapture(e.pointerId); } catch {}
                const startX = e.clientX;
                const dragScale = getElementScale(aLane);
                const origOff = layer.offsetSec || 0;
                aBlock.style.cursor = "grabbing";

                const onMove = (ev) => {
                    const dxLogical = (ev.clientX - startX) / Math.max(0.05, dragScale);
                    const dxSec = dxLogical / Math.max(MIN_ZOOM_PX_PER_SEC, pxPerSec);
                    layer.offsetSec = Math.max(0, Math.round((origOff + dxSec) * 20) / 20);
                    aBlock.style.left = `${Math.round(layer.offsetSec * pxPerSec)}px`;
                    aLblOverlay.textContent = `${layer.audioName || "Audio"} (+${layer.offsetSec.toFixed(2)}s)`;
                };
                const onUp = (ev) => {
                    aBlock.style.cursor = "grab";
                    try { aBlock.releasePointerCapture(ev.pointerId); } catch {}
                    aBlock.removeEventListener("pointermove", onMove);
                    aBlock.removeEventListener("pointerup", onUp);
                    aBlock.removeEventListener("pointercancel", onUp);
                    persistEdit();
                    renderTimeline();
                };
                aBlock.addEventListener("pointermove", onMove);
                aBlock.addEventListener("pointerup", onUp);
                aBlock.addEventListener("pointercancel", onUp);
            });

            // Gray-out trim for custom audio layer
            const hookAudioTrim = (handleEl, isStart) => {
                handleEl.addEventListener("pointerdown", (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    try { handleEl.setPointerCapture(e.pointerId); } catch {}
                    const startX = e.clientX;
                    const dragScale = getElementScale(aLane);
                    const origTs = layer.trimStart;
                    const origTe = layer.trimEnd;
                    const origOff = layer.offsetSec || 0;
                    const fullD = Math.max(0.1, layer.duration || 3.0);

                    let pendTs = origTs;
                    let pendTe = origTe;
                    let pendOff = origOff;

                    const cutMask = document.createElement("div");
                    cutMask.style.cssText = `
                        position: absolute;
                        top: 0;
                        bottom: 0;
                        width: 0px;
                        background: repeating-linear-gradient(
                            -45deg,
                            rgba(7, 10, 16, 0.80) 0px,
                            rgba(7, 10, 16, 0.80) 5px,
                            rgba(30, 41, 59, 0.72) 5px,
                            rgba(30, 41, 59, 0.72) 10px
                        );
                        pointer-events: none;
                        z-index: 5;
                        display: none;
                        ${isStart ? "left: 0; border-right: 2px solid #fbbf24;" : "right: 0; border-left: 2px solid #fbbf24;"}
                    `;
                    aBlock.appendChild(cutMask);

                    const onMove = (ev) => {
                        const dxLogical = (ev.clientX - startX) / Math.max(0.05, dragScale);
                        const dxSec = dxLogical / Math.max(MIN_ZOOM_PX_PER_SEC, pxPerSec);
                        let cutSec = 0;

                        if (isStart) {
                            const origInSec = origTs * fullD;
                            const maxInSec = (origTe - 0.01) * fullD;
                            const minDx = Math.max(-origOff, -origInSec);
                            const maxDx = maxInSec - origInSec;
                            const clampedDx = clampNum(dxSec, minDx, maxDx, 0);
                            pendOff = Math.max(0, Math.round((origOff + clampedDx) * 100) / 100);
                            pendTs = clampNum((origInSec + clampedDx) / fullD, 0, origTe - 0.01, origTs);
                            if (clampedDx > 0) cutSec = clampedDx;
                        } else {
                            const origOutSec = origTe * fullD;
                            const minOutSec = (origTs + 0.01) * fullD;
                            const clampedDx = clampNum(dxSec, minOutSec - origOutSec, fullD - origOutSec, 0);
                            pendTe = clampNum((origOutSec + clampedDx) / fullD, origTs + 0.01, 1.0, origTe);
                            if (clampedDx < 0) cutSec = -clampedDx;
                        }

                        if (cutSec > 0.005) {
                            const cutPx = Math.min(blockW - 4, Math.max(2, Math.round(cutSec * pxPerSec)));
                            cutMask.style.display = "block";
                            cutMask.style.width = `${cutPx}px`;
                        } else {
                            cutMask.style.display = "none";
                        }
                    };

                    const onUp = (ev) => {
                        try { handleEl.releasePointerCapture(ev.pointerId); } catch {}
                        handleEl.removeEventListener("pointermove", onMove);
                        handleEl.removeEventListener("pointerup", onUp);
                        handleEl.removeEventListener("pointercancel", onUp);
                        cutMask.remove();

                        layer.offsetSec = pendOff;
                        layer.trimStart = pendTs;
                        layer.trimEnd = pendTe;
                        persistEdit();
                        renderTimeline();
                    };
                    handleEl.addEventListener("pointermove", onMove);
                    handleEl.addEventListener("pointerup", onUp);
                    handleEl.addEventListener("pointercancel", onUp);
                });
            };
            hookAudioTrim(aTrimL, true);
            hookAudioTrim(aTrimR, false);

            aLane.appendChild(aBlock);

            // Async waveform render for A1..An custom audio layer
            (async () => {
                const info = await getMediaAudioPeaks(layer.audioPath || layer.audioName, getLayerAudioUrl(layer));
                if (!info || !aBlock.isConnected) return;
                if (info.duration > 0 && (!layer.duration || Math.abs(layer.duration - info.duration) > 0.05)) {
                    layer.duration = info.duration;
                    persistSilent();
                    renderTimeline();
                    return;
                }
                if (info.hasAudio && info.peaks && info.peaks.length > 0) {
                    drawWaveformCanvas(wCanvas, info.peaks, {
                        widthPx: blockW,
                        heightPx: aRowH - 4,
                        trimStart: layer.trimStart,
                        trimEnd: layer.trimEnd,
                        gain: layer.gain,
                        loop: Boolean(layer.loop),
                        oneSegPx: trimmedDur * pxPerSec,
                        color: "rgba(251, 191, 36, 0.82)",
                    });
                }
            })();

            aRow.addEventListener("dragover", (e) => {
                if (e.dataTransfer?.types?.includes("Files")) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            });
            aRow.addEventListener("drop", async (e) => {
                const f = e.dataTransfer?.files?.[0];
                if (f) {
                    e.preventDefault();
                    e.stopPropagation();
                    await ingestAudioFileToLayer(f, layer);
                }
            });

            aRow.append(aHdr, aLane);
            timelineInner.appendChild(aRow);
        });

        timelineInner.appendChild(globalPlayhead);
        syncHeaderAndPlayhead();
    }

    // =========================================================================
    // File Ingestion (Videos, Images, Audio)
    // =========================================================================
    function getNextAppendTimeForTrack(trackIdx) {
        let maxEnd = 0;
        for (const c of state.clips) {
            if (c.trackIndex === trackIdx) {
                const e = c.startSec + getClipEffectiveDuration(c);
                if (e > maxEnd) maxEnd = e;
            }
        }
        return roundTimeMs(maxEnd);
    }

    async function ingestMediaFiles(fileList, targetTrackIdx = 0, explicitStartSec = null) {
        const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
        if (!files.length) return;

        let cursorSec = explicitStartSec !== null ? Math.max(0, explicitStartSec) : getNextAppendTimeForTrack(targetTrackIdx);
        let firstNewClip = null;

        for (const file of files) {
            const isImg = file.type?.startsWith("image/") || IMG_EXT_RE.test(file.name || "");
            const hasLocalPath = typeof file.path === "string" && file.path.trim().length > 0;
            const clip = normalizeClip(
                {
                    mediaType: isImg ? "image" : "video",
                    trackIndex: targetTrackIdx,
                    startSec: cursorSec,
                    videoPath: hasLocalPath ? file.path.trim() : file.name,
                    videoName: file.name,
                    displayDuration: 3.0,
                },
                state.clips.length,
                Math.max(0, state.videoTracks.length - 1)
            );
            const placed = resolveClipPositionOnTrack(
                state.clips,
                clip.trackIndex,
                cursorSec,
                getClipEffectiveDuration(clip),
                clip.uid,
                { snapThresholdSec: 0.1 }
            );
            clip.startSec = placed.startSec;
            const blobUrl = URL.createObjectURL(file);
            clipBlobUrls.set(clip.uid, blobUrl);
            state.clips.push(clip);
            if (!firstNewClip) firstNewClip = clip;
            ensureMediaElement(clip);

            cursorSec = roundTimeMs(clip.startSec + getClipEffectiveDuration(clip));

            if (!hasLocalPath) {
                if (isImg) {
                    uploadImageFile(file)
                        .then((uploadedName) => {
                            clip.videoPath = uploadedName;
                            persistSilent();
                        })
                        .catch((err) => console.warn(`[${EXT_NAME}] Image upload failed:`, err));
                } else {
                    sendChunkedFile(file, "/jvx_video_chunk", "video.mp4", (pct) => {
                        addMediaBtn.textContent = `Uploading ${pct}%`;
                    })
                        .then((uploadedPath) => {
                            clip.videoPath = uploadedPath;
                            persistSilent();
                            renderTimeline();
                        })
                        .catch((err) => console.warn(`[${EXT_NAME}] Video upload failed:`, err))
                        .finally(() => {
                            addMediaBtn.textContent = "+ Media";
                        });
                }
            }
        }

        if (firstNewClip) {
            state.selectedClipUid = firstNewClip.uid;
        }
        persistEdit();
        renderTimeline();
        if (firstNewClip) {
            seekGlobalTimeline(firstNewClip.startSec);
        }
    }

    async function ingestAudioFileToLayer(file, targetLayer = null) {
        if (!file) return;
        const hasLocalPath = typeof file.path === "string" && file.path.trim().length > 0;
        const layer =
            targetLayer ||
            normalizeAudioLayer(
                {
                    audioPath: hasLocalPath ? file.path.trim() : file.name,
                    audioName: file.name,
                },
                state.audioLayers.length
            );
        if (!targetLayer) {
            state.audioLayers.push(layer);
        } else {
            layer.audioPath = hasLocalPath ? file.path.trim() : file.name;
            layer.audioName = file.name;
            layer.duration = 0;
        }
        const blobUrl = URL.createObjectURL(file);
        audioBlobUrls.set(layer.uid, blobUrl);
        persistEdit();
        renderTimeline();

        if (!hasLocalPath) {
            try {
                const uploadedPath = await sendChunkedFile(file, "/jvx_audio_chunk", "audio.wav");
                layer.audioPath = uploadedPath;
                persistSilent();
                renderTimeline();
            } catch (err) {
                console.warn(`[${EXT_NAME}] Audio upload failed:`, err);
            }
        }
    }

    function flashButtonLabel(btn, tempText, origText, borderCol = "#10b981", durationMs = 1500) {
        if (!btn) return;
        const prevBorder = btn.style.borderColor;
        btn.textContent = tempText;
        btn.style.borderColor = borderCol;
        window.setTimeout(() => {
            if (!btn.isConnected) return;
            btn.textContent = origText;
            btn.style.borderColor = prevBorder || "#475569";
        }, durationMs);
    }

    function buildProjectPayload() {
        return {
            format: "jvX-VideoStudio-Project",
            version: 1,
            savedAt: new Date().toISOString(),
            output: {
                width: Math.max(0, Math.round(Number(wWidth?.value ?? 0))),
                height: Math.max(0, Math.round(Number(wHeight?.value ?? 0))),
                multiple: Math.max(1, Math.round(Number(wMult?.value ?? 32))),
                fps: clampNum(Number(wFps?.value ?? 24.0), 1, 120, 24.0),
                method: String(wMethod?.value ?? "crop"),
                resample: String(wResample?.value ?? "lanczos"),
            },
            state: serializeForBackend(state),
        };
    }

    function showInAppConfirmDialog({ title, message, confirmLabel = "Confirm", cancelLabel = "Cancel" }) {
        // 1. Prefer ComfyUI Frontend native dialog API (app.extensionManager.dialog.confirm)
        try {
            const dlg = app?.extensionManager?.dialog;
            if (dlg && typeof dlg.confirm === "function") {
                return Promise.resolve(
                    dlg.confirm({
                        title: title || "Confirm",
                        message: message || "",
                        type: "default",
                    })
                ).then((res) => Boolean(res));
            }
        } catch {}

        // 2. Fallback: in-app ComfyUI-styled dark modal overlay (no browser window.confirm)
        return new Promise((resolve) => {
            const overlay = document.createElement("div");
            overlay.style.cssText = `
                position: fixed;
                inset: 0;
                z-index: 99999;
                background: rgba(5, 8, 14, 0.68);
                backdrop-filter: blur(2px);
                display: flex;
                align-items: center;
                justify-content: center;
                font-family: system-ui, -apple-system, sans-serif;
            `;

            const card = document.createElement("div");
            card.style.cssText = `
                width: min(380px, calc(100vw - 32px));
                background: #171d28;
                border: 1px solid #334155;
                border-radius: 8px;
                box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
                padding: 14px 16px;
                color: #e6ecf5;
                display: flex;
                flex-direction: column;
                gap: 10px;
                box-sizing: border-box;
            `;

            const h = document.createElement("div");
            h.textContent = title || "Confirm";
            h.style.cssText = "font-size:13px;font-weight:700;color:#f8fafc;";

            const body = document.createElement("div");
            body.textContent = message || "";
            body.style.cssText = "font-size:11.5px;line-height:1.5;color:#cbd5e1;white-space:pre-line;";

            const btnRow = document.createElement("div");
            btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:4px;";

            const btnCancel = document.createElement("button");
            btnCancel.type = "button";
            btnCancel.textContent = cancelLabel;
            btnCancel.style.cssText = `
                height: 28px;
                padding: 0 12px;
                background: #202938;
                color: #cbd5e1;
                border: 1px solid #475569;
                border-radius: 5px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
            `;

            const btnOk = document.createElement("button");
            btnOk.type = "button";
            btnOk.textContent = confirmLabel;
            btnOk.style.cssText = `
                height: 28px;
                padding: 0 12px;
                background: #1e3a5f;
                color: #e0f2fe;
                border: 1px solid #38bdf8;
                border-radius: 5px;
                font-size: 11px;
                font-weight: 700;
                cursor: pointer;
            `;

            let settled = false;
            const cleanup = (val) => {
                if (settled) return;
                settled = true;
                window.removeEventListener("keydown", onKey, true);
                overlay.remove();
                resolve(Boolean(val));
            };

            const onKey = (ev) => {
                if (ev.key === "Escape") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    cleanup(false);
                } else if (ev.key === "Enter") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    cleanup(true);
                }
            };

            overlay.addEventListener("pointerdown", (ev) => {
                ev.stopPropagation();
                if (ev.target === overlay) cleanup(false);
            });
            card.addEventListener("pointerdown", (ev) => ev.stopPropagation());
            btnCancel.addEventListener("click", (ev) => {
                ev.stopPropagation();
                cleanup(false);
            });
            btnOk.addEventListener("click", (ev) => {
                ev.stopPropagation();
                cleanup(true);
            });

            btnRow.append(btnCancel, btnOk);
            card.append(h, body, btnRow);
            overlay.appendChild(card);
            document.body.appendChild(overlay);
            window.addEventListener("keydown", onKey, true);
            try { btnCancel.focus(); } catch {}
        });
    }

    async function resetProjectWithConfirm() {
        const ok = await showInAppConfirmDialog({
            title: "New Project — jvX-Video Studio",
            message: "Clear the current timeline and output settings to start a new project?\n(You can still restore them with Undo / Ctrl+Z.)",
            confirmLabel: "Confirm",
            cancelLabel: "Cancel",
        });
        if (!ok) return false;

        if (isPlayingTimeline) stopTimelinePlayback();

        // Keep blob URLs alive so Undo can immediately restore local clips/audio if needed
        for (const uid of [...mediaElements.keys()]) {
            releaseClipMedia(uid, true);
        }

        const keepSize = isSizePair(state.size) ? [...state.size] : [BOUNDS.defaultW, BOUNDS.defaultH];
        const keepVol = state.volume;
        const keepMuted = state.muted;

        state = normalizeState({
            ...defaultState(),
            uiSize: keepSize,
            size: keepSize,
            volume: keepVol,
            muted: keepMuted,
        });

        const setWVal = (widget, val) => {
            if (!widget) return;
            widget.value = val;
            if (typeof widget.callback === "function") {
                try { widget.callback(val); } catch {}
            }
        };
        setWVal(wWidth, 0);
        setWVal(wHeight, 0);
        setWVal(wMult, 32);
        setWVal(wFps, 24.0);
        if (methodOpts.includes("crop")) setWVal(wMethod, "crop");
        if (resampleOpts.includes("lanczos")) setWVal(wResample, "lanczos");

        persistEdit();
        renderTimeline();
        seekGlobalTimeline(0);
        drawCompositeMonitor();
        node.setDirtyCanvas?.(true, true);
        flashButtonLabel(newProjBtn, "✓ New", "📄 New", "#10b981");
        return true;
    }

    async function saveProjectToFile() {
        const payload = buildProjectPayload();
        const jsonStr = JSON.stringify(payload, null, 2);
        const now = new Date();
        const pad2 = (n) => String(n).padStart(2, "0");
        const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
        const suggestedName = `jvx_studio_${stamp}.jvxstudio.json`;

        if (typeof window.showSaveFilePicker === "function") {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName,
                    types: [
                        {
                            description: "jvX-Video Studio Project",
                            accept: { "application/json": [".jvxstudio.json", ".json"] },
                        },
                    ],
                });
                const writable = await handle.createWritable();
                await writable.write(jsonStr);
                await writable.close();
                flashButtonLabel(saveProjBtn, "✓ Saved", "💾 Save", "#10b981");
                return;
            } catch (err) {
                if (err && err.name === "AbortError") return;
            }
        }

        try {
            const blob = new Blob([jsonStr], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = suggestedName;
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.setTimeout(() => {
                try { URL.revokeObjectURL(url); } catch {}
            }, 2000);
            flashButtonLabel(saveProjBtn, "✓ Saved", "💾 Save", "#10b981");
        } catch (err) {
            console.warn(`[${EXT_NAME}] Project save failed:`, err);
            flashButtonLabel(saveProjBtn, "⚠ Error", "💾 Save", "#ef4444");
        }
    }

    function applyProjectPayload(rawObj) {
        if (!rawObj || typeof rawObj !== "object") {
            throw new Error("Invalid project JSON");
        }
        const isWrapped = rawObj.format === "jvX-VideoStudio-Project" && rawObj.state && typeof rawObj.state === "object";
        const rawState = isWrapped
            ? rawObj.state
            : (Array.isArray(rawObj.clips) || Array.isArray(rawObj.videoTracks) ? rawObj : null);
        if (!rawState) {
            throw new Error("Not a jvX-Video Studio project file");
        }

        if (isPlayingTimeline) stopTimelinePlayback();

        for (const uid of [...mediaElements.keys()]) {
            releaseClipMedia(uid);
        }
        for (const u of audioBlobUrls.values()) {
            try { URL.revokeObjectURL(u); } catch {}
        }
        audioBlobUrls.clear();
        for (const uid of [...clipSvgFilters.keys()]) {
            removeClipSvgFilter(uid);
        }
        filmstripCanvasCache.clear();

        // Keep current node canvas dimensions so loading a project does not resize the node unexpectedly
        const keepSize = isSizePair(state.size) ? [...state.size] : [BOUNDS.defaultW, BOUNDS.defaultH];
        state = normalizeState({
            ...rawState,
            uiSize: keepSize,
            size: keepSize,
        });

        const out = isWrapped && rawObj.output && typeof rawObj.output === "object" ? rawObj.output : null;
        if (out) {
            const setWVal = (widget, val) => {
                if (!widget) return;
                widget.value = val;
                if (typeof widget.callback === "function") {
                    try { widget.callback(val); } catch {}
                }
            };
            if (Number.isFinite(Number(out.width))) setWVal(wWidth, Math.max(0, Math.round(Number(out.width))));
            if (Number.isFinite(Number(out.height))) setWVal(wHeight, Math.max(0, Math.round(Number(out.height))));
            if (Number.isFinite(Number(out.multiple))) setWVal(wMult, Math.max(1, Math.round(Number(out.multiple))));
            if (Number.isFinite(Number(out.fps))) setWVal(wFps, clampNum(Number(out.fps), 1, 120, 24.0));
            if (typeof out.method === "string" && methodOpts.includes(out.method)) setWVal(wMethod, out.method);
            if (typeof out.resample === "string" && resampleOpts.includes(out.resample)) setWVal(wResample, out.resample);
        }

        for (const c of state.clips) {
            ensureMediaElement(c);
        }
        persistEdit();
        renderTimeline();
        seekGlobalTimeline(0);
        fetchSystemFonts().then(() => {
            if (isLiveGraphNode(node)) {
                syncInspectorBar();
                drawCompositeMonitor();
            }
        });
        node.setDirtyCanvas?.(true, true);
    }

    async function loadProjectFromFile(file) {
        if (!file) return false;
        try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            applyProjectPayload(parsed);
            flashButtonLabel(loadProjBtn, "✓ Loaded", "📂 Load", "#10b981");
            return true;
        } catch (err) {
            console.warn(`[${EXT_NAME}] Project load failed:`, err);
            flashButtonLabel(loadProjBtn, "⚠ Invalid", "📂 Load", "#ef4444");
            return false;
        }
    }

    async function handleDroppedFiles(fileList, targetTrackIdx = 0, dropSec = null) {
        const mediaFiles = [];
        const audFiles = [];
        let projectFile = null;
        for (const f of Array.from(fileList || [])) {
            const low = (f.name || "").toLowerCase();
            if (low.endsWith(".jvxstudio.json") || low.endsWith(".json") || f.type === "application/json") {
                if (!projectFile) projectFile = f;
            } else if (f.type?.startsWith("audio/") || AUD_EXT_RE.test(low)) {
                audFiles.push(f);
            } else {
                mediaFiles.push(f);
            }
        }
        if (projectFile) {
            await loadProjectFromFile(projectFile);
            if (!mediaFiles.length && !audFiles.length) return;
        }
        if (mediaFiles.length) await ingestMediaFiles(mediaFiles, targetTrackIdx, dropSec);
        for (const af of audFiles) await ingestAudioFileToLayer(af, null);
    }

    // =========================================================================
    // Toolbar, Transport, Inspector & Settings Bindings
    // =========================================================================
    addMediaBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hiddenMediaPicker.click();
    });
    hiddenMediaPicker.addEventListener("change", () => {
        if (hiddenMediaPicker.files?.length) {
            const sel = getSelectedClip();
            const targetTr = sel ? sel.trackIndex : 0;
            ingestMediaFiles(hiddenMediaPicker.files, targetTr, null);
        }
        hiddenMediaPicker.value = "";
    });

    addTextBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (isPlayingTimeline) stopTimelinePlayback();
        // Prefer foreground overlay track (last track) if multiple tracks exist
        const targetTr = state.videoTracks.length > 1 ? state.videoTracks.length - 1 : 0;
        const startSec = roundTimeMs(globalTimeSec);
        const clip = normalizeClip(
            {
                mediaType: "text",
                trackIndex: targetTr,
                startSec,
                videoName: "Text",
                text: "Text",
                displayDuration: 3.0,
                fontSize: 64,
                textColor: "#ffffff",
                strokeColor: "#000000",
                strokeWidth: 3,
                textAlign: "center",
                bgColor: "#000000",
                bgOpacity: 0.0,
            },
            state.clips.length,
            Math.max(0, state.videoTracks.length - 1)
        );
        const placed = resolveClipPositionOnTrack(
            state.clips,
            clip.trackIndex,
            startSec,
            getClipEffectiveDuration(clip),
            clip.uid,
            { snapThresholdSec: 0.1 }
        );
        clip.startSec = placed.startSec;
        state.clips.push(clip);
        state.selectedClipUid = clip.uid;
        persistEdit();
        renderTimeline();
        seekGlobalTimeline(clip.startSec);
        fetchSystemFonts().then(() => syncInspectorBar());
    });

    addVTrackBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const nextNum = state.videoTracks.length + 1;
        state.videoTracks.push(normalizeTrack({ name: `V${nextNum}`, visible: true, muted: false }, nextNum - 1));
        persistEdit();
        renderTimeline();
    });

    addAudioBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const defaultFile = inputAudioFiles[0] || "";
        state.audioLayers.push(
            normalizeAudioLayer(
                {
                    audioPath: defaultFile,
                    audioName: defaultFile.split(/[\\/]/).pop() || "",
                    offsetSec: 0,
                    gain: 1.0,
                    loop: false,
                    enabled: true,
                },
                state.audioLayers.length
            )
        );
        persistEdit();
        renderTimeline();
    });

    zoomOutBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const cur = getTimelineLayoutMetrics().pxPerSec;
        state.zoomPxPerSec = clampNum(cur * 0.65, MIN_ZOOM_PX_PER_SEC, MAX_ZOOM_PX_PER_SEC, cur);
        persistState(node, state);
        renderTimeline();
    });

    zoomFitBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.zoomPxPerSec = 0;
        persistState(node, state);
        renderTimeline();
    });

    zoomInBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const cur = getTimelineLayoutMetrics().pxPerSec;
        state.zoomPxPerSec = clampNum(cur * 1.45, MIN_ZOOM_PX_PER_SEC, MAX_ZOOM_PX_PER_SEC, cur);
        persistState(node, state);
        renderTimeline();
    });

    const togglePlay = () => {
        if (isPlayingTimeline) stopTimelinePlayback();
        else startTimelinePlayback();
    };

    // Stage interactive selection, drag-to-move, corner-handle resize, and double-click playback
    const clientToCanvasCoords = (clientX, clientY) => {
        const stageRect = stage.getBoundingClientRect();
        const scale = getElementScale(stage);
        const localX = (clientX - stageRect.left) / Math.max(0.05, scale);
        const localY = (clientY - stageRect.top) / Math.max(0.05, scale);
        const disp = getStageCanvasDisplayRect();
        return {
            x: (localX - disp.left) / Math.max(1e-4, disp.scale),
            y: (localY - disp.top) / Math.max(1e-4, disp.scale),
            disp,
        };
    };

    const hookCornerResize = (handleEl) => {
        handleEl.addEventListener("pointerdown", (e) => {
            e.stopPropagation();
            e.preventDefault();
            const clip = getSelectedClip();
            if (!clip) return;
            const hit = lastRenderedBoxes.find((b) => b.clip.uid === clip.uid);
            if (!hit) return;
            if (isPlayingTimeline) stopTimelinePlayback();
            try { handleEl.setPointerCapture(e.pointerId); } catch {}

            const p0 = clientToCanvasCoords(e.clientX, e.clientY);
            const initDist = Math.max(8, Math.hypot(p0.x - hit.cx, p0.y - hit.cy));
            const origScale = clampNum(clip.scale, 0.05, 4.0, 1.0);

            const onMove = (ev) => {
                const p = clientToCanvasCoords(ev.clientX, ev.clientY);
                const curDist = Math.max(4, Math.hypot(p.x - hit.cx, p.y - hit.cy));
                const nextScale = clampNum(Math.round((origScale * (curDist / initDist)) * 100) / 100, 0.05, 4.0, origScale);
                clip.scale = nextScale;
                syncInspectorBar();
                drawCompositeMonitor();
            };

            const onUp = (ev) => {
                try { handleEl.releasePointerCapture(ev.pointerId); } catch {}
                handleEl.removeEventListener("pointermove", onMove);
                handleEl.removeEventListener("pointerup", onUp);
                handleEl.removeEventListener("pointercancel", onUp);
                persistEdit();
                syncInspectorBar();
                drawCompositeMonitor();
            };

            handleEl.addEventListener("pointermove", onMove);
            handleEl.addEventListener("pointerup", onUp);
            handleEl.addEventListener("pointercancel", onUp);
        });
    };

    for (const hEl of [handleNW, handleNE, handleSW, handleSE]) {
        hookCornerResize(hEl);
    }

    stage.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        if (e.target && e.target.dataset && e.target.dataset.corner) return;
        if (!state.clips.length) return;
        if (e.button !== 0) return;

        const p0 = clientToCanvasCoords(e.clientX, e.clientY);
        // Hit-test from front-most (highest trackIndex) to bottom-most
        let hit = null;
        for (let i = lastRenderedBoxes.length - 1; i >= 0; i--) {
            const b = lastRenderedBoxes[i];
            if (p0.x >= b.x && p0.x <= b.x + b.w && p0.y >= b.y && p0.y <= b.y + b.h) {
                hit = b;
                break;
            }
        }
        if (!hit) return;

        e.preventDefault();
        const targetClip = hit.clip;
        state.selectedClipUid = targetClip.uid;
        highlightSelectedClipBlock();
        syncInspectorBar();
        updateTransformOverlay();

        try { stage.setPointerCapture(e.pointerId); } catch {}
        const startClientX = e.clientX;
        const startClientY = e.clientY;
        const origPosX = targetClip.posX || 0;
        const origPosY = targetClip.posY || 0;
        let moved = false;

        const onMove = (ev) => {
            if (!moved && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) > 2) {
                moved = true;
                if (isPlayingTimeline) stopTimelinePlayback();
                stage.style.cursor = "grabbing";
            }
            if (!moved) return;
            const p = clientToCanvasCoords(ev.clientX, ev.clientY);
            const dxFrac = (p.x - p0.x) / Math.max(1, hit.cw);
            const dyFrac = (p.y - p0.y) / Math.max(1, hit.ch);
            targetClip.posX = clampNum(Math.round((origPosX + dxFrac) * 1000) / 1000, -2.0, 2.0, 0);
            targetClip.posY = clampNum(Math.round((origPosY + dyFrac) * 1000) / 1000, -2.0, 2.0, 0);
            syncInspectorBar();
            drawCompositeMonitor();
        };

        const onUp = (ev) => {
            stage.style.cursor = "pointer";
            try { stage.releasePointerCapture(ev.pointerId); } catch {}
            stage.removeEventListener("pointermove", onMove);
            stage.removeEventListener("pointerup", onUp);
            stage.removeEventListener("pointercancel", onUp);
            if (moved) {
                persistEdit();
                syncInspectorBar();
                drawCompositeMonitor();
            }
        };

        stage.addEventListener("pointermove", onMove);
        stage.addEventListener("pointerup", onUp);
        stage.addEventListener("pointercancel", onUp);
    });

    stage.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!state.clips.length) hiddenMediaPicker.click();
    });

    stage.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        if (e.target && e.target.dataset && e.target.dataset.corner) return;
        if (state.clips.length) togglePlay();
    });

    playBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePlay();
    });

    jumpStartBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (isPlayingTimeline) stopTimelinePlayback();
        seekGlobalTimeline(0);
    });

    jumpEndBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (isPlayingTimeline) stopTimelinePlayback();
        const stats = computeTimelineStats();
        seekGlobalTimeline(Math.max(0, stats.totalSec - 0.01));
    });

    stepBackBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        stepTimelineFrame(-1);
    });

    stepFwdBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        stepTimelineFrame(1);
    });

    setInBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const clip = getSelectedClip();
        if (!clip) return;
        const effDur = getClipEffectiveDuration(clip);
        const endSec = clip.startSec + effDur;
        if (globalTimeSec <= clip.startSec || globalTimeSec >= endSec - 0.04) return;
        const targetStart = roundTimeMs(globalTimeSec);
        const delta = targetStart - clip.startSec;
        if (clip.mediaType === "image" || clip.mediaType === "text") {
            clip.startSec = targetStart;
            clip.displayDuration = Math.max(0.05, roundTimeMs(endSec - clip.startSec));
        } else {
            const natDur = Math.max(0.1, clip.duration || effDur);
            clip.trimStart = clampNum(clip.trimStart + delta / natDur, 0, clip.trimEnd - 0.01, clip.trimStart);
            clip.startSec = targetStart;
        }
        persistEdit();
        renderTimeline();
        drawCompositeMonitor();
    });

    setOutBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const clip = getSelectedClip();
        if (!clip) return;
        const effDur = getClipEffectiveDuration(clip);
        const endSec = clip.startSec + effDur;
        if (globalTimeSec <= clip.startSec + 0.04 || globalTimeSec >= endSec) return;
        const newDur = roundTimeMs(globalTimeSec - clip.startSec);
        if (clip.mediaType === "image" || clip.mediaType === "text") {
            clip.displayDuration = Math.max(0.05, newDur);
        } else {
            const natDur = Math.max(0.1, clip.duration || effDur);
            clip.trimEnd = clampNum(clip.trimStart + newDur / natDur, clip.trimStart + 0.01, 1.0, clip.trimEnd);
        }
        persistEdit();
        renderTimeline();
        drawCompositeMonitor();
    });

    resetClipTrimBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const clip = getSelectedClip();
        if (!clip) return;
        if (clip.mediaType === "image" || clip.mediaType === "text") {
            clip.displayDuration = 3.0;
        } else {
            clip.trimStart = 0.0;
            clip.trimEnd = 1.0;
        }
        resolveTrackOverlaps(state.clips, clip.trackIndex);
        persistEdit();
        renderTimeline();
        drawCompositeMonitor();
    });

    speakerBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.muted = !state.muted;
        if (!state.muted && state.volume === 0) state.volume = 0.5;
        for (const a of activeMixAudios) a.muted = Boolean(state.muted);
        syncHeaderAndPlayhead();
        persistState(node, state);
    });

    volSlider.addEventListener("pointerup", () => { try { volSlider.blur(); root.focus({ preventScroll: true }); } catch {} });
    volSlider.addEventListener("change", () => { try { volSlider.blur(); root.focus({ preventScroll: true }); } catch {} });
    volSlider.addEventListener("input", () => {
        const v = clampNum((parseFloat(volSlider.value) || 0) / 100, 0, 1, 1);
        state.volume = v;
        state.muted = v === 0;
        syncHeaderAndPlayhead();
        persistState(node, state);
    });

    // Inspector controls
    const updateSelectedClipProp = (mutator, needTimelineRedraw = false, coalesceKey = "") => {
        const clip = getSelectedClip();
        if (!clip) return;
        mutator(clip);
        persistEdit(coalesceKey);
        if (needTimelineRedraw) renderTimeline();
        else syncInspectorBar();
        drawCompositeMonitor();
    };

    selClipBlend.addEventListener("change", () =>
        updateSelectedClipProp((c) => { c.blendMode = normalizeBlendMode(selClipBlend.value); }, true)
    );
    inpClipStart.addEventListener("change", () =>
        updateSelectedClipProp((c) => {
            const desired = Math.max(0, Math.round((parseFloat(inpClipStart.value) || 0) * 100) / 100);
            const res = resolveClipPositionOnTrack(state.clips, c.trackIndex, desired, getClipEffectiveDuration(c), c.uid, { preferredStart: c.startSec });
            c.startSec = res.startSec;
        }, true)
    );
    const applyClipDurationSec = (c, rawVal) => {
        const val = Number(rawVal);
        if (!Number.isFinite(val)) return;
        const { nextStart } = getClipTrackBounds(state.clips, c);
        if (c.mediaType === "image" || c.mediaType === "text") {
            const maxDur = Number.isFinite(nextStart) ? Math.max(0.05, Math.min(600, roundTimeMs(nextStart - c.startSec))) : 600;
            c.displayDuration = clampNum(roundTimeMs(val), 0.05, maxDur, Math.min(3.0, maxDur));
        } else {
            const nativeDur = Math.max(0.1, c.duration || getClipEffectiveDuration(c));
            const maxNativeRem = Math.max(0.04, nativeDur * (1.0 - c.trimStart));
            const maxByNeighbor = Number.isFinite(nextStart) ? Math.max(0.04, roundTimeMs(nextStart - c.startSec)) : Infinity;
            const maxDur = Math.max(0.04, Math.min(maxNativeRem, maxByNeighbor));
            const minDur = Math.min(maxDur, Math.max(0.04, nativeDur * 0.01));
            const targetDur = clampNum(val, minDur, maxDur, getClipEffectiveDuration(c));
            c.trimEnd = clampNum(c.trimStart + targetDur / nativeDur, c.trimStart + 0.01, 1.0, c.trimEnd);
        }
    };

    inpClipDur.addEventListener("change", () =>
        updateSelectedClipProp((c) => applyClipDurationSec(c, parseFloat(inpClipDur.value)), true)
    );
    inpClipOp.addEventListener("change", () =>
        updateSelectedClipProp((c) => { c.opacity = clampNum((parseFloat(inpClipOp.value) || 0) / 100, 0, 1, 1); }, false)
    );
    inpClipScale.addEventListener("change", () =>
        updateSelectedClipProp((c) => { c.scale = clampNum((parseFloat(inpClipScale.value) || 100) / 100, 0.05, 4, 1); }, false)
    );
    inpClipX.addEventListener("change", () =>
        updateSelectedClipProp((c) => { c.posX = clampNum((parseFloat(inpClipX.value) || 0) / 100, -2, 2, 0); }, false)
    );
    inpClipY.addEventListener("change", () =>
        updateSelectedClipProp((c) => { c.posY = clampNum((parseFloat(inpClipY.value) || 0) / 100, -2, 2, 0); }, false)
    );

    attachHorizontalDragNumber(inpClipStart, {
        min: 0, max: 3600, step: 0.05, pxPerStep: 5, hitTargetEl: fClipStart,
        onDragChange: (v) => updateSelectedClipProp((c) => {
            const res = resolveClipPositionOnTrack(state.clips, c.trackIndex, Math.max(0, v), getClipEffectiveDuration(c), c.uid, { preferredStart: c.startSec });
            c.startSec = res.startSec;
        }, true, "drag_start"),
    });
    attachHorizontalDragNumber(inpClipDur, {
        min: 0.04, max: 600, step: 0.05, pxPerStep: 5, hitTargetEl: fClipDur,
        onDragChange: (v) => updateSelectedClipProp((c) => applyClipDurationSec(c, v), true, "drag_dur"),
    });
    attachHorizontalDragNumber(inpClipOp, {
        min: 0, max: 100, step: 1, pxPerStep: 3, hitTargetEl: fClipOp,
        onDragChange: (v) => updateSelectedClipProp((c) => { c.opacity = clampNum(v / 100, 0, 1, 1); }, false, "drag_op"),
    });
    attachHorizontalDragNumber(inpClipScale, {
        min: 5, max: 400, step: 1, pxPerStep: 3, hitTargetEl: fClipScale,
        onDragChange: (v) => updateSelectedClipProp((c) => { c.scale = clampNum(v / 100, 0.05, 4, 1); }, false, "drag_sc"),
    });
    attachHorizontalDragNumber(inpClipX, {
        min: -100, max: 100, step: 1, pxPerStep: 3, hitTargetEl: fClipX,
        onDragChange: (v) => updateSelectedClipProp((c) => { c.posX = clampNum(v / 100, -2, 2, 0); }, false, "drag_x"),
    });
    attachHorizontalDragNumber(inpClipY, {
        min: -100, max: 100, step: 1, pxPerStep: 3, hitTargetEl: fClipY,
        onDragChange: (v) => updateSelectedClipProp((c) => { c.posY = clampNum(v / 100, -2, 2, 0); }, false, "drag_y"),
    });

    resetXformBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        updateSelectedClipProp((c) => {
            c.blendMode = "normal";
            c.opacity = 1.0;
            c.scale = 1.0;
            c.posX = 0.0;
            c.posY = 0.0;
        }, true);
    });

    inpClipText.addEventListener("input", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType !== "text") return;
            c.text = inpClipText.value;
            const firstLine = (c.text || "Text").split(/\r?\n/)[0] || "Text";
            c.videoName = firstLine.slice(0, 32);
            const titleNode = timelineInner.querySelector(`[data-clip-title-uid="${c.uid}"]`);
            if (titleNode) titleNode.textContent = firstLine;
            const blockNode = timelineInner.querySelector(`[data-clip-uid="${c.uid}"]`);
            if (blockNode) {
                const effDur = getClipEffectiveDuration(c);
                blockNode.title = `${firstLine} • Start: ${c.startSec.toFixed(2)}s • Dur: ${effDur.toFixed(2)}s\nDrag body to move freely • Drag left/right edges to trim`;
            }
        }, false, "inp_text")
    );
    inpFontSearch.addEventListener("input", () => {
        const clip = getSelectedClip();
        populateFontSelect(inpFontSearch.value, clip?.fontPath || "");
    });
    selClipFont.addEventListener("change", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType !== "text") return;
            c.fontPath = selClipFont.value || "";
            const opt = selClipFont.selectedOptions?.[0];
            c.fontName = opt ? opt.textContent : "";
            c.fontFamily = opt?.dataset?.family || "";
        }, false)
    );
    inpTextSize.addEventListener("change", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType !== "text") return;
            c.fontSize = clampNum(parseFloat(inpTextSize.value), 8, 600, 64);
        }, false)
    );
    attachHorizontalDragNumber(inpTextSize, {
        min: 8, max: 600, step: 1, pxPerStep: 3, hitTargetEl: fTextSize,
        onDragChange: (v) => updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.fontSize = clampNum(v, 8, 600, 64);
        }, false, "drag_tsize"),
    });
    selTextAlign.addEventListener("change", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.textAlign = selTextAlign.value || "center";
        }, false)
    );
    inpTextColor.addEventListener("input", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.textColor = inpTextColor.value || "#ffffff";
        }, false, "col_text")
    );
    inpStrokeColor.addEventListener("input", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.strokeColor = inpStrokeColor.value || "#000000";
        }, false, "col_stroke")
    );
    inpStrokeWidth.addEventListener("change", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.strokeWidth = clampNum(parseFloat(inpStrokeWidth.value), 0, 40, 3);
        }, false)
    );
    attachHorizontalDragNumber(inpStrokeWidth, {
        min: 0, max: 40, step: 1, pxPerStep: 5, hitTargetEl: fStrokeWrap,
        onDragChange: (v) => updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.strokeWidth = clampNum(v, 0, 40, 3);
        }, false, "drag_sw"),
    });
    inpBgColor.addEventListener("input", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.bgColor = inpBgColor.value || "#000000";
        }, false, "col_bg")
    );
    inpBgOp.addEventListener("change", () =>
        updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.bgOpacity = clampNum((parseFloat(inpBgOp.value) || 0) / 100, 0, 1, 0);
        }, false)
    );
    attachHorizontalDragNumber(inpBgOp, {
        min: 0, max: 100, step: 2, pxPerStep: 3, hitTargetEl: fBgWrap,
        onDragChange: (v) => updateSelectedClipProp((c) => {
            if (c.mediaType === "text") c.bgOpacity = clampNum(v / 100, 0, 1, 0);
        }, false, "drag_bgop"),
    });

    newProjBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        resetProjectWithConfirm();
    });

    saveProjBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        saveProjectToFile();
    });

    loadProjBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hiddenProjectPicker.click();
    });

    hiddenProjectPicker.addEventListener("change", async () => {
        const f = hiddenProjectPicker.files?.[0];
        if (f) await loadProjectFromFile(f);
        hiddenProjectPicker.value = "";
    });

    // =========================================================================
    // Direct Streaming MP4 Export (Constant Low-RAM Backend Pipeline)
    // =========================================================================
    let activeExportJobId = "";
    let exportPollTimer = null;
    let lastExportResult = null;

    function stopExportPolling() {
        if (exportPollTimer !== null) {
            window.clearInterval(exportPollTimer);
            exportPollTimer = null;
        }
    }

    function setExportUiRunning(running) {
        exportMp4Btn.disabled = running;
        exportMp4Btn.style.opacity = running ? "0.6" : "1";
        exportMp4Btn.style.cursor = running ? "default" : "pointer";
        exportMp4Btn.textContent = running ? "⏳ Exporting..." : "🎬 Export MP4 (Stream)";
    }

    function showExportMp4Modal() {
        const stats = computeTimelineStats();
        const { ow, oh } = getMonitorOutputDims();
        const ew = ow > 2 ? ow - (ow % 2) : Math.max(2, ow);
        const eh = oh > 2 ? oh - (oh % 2) : Math.max(2, oh);

        return new Promise((resolve) => {
            const overlay = document.createElement("div");
            overlay.style.cssText = `
                position: fixed;
                inset: 0;
                z-index: 99999;
                background: rgba(5, 8, 14, 0.68);
                backdrop-filter: blur(2px);
                display: flex;
                align-items: center;
                justify-content: center;
                font-family: system-ui, -apple-system, sans-serif;
            `;
            const card = document.createElement("div");
            card.style.cssText = `
                width: min(400px, calc(100vw - 32px));
                background: #171d28;
                border: 1px solid #334155;
                border-radius: 8px;
                box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
                padding: 14px 16px;
                color: #e6ecf5;
                display: flex;
                flex-direction: column;
                gap: 10px;
                box-sizing: border-box;
            `;
            const h = document.createElement("div");
            h.textContent = "🎬 Direct Stream Export MP4";
            h.style.cssText = "font-size:13px;font-weight:700;color:#f8fafc;";

            const infoBox = document.createElement("div");
            infoBox.textContent = `Output: ${ew}×${eh} • ${stats.outFps.toFixed(1)}fps • ${formatClock(stats.totalSec)} (${stats.totalFrames.toLocaleString()}f)\nStreams in small chunks directly to FFmpeg (GPU-preferred) without loading all frames into RAM.`;
            infoBox.style.cssText = "font-size:10.5px;line-height:1.45;color:#94a3b8;white-space:pre-line;padding:6px 8px;background:#0f141d;border:1px solid #263144;border-radius:5px;";

            const prefixRow = document.createElement("div");
            prefixRow.style.cssText = "display:flex;flex-direction:column;gap:4px;";
            const prefixLbl = document.createElement("span");
            prefixLbl.textContent = "Filename Prefix (saved under ComfyUI/output/)";
            prefixLbl.style.cssText = "font-size:10px;font-weight:600;color:#cbd5e1;";
            const prefixInp = document.createElement("input");
            prefixInp.type = "text";
            prefixInp.value = state.exportPrefix || "video/jvx_studio";
            prefixInp.placeholder = "video/jvx_studio";
            prefixInp.style.cssText = `
                width: 100%;
                height: 28px;
                padding: 0 8px;
                box-sizing: border-box;
                background: #0d1118;
                color: #f1f5f9;
                border: 1px solid #475569;
                border-radius: 5px;
                font-size: 11.5px;
                outline: none;
                user-select: text;
            `;
            prefixRow.append(prefixLbl, prefixInp);

            const codecRow = document.createElement("div");
            codecRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";
            const codecLbl = document.createElement("span");
            codecLbl.textContent = "Video Codec";
            codecLbl.style.cssText = "font-size:10.5px;font-weight:600;color:#cbd5e1;";
            const codecSel = document.createElement("select");
            codecSel.style.cssText = `
                flex: 1 1 0%;
                height: 28px;
                padding: 0 8px;
                background: #0d1118;
                color: #f1f5f9;
                border: 1px solid #475569;
                border-radius: 5px;
                font-size: 11px;
                cursor: pointer;
            `;
            for (const opt of [
                { val: "h264", lbl: "H.264 / AVC (MP4 — best compatibility)" },
                { val: "hevc", lbl: "H.265 / HEVC (MP4 — smaller files)" },
            ]) {
                const o = document.createElement("option");
                o.value = opt.val;
                o.textContent = opt.lbl;
                o.style.background = "#141820";
                codecSel.appendChild(o);
            }
            codecSel.value = state.exportCodec === "hevc" ? "hevc" : "h264";
            codecRow.append(codecLbl, codecSel);

            const btnRow = document.createElement("div");
            btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:2px;";

            const btnCancel = document.createElement("button");
            btnCancel.type = "button";
            btnCancel.textContent = "Cancel";
            btnCancel.style.cssText = `
                height: 28px;
                padding: 0 12px;
                background: #202938;
                color: #cbd5e1;
                border: 1px solid #475569;
                border-radius: 5px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
            `;

            const btnStart = document.createElement("button");
            btnStart.type = "button";
            btnStart.textContent = "🎬 Start Export";
            btnStart.style.cssText = `
                height: 28px;
                padding: 0 14px;
                background: #102c26;
                color: #6ee7b7;
                border: 1px solid #10b981;
                border-radius: 5px;
                font-size: 11px;
                font-weight: 700;
                cursor: pointer;
            `;

            let settled = false;
            const cleanup = (val) => {
                if (settled) return;
                settled = true;
                window.removeEventListener("keydown", onKey, true);
                overlay.remove();
                resolve(val);
            };
            const submit = () => {
                const pfx = prefixInp.value.trim() || "video/jvx_studio";
                cleanup({ filename_prefix: pfx, codec: codecSel.value === "hevc" ? "hevc" : "h264" });
            };
            const onKey = (ev) => {
                if (ev.key === "Escape") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    cleanup(null);
                } else if (ev.key === "Enter") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    submit();
                }
            };
            overlay.addEventListener("pointerdown", (ev) => {
                ev.stopPropagation();
                if (ev.target === overlay) cleanup(null);
            });
            card.addEventListener("pointerdown", (ev) => ev.stopPropagation());
            prefixInp.addEventListener("keydown", (ev) => ev.stopPropagation());
            btnCancel.addEventListener("click", (ev) => { ev.stopPropagation(); cleanup(null); });
            btnStart.addEventListener("click", (ev) => { ev.stopPropagation(); submit(); });

            btnRow.append(btnCancel, btnStart);
            card.append(h, infoBox, prefixRow, codecRow, btnRow);
            overlay.appendChild(card);
            document.body.appendChild(overlay);
            window.addEventListener("keydown", onKey, true);
            try {
                prefixInp.focus();
                prefixInp.select();
            } catch {}
        });
    }

    function updateExportStatusUi(data) {
        if (!data) return;
        exportStatusBar.style.display = "flex";
        const st = data.status || "running";
        const ph = data.phase || "";
        const doneF = Number(data.done_frames) || 0;
        const totalF = Number(data.total_frames) || 0;
        const pct = Math.round(clampNum(Number(data.progress) || 0, 0, 1, 0) * 100);
        const enc = data.encoder ? ` • ${data.encoder}` : "";
        const elap = Number.isFinite(Number(data.elapsed)) ? ` • ${Number(data.elapsed).toFixed(1)}s` : "";

        exportCancelBtn.style.display = st === "running" ? "inline-flex" : "none";
        exportOpenBtn.style.display = st === "done" && data.filename ? "inline-flex" : "none";
        exportFolderBtn.style.display = st === "done" && data.filename ? "inline-flex" : "none";
        exportDismissBtn.style.display = st !== "running" ? "inline-flex" : "none";

        if (st === "running") {
            exportProgTrack.style.display = "block";
            exportProgFill.style.background = ph === "mixing_audio" ? "#f59e0b" : "#38bdf8";
            exportProgFill.style.width = ph === "encoding" ? `${Math.max(2, pct)}%` : (ph === "finalizing" ? "100%" : "8%");
            exportStatusText.style.color = "#bae6fd";
            if (ph === "preparing") {
                exportStatusText.textContent = `⏳ Preparing timeline...${elap}`;
            } else if (ph === "mixing_audio") {
                exportStatusText.textContent = `🔊 Mixing audio tracks...${elap}`;
            } else if (ph === "finalizing") {
                exportStatusText.textContent = `📦 Finalizing MP4 (${totalF.toLocaleString()}f)${enc}${elap}`;
            } else {
                exportStatusText.textContent = `🎬 Encoding ${doneF.toLocaleString()} / ${totalF.toLocaleString()}f (${pct}%)${enc}${elap}`;
            }
        } else if (st === "done") {
            lastExportResult = { filename: data.filename, subfolder: data.subfolder || "" };
            exportProgTrack.style.display = "block";
            exportProgFill.style.background = "#10b981";
            exportProgFill.style.width = "100%";
            exportStatusText.style.color = "#6ee7b7";
            exportStatusText.textContent = `✓ Saved: ${data.filename} (${totalF.toLocaleString()}f • ${data.width}×${data.height}${enc}${elap})`;
            setExportUiRunning(false);
            stopExportPolling();
            activeExportJobId = "";
        } else if (st === "cancelled") {
            exportProgTrack.style.display = "none";
            exportStatusText.style.color = "#fcd34d";
            exportStatusText.textContent = `⏹ Export cancelled${elap}`;
            setExportUiRunning(false);
            stopExportPolling();
            activeExportJobId = "";
        } else {
            exportProgTrack.style.display = "none";
            exportStatusText.style.color = "#fca5a5";
            exportStatusText.textContent = `⚠ Export error: ${data.error || "Unknown error"}`;
            setExportUiRunning(false);
            stopExportPolling();
            activeExportJobId = "";
        }
    }

    async function startStreamExportFlow() {
        if (activeExportJobId) return;
        const stats = computeTimelineStats();
        if (stats.activeCount <= 0 || stats.totalSec <= 0) {
            updateExportStatusUi({ status: "error", error: "Add at least one active clip before exporting." });
            return;
        }
        if (isPlayingTimeline) stopTimelinePlayback();

        const cfg = await showExportMp4Modal();
        if (!cfg) return;

        state.exportPrefix = cfg.filename_prefix;
        state.exportCodec = cfg.codec;
        persistState(node, state);

        setExportUiRunning(true);
        updateExportStatusUi({ status: "running", phase: "preparing", progress: 0, elapsed: 0 });

        try {
            const resp = await api.fetchApi("/jvx_video_studio/export", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    width: Math.max(0, Math.round(Number(wWidth?.value ?? 0))),
                    height: Math.max(0, Math.round(Number(wHeight?.value ?? 0))),
                    method: String(wMethod?.value ?? "crop"),
                    resample: String(wResample?.value ?? "lanczos"),
                    multiple: Math.max(1, Math.round(Number(wMult?.value ?? 32))),
                    fps: clampNum(Number(wFps?.value ?? 24.0), 1, 120, 24.0),
                    studio_state: serializeForBackend(state),
                    filename_prefix: cfg.filename_prefix,
                    codec: cfg.codec,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok || !data?.job_id) {
                updateExportStatusUi({ status: "error", error: data?.error || `HTTP ${resp.status}` });
                return;
            }
            activeExportJobId = data.job_id;
            stopExportPolling();
            exportPollTimer = window.setInterval(async () => {
                if (!activeExportJobId || !root.isConnected) {
                    stopExportPolling();
                    return;
                }
                try {
                    const stResp = await api.fetchApi(`/jvx_video_studio/export_status?job_id=${encodeURIComponent(activeExportJobId)}`);
                    if (!stResp.ok) {
                        updateExportStatusUi({ status: "error", error: `Status check failed (${stResp.status})` });
                        return;
                    }
                    const stData = await stResp.json();
                    updateExportStatusUi(stData);
                } catch (err) {
                    updateExportStatusUi({ status: "error", error: String(err?.message || err) });
                }
            }, 400);
        } catch (err) {
            updateExportStatusUi({ status: "error", error: String(err?.message || err) });
        }
    }

    exportMp4Btn.addEventListener("click", (e) => {
        e.stopPropagation();
        startStreamExportFlow();
    });

    exportCancelBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!activeExportJobId) return;
        exportCancelBtn.disabled = true;
        exportCancelBtn.textContent = "Cancelling...";
        try {
            await api.fetchApi("/jvx_video_studio/export_cancel", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ job_id: activeExportJobId }),
            });
        } catch {}
        exportCancelBtn.disabled = false;
        exportCancelBtn.textContent = "✕ Cancel";
    });

    const openExportedOutput = async (action) => {
        if (!lastExportResult?.filename) return;
        try {
            await api.fetchApi("/jvx_video_saver_open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    action,
                    filename: lastExportResult.filename,
                    subfolder: lastExportResult.subfolder || "",
                }),
            });
        } catch (err) {
            console.warn(`[${EXT_NAME}] Open exported video failed:`, err);
        }
    };

    exportOpenBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openExportedOutput("player");
    });

    exportFolderBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openExportedOutput("folder");
    });

    exportDismissBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        exportStatusBar.style.display = "none";
    });

    // Global Drag & Drop onto the entire Studio UI (prevents ComfyUI canvas from hijacking .jvxstudio.json drops)
    root.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            e.stopPropagation();
        }
    });
    root.addEventListener("drop", async (e) => {
        const files = e.dataTransfer?.files;
        if (!files || !files.length) return;
        e.preventDefault();
        e.stopPropagation();
        await handleDroppedFiles(files, 0, null);
    });

    // Output settings widget bindings
    const commitWidget = (widget, val) => {
        if (!widget) return;
        widget.value = val;
        if (typeof widget.callback === "function") widget.callback(val);
        recordHistory(`out_${widget.name || "w"}`);
        renderTimeline();
        drawCompositeMonitor();
        node.setDirtyCanvas?.(true, true);
    };

    inpWidth.addEventListener("change", () => commitWidget(wWidth, Math.max(0, parseInt(inpWidth.value, 10) || 0)));
    inpHeight.addEventListener("change", () => commitWidget(wHeight, Math.max(0, parseInt(inpHeight.value, 10) || 0)));
    inpMult.addEventListener("change", () => commitWidget(wMult, Math.max(1, parseInt(inpMult.value, 10) || 32)));
    inpFps.addEventListener("change", () => commitWidget(wFps, clampNum(parseFloat(inpFps.value), 1, 120, 24)));
    selMethod.addEventListener("change", () => commitWidget(wMethod, selMethod.value));
    selResample.addEventListener("change", () => commitWidget(wResample, selResample.value));

    attachHorizontalDragNumber(inpWidth, {
        min: 0, max: 8192, step: () => Math.max(1, Math.round(Number(wMult?.value ?? 32))), pxPerStep: 8, hitTargetEl: fieldW,
        onDragChange: (v) => commitWidget(wWidth, v),
    });
    attachHorizontalDragNumber(inpHeight, {
        min: 0, max: 8192, step: () => Math.max(1, Math.round(Number(wMult?.value ?? 32))), pxPerStep: 8, hitTargetEl: fieldH,
        onDragChange: (v) => commitWidget(wHeight, v),
    });
    attachHorizontalDragNumber(inpMult, {
        min: 1, max: 4096, step: 1, pxPerStep: 6, hitTargetEl: fieldMult,
        onDragChange: (v) => commitWidget(wMult, v),
    });
    attachHorizontalDragNumber(inpFps, {
        min: 1, max: 120, step: 0.5, pxPerStep: 6, hitTargetEl: fieldFps,
        onDragChange: (v) => commitWidget(wFps, v),
    });

    // =========================================================================
    // ResizeObserver for Zero-Overflow Timeline Fit
    // =========================================================================
    if (typeof ResizeObserver !== "undefined") {
        vpResizeObserver = new ResizeObserver(() => {
            if (!isLiveGraphNode(node) || !timelineViewport.isConnected) return;
            const curW = Math.floor(timelineViewport.clientWidth || 0);
            if (curW > TRACK_HEADER_W + 60 && Math.abs(curW - lastMeasuredVpW) >= 2) {
                renderTimeline();
            }
            updateTransformOverlay();
        });
        vpResizeObserver.observe(timelineViewport);
        vpResizeObserver.observe(stage);
    }

    // =========================================================================
    // DOM Widget & Persistent Sizing
    // =========================================================================
    hideAllWidgets();

    const domWidget = node.addDOMWidget("jvx_video_studio_ui", "JVX_VIDEO_STUDIO_UI", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => MIN_DOM_H,
    });
    installFlexibleDomWidgetSizing(domWidget, MIN_DOM_H, 340);

    const sizing = installPersistentNodeSizing(node, {
        propKey: PROP_KEY,
        bounds: BOUNDS,
        getState: () => state,
        onPersist: (st) => persistState(node, st),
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
            persistState(node, state);
            if (state.zoomPxPerSec === 0) {
                renderTimeline();
            }
        }
        const res = prevOnResize ? prevOnResize.call(this, this.size) : undefined;
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const refreshFromNode = (data = null) => {
        cleanseNullMetaProps(node);
        hideAllWidgets();
        const w = getW("studio_state");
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
        if (domWidget) {
            domWidget.hidden = false;
            if (!domWidget.element && root) {
                domWidget.element = root;
            }
            if (Array.isArray(node.widgets) && !node.widgets.includes(domWidget)) {
                node.widgets.push(domWidget);
            }
        }
        for (const c of state.clips) {
            ensureMediaElement(c);
        }
        renderTimeline();
        seekGlobalTimeline(globalTimeSec);
        sizing.syncNow(true);
        persistState(node, state);
        resetHistory();
        app.graph?.setDirtyCanvas(true, true);
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        refreshFromNode(data);
        return res;
    };

    const prevOnSerialize = node.onSerialize;
    node.onSerialize = function (o) {
        cleanseNullMetaProps(this);
        persistState(this, state);
        if (prevOnSerialize) return prevOnSerialize.apply(this, arguments);
    };

    const studioHandle = {
        node,
        root,
        isHovered: () => isPointerInsideRoot,
        hasClips: () => state.clips.length > 0,
        togglePlay: () => togglePlay(),
        stepFrame: (delta) => stepTimelineFrame(delta),
        canUndo: () => undoStack.length > 0,
        canRedo: () => redoStack.length > 0,
        undo: () => performUndo(),
        redo: () => performRedo(),
    };
    ensureStudioKeyboardShortcuts();
    _studioInstances.add(studioHandle);

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        _studioInstances.delete(studioHandle);
        stopExportPolling();
        stopTimelinePlayback();
        try { vpResizeObserver?.disconnect(); } catch {}
        for (const uid of [...mediaElements.keys()]) {
            releaseClipMedia(uid);
        }
        for (const u of audioBlobUrls.values()) {
            try { URL.revokeObjectURL(u); } catch {}
        }
        audioBlobUrls.clear();
        for (const uid of [...clipSvgFilters.keys()]) {
            removeClipSvgFilter(uid);
        }
        filmstripCanvasCache.clear();
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    node.__jVideoStudioUI = { refreshFromNode };
    refreshInputAudioList().then(() => {
        if (isLiveGraphNode(node) && state.audioLayers.length > 0) renderTimeline();
    });
    fetchSystemFonts().then(() => {
        if (isLiveGraphNode(node)) {
            syncInspectorBar();
            drawCompositeMonitor();
        }
    });
    refreshFromNode();
    requestAnimationFrame(() => {
        if (!isLiveGraphNode(node)) return;
        if (root && !root.isConnected && domWidget) {
            domWidget.element = root;
        }
        sizing.syncNow(true);
        renderTimeline();
        drawCompositeMonitor();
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
            if (!this.__jVideoStudioAttached) {
                this.__jVideoStudioAttached = true;
                attachVideoStudioUI(this);
            } else {
                this.__jVideoStudioUI?.refreshFromNode?.();
            }
            return ret;
        };
    },
});
