import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import {
    attachHorizontalDragNumber,
    clampNum,
    hideWidget,
    installCollapsibleIoSlots,
    installPersistentNodeSizing,
    isSizePair,
} from "./core_ui.js";

const EXT_NAME = "jvXnodes.VideoSaver";
const TARGET_NODE = "jvX_VideoSaver";
const PROP_KEY = "jvXVideoSaverState";
const MIN_DOM_H = 240;

const BOUNDS = {
    minW: 320,
    minH: 280,
    maxW: 2400,
    maxH: 2200,
    defaultW: 460,
    defaultH: 490,
};

const COMPACT_SAVER_WIDGETS = [
    "filename_prefix",
    "fps_value",
    "format",
    "codec",
    "bit_depth",
    "color_space",
    "chroma_subsampling",
];

function ensureHideNativePreviewStyle() {
    if (typeof document === "undefined") return;
    if (document.getElementById("jvx-hide-native-preview-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-hide-native-preview-styles";
    style.textContent = `
        /* Hide Nodes 2.0 duplicate native image/video preview rendered after .lg-node-widgets */
        .lg-node-widgets:has([data-jvx-hide-native-preview="1"]) ~ *:not([class*="resize"]):not([class*="handle"]):not([data-testid*="resize"]) {
            display: none !important;
        }
        /* Hide any duplicate native preview widget rendered inside .lg-node-widgets after our custom DOM widget */
        .lg-node-widget:has([data-jvx-hide-native-preview="1"]) ~ .lg-node-widget {
            display: none !important;
        }
        /* Fallback selectors for Vue NodePreview containers */
        :has(> .lg-node-widgets [data-jvx-hide-native-preview="1"]) > [class*="preview"]:not(.lg-node-widgets) {
            display: none !important;
        }
    `;
    document.head.appendChild(style);
}

function ensureVideoSaverLayoutStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById("jvx-video-saver-layout-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-video-saver-layout-styles";
    style.textContent = `
        /* ComfyUI Frontend 1.61+ (Nodes 2.0): full-flex DOM layout for jvX-Video Saver */
        .lg-node-widgets:has(.jvx-video-saver-root) {
            flex: 1 1 0% !important;
            min-height: 0px !important;
            gap: 0px !important;
            row-gap: 0px !important;
            padding: 0px !important;
            display: flex !important;
            flex-direction: column !important;
        }
        .lg-node-widget:has(.jvx-video-saver-root) {
            flex: 1 1 0% !important;
            height: auto !important;
            min-height: 0px !important;
            align-self: stretch !important;
            justify-content: flex-start !important;
            margin-top: 0px !important;
            padding-top: 0px !important;
            overflow: hidden !important;
        }
        .lg-node-widget:has(.jvx-video-saver-root) > * {
            align-self: stretch !important;
            width: 100% !important;
            height: 100% !important;
            min-height: 0px !important;
        }
        .lg-node-widgets:has(.jvx-video-saver-root) > *:not(:has(.jvx-video-saver-root)) {
            display: none !important;
        }
    `;
    document.head.appendChild(style);
}

function clearNodeCanvasOutput(node) {
    if (!node) return;
    try {
        if (app && app.nodeOutputs) {
            delete app.nodeOutputs[node.id];
            delete app.nodeOutputs[String(node.id)];
        }
    } catch {}
    try {
        if (app && app.nodePreviewImages) {
            delete app.nodePreviewImages[node.id];
            delete app.nodePreviewImages[String(node.id)];
        }
    } catch {}
}

function hideCompactSaverWidget(node, name) {
    const w = hideWidget(node, name);
    if (!w) return null;
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    return w;
}

function formatTime(sec) {
    const v = Math.max(0, Number(sec) || 0);
    const m = Math.floor(v / 60);
    const s = v - m * 60;
    return m > 0 ? `${m}:${s.toFixed(2).padStart(5, "0")}` : `${v.toFixed(2)}s`;
}

function buildOutputVideoUrl(info) {
    if (!info || !info.filename) return "";
    const fn = encodeURIComponent(info.filename);
    const sub = info.subfolder ? `&subfolder=${encodeURIComponent(info.subfolder)}` : "";
    const t = encodeURIComponent(info.type || "output");
    const ts = info._ts ? `&t=${encodeURIComponent(String(info._ts))}` : "";
    return api.apiURL(`/view?filename=${fn}&type=${t}${sub}${ts}`);
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        slotsCollapsed: false,
        volume: 1.0,
        muted: true,
        videoInfo: null,
    };
}

function normalizeState(raw) {
    const def = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(src.size) ? src.size : def.size;
    return {
        size: [
            Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
            Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
        ],
        slotsCollapsed: Boolean(src.slotsCollapsed),
        volume: clampNum(src.volume, 0.0, 1.0, 1.0),
        muted: src.muted === undefined ? true : Boolean(src.muted),
        videoInfo: src.videoInfo && typeof src.videoInfo === "object" ? src.videoInfo : null,
    };
}

function cleanseNullMetaProps(node) {
    if (!node || !node.properties || typeof node.properties !== "object") return;
    for (const k of ["aux_id", "cnr_id", "ver"]) {
        if (node.properties[k] === null) {
            delete node.properties[k];
        }
    }
}

function persistState(node, state) {
    node.properties = node.properties || {};
    cleanseNullMetaProps(node);
    node.properties[PROP_KEY] = {
        ...state,
        size: [...state.size],
    };
}

function installFlexibleDomWidgetSizing(domWidget, minHeight, minWidth = 260) {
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
            if ((typeof window !== "undefined" && window.LiteGraph?.vueNodesMode) || (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode)) {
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

function attachVideoSaverUI(node) {
    ensureHideNativePreviewStyle();
    ensureVideoSaverLayoutStyles();
    cleanseNullMetaProps(node);

    if (node && node.__jVideoSaverUI) {
        try {
            node.__jVideoSaverUI.refreshFromNode?.();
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
    let isSeeking = false;
    let videoLoadFailed = false;

    const getW = (name) => node.widgets?.find((item) => item && item.name === name) || null;
    const hideAllNativeWidgets = () => {
        for (const wName of COMPACT_SAVER_WIDGETS) {
            hideCompactSaverWidget(node, wName);
        }
    };

    const root = document.createElement("div");
    root.className = "jvx-video-saver-root";
    root.dataset.jvxDomRoot = "1";
    root.dataset.jvxHideNativePreview = "1";
    root.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        min-height: 0;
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

    // =========================================================================
    // 1. Compact Settings Panel (3 rows, unified with Video Loader / Audio Loader)
    // =========================================================================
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

    const rowStyle = `
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 5px;
        width: 100%;
    `;

    const fieldStyle = `
        display: flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
        background: #0f141d;
        border: 1px solid #2c374c;
        border-radius: 4px;
        padding: 2px 6px;
        box-sizing: border-box;
    `;

    const labelStyle = `
        font-size: 9.5px;
        color: #8fa1bc;
        font-weight: 600;
        white-space: nowrap;
        flex-shrink: 0;
    `;

    const controlStyle = `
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

    const makeField = (labelText, inputEl, flexSpec = "1 1 84px", title = "") => {
        const wrap = document.createElement("div");
        wrap.style.cssText = fieldStyle;
        wrap.style.flex = flexSpec;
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

    const wPrefix = getW("filename_prefix");
    const wFps = getW("fps_value");
    const wFormat = getW("format");
    const wCodec = getW("codec");
    const wBitDepth = getW("bit_depth");
    const wColorSpace = getW("color_space");
    const wChroma = getW("chroma_subsampling");

    const formatOpts = Array.isArray(wFormat?.options?.values)
        ? wFormat.options.values
        : ["auto", "mp4", "mkv", "webm", "mov"];
    const codecOpts = Array.isArray(wCodec?.options?.values)
        ? wCodec.options.values
        : ["auto", "h264", "av1", "vp9", "prores"];
    const bitDepthOpts = Array.isArray(wBitDepth?.options?.values)
        ? wBitDepth.options.values
        : ["auto", "8", "10"];
    const colorSpaceOpts = Array.isArray(wColorSpace?.options?.values)
        ? wColorSpace.options.values
        : ["sRGB", "HDR", "HDR PQ"];
    const chromaOpts = Array.isArray(wChroma?.options?.values)
        ? wChroma.options.values
        : ["auto", "444", "422", "420"];

    const inpPrefix = document.createElement("input");
    inpPrefix.type = "text";
    inpPrefix.placeholder = "video/ComfyUI";
    inpPrefix.spellcheck = false;
    inpPrefix.value = String(wPrefix?.value ?? "video/ComfyUI");

    const inpFps = document.createElement("input");
    inpFps.type = "number";
    inpFps.min = "1";
    inpFps.max = "120";
    inpFps.step = "0.5";
    inpFps.value = String(wFps?.value ?? 24.0);

    const selFormat = makeSelect(formatOpts, wFormat?.value ?? "auto");
    const selCodec = makeSelect(codecOpts, wCodec?.value ?? "auto");
    const selBitDepth = makeSelect(bitDepthOpts, wBitDepth?.value ?? "auto");
    const selColorSpace = makeSelect(colorSpaceOpts, wColorSpace?.value ?? "sRGB");
    const selChroma = makeSelect(chromaOpts, wChroma?.value ?? "auto");

    const fieldPrefix = makeField("Prefix", inpPrefix, "2.2 1 120px", "Output filename prefix (subfolder/name)");
    inpPrefix.style.userSelect = "text";
    const fieldFps = makeField("FPS", inpFps, "0.9 1 72px", "Output frame rate (drag horizontally or click to edit)");

    const fieldFormat = makeField("Format", selFormat, "1 1 80px", "Video container format");
    const fieldCodec = makeField("Codec", selCodec, "1 1 84px", "Video codec");
    const fieldBitDepth = makeField("Bit", selBitDepth, "0.85 1 66px", "Bit depth (auto / 8 / 10)");

    const fieldColorSpace = makeField("Color", selColorSpace, "1.1 1 88px", "Color space (sRGB / HDR / HDR PQ)");
    const fieldChroma = makeField("Chroma", selChroma, "1 1 82px", "Chroma subsampling (auto / 444 / 422 / 420)");

    const toggleSlotsBtn = document.createElement("button");
    toggleSlotsBtn.type = "button";
    toggleSlotsBtn.title = "Collapse / expand I/O slots";
    toggleSlotsBtn.style.cssText = `
        height: 22px;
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

    const row1 = document.createElement("div");
    row1.style.cssText = rowStyle;
    row1.append(toggleSlotsBtn, fieldPrefix, fieldFps);

    const row2 = document.createElement("div");
    row2.style.cssText = rowStyle;
    row2.append(fieldFormat, fieldCodec, fieldBitDepth);

    const row3 = document.createElement("div");
    row3.style.cssText = rowStyle;
    row3.append(fieldColorSpace, fieldChroma);

    settingsPanel.append(row1, row2, row3);

    // =========================================================================
    // 2. Preview Stage (unified with Preview Video / Video Loader)
    // =========================================================================
    const stage = document.createElement("div");
    stage.style.cssText = `
        position: relative;
        width: 100%;
        flex: 1 1 0%;
        min-height: 110px;
        background: #090c11;
        border: 1px solid #2b3446;
        border-radius: 5px;
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
    `;

    const placeholder = document.createElement("div");
    placeholder.textContent = "Run workflow to save & preview video";
    placeholder.style.cssText = `
        color: #64748b;
        font-size: 11px;
        pointer-events: none;
        text-align: center;
        padding: 10px;
        line-height: 1.45;
    `;

    const videoEl = document.createElement("video");
    videoEl.playsInline = true;
    videoEl.loop = true;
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
        display: none;
        pointer-events: none;
    `;

    stage.append(placeholder, videoEl);

    // =========================================================================
    // 3. Playback & Action Controls Bar (unified with Preview Video)
    // =========================================================================
    const panel = document.createElement("div");
    panel.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px;
        background: #181e29;
        border: 1px solid #2a3344;
        border-radius: 5px;
        flex-shrink: 0;
    `;

    const infoLine = document.createElement("div");
    infoLine.style.cssText = `
        display: flex;
        justify-content: space-between;
        gap: 8px;
        font-size: 10px;
        color: #b8c7de;
        font-variant-numeric: tabular-nums;
        overflow: hidden;
    `;
    const infoLeft = document.createElement("span");
    infoLeft.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    const infoRight = document.createElement("span");
    infoRight.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex-shrink:0;";
    infoLine.append(infoLeft, infoRight);

    const controlsBar = document.createElement("div");
    controlsBar.style.cssText = "display:flex;align-items:center;gap:5px;";

    const btnCss = `
        height: 22px;
        min-width: 26px;
        padding: 0 6px;
        background: #202938;
        color: #e2e8f0;
        border: 1px solid #38465e;
        border-radius: 4px;
        font-size: 10.5px;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    `;

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.textContent = "▶";
    playBtn.title = "Play / Pause";
    playBtn.style.cssText = btnCss;

    const seekSlider = document.createElement("input");
    seekSlider.type = "range";
    seekSlider.min = "0";
    seekSlider.max = "1000";
    seekSlider.step = "1";
    seekSlider.value = "0";
    seekSlider.title = "Seek";
    seekSlider.style.cssText = "flex:1;min-width:50px;height:14px;cursor:pointer;accent-color:#38bdf8;";

    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.title = "Mute / Unmute";
    muteBtn.style.cssText = btnCss;

    const volSlider = document.createElement("input");
    volSlider.type = "range";
    volSlider.min = "0";
    volSlider.max = "100";
    volSlider.step = "1";
    volSlider.value = String(Math.round(state.volume * 100));
    volSlider.title = "Volume";
    volSlider.style.cssText = "width:54px;height:14px;cursor:pointer;accent-color:#38bdf8;flex-shrink:0;";

    const openPlayerBtn = document.createElement("button");
    openPlayerBtn.type = "button";
    openPlayerBtn.textContent = "🎬";
    openPlayerBtn.title = "Open saved video in external player";
    openPlayerBtn.style.cssText = btnCss;

    const openFolderBtn = document.createElement("button");
    openFolderBtn.type = "button";
    openFolderBtn.textContent = "📂";
    openFolderBtn.title = "Open saved folder in file explorer";
    openFolderBtn.style.cssText = btnCss;

    for (const el of [playBtn, seekSlider, muteBtn, volSlider, openPlayerBtn, openFolderBtn]) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    controlsBar.append(playBtn, seekSlider, muteBtn, volSlider, openPlayerBtn, openFolderBtn);
    panel.append(infoLine, controlsBar);
    root.append(settingsPanel, stage, panel);

    // =========================================================================
    // Sync & Control Logic
    // =========================================================================
    const lblFps = fieldFps.querySelector("span");
    function isFpsLinked() {
        const slot = node.inputs?.find((inp) => inp && inp.name === "fps");
        return Boolean(slot && slot.link != null);
    }

    function syncControlsFromWidgets() {
        if (document.activeElement !== inpPrefix) {
            inpPrefix.value = String(wPrefix?.value ?? "video/ComfyUI");
        }
        if (document.activeElement !== inpFps) {
            inpFps.value = String(wFps?.value ?? 24.0);
        }
        const linkedFps = isFpsLinked();
        inpFps.disabled = linkedFps;
        fieldFps.style.opacity = linkedFps ? "0.52" : "1";
        fieldFps.style.borderColor = linkedFps ? "#38bdf8" : "#2c374c";
        fieldFps.title = linkedFps
            ? "FPS is controlled by connected fps input"
            : "Output frame rate (drag horizontally or click to edit)";
        if (lblFps) {
            lblFps.textContent = linkedFps ? "🔗FPS" : "FPS";
            lblFps.style.color = linkedFps ? "#7dd3fc" : "#8fa1bc";
        }
        selFormat.value = String(wFormat?.value ?? "auto");
        selCodec.value = String(wCodec?.value ?? "auto");
        selBitDepth.value = String(wBitDepth?.value ?? "auto");
        selColorSpace.value = String(wColorSpace?.value ?? "sRGB");
        selChroma.value = String(wChroma?.value ?? "auto");
    }

    function syncAudioControls() {
        videoEl.muted = Boolean(state.muted);
        videoEl.volume = clampNum(state.volume, 0.0, 1.0, 1.0);
        muteBtn.textContent = state.muted || videoEl.volume === 0 ? "🔇" : "🔊";
        volSlider.value = String(Math.round(videoEl.volume * 100));
    }

    function getDurationSec() {
        if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
            return videoEl.duration;
        }
        const info = state.videoInfo;
        if (info && info.frame_count > 0) {
            const fps = Math.max(1, Number(info.fps) || 24);
            return info.frame_count / fps;
        }
        return 0;
    }

    function syncReadout() {
        const info = state.videoInfo;
        const hasFile = Boolean(info && info.filename);
        openPlayerBtn.disabled = !hasFile;
        openPlayerBtn.style.opacity = hasFile ? "1" : "0.45";
        openFolderBtn.disabled = !hasFile;
        openFolderBtn.style.opacity = hasFile ? "1" : "0.45";

        if (!hasFile) {
            infoLeft.textContent = "0.00s / 0.00s";
            infoRight.textContent = "No video saved";
            playBtn.textContent = "▶";
            if (!isSeeking) seekSlider.value = "0";
            return;
        }

        const fps = Math.max(1, Number(info.fps) || 24);
        const dur = getDurationSec();
        const cur = Number.isFinite(videoEl.currentTime) ? clampNum(videoEl.currentTime, 0, Math.max(dur, 0), 0) : 0;
        const totalFrames = Number(info.frame_count) || Math.max(1, Math.round(dur * fps));
        const curFrame = Math.min(totalFrames, Math.floor(cur * fps) + 1);

        infoLeft.textContent = `${formatTime(cur)} / ${formatTime(dur)} (${curFrame}/${totalFrames}f)`;
        const audioTag = info.has_audio ? "Audio" : "Silent";
        const dimTag = info.width && info.height ? `${info.width}×${info.height}` : "";
        infoRight.textContent = `${info.filename}${dimTag ? ` • ${dimTag}` : ""} @ ${fps.toFixed(1)}fps • ${audioTag}`;
        infoRight.title = info.subfolder ? `${info.subfolder}/${info.filename}` : info.filename;

        playBtn.textContent = !videoEl.paused && !videoLoadFailed ? "❚❚" : "▶";
        if (!isSeeking && dur > 0) {
            seekSlider.value = String(Math.round(clampNum(cur / dur, 0, 1, 0) * 1000));
        }
    }

    function loadSavedVideo(info, autoPlay = true) {
        if (!info || !info.filename) return;
        videoLoadFailed = false;
        state.videoInfo = { ...info, _ts: Date.now() };
        persistState(node, state);

        const url = buildOutputVideoUrl(state.videoInfo);
        placeholder.style.display = "none";
        videoEl.style.display = "block";
        videoEl.src = url;
        videoEl.load();
        syncAudioControls();
        syncReadout();

        if (autoPlay) {
            videoEl.play().catch(() => {
                syncReadout();
            });
        }
    }

    function togglePlay() {
        if (!state.videoInfo?.filename || videoLoadFailed) return;
        if (videoEl.paused) {
            videoEl.play().catch(() => {});
        } else {
            videoEl.pause();
        }
        syncReadout();
    }

    async function triggerOpenAction(action, btnEl, defaultIcon) {
        const info = state.videoInfo;
        if (!info || !info.filename) return;
        btnEl.disabled = true;
        btnEl.textContent = "⏳";
        try {
            const resp = await api.fetchApi("/jvx_video_saver_open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    action,
                    filename: info.filename,
                    subfolder: info.subfolder || "",
                    type: info.type || "output",
                }),
            });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
            }
            btnEl.textContent = defaultIcon;
        } catch (err) {
            console.warn(`[jvX-Video Saver] Open (${action}) failed:`, err);
            btnEl.textContent = "⚠";
            setTimeout(() => {
                btnEl.textContent = defaultIcon;
            }, 1400);
        } finally {
            const hasFile = Boolean(state.videoInfo?.filename);
            btnEl.disabled = !hasFile;
            btnEl.style.opacity = hasFile ? "1" : "0.45";
        }
    }

    // Event bindings for compact settings
    const commitWidget = (widget, val) => {
        if (!widget) return;
        widget.value = val;
        if (typeof widget.callback === "function") {
            widget.callback(val);
        }
        syncControlsFromWidgets();
        node.setDirtyCanvas?.(true, true);
    };

    inpPrefix.addEventListener("input", () => {
        if (wPrefix) wPrefix.value = inpPrefix.value;
    });
    inpPrefix.addEventListener("change", () => {
        commitWidget(wPrefix, inpPrefix.value.trim() || "video/ComfyUI");
    });

    const applyFpsFromInput = () => {
        const num = parseFloat(inpFps.value);
        commitWidget(wFps, Number.isFinite(num) ? clampNum(num, 1, 120, 24) : 24);
    };
    inpFps.addEventListener("change", applyFpsFromInput);

    attachHorizontalDragNumber(inpFps, {
        min: 1,
        max: 120,
        step: 0.5,
        pxPerStep: 6,
        hitTargetEl: fieldFps,
        onDragChange: (val) => {
            if (!wFps || isFpsLinked()) return;
            wFps.value = val;
            if (typeof wFps.callback === "function") wFps.callback(val);
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyFpsFromInput,
    });

    selFormat.addEventListener("change", () => commitWidget(wFormat, selFormat.value));
    selCodec.addEventListener("change", () => commitWidget(wCodec, selCodec.value));
    selBitDepth.addEventListener("change", () => commitWidget(wBitDepth, selBitDepth.value));
    selColorSpace.addEventListener("change", () => commitWidget(wColorSpace, selColorSpace.value));
    selChroma.addEventListener("change", () => commitWidget(wChroma, selChroma.value));

    // Event bindings for video preview & controls
    videoEl.addEventListener("loadedmetadata", () => {
        videoLoadFailed = false;
        placeholder.style.display = "none";
        videoEl.style.display = "block";
        syncReadout();
    });
    videoEl.addEventListener("timeupdate", () => syncReadout());
    videoEl.addEventListener("play", () => syncReadout());
    videoEl.addEventListener("pause", () => syncReadout());
    videoEl.addEventListener("error", () => {
        if (!state.videoInfo?.filename) return;
        videoLoadFailed = true;
        videoEl.style.display = "none";
        placeholder.style.display = "block";
        placeholder.textContent = `Saved: ${state.videoInfo.filename}\nBrowser cannot preview this codec — click 🎬 to open in external player`;
        placeholder.style.whiteSpace = "pre-line";
        syncReadout();
    });

    stage.addEventListener("pointerdown", (e) => e.stopPropagation());
    stage.addEventListener("mousedown", (e) => e.stopPropagation());
    stage.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePlay();
    });

    playBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePlay();
    });

    seekSlider.addEventListener("pointerdown", () => { isSeeking = true; });
    seekSlider.addEventListener("pointerup", () => { isSeeking = false; });
    seekSlider.addEventListener("change", () => { isSeeking = false; });
    seekSlider.addEventListener("input", () => {
        const dur = getDurationSec();
        if (dur <= 0 || videoLoadFailed) return;
        const ratio = clampNum((parseFloat(seekSlider.value) || 0) / 1000, 0, 1, 0);
        try {
            videoEl.currentTime = ratio * dur;
        } catch {}
        syncReadout();
    });

    muteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.muted = !state.muted;
        if (!state.muted && state.volume === 0) {
            state.volume = 0.5;
        }
        syncAudioControls();
        persistState(node, state);
    });

    volSlider.addEventListener("input", () => {
        const v = clampNum((parseFloat(volSlider.value) || 0) / 100, 0, 1, 1);
        state.volume = v;
        state.muted = v === 0;
        syncAudioControls();
        persistState(node, state);
    });

    openPlayerBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        triggerOpenAction("player", openPlayerBtn, "🎬");
    });

    openFolderBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        triggerOpenAction("folder", openFolderBtn, "📂");
    });

    // =========================================================================
    // DOM Widget & Persistent Sizing
    // =========================================================================
    hideAllNativeWidgets();

    const domWidget = node.addDOMWidget("jvx_video_saver_ui", "JVX_VIDEO_SAVER_UI", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => MIN_DOM_H,
    });
    installFlexibleDomWidgetSizing(domWidget, MIN_DOM_H, 260);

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
        slotPattern: /^(images|audio|fps)$/i,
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
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function () {
        const res = prevOnConnectionsChange ? prevOnConnectionsChange.apply(this, arguments) : undefined;
        syncControlsFromWidgets();
        ioCtrl.updateButtonLabel();
        ioCtrl.refreshCanvasIfCollapsed();
        return res;
    };

    const stripDuplicateNativeVideoPreview = () => {
        clearNodeCanvasOutput(node);
        if (!Array.isArray(node.widgets)) return;
        for (let i = node.widgets.length - 1; i >= 0; i--) {
            const w = node.widgets[i];
            if (!w || w.name === "jvx_video_saver_ui") continue;
            const wName = String(w.name || "").toLowerCase();
            if (wName === "videopreview" || wName === "audiopreview" || w.type === "video") {
                try {
                    w.onRemove?.();
                    w.element?.remove?.();
                } catch {}
                node.widgets.splice(i, 1);
            }
        }
    };

    const prevOnExecuted = node.onExecuted;
    node.onExecuted = function (message) {
        let forwardedMsg = message;
        if (message && typeof message === "object" && (message.images || message.animated)) {
            forwardedMsg = { ...message };
            delete forwardedMsg.images;
            delete forwardedMsg.animated;
        }
        const res = prevOnExecuted ? prevOnExecuted.call(this, forwardedMsg) : undefined;
        stripDuplicateNativeVideoPreview();
        const item = message?.jvx_video_saver?.[0];
        if (item && item.filename) {
            loadSavedVideo(item, true);
        }
        requestAnimationFrame(stripDuplicateNativeVideoPreview);
        setTimeout(stripDuplicateNativeVideoPreview, 80);
        return res;
    };

    const refreshFromNode = (data = null) => {
        cleanseNullMetaProps(node);
        hideAllNativeWidgets();
        stripDuplicateNativeVideoPreview();
        const fallbackNodeSize = isSizePair(data?.size) ? [data.size[0], data.size[1]] : undefined;
        state = normalizeState({
            ...(fallbackNodeSize ? { size: fallbackNodeSize } : {}),
            ...(node.properties?.[PROP_KEY] || {}),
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
        syncControlsFromWidgets();
        syncAudioControls();
        if (state.videoInfo?.filename) {
            loadSavedVideo(state.videoInfo, false);
        } else {
            syncReadout();
        }
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        persistState(node, state);
        app.graph?.setDirtyCanvas(true, true);
    };

    const prevOnSerialize = node.onSerialize;
    node.onSerialize = function (o) {
        cleanseNullMetaProps(this);
        persistState(this, state);
        if (prevOnSerialize) return prevOnSerialize.apply(this, arguments);
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        refreshFromNode(data);
        return res;
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        try {
            videoEl.pause();
            videoEl.removeAttribute("src");
            videoEl.load();
        } catch {}
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    node.__jVideoSaverUI = { refreshFromNode };
    refreshFromNode();
    requestAnimationFrame(() => {
        if (root && !root.isConnected && domWidget) {
            domWidget.element = root;
        }
        stripDuplicateNativeVideoPreview();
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
            if (!this.__jVideoSaverAttached) {
                this.__jVideoSaverAttached = true;
                attachVideoSaverUI(this);
            } else {
                this.__jVideoSaverUI?.refreshFromNode?.();
            }
            return ret;
        };
    },
});
