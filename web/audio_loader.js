import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { attachHorizontalDragNumber, clampNum, hideWidget, installCollapsibleIoSlots, installPersistentNodeSizing, isSizePair } from "./core_ui.js";

const EXT_NAME = "jvXnodes.AudioLoader";
const TARGET_NODE = "jvX_AudioLoader";
const PROP_KEY = "jvXAudioLoaderState";
const CHUNK_BYTES = 8 * 1024 * 1024;
const MIN_DOM_H = 195;

const BOUNDS = {
    minW: 320,
    minH: 220,
    maxW: 2400,
    maxH: 1400,
    defaultW: 540,
    defaultH: 360,
};

const COMPACT_AUDIO_WIDGETS = [
    "audio",
    "duration",
    "start_time",
    "end_time",
    "extension_mode",
    "before_sec",
    "after_sec",
    "audio_state",
];

const FADE_CURVES = ["smooth", "linear", "exp"];

function ensureAudioLoaderLayoutStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById("jvx-audio-loader-layout-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-audio-loader-layout-styles";
    style.textContent = `
        /* ComfyUI Frontend 1.61+ (Nodes 2.0): full-flex DOM layout for jvX-Audio Loader */
        .lg-node-widgets:has(.jvx-audio-loader-root) {
            flex: 1 1 0% !important;
            min-height: 0px !important;
            gap: 0px !important;
            row-gap: 0px !important;
            padding: 0px !important;
            display: flex !important;
            flex-direction: column !important;
        }
        .lg-node-widget:has(.jvx-audio-loader-root) {
            flex: 1 1 0% !important;
            height: auto !important;
            min-height: 0px !important;
            align-self: stretch !important;
            justify-content: flex-start !important;
            margin-top: 0px !important;
            padding-top: 0px !important;
            overflow: hidden !important;
        }
        .lg-node-widget:has(.jvx-audio-loader-root) > * {
            align-self: stretch !important;
            width: 100% !important;
            height: 100% !important;
            min-height: 0px !important;
        }
        .lg-node-widgets:has(.jvx-audio-loader-root) > *:not(:has(.jvx-audio-loader-root)) {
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

function evalFadeGain(u, curve = "smooth") {
    const t = clampNum(u, 0.0, 1.0, 0.0);
    const mode = String(curve || "smooth").toLowerCase();
    if (mode === "linear") return t;
    if (mode === "exp") return t * t;
    return 0.5 * (1.0 - Math.cos(t * Math.PI));
}

function getEffectiveFades(totalDur, rawIn, rawOut) {
    const dur = Math.max(0, Number(totalDur) || 0);
    if (dur <= 0) return { effIn: 0, effOut: 0 };
    let fi = Math.max(0, Number(rawIn) || 0);
    let fo = Math.max(0, Number(rawOut) || 0);
    if (!Number.isFinite(fi)) fi = 0;
    if (!Number.isFinite(fo)) fo = 0;
    fi = Math.min(fi, dur);
    fo = Math.min(fo, dur);
    if (fi + fo > dur && fi + fo > 0) {
        const scale = dur / (fi + fo);
        fi *= scale;
        fo = Math.max(0, dur - fi);
    }
    return { effIn: fi, effOut: fo };
}

function evalFadeEnvelopeAtTime(tSec, totalDur, effIn, effOut, curve = "smooth") {
    if (totalDur <= 0) return 1.0;
    const t = clampNum(tSec, 0, totalDur, 0);
    let g = 1.0;
    if (effIn > 1e-6 && t < effIn) {
        g = Math.min(g, evalFadeGain(t / effIn, curve));
    }
    if (effOut > 1e-6 && t > totalDur - effOut) {
        g = Math.min(g, evalFadeGain((totalDur - t) / effOut, curve));
    }
    return clampNum(g, 0.0, 1.0, 1.0);
}

function hideCompactAudioWidget(node, name) {
    const w = hideWidget(node, name);
    if (!w) return null;
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    return w;
}

// Monotonic visual weight mapping for Before / After extensions:
// - At 0.00s: MIN_EXT_WEIGHT (0.08) keeps the margin & handle clearly visible and grabbable.
// - At default 2.00s: weight = 0.22 (~18% width on single side), visibly shrinking Main Audio.
// - Dragging the divider inward (expanding Before right / After left) smoothly increases weight -> shrinks Main Audio!
const MIN_EXT_WEIGHT = 0.08;
const EXT_SCALE_COEF = 0.14;
const EXT_GAMMA = 0.55;

function secToExtWeight(sec) {
    const s = Math.max(0, Number(sec) || 0);
    if (s <= 0) return MIN_EXT_WEIGHT;
    return MIN_EXT_WEIGHT + EXT_SCALE_COEF * Math.pow(s / 2.0, EXT_GAMMA);
}

function extWeightToSec(weight) {
    const net = Number(weight) - MIN_EXT_WEIGHT;
    if (!Number.isFinite(net) || net <= 1e-5) return 0;
    return 2.0 * Math.pow(net / EXT_SCALE_COEF, 1.0 / EXT_GAMMA);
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

function formatSec(sec) {
    const val = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(val / 60);
    const rem = val - mins * 60;
    return mins > 0 ? `${mins}:${rem.toFixed(2).padStart(5, "0")}s` : `${val.toFixed(2)}s`;
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        slotsCollapsed: false,
        audioPath: "",
        audioName: "",
        duration: 0,
        trimStart: 0.0,
        trimEnd: 1.0,
        beforeExtSec: 2.0,
        afterExtSec: 2.0,
        beforeAudioPath: "",
        beforeAudioName: "",
        beforeAudioDur: 0,
        afterAudioPath: "",
        afterAudioName: "",
        afterAudioDur: 0,
        fadeInSec: 0.0,
        fadeOutSec: 0.0,
        fadeCurve: "smooth",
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

    const trimStart = clampNum(src.trimStart, 0.0, 0.99, 0.0);
    const trimEnd = clampNum(src.trimEnd, trimStart + 0.01, 1.0, 1.0);

    return {
        size: [
            Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
            Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
        ],
        slotsCollapsed: Boolean(src.slotsCollapsed),
        audioPath: typeof src.audioPath === "string" ? src.audioPath : "",
        audioName: typeof src.audioName === "string" ? src.audioName : "",
        duration: Math.max(0, Number(src.duration) || 0),
        trimStart,
        trimEnd,
        beforeExtSec: clampNum(src.beforeExtSec, 0.0, 3600.0, 2.0),
        afterExtSec: clampNum(src.afterExtSec, 0.0, 3600.0, 2.0),
        beforeAudioPath: typeof src.beforeAudioPath === "string" ? src.beforeAudioPath : "",
        beforeAudioName: typeof src.beforeAudioName === "string" ? src.beforeAudioName : "",
        beforeAudioDur: Math.max(0, Number(src.beforeAudioDur) || 0),
        afterAudioPath: typeof src.afterAudioPath === "string" ? src.afterAudioPath : "",
        afterAudioName: typeof src.afterAudioName === "string" ? src.afterAudioName : "",
        afterAudioDur: Math.max(0, Number(src.afterAudioDur) || 0),
        fadeInSec: clampNum(src.fadeInSec, 0.0, 3600.0, 0.0),
        fadeOutSec: clampNum(src.fadeOutSec, 0.0, 3600.0, 0.0),
        fadeCurve: FADE_CURVES.includes(String(src.fadeCurve || "").trim().toLowerCase())
            ? String(src.fadeCurve).trim().toLowerCase()
            : "smooth",
        volume: clampNum(src.volume, 0.0, 1.0, 1.0),
        muted: Boolean(src.muted),
    };
}

function persistState(node, state) {
    node.properties = node.properties || {};
    cleanseNullMetaProps(node);
    node.properties[PROP_KEY] = {
        ...state,
        size: [...state.size],
    };
    const w = node.widgets?.find((item) => item.name === "audio_state");
    if (w) {
        w.value = JSON.stringify({
            uiSize: state.size,
            slotsCollapsed: Boolean(state.slotsCollapsed),
            audioPath: state.audioPath,
            audioName: state.audioName,
            duration: state.duration,
            trimStart: state.trimStart,
            trimEnd: state.trimEnd,
            beforeExtSec: state.beforeExtSec,
            afterExtSec: state.afterExtSec,
            beforeAudioPath: state.beforeAudioPath,
            beforeAudioName: state.beforeAudioName,
            beforeAudioDur: state.beforeAudioDur,
            afterAudioPath: state.afterAudioPath,
            afterAudioName: state.afterAudioName,
            afterAudioDur: state.afterAudioDur,
            fadeInSec: state.fadeInSec,
            fadeOutSec: state.fadeOutSec,
            fadeCurve: state.fadeCurve,
            volume: state.volume,
            muted: state.muted,
        });
    }
}

async function sendLargeAudioChunked(file, onProgress) {
    const cleanName = (file.name || "audio.wav").replace(/[^a-zA-Z0-9._-]/g, "_");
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

        const res = await api.fetchApi("/jvx_audio_chunk", { method: "POST", body });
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
            if ((typeof window !== "undefined" && window.LiteGraph?.vueNodesMode) || (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode)) return origDraw.apply(this, arguments);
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

function attachAudioLoaderUI(node) {
    ensureAudioLoaderLayoutStyles();
    cleanseNullMetaProps(node);
    // Hide legacy native audio widget if present on older saved nodes
    hideWidget(node, "audio");

    const durationWidget = node.widgets?.find((w) => w.name === "duration");
    const startWidget = node.widgets?.find((w) => w.name === "start_time");
    const endWidget = node.widgets?.find((w) => w.name === "end_time");
    const extModeWidget = node.widgets?.find((w) => w.name === "extension_mode");
    const beforeSecWidget = node.widgets?.find((w) => w.name === "before_sec");
    const afterSecWidget = node.widgets?.find((w) => w.name === "after_sec");

    function setWidgetSilent(widget, secVal) {
        if (!widget) return;
        widget.__jSilentSync = true;
        try {
            const rounded = Math.max(0, Math.round(Number(secVal || 0) * 100) / 100);
            widget.value = rounded;
            if (widget.inputEl) {
                widget.inputEl.value = String(rounded);
            }
        } finally {
            widget.__jSilentSync = false;
        }
    }

    let state = normalizeState(node.properties?.[PROP_KEY]);

    const root = document.createElement("div");
    root.className = "jvx-audio-loader-root";
    root.dataset.jvxDomRoot = "1";
    root.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        min-height: 0;
        display: flex;
        flex-direction: column;
        gap: 5px;
        padding: 6px 8px;
        background: #141820;
        border: 1px solid #2b3446;
        border-radius: 6px;
        color: #e6ecf5;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        user-select: none;
        overflow: hidden;
    `;

    // Folder Icon Row: [ Audio File Dropdown ] [ 📁 Browse ] [ Reset Trim ]
    const fileRow = document.createElement("div");
    fileRow.style.cssText = `
        display: flex;
        gap: 5px;
        align-items: center;
        flex-shrink: 0;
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

    const fileSelect = document.createElement("select");
    fileSelect.title = "Select audio file from input folder (or drop file onto waveform)";
    fileSelect.style.cssText = `
        flex: 1;
        min-width: 0;
        height: 24px;
        padding: 0 6px;
        background: #0d1118;
        color: #e6ecf5;
        border: 1px solid #354157;
        border-radius: 4px;
        font-size: 10.5px;
        cursor: pointer;
        outline: none;
    `;
    fileSelect.addEventListener("pointerdown", (e) => e.stopPropagation());
    fileSelect.addEventListener("mousedown", (e) => e.stopPropagation());

    const browseBtn = document.createElement("button");
    browseBtn.type = "button";
    browseBtn.textContent = "📁 Browse";
    browseBtn.style.cssText = `
        height: 24px;
        padding: 0 8px;
        background: #242f42;
        color: #e6ecf5;
        border: 1px solid #3d4f6e;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
    `;
    browseBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    browseBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const resetTrimBtn = document.createElement("button");
    resetTrimBtn.type = "button";
    resetTrimBtn.textContent = "Reset Trim";
    resetTrimBtn.style.cssText = `
        height: 24px;
        padding: 0 8px;
        background: #202938;
        color: #93c5fd;
        border: 1px solid #38465e;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
    `;
    resetTrimBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    resetTrimBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const hiddenPicker = document.createElement("input");
    hiddenPicker.type = "file";
    hiddenPicker.accept = "audio/*,.wav,.mp3,.flac,.ogg,.m4a,.aac,.opus";
    hiddenPicker.style.display = "none";

    fileRow.append(toggleSlotsBtn, fileSelect, browseBtn, resetTrimBtn, hiddenPicker);

    const waveStage = document.createElement("div");
    waveStage.style.cssText = `
        position: relative;
        width: 100%;
        flex: 1 1 0%;
        min-height: 60px;
        background: #090c11;
        border: 1px solid #2b3446;
        border-radius: 5px;
        overflow: hidden;
        cursor: pointer;
        touch-action: none;
    `;

    const waveCanvas = document.createElement("canvas");
    waveCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";

    // Excluded region shades inside Main Audio
    const shadeMainLeft = document.createElement("div");
    shadeMainLeft.style.cssText = "position:absolute;top:0;bottom:0;background:rgba(4,6,10,0.74);pointer-events:none;z-index:2;";

    const shadeMainRight = document.createElement("div");
    shadeMainRight.style.cssText = "position:absolute;top:0;bottom:0;background:rgba(4,6,10,0.74);pointer-events:none;z-index:2;";

    // Active highlight bands for Before / After extension zones
    const extBeforeZone = document.createElement("div");
    extBeforeZone.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        background: rgba(16, 185, 129, 0.08);
        border-top: 1px solid rgba(16, 185, 129, 0.50);
        border-bottom: 1px solid rgba(16, 185, 129, 0.50);
        pointer-events: none;
        z-index: 2;
        display: none;
    `;

    const extAfterZone = document.createElement("div");
    extAfterZone.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        background: rgba(245, 158, 11, 0.08);
        border-top: 1px solid rgba(245, 158, 11, 0.50);
        border-bottom: 1px solid rgba(245, 158, 11, 0.50);
        pointer-events: none;
        z-index: 2;
        display: none;
    `;

    // Badges in top corners of Before / After zones
    const beforeBadge = document.createElement("div");
    beforeBadge.style.cssText = `
        position: absolute;
        top: 4px;
        left: 16px;
        z-index: 7;
        display: none;
        align-items: center;
        gap: 4px;
        max-width: calc(42% - 16px);
        padding: 1px 5px;
        background: rgba(10, 16, 24, 0.88);
        border: 1px solid rgba(16, 185, 129, 0.55);
        border-radius: 3px;
        font-size: 9px;
        color: #6ee7b7;
        pointer-events: auto;
    `;
    const beforeBadgeText = document.createElement("span");
    beforeBadgeText.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    const beforeClearBtn = document.createElement("button");
    beforeClearBtn.type = "button";
    beforeClearBtn.textContent = "×";
    beforeClearBtn.title = "Revert front extension to silence";
    beforeClearBtn.style.cssText = "display:none;padding:0 3px;background:transparent;border:none;color:#fca5a5;font-size:10px;font-weight:700;cursor:pointer;line-height:1;";
    beforeBadge.append(beforeBadgeText, beforeClearBtn);

    const afterBadge = document.createElement("div");
    afterBadge.style.cssText = `
        position: absolute;
        top: 4px;
        right: 16px;
        z-index: 7;
        display: none;
        align-items: center;
        gap: 4px;
        max-width: calc(42% - 16px);
        padding: 1px 5px;
        background: rgba(10, 16, 24, 0.88);
        border: 1px solid rgba(245, 158, 11, 0.55);
        border-radius: 3px;
        font-size: 9px;
        color: #fcd34d;
        pointer-events: auto;
    `;
    const afterBadgeText = document.createElement("span");
    afterBadgeText.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    const afterClearBtn = document.createElement("button");
    afterClearBtn.type = "button";
    afterClearBtn.textContent = "×";
    afterClearBtn.title = "Revert back extension to silence";
    afterClearBtn.style.cssText = "display:none;padding:0 3px;background:transparent;border:none;color:#fca5a5;font-size:10px;font-weight:700;cursor:pointer;line-height:1;";
    afterBadge.append(afterBadgeText, afterClearBtn);

    // Draggable inner selection of Main Audio
    const trimInnerRegion = document.createElement("div");
    trimInnerRegion.title = "Drag inside main trim region to shift selection";
    trimInnerRegion.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        background: rgba(56, 189, 248, 0.07);
        border-top: 1px solid rgba(56, 189, 248, 0.50);
        border-bottom: 1px solid rgba(244, 114, 182, 0.50);
        cursor: grab;
        z-index: 3;
        touch-action: none;
    `;

    // Main Audio Trim Start Handle (occupies [trimStartX .. trimStartX + 12px], bottom cyan grip tab)
    const trimStartGuide = document.createElement("div");
    trimStartGuide.title = "Drag to trim Main Audio start";
    trimStartGuide.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        width: 12px;
        border-left: 2px solid #38bdf8;
        background: linear-gradient(90deg, rgba(56,189,248,0.26), transparent);
        cursor: ew-resize;
        z-index: 5;
        touch-action: none;
    `;
    trimStartGuide.innerHTML = `<div style="position:absolute;bottom:5px;left:0;padding:1px 3px;background:#0ea5e9;color:#081018;font-size:8px;font-weight:900;border-radius:0 3px 3px 0;line-height:1.1;pointer-events:none;">▸</div>`;

    // Main Audio Trim End Handle (occupies [trimEndX - 12px .. trimEndX], bottom pink grip tab)
    const trimEndGuide = document.createElement("div");
    trimEndGuide.title = "Drag to trim Main Audio end";
    trimEndGuide.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        width: 12px;
        border-right: 2px solid #f472b6;
        background: linear-gradient(270deg, rgba(244,114,182,0.26), transparent);
        cursor: ew-resize;
        z-index: 5;
        touch-action: none;
    `;
    trimEndGuide.innerHTML = `<div style="position:absolute;bottom:5px;right:0;padding:1px 3px;background:#ec4899;color:#081018;font-size:8px;font-weight:900;border-radius:3px 0 0 3px;line-height:1.1;pointer-events:none;">◂</div>`;

    // Front Extension Divider Handle: sits on [mainStartX - 16px .. mainStartX]
    // Dragging RIGHT widens Front Margin & shrinks Main Audio; dragging LEFT narrows Front Margin!
    const extBeforeGuide = document.createElement("div");
    extBeforeGuide.title = "Drag right to expand front audio/silence (shrinks main waveform), left to shorten";
    extBeforeGuide.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        width: 16px;
        border-right: 2.5px solid #10b981;
        background: linear-gradient(270deg, rgba(16,185,129,0.32), transparent);
        cursor: ew-resize;
        z-index: 6;
        touch-action: none;
        display: none;
    `;
    extBeforeGuide.innerHTML = `<div style="position:absolute;top:24px;right:0;padding:2px 3px;background:#10b981;color:#052e16;font-size:8.5px;font-weight:900;border-radius:3px 0 0 3px;line-height:1;pointer-events:none;box-shadow:0 1px 3px rgba(0,0,0,0.5);">⇔</div>`;

    // Back Extension Divider Handle: sits on [mainEndX .. mainEndX + 16px]
    // Dragging LEFT widens Back Margin & shrinks Main Audio; dragging RIGHT narrows Back Margin!
    const extAfterGuide = document.createElement("div");
    extAfterGuide.title = "Drag left to expand back audio/silence (shrinks main waveform), right to shorten";
    extAfterGuide.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        width: 16px;
        border-left: 2.5px solid #f59e0b;
        background: linear-gradient(90deg, rgba(245,158,11,0.32), transparent);
        cursor: ew-resize;
        z-index: 6;
        touch-action: none;
        display: none;
    `;
    extAfterGuide.innerHTML = `<div style="position:absolute;top:24px;left:0;padding:2px 3px;background:#f59e0b;color:#2a1200;font-size:8.5px;font-weight:900;border-radius:0 3px 3px 0;line-height:1;pointer-events:none;box-shadow:0 1px 3px rgba(0,0,0,0.5);">⇔</div>`;

    const playheadGuide = document.createElement("div");
    playheadGuide.title = "Drag to scrub playback position";
    playheadGuide.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        width: 14px;
        margin-left: -7px;
        cursor: ew-resize;
        pointer-events: auto;
        touch-action: none;
        z-index: 9;
    `;

    const playheadLine = document.createElement("div");
    playheadLine.style.cssText = `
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

    const playheadHead = document.createElement("div");
    playheadHead.style.cssText = `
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

    const playheadTip = document.createElement("div");
    playheadTip.style.cssText = `
        position: absolute;
        top: 9px;
        left: 50%;
        transform: translateX(-50%);
        padding: 1px 4px;
        background: rgba(10, 14, 22, 0.92);
        border: 1px solid #facc15;
        border-radius: 3px;
        color: #fef08a;
        font-size: 9px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        pointer-events: none;
        display: none;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.6);
    `;

    playheadGuide.append(playheadLine, playheadHead, playheadTip);

    // Fade In / Fade Out Draggable Handles (top edge of output range)
    const createFadeHandle = (isIn) => {
        const wrap = document.createElement("div");
        wrap.title = isIn
            ? "Drag right to adjust Fade In"
            : "Drag left to adjust Fade Out";
        wrap.style.cssText = `
            position: absolute;
            top: 0;
            width: 14px;
            height: 16px;
            cursor: ew-resize;
            z-index: 8;
            touch-action: none;
            display: none;
        `;
        const tab = document.createElement("div");
        tab.style.cssText = "position:absolute;top:0;left:50%;transform:translateX(-50%);width:10px;height:10px;background:#a78bfa;border:1px solid #090c11;clip-path:polygon(0% 0%,100% 0%,100% 58%,50% 100%,0% 58%);box-shadow:0 1px 3px rgba(0,0,0,0.65);pointer-events:none;transition:transform 0.08s ease,background 0.08s ease;";
        const tip = document.createElement("div");
        tip.style.cssText = `
            position: absolute;
            top: 13px;
            left: 50%;
            transform: translateX(-50%);
            padding: 1px 4px;
            background: rgba(15, 12, 28, 0.94);
            border: 1px solid #a78bfa;
            border-radius: 3px;
            color: #ddd6fe;
            font-size: 9px;
            font-weight: 700;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
            pointer-events: none;
            display: none;
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.65);
        `;
        wrap.append(tab, tip);
        wrap.addEventListener("pointerenter", () => {
            tab.style.transform = "translateX(-50%) scale(1.18)";
            tab.style.background = "#c4b5fd";
        });
        wrap.addEventListener("pointerleave", () => {
            if (tip.style.display === "none") {
                tab.style.transform = "translateX(-50%)";
                tab.style.background = "#a78bfa";
            }
        });
        return { wrap, tab, tip };
    };

    const fadeInHandle = createFadeHandle(true);
    const fadeOutHandle = createFadeHandle(false);
    const fadeInGuide = fadeInHandle.wrap;
    const fadeOutGuide = fadeOutHandle.wrap;

    waveStage.append(
        waveCanvas,
        extBeforeZone,
        extAfterZone,
        shadeMainLeft,
        shadeMainRight,
        trimInnerRegion,
        trimStartGuide,
        trimEndGuide,
        extBeforeGuide,
        extAfterGuide,
        beforeBadge,
        afterBadge,
        fadeInGuide,
        fadeOutGuide,
        playheadGuide
    );

    const audioEl = document.createElement("audio");
    audioEl.preload = "auto";
    audioEl.crossOrigin = "anonymous";
    audioEl.muted = state.muted;
    audioEl.volume = state.volume;

    const infoPanel = document.createElement("div");
    infoPanel.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px;
        background: #181e29;
        border: 1px solid #2a3344;
        border-radius: 5px;
        flex-shrink: 0;
    `;

    const summaryRow = document.createElement("div");
    summaryRow.style.cssText = `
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
    summaryRow.append(summaryLeft, summaryRight);

    const controlsRow = document.createElement("div");
    controlsRow.style.cssText = "display:flex;align-items:center;gap:6px;";

    const btnCss = `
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

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.textContent = "▶";
    playBtn.style.cssText = btnCss;
    playBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    playBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const seekSlider = document.createElement("input");
    seekSlider.type = "range";
    seekSlider.min = "0";
    seekSlider.max = "1000";
    seekSlider.step = "1";
    seekSlider.value = "0";
    seekSlider.style.cssText = "flex:1;min-width:60px;height:14px;cursor:pointer;accent-color:#64748b;";
    seekSlider.addEventListener("pointerdown", (e) => e.stopPropagation());
    seekSlider.addEventListener("mousedown", (e) => e.stopPropagation());

    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.style.cssText = btnCss;
    muteBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    muteBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const volSlider = document.createElement("input");
    volSlider.type = "range";
    volSlider.min = "0";
    volSlider.max = "100";
    volSlider.step = "1";
    volSlider.value = String(Math.round(state.volume * 100));
    volSlider.style.cssText = "width:56px;height:14px;cursor:pointer;accent-color:#64748b;flex-shrink:0;";
    volSlider.addEventListener("pointerdown", (e) => e.stopPropagation());
    volSlider.addEventListener("mousedown", (e) => e.stopPropagation());

    controlsRow.append(playBtn, seekSlider, muteBtn, volSlider);
    infoPanel.append(summaryRow, controlsRow);

    // Compact 2-row settings panel replacing 6 tall vertical native widgets
    const hideAllAudioWidgets = () => {
        for (const wName of COMPACT_AUDIO_WIDGETS) {
            hideCompactAudioWidget(node, wName);
        }
    };

    const aSettingsPanel = document.createElement("div");
    aSettingsPanel.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        flex-shrink: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 4px 6px;
        background: #171d28;
        border: 1px solid #2b3446;
        border-radius: 5px;
    `;

    const aRowStyle = `
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 5px;
        width: 100%;
    `;

    const aFieldStyle = `
        display: flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
        background: #0f141d;
        border: 1px solid #2c374c;
        border-radius: 4px;
        padding: 1px 5px;
        box-sizing: border-box;
    `;

    const aLabelStyle = `
        font-size: 9.5px;
        color: #8fa1bc;
        font-weight: 600;
        white-space: nowrap;
        flex-shrink: 0;
    `;

    const aControlStyle = `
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

    const makeAField = (labelText, inputEl, flexBasis = "90px", title = "") => {
        const wrap = document.createElement("div");
        wrap.style.cssText = aFieldStyle;
        wrap.style.flex = `1 1 ${flexBasis}`;
        if (title) wrap.title = title;
        const lbl = document.createElement("span");
        lbl.textContent = labelText;
        lbl.style.cssText = aLabelStyle;
        inputEl.style.cssText = aControlStyle;
        inputEl.addEventListener("pointerdown", (e) => e.stopPropagation());
        inputEl.addEventListener("mousedown", (e) => e.stopPropagation());
        inputEl.addEventListener("keydown", (e) => e.stopPropagation());
        wrap.append(lbl, inputEl);
        return wrap;
    };

    const makeANum = (min, max, step, val) => {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = String(min);
        inp.max = String(max);
        inp.step = String(step);
        inp.value = String(val);
        return inp;
    };

    const extOpts = Array.isArray(extModeWidget?.options?.values)
        ? extModeWidget.options.values
        : ["none", "before", "after", "both"];

    const selExtMode = document.createElement("select");
    selExtMode.style.cursor = "pointer";
    for (const optVal of extOpts) {
        const o = document.createElement("option");
        o.value = String(optVal);
        o.textContent = String(optVal);
        o.style.background = "#141820";
        o.style.color = "#e6ecf5";
        selExtMode.appendChild(o);
    }
    selExtMode.value = String(extModeWidget?.value ?? "none");

    const fmtTwoDec = (v, fb = 0) => {
        const n = Number(v);
        return (Number.isFinite(n) ? n : fb).toFixed(2);
    };

    const inpADur = makeANum(0, 86400, 0.01, fmtTwoDec(durationWidget?.value, 0));
    const inpAStart = makeANum(0, 86400, 0.01, fmtTwoDec(startWidget?.value, 0));
    const inpAEnd = makeANum(0, 86400, 0.01, fmtTwoDec(endWidget?.value, 0));
    const inpAPre = makeANum(0, 3600, 0.05, fmtTwoDec(beforeSecWidget?.value, 2.0));
    const inpAPost = makeANum(0, 3600, 0.05, fmtTwoDec(afterSecWidget?.value, 2.0));

    const fieldADur = makeAField("Dur", inpADur, "92px", "Total output duration (s)");
    const fieldAStart = makeAField("Start", inpAStart, "92px", "Main audio trim start (s)");
    const fieldAEnd = makeAField("End", inpAEnd, "92px", "Main audio trim end (s)");

    const fieldAExt = makeAField("Ext", selExtMode, "92px", "Front / back extension mode");
    const fieldAPre = makeAField("Pre(s)", inpAPre, "92px", "Front extension duration (s)");
    const fieldAPost = makeAField("Post(s)", inpAPost, "92px", "Back extension duration (s)");

    const aRow1 = document.createElement("div");
    aRow1.style.cssText = aRowStyle;
    aRow1.append(fieldADur, fieldAStart, fieldAEnd);

    const aRow2 = document.createElement("div");
    aRow2.style.cssText = aRowStyle;
    aRow2.append(fieldAExt, fieldAPre, fieldAPost);

    const inpAFadeIn = makeANum(0, 3600, 0.05, fmtTwoDec(state.fadeInSec, 0.0));
    const inpAFadeOut = makeANum(0, 3600, 0.05, fmtTwoDec(state.fadeOutSec, 0.0));
    const selAFadeCurve = document.createElement("select");
    selAFadeCurve.style.cursor = "pointer";
    for (const [val, lbl] of [["smooth", "Smooth"], ["linear", "Linear"], ["exp", "Exp"]]) {
        const o = document.createElement("option");
        o.value = val;
        o.textContent = lbl;
        o.style.background = "#141820";
        o.style.color = "#e6ecf5";
        selAFadeCurve.appendChild(o);
    }
    selAFadeCurve.value = state.fadeCurve || "smooth";

    const fieldAFadeIn = makeAField("FadeIn", inpAFadeIn, "92px", "Fade-in duration (s) at start of final output audio");
    const fieldAFadeOut = makeAField("FadeOut", inpAFadeOut, "92px", "Fade-out duration (s) at end of final output audio");
    const fieldAFadeCurve = makeAField("Curve", selAFadeCurve, "92px", "Fade envelope shape (Smooth S-curve / Linear / Exponential)");

    const aRow3 = document.createElement("div");
    aRow3.style.cssText = aRowStyle;
    aRow3.append(fieldAFadeIn, fieldAFadeOut, fieldAFadeCurve);

    aSettingsPanel.append(aRow1, aRow2, aRow3);

    function syncCompactAudioControls() {
        const mode = String(extModeWidget?.value ?? "none").toLowerCase();
        const hasBefore = mode === "before" || mode === "both";
        const hasAfter = mode === "after" || mode === "both";

        selExtMode.value = mode;
        if (document.activeElement !== inpADur) inpADur.value = fmtTwoDec(durationWidget?.value, 0);
        if (document.activeElement !== inpAStart) inpAStart.value = fmtTwoDec(startWidget?.value, 0);
        if (document.activeElement !== inpAEnd) inpAEnd.value = fmtTwoDec(endWidget?.value, 0);
        if (document.activeElement !== inpAPre) inpAPre.value = fmtTwoDec(beforeSecWidget?.value ?? state.beforeExtSec ?? 2.0, 2.0);
        if (document.activeElement !== inpAPost) inpAPost.value = fmtTwoDec(afterSecWidget?.value ?? state.afterExtSec ?? 2.0, 2.0);
        if (document.activeElement !== inpAFadeIn) inpAFadeIn.value = fmtTwoDec(state.fadeInSec, 0.0);
        if (document.activeElement !== inpAFadeOut) inpAFadeOut.value = fmtTwoDec(state.fadeOutSec, 0.0);
        selAFadeCurve.value = state.fadeCurve || "smooth";

        fieldAPre.style.opacity = hasBefore ? "1" : "0.52";
        fieldAPost.style.opacity = hasAfter ? "1" : "0.52";

        const fiOn = (Number(state.fadeInSec) || 0) > 0;
        const foOn = (Number(state.fadeOutSec) || 0) > 0;
        fieldAFadeIn.style.borderColor = fiOn ? "#a78bfa" : "#2c374c";
        fieldAFadeOut.style.borderColor = foOn ? "#a78bfa" : "#2c374c";
        fieldAFadeCurve.style.opacity = (fiOn || foOn) ? "1" : "0.55";
    }

    const commitAWidget = (widget, val) => {
        if (!widget) return;
        widget.value = val;
        if (typeof widget.callback === "function") {
            widget.callback(val);
        }
        syncCompactAudioControls();
        node.setDirtyCanvas?.(true, true);
    };

    const applyADurFromInput = () => {
        const n = parseFloat(inpADur.value);
        if (Number.isFinite(n)) commitAWidget(durationWidget, Math.max(0, n));
    };
    const applyAStartFromInput = () => {
        const n = parseFloat(inpAStart.value);
        if (Number.isFinite(n)) commitAWidget(startWidget, Math.max(0, n));
    };
    const applyAEndFromInput = () => {
        const n = parseFloat(inpAEnd.value);
        if (Number.isFinite(n)) commitAWidget(endWidget, Math.max(0, n));
    };
    const applyAPreFromInput = () => {
        const n = parseFloat(inpAPre.value);
        if (Number.isFinite(n)) commitAWidget(beforeSecWidget, clampNum(n, 0, 3600, 2.0));
    };
    const applyAPostFromInput = () => {
        const n = parseFloat(inpAPost.value);
        if (Number.isFinite(n)) commitAWidget(afterSecWidget, clampNum(n, 0, 3600, 2.0));
    };

    inpADur.addEventListener("change", applyADurFromInput);
    inpAStart.addEventListener("change", applyAStartFromInput);
    inpAEnd.addEventListener("change", applyAEndFromInput);
    selExtMode.addEventListener("change", () => commitAWidget(extModeWidget, selExtMode.value));
    inpAPre.addEventListener("change", applyAPreFromInput);
    inpAPost.addEventListener("change", applyAPostFromInput);

    const bindAudioDrag = (inputEl, minV, maxV, stepV, onApply) => {
        attachHorizontalDragNumber(inputEl, {
            min: minV,
            max: maxV,
            step: stepV,
            pxPerStep: 6,
            onDragChange: (val) => {
                inputEl.value = String(val);
            },
            onDragEnd: onApply,
        });
    };

    bindAudioDrag(inpADur, 0, 86400, 0.05, applyADurFromInput);
    bindAudioDrag(inpAStart, 0, 86400, 0.05, applyAStartFromInput);
    bindAudioDrag(inpAEnd, 0, 86400, 0.05, applyAEndFromInput);
    bindAudioDrag(inpAPre, 0, 3600, 0.05, applyAPreFromInput);
    bindAudioDrag(inpAPost, 0, 3600, 0.05, applyAPostFromInput);

    const applyFadeInValue = (rawVal, restartAudio = true) => {
        const n = parseFloat(rawVal);
        if (!Number.isFinite(n)) return;
        state.fadeInSec = Math.round(clampNum(n, 0.0, 3600.0, 0.0) * 100) / 100;
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
        if (restartAudio && isPlayingComposite) startCompositePlayback(currentElapsed);
        node.setDirtyCanvas?.(true, true);
    };
    const applyFadeOutValue = (rawVal, restartAudio = true) => {
        const n = parseFloat(rawVal);
        if (!Number.isFinite(n)) return;
        state.fadeOutSec = Math.round(clampNum(n, 0.0, 3600.0, 0.0) * 100) / 100;
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
        if (restartAudio && isPlayingComposite) startCompositePlayback(currentElapsed);
        node.setDirtyCanvas?.(true, true);
    };

    inpAFadeIn.addEventListener("change", () => applyFadeInValue(inpAFadeIn.value, true));
    inpAFadeOut.addEventListener("change", () => applyFadeOutValue(inpAFadeOut.value, true));
    selAFadeCurve.addEventListener("change", () => {
        const v = String(selAFadeCurve.value || "smooth").toLowerCase();
        state.fadeCurve = FADE_CURVES.includes(v) ? v : "smooth";
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
        if (isPlayingComposite) startCompositePlayback(currentElapsed);
        node.setDirtyCanvas?.(true, true);
    });

    attachHorizontalDragNumber(inpAFadeIn, {
        min: 0,
        max: 3600,
        step: 0.05,
        pxPerStep: 6,
        onDragChange: (val) => {
            inpAFadeIn.value = fmtTwoDec(val, 0);
            applyFadeInValue(val, false);
        },
        onDragEnd: () => applyFadeInValue(inpAFadeIn.value, true),
    });
    attachHorizontalDragNumber(inpAFadeOut, {
        min: 0,
        max: 3600,
        step: 0.05,
        pxPerStep: 6,
        onDragChange: (val) => {
            inpAFadeOut.value = fmtTwoDec(val, 0);
            applyFadeOutValue(val, false);
        },
        onDragEnd: () => applyFadeOutValue(inpAFadeOut.value, true),
    });

    root.append(fileRow, aSettingsPanel, waveStage, infoPanel);

    let knownFiles = [];
    let peaks = [];
    let beforePeaks = [];
    let afterPeaks = [];
    let mainBuffer = null;
    let beforeBuffer = null;
    let afterBuffer = null;

    let playCtx = null;
    let playGain = null;
    let activeFadeGain = null;
    let activeSources = [];
    let isPlayingComposite = false;
    let playStartedAtCtxTime = 0;
    let playOffsetElapsed = 0;
    let playTotalDuration = 0;
    let currentElapsed = 0;
    let rafId = null;

    function stopCompositePlayback(resetButton = true, preservePosition = true) {
        if (isPlayingComposite && playCtx && preservePosition) {
            const nowElapsed = playOffsetElapsed + Math.max(0, playCtx.currentTime - playStartedAtCtxTime);
            currentElapsed = playTotalDuration > 0
                ? clampNum(nowElapsed, 0, playTotalDuration, 0)
                : 0;
        }
        if (!preservePosition) {
            currentElapsed = 0;
        }
        isPlayingComposite = false;
        if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        for (const s of activeSources) {
            try { s.stop(); } catch {}
            try { s.disconnect(); } catch {}
        }
        activeSources = [];
        if (activeFadeGain) {
            try { activeFadeGain.disconnect(); } catch {}
            activeFadeGain = null;
        }
        try { audioEl.pause(); } catch {}
        if (resetButton) {
            playBtn.textContent = "▶";
        }
    }

    function syncFileSelectOptions(selectedVal = null) {
        const cur = selectedVal !== null ? String(selectedVal).trim() : String(state.audioPath || state.audioName || "").trim();
        const baseCur = cur.split(/[\\/]/).pop() || cur;

        const merged = [...knownFiles];
        if (cur && cur !== "none" && !merged.includes(cur) && !merged.includes(baseCur)) {
            merged.unshift(cur);
        }

        fileSelect.innerHTML = "";
        if (merged.length === 0) {
            const opt = document.createElement("option");
            opt.value = "";
            opt.textContent = "(Drop or Browse audio file...)";
            fileSelect.appendChild(opt);
            return;
        }

        for (const f of merged) {
            const opt = document.createElement("option");
            opt.value = f;
            opt.textContent = f;
            fileSelect.appendChild(opt);
        }

        if (cur && merged.includes(cur)) {
            fileSelect.value = cur;
        } else if (baseCur && merged.includes(baseCur)) {
            fileSelect.value = baseCur;
        } else if (merged.length > 0 && cur) {
            fileSelect.value = merged[0];
        }
    }

    async function refreshInputAudioList(autoSelectIfEmpty = false) {
        try {
            const resp = await api.fetchApi("/jvx_audio_list");
            if (resp.ok) {
                const data = await resp.json();
                if (Array.isArray(data?.files)) {
                    knownFiles = data.files;
                }
            }
        } catch {}

        syncFileSelectOptions();
        if (autoSelectIfEmpty && !state.audioPath && !state.audioName && knownFiles.length > 0) {
            setAudioSource(knownFiles[0]);
        }
    }

    fileSelect.addEventListener("change", () => {
        setAudioSource(fileSelect.value);
    });

    function getExtMode() {
        return String(extModeWidget?.value || "none").toLowerCase();
    }

    // Dynamic layout where Before / Main / After share 100% width by visual weight:
    // Increasing beforeExtSec widens Before & shrinks Main!
    // Increasing afterExtSec widens After & shrinks Main!
    function getLayoutMetrics() {
        const realMainDur = Math.max(0, state.duration || 0);
        const mode = getExtMode();
        const hasBefore = mode === "before" || mode === "both";
        const hasAfter = mode === "after" || mode === "both";

        const preSec = hasBefore ? Math.max(0, Number(state.beforeExtSec) || 0) : 0;
        const postSec = hasAfter ? Math.max(0, Number(state.afterExtSec) || 0) : 0;

        const wMain = 1.0;
        const wPre = hasBefore ? secToExtWeight(preSec) : 0.0;
        const wPost = hasAfter ? secToExtWeight(postSec) : 0.0;
        const wTotal = wPre + wMain + wPost;

        let mainStartFrac = hasBefore ? (wPre / wTotal) : 0.0;
        let mainEndFrac = hasAfter ? ((wPre + wMain) / wTotal) : 1.0;

        // Guarantee handles are ALWAYS >= 5% inside stage edges so they can NEVER clip!
        if (hasBefore && hasAfter) {
            mainStartFrac = clampNum(mainStartFrac, 0.05, 0.80, 0.15);
            mainEndFrac = clampNum(mainEndFrac, Math.max(mainStartFrac + 0.15, 0.20), 0.95, 0.85);
        } else if (hasBefore) {
            mainStartFrac = clampNum(mainStartFrac, 0.05, 0.85, 0.18);
            mainEndFrac = 1.0;
        } else if (hasAfter) {
            mainStartFrac = 0.0;
            mainEndFrac = clampNum(mainEndFrac, 0.15, 0.95, 0.82);
        }

        const mainSpanFrac = Math.max(0.05, mainEndFrac - mainStartFrac);
        const trimStartFrac = mainStartFrac + state.trimStart * mainSpanFrac;
        const trimEndFrac = mainStartFrac + state.trimEnd * mainSpanFrac;

        return {
            realMainDur,
            mode,
            hasBefore,
            hasAfter,
            preSec,
            postSec,
            wMain,
            wPre,
            wPost,
            mainStartFrac,
            mainEndFrac,
            mainSpanFrac,
            trimStartFrac,
            trimEndFrac,
        };
    }

    async function decodeAudioUrl(url, bucketCount = 200) {
        if (!url) return { peaks: [], duration: 0, buffer: null };
        try {
            const resp = await fetch(url);
            if (!resp.ok) return { peaks: [], duration: 0, buffer: null };
            const buf = await resp.arrayBuffer();
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return { peaks: [], duration: 0, buffer: null };
            const ctx = new AudioCtx();
            const decoded = await ctx.decodeAudioData(buf.slice(0));
            const ch0 = decoded.getChannelData(0);
            const blockSize = Math.max(1, Math.floor(ch0.length / bucketCount));
            const out = [];
            for (let i = 0; i < bucketCount; i++) {
                const start = i * blockSize;
                const end = Math.min(ch0.length, start + blockSize);
                let maxVal = 0;
                for (let j = start; j < end; j++) {
                    const v = Math.abs(ch0[j]);
                    if (v > maxVal) maxVal = v;
                }
                out.push(maxVal);
            }
            try { await ctx.close(); } catch {}
            return { peaks: out, duration: decoded.duration || 0, buffer: decoded };
        } catch {
            return { peaks: [], duration: 0, buffer: null };
        }
    }

    async function computeWaveformPeaks(url) {
        peaks = [];
        mainBuffer = null;
        if (url) {
            const res = await decodeAudioUrl(url, 280);
            peaks = res.peaks;
            mainBuffer = res.buffer;
            if (res.duration > 0) {
                state.duration = res.duration;
            }
        }

        if (state.beforeAudioPath && !beforePeaks.length) {
            const bRes = await decodeAudioUrl(resolveAudioUrl(state.beforeAudioPath), 140);
            beforePeaks = bRes.peaks;
            beforeBuffer = bRes.buffer;
            if (bRes.duration > 0) state.beforeAudioDur = bRes.duration;
        }
        if (state.afterAudioPath && !afterPeaks.length) {
            const aRes = await decodeAudioUrl(resolveAudioUrl(state.afterAudioPath), 140);
            afterPeaks = aRes.peaks;
            afterBuffer = aRes.buffer;
            if (aRes.duration > 0) state.afterAudioDur = aRes.duration;
        }

        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    }

    function drawSidePeaks(ctx, sidePeaks, sideAudioDur, targetSec, startX, widthPx, ch, midY, colorHex, envOpts = null) {
        const barCount = Math.max(8, Math.min(160, Math.floor(widthPx / 2.2)));
        const barW = widthPx / barCount;
        const clipDur = Math.max(0.01, sideAudioDur || targetSec || 1.0);
        const hasFade = envOpts && (envOpts.effIn > 1e-6 || envOpts.effOut > 1e-6);
        for (let i = 0; i < barCount; i++) {
            const tSec = ((i + 0.5) / barCount) * Math.max(0.01, targetSec);
            const wrappedFrac = (tSec % clipDur) / clipDur;
            const pIdx = Math.min(sidePeaks.length - 1, Math.floor(wrappedFrac * sidePeaks.length));
            const rawAmp = Math.max(0.025, sidePeaks[pIdx] || 0) * (ch * 0.40);
            const x = startX + i * barW;
            const w = Math.max(1, barW - 0.5);
            if (hasFade) {
                const g = evalFadeEnvelopeAtTime(envOpts.baseSec + tSec, envOpts.totalDur, envOpts.effIn, envOpts.effOut, envOpts.curve);
                if (g < 0.999) {
                    ctx.fillStyle = "rgba(100, 116, 139, 0.25)";
                    ctx.fillRect(x, midY - rawAmp, w, rawAmp * 2);
                }
                const fAmp = Math.max(0.015, rawAmp * g);
                ctx.fillStyle = colorHex;
                ctx.fillRect(x, midY - fAmp, w, fAmp * 2);
            } else {
                ctx.fillStyle = colorHex;
                ctx.fillRect(x, midY - rawAmp, w, rawAmp * 2);
            }
        }
    }

    function drawWaveform() {
        const cw = Math.max(80, Math.floor(waveStage.clientWidth || 320));
        const ch = Math.max(40, Math.floor(waveStage.clientHeight || 104));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        waveCanvas.width = cw * dpr;
        waveCanvas.height = ch * dpr;
        const ctx = waveCanvas.getContext("2d");
        if (!ctx) return;

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, cw, ch);

        const midY = ch * 0.5;
        const m = getLayoutMetrics();
        const mainStartX = m.mainStartFrac * cw;
        const mainEndX = m.mainEndFrac * cw;
        const mainW = Math.max(1, mainEndX - mainStartX);
        const mainTrimDur = Math.max(0, m.realMainDur * (state.trimEnd - state.trimStart));
        const totalOutDur = (m.realMainDur > 0 || m.preSec > 0 || m.postSec > 0)
            ? (m.preSec + mainTrimDur + m.postSec)
            : 0;
        const { effIn, effOut } = getEffectiveFades(totalOutDur, state.fadeInSec, state.fadeOutSec);
        const hasFade = effIn > 1e-6 || effOut > 1e-6;
        const fadeCurve = state.fadeCurve || "smooth";

        // 1. Front Extension Region [0 .. mainStartX]
        if (m.hasBefore) {
            if (beforePeaks.length && m.preSec > 0) {
                drawSidePeaks(
                    ctx,
                    beforePeaks,
                    state.beforeAudioDur,
                    m.preSec,
                    0,
                    Math.max(1, mainStartX),
                    ch,
                    midY,
                    "#34d399",
                    { baseSec: 0, totalDur: totalOutDur, effIn, effOut, curve: fadeCurve }
                );
            } else {
                ctx.save();
                ctx.strokeStyle = "rgba(16, 185, 129, 0.42)";
                ctx.setLineDash([4, 4]);
                ctx.beginPath();
                ctx.moveTo(4, midY);
                ctx.lineTo(Math.max(4, mainStartX - 4), midY);
                ctx.stroke();
                ctx.restore();
            }
        }

        // 2. Back Extension Region [mainEndX .. cw]
        if (m.hasAfter) {
            const afterW = Math.max(1, cw - mainEndX);
            if (afterPeaks.length && m.postSec > 0) {
                drawSidePeaks(
                    ctx,
                    afterPeaks,
                    state.afterAudioDur,
                    m.postSec,
                    mainEndX,
                    afterW,
                    ch,
                    midY,
                    "#fbbf24",
                    { baseSec: m.preSec + mainTrimDur, totalDur: totalOutDur, effIn, effOut, curve: fadeCurve }
                );
            } else {
                ctx.save();
                ctx.strokeStyle = "rgba(245, 158, 11, 0.42)";
                ctx.setLineDash([4, 4]);
                ctx.beginPath();
                ctx.moveTo(mainEndX + 4, midY);
                ctx.lineTo(Math.max(mainEndX + 4, cw - 4), midY);
                ctx.stroke();
                ctx.restore();
            }
        }

        // 3. Main Audio Region [mainStartX .. mainEndX]
        ctx.strokeStyle = "#1e293b";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(mainStartX, midY);
        ctx.lineTo(mainEndX, midY);
        ctx.stroke();

        if (!peaks.length) {
            ctx.fillStyle = "#64748b";
            ctx.font = "10px system-ui, sans-serif";
            ctx.textAlign = "center";
            ctx.fillText("Drop audio here", mainStartX + mainW * 0.5, midY + 3);
        } else {
            const barW = mainW / peaks.length;
            const trimSpanNorm = Math.max(1e-6, state.trimEnd - state.trimStart);
            for (let i = 0; i < peaks.length; i++) {
                const localNorm = (i + 0.5) / peaks.length;
                const inTrim = localNorm >= state.trimStart && localNorm <= state.trimEnd;
                const rawAmp = Math.max(0.03, peaks[i]) * (ch * 0.44);
                const x = mainStartX + i * barW;
                const w = Math.max(1, barW - 0.4);
                if (inTrim && hasFade && totalOutDur > 0) {
                    const outT = m.preSec + ((localNorm - state.trimStart) / trimSpanNorm) * mainTrimDur;
                    const g = evalFadeEnvelopeAtTime(outT, totalOutDur, effIn, effOut, fadeCurve);
                    if (g < 0.999) {
                        ctx.fillStyle = "rgba(100, 116, 139, 0.25)";
                        ctx.fillRect(x, midY - rawAmp, w, rawAmp * 2);
                    }
                    const fAmp = Math.max(0.015, rawAmp * g);
                    ctx.fillStyle = "#38bdf8";
                    ctx.fillRect(x, midY - fAmp, w, fAmp * 2);
                } else {
                    ctx.fillStyle = inTrim ? "#38bdf8" : "#334155";
                    ctx.fillRect(x, midY - rawAmp, w, rawAmp * 2);
                }
            }
        }

        // 4. Fade In / Fade Out Envelope Curve Overlay
        if (totalOutDur > 0 && hasFade) {
            const steps = 40;
            if (effIn > 1e-6) {
                const xStart = elapsedToStageFrac(0, m, mainTrimDur) * cw;
                const xEnd = elapsedToStageFrac(effIn, m, mainTrimDur) * cw;
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(xStart, 0);
                ctx.lineTo(xStart, ch);
                for (let k = 1; k <= steps; k++) {
                    const u = k / steps;
                    const t = u * effIn;
                    const px = elapsedToStageFrac(t, m, mainTrimDur) * cw;
                    const py = (1.0 - evalFadeGain(u, fadeCurve)) * ch;
                    ctx.lineTo(px, py);
                }
                ctx.lineTo(xEnd, 0);
                ctx.closePath();
                ctx.fillStyle = "rgba(17, 12, 34, 0.50)";
                ctx.fill();

                ctx.beginPath();
                ctx.moveTo(xStart, ch);
                for (let k = 1; k <= steps; k++) {
                    const u = k / steps;
                    const t = u * effIn;
                    const px = elapsedToStageFrac(t, m, mainTrimDur) * cw;
                    const py = (1.0 - evalFadeGain(u, fadeCurve)) * ch;
                    ctx.lineTo(px, py);
                }
                ctx.strokeStyle = "#a78bfa";
                ctx.lineWidth = 1.75;
                ctx.stroke();

                ctx.setLineDash([2, 3]);
                ctx.strokeStyle = "rgba(167, 139, 250, 0.45)";
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(xEnd, 0);
                ctx.lineTo(xEnd, ch);
                ctx.stroke();
                ctx.restore();
            }

            if (effOut > 1e-6) {
                const tOutStart = Math.max(0, totalOutDur - effOut);
                const xStart = elapsedToStageFrac(tOutStart, m, mainTrimDur) * cw;
                const xEnd = elapsedToStageFrac(totalOutDur, m, mainTrimDur) * cw;
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(xStart, 0);
                for (let k = 1; k <= steps; k++) {
                    const u = k / steps;
                    const t = tOutStart + u * effOut;
                    const px = elapsedToStageFrac(t, m, mainTrimDur) * cw;
                    const py = (1.0 - evalFadeGain(1.0 - u, fadeCurve)) * ch;
                    ctx.lineTo(px, py);
                }
                ctx.lineTo(xEnd, 0);
                ctx.closePath();
                ctx.fillStyle = "rgba(17, 12, 34, 0.50)";
                ctx.fill();

                ctx.beginPath();
                ctx.moveTo(xStart, 0);
                for (let k = 1; k <= steps; k++) {
                    const u = k / steps;
                    const t = tOutStart + u * effOut;
                    const px = elapsedToStageFrac(t, m, mainTrimDur) * cw;
                    const py = (1.0 - evalFadeGain(1.0 - u, fadeCurve)) * ch;
                    ctx.lineTo(px, py);
                }
                ctx.strokeStyle = "#a78bfa";
                ctx.lineWidth = 1.75;
                ctx.stroke();

                ctx.setLineDash([2, 3]);
                ctx.strokeStyle = "rgba(167, 139, 250, 0.45)";
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(xStart, 0);
                ctx.lineTo(xStart, ch);
                ctx.stroke();
                ctx.restore();
            }
        }

        ctx.restore();
    }

    function elapsedToStageFrac(elapsed, m, mainTrimDur) {
        const total = m.preSec + mainTrimDur + m.postSec;
        if (total <= 0) {
            return m.hasBefore ? 0 : m.trimStartFrac;
        }
        const cl = clampNum(elapsed, 0, total, 0);
        if (cl < m.preSec && m.preSec > 0) {
            return (cl / m.preSec) * m.mainStartFrac;
        }
        if (cl <= m.preSec + mainTrimDur && mainTrimDur > 0) {
            const p = (cl - m.preSec) / mainTrimDur;
            return m.trimStartFrac + p * (m.trimEndFrac - m.trimStartFrac);
        }
        if (m.postSec > 0) {
            const p = (cl - m.preSec - mainTrimDur) / m.postSec;
            return m.mainEndFrac + p * (1.0 - m.mainEndFrac);
        }
        return m.trimEndFrac;
    }

    function stageFracToElapsed(stageFrac, m, mainTrimDur) {
        const f = clampNum(stageFrac, 0, 1, 0);
        if (m.hasBefore && f < m.mainStartFrac) {
            if (m.mainStartFrac <= 1e-6) return 0;
            return clampNum(f / m.mainStartFrac, 0, 1, 0) * m.preSec;
        }
        if (f <= m.mainEndFrac) {
            if (f <= m.trimStartFrac) {
                return m.preSec;
            }
            if (f >= m.trimEndFrac) {
                return m.preSec + mainTrimDur;
            }
            const spanF = Math.max(1e-6, m.trimEndFrac - m.trimStartFrac);
            const p = clampNum((f - m.trimStartFrac) / spanF, 0, 1, 0);
            return m.preSec + p * mainTrimDur;
        }
        if (m.hasAfter && m.postSec > 0) {
            const afterSpanF = Math.max(1e-6, 1.0 - m.mainEndFrac);
            const p = clampNum((f - m.mainEndFrac) / afterSpanF, 0, 1, 0);
            return m.preSec + mainTrimDur + p * m.postSec;
        }
        return m.preSec + mainTrimDur;
    }

    function seekToStageRatio(stageRatio, suppressRestart = false) {
        const m = getLayoutMetrics();
        const mainTrimDur = Math.max(0, m.realMainDur * (state.trimEnd - state.trimStart));
        const totalDur = m.preSec + mainTrimDur + m.postSec;
        if (totalDur <= 0) {
            currentElapsed = 0;
            playheadGuide.style.left = `${clampNum(stageRatio, 0, 1, 0) * 100}%`;
            seekSlider.value = "0";
            return;
        }
        const targetElapsed = clampNum(stageFracToElapsed(stageRatio, m, mainTrimDur), 0, totalDur, 0);
        currentElapsed = targetElapsed;
        const snappedFrac = elapsedToStageFrac(currentElapsed, m, mainTrimDur);
        playheadGuide.style.left = `${clampNum(snappedFrac, 0, 1, 0) * 100}%`;
        seekSlider.value = String(Math.round(clampNum(currentElapsed / Math.max(0.01, totalDur), 0, 1, 0) * 1000));
        if (isPlayingComposite && !suppressRestart) {
            startCompositePlayback(currentElapsed);
        }
    }

    function updateGuidesAndLabels() {
        audioEl.muted = Boolean(state.muted);
        audioEl.volume = clampNum(state.volume, 0, 1, 1);
        if (playGain) {
            playGain.gain.value = state.muted ? 0 : clampNum(state.volume, 0, 1, 1);
        }
        muteBtn.textContent = state.muted || state.volume === 0 ? "🔇" : "🔊";
        volSlider.value = String(Math.round(state.volume * 100));

        const m = getLayoutMetrics();
        const mainDur = m.realMainDur;
        const tStart = mainDur * state.trimStart;
        const tEnd = mainDur * state.trimEnd;
        const trimmedMainDur = Math.max(0, tEnd - tStart);
        const totalOutDur = (mainDur > 0 || m.preSec > 0 || m.postSec > 0)
            ? (m.preSec + trimmedMainDur + m.postSec)
            : 0;

        // Main Audio Trim Guides (non-overlapping with Extension Divider Handles!)
        trimStartGuide.style.left = `${m.trimStartFrac * 100}%`;
        trimEndGuide.style.left = `calc(${m.trimEndFrac * 100}% - 12px)`;
        trimInnerRegion.style.left = `${m.trimStartFrac * 100}%`;
        trimInnerRegion.style.width = `${Math.max(0, (m.trimEndFrac - m.trimStartFrac) * 100)}%`;

        shadeMainLeft.style.left = `${m.mainStartFrac * 100}%`;
        shadeMainLeft.style.width = `${Math.max(0, (m.trimStartFrac - m.mainStartFrac) * 100)}%`;
        shadeMainRight.style.left = `${m.trimEndFrac * 100}%`;
        shadeMainRight.style.width = `${Math.max(0, (m.mainEndFrac - m.trimEndFrac) * 100)}%`;

        // Front Extension Zone & Divider Handle [mainStartX - 16px .. mainStartX]
        if (m.hasBefore) {
            extBeforeZone.style.display = "block";
            extBeforeZone.style.left = "0%";
            extBeforeZone.style.width = `${m.mainStartFrac * 100}%`;

            extBeforeGuide.style.display = "block";
            extBeforeGuide.style.left = `calc(${m.mainStartFrac * 100}% - 16px)`;

            beforeBadge.style.display = "flex";
            if (state.beforeAudioName) {
                beforeBadgeText.textContent = `Pre: ${state.beforeAudioName} (${formatSec(m.preSec)})`;
                beforeClearBtn.style.display = "inline-block";
            } else {
                beforeBadgeText.textContent = `Pre: Silence (${formatSec(m.preSec)}) • Drop audio`;
                beforeClearBtn.style.display = "none";
            }
        } else {
            extBeforeZone.style.display = "none";
            extBeforeGuide.style.display = "none";
            beforeBadge.style.display = "none";
        }

        // Back Extension Zone & Divider Handle [mainEndX .. mainEndX + 16px]
        if (m.hasAfter) {
            extAfterZone.style.display = "block";
            extAfterZone.style.left = `${m.mainEndFrac * 100}%`;
            extAfterZone.style.width = `${Math.max(0, (1.0 - m.mainEndFrac) * 100)}%`;

            extAfterGuide.style.display = "block";
            extAfterGuide.style.left = `${m.mainEndFrac * 100}%`;

            afterBadge.style.display = "flex";
            if (state.afterAudioName) {
                afterBadgeText.textContent = `Post: ${state.afterAudioName} (${formatSec(m.postSec)})`;
                afterClearBtn.style.display = "inline-block";
            } else {
                afterBadgeText.textContent = `Post: Silence (${formatSec(m.postSec)}) • Drop audio`;
                afterClearBtn.style.display = "none";
            }
        } else {
            extAfterZone.style.display = "none";
            extAfterGuide.style.display = "none";
            afterBadge.style.display = "none";
        }

        if (!isPlayingComposite) {
            currentElapsed = totalOutDur > 0 ? clampNum(currentElapsed, 0, totalOutDur, 0) : 0;
            const curFrac = elapsedToStageFrac(currentElapsed, m, trimmedMainDur);
            playheadGuide.style.left = `${clampNum(curFrac, 0, 1, 0) * 100}%`;
            seekSlider.value = totalOutDur > 0
                ? String(Math.round(clampNum(currentElapsed / totalOutDur, 0, 1, 0) * 1000))
                : "0";
        }

        const { effIn, effOut } = getEffectiveFades(totalOutDur, state.fadeInSec, state.fadeOutSec);
        if (totalOutDur > 0) {
            const fInFrac = elapsedToStageFrac(effIn, m, trimmedMainDur);
            const fOutFrac = elapsedToStageFrac(Math.max(0, totalOutDur - effOut), m, trimmedMainDur);
            fadeInGuide.style.display = "block";
            fadeOutGuide.style.display = "block";
            fadeInGuide.style.left = `clamp(0px, calc(${fInFrac * 100}% - 7px), calc(100% - 14px))`;
            fadeOutGuide.style.left = `clamp(0px, calc(${fOutFrac * 100}% - 7px), calc(100% - 14px))`;
            fadeInGuide.title = `Fade In: ${formatSec(effIn)} (drag right to adjust)`;
            fadeOutGuide.title = `Fade Out: ${formatSec(effOut)} (drag left to adjust)`;
        } else {
            fadeInGuide.style.display = "none";
            fadeOutGuide.style.display = "none";
        }

        const extParts = [];
        if (m.hasBefore) extParts.push(`+${formatSec(m.preSec)} pre`);
        if (m.hasAfter) extParts.push(`+${formatSec(m.postSec)} post`);
        const extSummary = extParts.length ? ` (${extParts.join(", ")})` : "";
        const fadeSummary = (effIn > 0.001 || effOut > 0.001)
            ? ` • Fade ${formatSec(effIn)}/${formatSec(effOut)}`
            : "";

        summaryLeft.textContent = `Out: ${formatSec(totalOutDur)} / Main: ${formatSec(mainDur)}${extSummary}${fadeSummary}`;
        summaryRight.textContent = `Main Trim: ${formatSec(tStart)} – ${formatSec(tEnd)}`;

        setWidgetSilent(durationWidget, totalOutDur);
        setWidgetSilent(startWidget, mainDur > 0 ? tStart : 0);
        setWidgetSilent(endWidget, mainDur > 0 ? tEnd : 0);
        if (m.hasBefore) {
            setWidgetSilent(beforeSecWidget, m.preSec);
        }
        if (m.hasAfter) {
            setWidgetSilent(afterSecWidget, m.postSec);
        }
        syncCompactAudioControls();
    }

    beforeClearBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    beforeClearBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    beforeClearBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.beforeAudioPath = "";
        state.beforeAudioName = "";
        state.beforeAudioDur = 0;
        beforePeaks = [];
        beforeBuffer = null;
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    });

    afterClearBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    afterClearBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    afterClearBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.afterAudioPath = "";
        state.afterAudioName = "";
        state.afterAudioDur = 0;
        afterPeaks = [];
        afterBuffer = null;
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    });

    function setAudioSource(value) {
        stopCompositePlayback(true, false);
        const clean = (value || "").trim();
        state.audioPath = clean;
        state.audioName = clean.split(/[\\/]/).pop() || clean;
        syncFileSelectOptions(clean);
        if (!clean || clean === "none") {
            audioEl.removeAttribute("src");
            peaks = [];
            mainBuffer = null;
            state.duration = 0;
            updateGuidesAndLabels();
            drawWaveform();
            persistState(node, state);
            return;
        }
        const url = resolveAudioUrl(clean);
        audioEl.src = url;
        computeWaveformPeaks(url);
        persistState(node, state);
    }

    const activeAudioBlobUrls = { main: null, before: null, after: null };
    function revokeAudioBlobUrl(key = null) {
        if (key) {
            if (activeAudioBlobUrls[key]) {
                try { URL.revokeObjectURL(activeAudioBlobUrls[key]); } catch {}
                activeAudioBlobUrls[key] = null;
            }
            return;
        }
        for (const k of ["main", "before", "after"]) {
            if (activeAudioBlobUrls[k]) {
                try { URL.revokeObjectURL(activeAudioBlobUrls[k]); } catch {}
                activeAudioBlobUrls[k] = null;
            }
        }
    }

    async function ingestAudioFile(file, side = "main") {
        if (!file) return;
        stopCompositePlayback();
        const slotKey = side === "before" || side === "after" ? side : "main";
        revokeAudioBlobUrl(slotKey);
        const blobUrl = URL.createObjectURL(file);
        activeAudioBlobUrls[slotKey] = blobUrl;

        if (side === "before") {
            state.beforeAudioName = file.name;
            state.beforeAudioPath = (typeof file.path === "string" && file.path.trim()) ? file.path.trim() : file.name;
            const bRes = await decodeAudioUrl(blobUrl, 140);
            beforePeaks = bRes.peaks;
            beforeBuffer = bRes.buffer;
            if (bRes.duration > 0) {
                state.beforeAudioDur = bRes.duration;
                state.beforeExtSec = Math.round(bRes.duration * 100) / 100;
            }
            updateGuidesAndLabels();
            drawWaveform();
            persistState(node, state);
            if (!(typeof file.path === "string" && file.path.trim())) {
                try {
                    const uploaded = await sendLargeAudioChunked(file);
                    state.beforeAudioPath = uploaded;
                    persistState(node, state);
                } catch {}
            }
            return;
        }

        if (side === "after") {
            state.afterAudioName = file.name;
            state.afterAudioPath = (typeof file.path === "string" && file.path.trim()) ? file.path.trim() : file.name;
            const aRes = await decodeAudioUrl(blobUrl, 140);
            afterPeaks = aRes.peaks;
            afterBuffer = aRes.buffer;
            if (aRes.duration > 0) {
                state.afterAudioDur = aRes.duration;
                state.afterExtSec = Math.round(aRes.duration * 100) / 100;
            }
            updateGuidesAndLabels();
            drawWaveform();
            persistState(node, state);
            if (!(typeof file.path === "string" && file.path.trim())) {
                try {
                    const uploaded = await sendLargeAudioChunked(file);
                    state.afterAudioPath = uploaded;
                    persistState(node, state);
                } catch {}
            }
            return;
        }

        state.audioName = file.name;
        state.audioPath = (typeof file.path === "string" && file.path.trim()) ? file.path.trim() : file.name;
        syncFileSelectOptions(state.audioName);
        audioEl.src = blobUrl;
        computeWaveformPeaks(blobUrl);

        if (typeof file.path === "string" && file.path.trim()) {
            persistState(node, state);
            return;
        }

        try {
            const uploaded = await sendLargeAudioChunked(file, (pct) => {
                browseBtn.textContent = `${pct}%`;
            });
            state.audioPath = uploaded;
            state.audioName = file.name;
            await refreshInputAudioList(false);
            syncFileSelectOptions(file.name);
            persistState(node, state);
        } catch (err) {
            console.warn(`[${EXT_NAME}] chunk upload error:`, err);
        } finally {
            browseBtn.textContent = "📁 Browse";
        }
    }

    browseBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hiddenPicker.click();
    });
    hiddenPicker.addEventListener("change", () => {
        const f = hiddenPicker.files?.[0];
        if (f) ingestAudioFile(f, "main");
        hiddenPicker.value = "";
    });

    resetTrimBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        stopCompositePlayback(true, false);
        state.trimStart = 0.0;
        state.trimEnd = 1.0;
        const m = getExtMode();
        if (m === "before" || m === "both") {
            state.beforeExtSec = state.beforeAudioDur > 0 ? Math.round(state.beforeAudioDur * 100) / 100 : 2.0;
            setWidgetSilent(beforeSecWidget, state.beforeExtSec);
        }
        if (m === "after" || m === "both") {
            state.afterExtSec = state.afterAudioDur > 0 ? Math.round(state.afterAudioDur * 100) / 100 : 2.0;
            setWidgetSilent(afterSecWidget, state.afterExtSec);
        }
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    });

    audioEl.addEventListener("loadedmetadata", () => {
        if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
            state.duration = audioEl.duration;
        }
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    });



    function startCompositePlayback(startElapsed = 0) {
        stopCompositePlayback(false);
        const m = getLayoutMetrics();
        const mainStartSec = m.realMainDur * state.trimStart;
        const mainEndSec = m.realMainDur * state.trimEnd;
        const mainTrimDur = Math.max(0, mainEndSec - mainStartSec);
        const preDur = m.preSec;
        const postDur = m.postSec;
        const totalDur = preDur + mainTrimDur + postDur;

        if (totalDur <= 0.005) return;

        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!playCtx || playCtx.state === "closed") {
            playCtx = new AudioCtx();
            playGain = playCtx.createGain();
            playGain.connect(playCtx.destination);
        }
        if (playCtx.state === "suspended") {
            playCtx.resume().catch(() => {});
        }
        playGain.gain.value = state.muted ? 0 : clampNum(state.volume, 0, 1, 1);

        const elapsed = clampNum(startElapsed, 0, Math.max(0, totalDur - 0.01), 0);
        const now = playCtx.currentTime;
        const { effIn, effOut } = getEffectiveFades(totalDur, state.fadeInSec, state.fadeOutSec);
        const fadeCurve = state.fadeCurve || "smooth";

        const fadeNode = playCtx.createGain();
        fadeNode.connect(playGain);
        activeFadeGain = fadeNode;
        const fg = fadeNode.gain;
        fg.cancelScheduledValues(now);

        const buildCurveSeg = (tStart, tEnd, nPts = 64) => {
            const arr = new Float32Array(nPts);
            const span = Math.max(1e-6, tEnd - tStart);
            for (let k = 0; k < nPts; k++) {
                const t = tStart + (k / (nPts - 1)) * span;
                arr[k] = evalFadeEnvelopeAtTime(t, totalDur, effIn, effOut, fadeCurve);
            }
            return arr;
        };

        try {
            if (effIn <= 0.001 && effOut <= 0.001) {
                fg.setValueAtTime(1.0, now);
            } else {
                const outStart = totalDur - effOut;
                if (outStart <= effIn + 0.005) {
                    const rem = totalDur - elapsed;
                    if (rem > 0.001) {
                        fg.setValueCurveAtTime(buildCurveSeg(elapsed, totalDur, 128), now, rem);
                    } else {
                        fg.setValueAtTime(evalFadeEnvelopeAtTime(elapsed, totalDur, effIn, effOut, fadeCurve), now);
                    }
                } else {
                    if (effIn > 0.001 && elapsed < effIn) {
                        const segDur = effIn - elapsed;
                        if (segDur > 0.001) {
                            fg.setValueCurveAtTime(buildCurveSeg(elapsed, effIn, 64), now, segDur);
                            fg.setValueAtTime(1.0, now + segDur + 0.0005);
                        } else {
                            fg.setValueAtTime(1.0, now);
                        }
                    } else if (elapsed < outStart) {
                        fg.setValueAtTime(1.0, now);
                    }
                    if (effOut > 0.001 && elapsed < totalDur) {
                        const segStart = Math.max(elapsed, outStart);
                        const segDur = totalDur - segStart;
                        const delay = Math.max(0, segStart - elapsed);
                        if (segDur > 0.001) {
                            fg.setValueCurveAtTime(buildCurveSeg(segStart, totalDur, 64), now + delay, segDur);
                        } else {
                            fg.setValueAtTime(0.0, now + delay);
                        }
                    }
                }
            }
        } catch {
            try { fg.setValueAtTime(1.0, now); } catch {}
        }

        const scheduleBufferLooping = (buffer, segStartInTimeline, segDur) => {
            if (!buffer || segDur <= 0.001) return;
            const segEndInTimeline = segStartInTimeline + segDur;
            if (elapsed >= segEndInTimeline) return;

            const playFromInSeg = Math.max(0, elapsed - segStartInTimeline);
            const delayFromNow = Math.max(0, segStartInTimeline - elapsed);
            const remainDur = segDur - playFromInSeg;
            if (remainDur <= 0.001) return;

            const src = playCtx.createBufferSource();
            src.buffer = buffer;
            src.connect(fadeNode);
            if (buffer.duration >= segDur) {
                src.start(now + delayFromNow, playFromInSeg, remainDur);
            } else {
                src.loop = true;
                src.start(now + delayFromNow, playFromInSeg % Math.max(0.01, buffer.duration), remainDur);
            }
            activeSources.push(src);
        };

        if (preDur > 0 && beforeBuffer) {
            scheduleBufferLooping(beforeBuffer, 0, preDur);
        }
        if (mainTrimDur > 0 && mainBuffer) {
            const segStart = preDur;
            const segEnd = preDur + mainTrimDur;
            if (elapsed < segEnd) {
                const inSeg = Math.max(0, elapsed - segStart);
                const delay = Math.max(0, segStart - elapsed);
                const rem = mainTrimDur - inSeg;
                if (rem > 0.001) {
                    const src = playCtx.createBufferSource();
                    src.buffer = mainBuffer;
                    src.connect(fadeNode);
                    src.start(now + delay, mainStartSec + inSeg, rem);
                    activeSources.push(src);
                }
            }
        }
        if (postDur > 0 && afterBuffer) {
            scheduleBufferLooping(afterBuffer, preDur + mainTrimDur, postDur);
        }

        isPlayingComposite = true;
        playStartedAtCtxTime = now;
        playOffsetElapsed = elapsed;
        playTotalDuration = totalDur;
        currentElapsed = elapsed;
        playBtn.textContent = "❚❚";

        const tick = () => {
            if (!isPlayingComposite || !playCtx) return;
            const curElapsed = playOffsetElapsed + (playCtx.currentTime - playStartedAtCtxTime);
            if (curElapsed >= playTotalDuration) {
                currentElapsed = 0;
                startCompositePlayback(0);
                return;
            }
            currentElapsed = curElapsed;
            const curM = getLayoutMetrics();
            const curMainTrim = Math.max(0, curM.realMainDur * (state.trimEnd - state.trimStart));
            const frac = elapsedToStageFrac(curElapsed, curM, curMainTrim);
            playheadGuide.style.left = `${clampNum(frac, 0, 1, 0) * 100}%`;
            seekSlider.value = String(Math.round(clampNum(curElapsed / Math.max(0.01, playTotalDuration), 0, 1, 0) * 1000));
            rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
    }

    playBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (isPlayingComposite) {
            stopCompositePlayback(true, true);
        } else {
            const m = getLayoutMetrics();
            const mainTrimDur = Math.max(0, m.realMainDur * (state.trimEnd - state.trimStart));
            const totalDur = m.preSec + mainTrimDur + m.postSec;
            const resumeFrom = (currentElapsed >= totalDur - 0.02) ? 0 : currentElapsed;
            startCompositePlayback(resumeFrom);
        }
    });

    seekSlider.addEventListener("input", () => {
        const ratio = clampNum((parseFloat(seekSlider.value) || 0) / 1000, 0, 1, 0);
        const m = getLayoutMetrics();
        const mainTrimDur = Math.max(0, m.realMainDur * (state.trimEnd - state.trimStart));
        const totalDur = m.preSec + mainTrimDur + m.postSec;
        if (totalDur > 0) {
            const targetElapsed = ratio * totalDur;
            currentElapsed = targetElapsed;
            if (isPlayingComposite) {
                startCompositePlayback(targetElapsed);
            } else {
                const frac = elapsedToStageFrac(targetElapsed, m, mainTrimDur);
                playheadGuide.style.left = `${clampNum(frac, 0, 1, 0) * 100}%`;
            }
        }
    });

    muteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.muted = !state.muted;
        if (!state.muted && state.volume === 0) state.volume = 0.5;
        updateGuidesAndLabels();
        persistState(node, state);
    });

    volSlider.addEventListener("input", () => {
        const v = clampNum((parseFloat(volSlider.value) || 0) / 100, 0, 1, 1);
        state.volume = v;
        state.muted = v === 0;
        updateGuidesAndLabels();
        persistState(node, state);
    });

    // Main Audio Trim Start / End Dragging
    const bindMainGuideDrag = (guideEl, isStart) => {
        guideEl.addEventListener("mousedown", (e) => e.stopPropagation());
        guideEl.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            try { guideEl.setPointerCapture(e.pointerId); } catch {}
            const onMove = (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
                const rect = waveStage.getBoundingClientRect();
                const stageRatio = clampNum((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
                const m = getLayoutMetrics();
                const localRatio = clampNum((stageRatio - m.mainStartFrac) / m.mainSpanFrac, 0, 1, 0);

                if (isStart) {
                    state.trimStart = clampNum(localRatio, 0.0, state.trimEnd - 0.01, state.trimStart);
                } else {
                    state.trimEnd = clampNum(localRatio, state.trimStart + 0.01, 1.0, state.trimEnd);
                }
                updateGuidesAndLabels();
                drawWaveform();
                persistState(node, state);
            };
            const onUp = (ev) => {
                try { guideEl.releasePointerCapture(ev.pointerId); } catch {}
                guideEl.removeEventListener("pointermove", onMove);
                guideEl.removeEventListener("pointerup", onUp);
                guideEl.removeEventListener("pointercancel", onUp);
            };
            guideEl.addEventListener("pointermove", onMove);
            guideEl.addEventListener("pointerup", onUp);
            guideEl.addEventListener("pointercancel", onUp);
        });
    };
    bindMainGuideDrag(trimStartGuide, true);
    bindMainGuideDrag(trimEndGuide, false);

    // Extension Divider Dragging:
    // - Before Divider: Drag RIGHT -> widens Before Margin & shrinks Main Audio! Drag LEFT -> narrows Before Margin!
    // - After Divider: Drag LEFT -> widens After Margin & shrinks Main Audio! Drag RIGHT -> narrows After Margin!
    const bindExtDividerDrag = (guideEl, isBefore) => {
        guideEl.addEventListener("mousedown", (e) => e.stopPropagation());
        guideEl.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            try { guideEl.setPointerCapture(e.pointerId); } catch {}

            const rect0 = waveStage.getBoundingClientRect();
            const downRatio = clampNum((e.clientX - rect0.left) / Math.max(1, rect0.width), 0, 1, 0);
            const initM = getLayoutMetrics();
            const grabOffset = isBefore
                ? (downRatio - initM.mainStartFrac)
                : (downRatio - initM.mainEndFrac);
            const fixedPostWeight = initM.hasAfter ? secToExtWeight(initM.postSec) : 0.0;
            const fixedPreWeight = initM.hasBefore ? secToExtWeight(initM.preSec) : 0.0;

            const onMove = (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
                const rect = waveStage.getBoundingClientRect();
                const rawRatio = (ev.clientX - rect.left) / Math.max(1, rect.width);

                if (isBefore) {
                    const maxFrac = initM.hasAfter ? Math.min(0.80, initM.mainEndFrac - 0.15) : 0.85;
                    const targetFrac = clampNum(rawRatio - grabOffset, 0.04, maxFrac, initM.mainStartFrac);
                    const otherW = 1.0 + fixedPostWeight;
                    const wPre = (targetFrac / Math.max(0.05, 1.0 - targetFrac)) * otherW;
                    state.beforeExtSec = Math.round(clampNum(extWeightToSec(wPre), 0.0, 3600.0, 0.0) * 100) / 100;
                } else {
                    const minFrac = initM.hasBefore ? Math.max(0.20, initM.mainStartFrac + 0.15) : 0.15;
                    const targetEndFrac = clampNum(rawRatio - grabOffset, minFrac, 0.96, initM.mainEndFrac);
                    const otherW = fixedPreWeight + 1.0;
                    const wPost = ((1.0 - targetEndFrac) / Math.max(0.05, targetEndFrac)) * otherW;
                    state.afterExtSec = Math.round(clampNum(extWeightToSec(wPost), 0.0, 3600.0, 0.0) * 100) / 100;
                }
                updateGuidesAndLabels();
                drawWaveform();
                persistState(node, state);
            };
            const onUp = (ev) => {
                try { guideEl.releasePointerCapture(ev.pointerId); } catch {}
                guideEl.removeEventListener("pointermove", onMove);
                guideEl.removeEventListener("pointerup", onUp);
                guideEl.removeEventListener("pointercancel", onUp);
            };
            guideEl.addEventListener("pointermove", onMove);
            guideEl.addEventListener("pointerup", onUp);
            guideEl.addEventListener("pointercancel", onUp);
        });
    };
    bindExtDividerDrag(extBeforeGuide, true);
    bindExtDividerDrag(extAfterGuide, false);

    // Fade In / Fade Out Top-Edge Handle Dragging
    const bindFadeHandleDrag = (handleObj, isIn) => {
        const el = handleObj.wrap;
        el.addEventListener("mousedown", (e) => e.stopPropagation());
        el.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            try { el.setPointerCapture(e.pointerId); } catch {}
            handleObj.tab.style.transform = "translateX(-50%) scale(1.22)";
            handleObj.tab.style.background = "#ddd6fe";
            handleObj.tip.style.display = "block";

            const applyAtEvent = (ev) => {
                const rect = waveStage.getBoundingClientRect();
                const stageRatio = clampNum((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
                const m = getLayoutMetrics();
                const mainTrimDur = Math.max(0, m.realMainDur * (state.trimEnd - state.trimStart));
                const totalDur = m.preSec + mainTrimDur + m.postSec;
                if (totalDur <= 0) return;
                const tPos = stageFracToElapsed(stageRatio, m, mainTrimDur);

                if (isIn) {
                    const maxIn = Math.max(0, totalDur - (Number(state.fadeOutSec) || 0));
                    state.fadeInSec = Math.round(clampNum(tPos, 0, maxIn, 0) * 100) / 100;
                    handleObj.tip.textContent = `FI: ${formatSec(state.fadeInSec)}`;
                } else {
                    const maxOut = Math.max(0, totalDur - (Number(state.fadeInSec) || 0));
                    state.fadeOutSec = Math.round(clampNum(totalDur - tPos, 0, maxOut, 0) * 100) / 100;
                    handleObj.tip.textContent = `FO: ${formatSec(state.fadeOutSec)}`;
                }
                updateGuidesAndLabels();
                drawWaveform();
                persistState(node, state);

                const effTip = getEffectiveFades(totalDur, state.fadeInSec, state.fadeOutSec);
                const handleFrac = isIn
                    ? elapsedToStageFrac(effTip.effIn, m, mainTrimDur)
                    : elapsedToStageFrac(Math.max(0, totalDur - effTip.effOut), m, mainTrimDur);
                const pct = handleFrac * 100;
                if (pct < 12) {
                    handleObj.tip.style.right = "auto";
                    handleObj.tip.style.left = "0px";
                    handleObj.tip.style.transform = "none";
                } else if (pct > 88) {
                    handleObj.tip.style.left = "auto";
                    handleObj.tip.style.right = "0px";
                    handleObj.tip.style.transform = "none";
                } else {
                    handleObj.tip.style.right = "auto";
                    handleObj.tip.style.left = "50%";
                    handleObj.tip.style.transform = "translateX(-50%)";
                }
            };
            applyAtEvent(e);

            const onMove = (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
                applyAtEvent(ev);
            };
            const onUp = (ev) => {
                try { el.releasePointerCapture(ev.pointerId); } catch {}
                el.removeEventListener("pointermove", onMove);
                el.removeEventListener("pointerup", onUp);
                el.removeEventListener("pointercancel", onUp);
                handleObj.tip.style.display = "none";
                handleObj.tab.style.transform = "translateX(-50%)";
                handleObj.tab.style.background = "#a78bfa";
                if (isPlayingComposite) {
                    startCompositePlayback(currentElapsed);
                }
            };
            el.addEventListener("pointermove", onMove);
            el.addEventListener("pointerup", onUp);
            el.addEventListener("pointercancel", onUp);
        });
    };
    bindFadeHandleDrag(fadeInHandle, true);
    bindFadeHandleDrag(fadeOutHandle, false);

    trimInnerRegion.addEventListener("mousedown", (e) => e.stopPropagation());
    trimInnerRegion.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        try { trimInnerRegion.setPointerCapture(e.pointerId); } catch {}

        const rect = waveStage.getBoundingClientRect();
        const m = getLayoutMetrics();
        const mainWidthPx = Math.max(1, rect.width * m.mainSpanFrac);
        const startX = e.clientX;
        const origStart = state.trimStart;
        const span = Math.max(0.01, state.trimEnd - state.trimStart);
        const canShiftTrim = span < 0.999;
        let didDrag = false;

        const onMove = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            const dx = ev.clientX - startX;
            if (!didDrag && Math.abs(dx) >= 4) {
                didDrag = true;
                if (canShiftTrim) {
                    trimInnerRegion.style.cursor = "grabbing";
                }
            }
            if (!didDrag) return;

            if (canShiftTrim) {
                const deltaLocal = dx / mainWidthPx;
                const nextStart = clampNum(origStart + deltaLocal, 0.0, 1.0 - span, origStart);
                state.trimStart = nextStart;
                state.trimEnd = clampNum(nextStart + span, nextStart + 0.01, 1.0, state.trimEnd);
                updateGuidesAndLabels();
                drawWaveform();
                persistState(node, state);
            } else {
                const curRect = waveStage.getBoundingClientRect();
                const stageRatio = clampNum((ev.clientX - curRect.left) / Math.max(1, curRect.width), 0, 1, 0);
                seekToStageRatio(stageRatio);
            }
        };

        const onUp = (ev) => {
            trimInnerRegion.style.cursor = "grab";
            try { trimInnerRegion.releasePointerCapture(ev.pointerId); } catch {}
            trimInnerRegion.removeEventListener("pointermove", onMove);
            trimInnerRegion.removeEventListener("pointerup", onUp);
            trimInnerRegion.removeEventListener("pointercancel", onUp);

            if (!didDrag) {
                const curRect = waveStage.getBoundingClientRect();
                const stageRatio = clampNum((ev.clientX - curRect.left) / Math.max(1, curRect.width), 0, 1, 0);
                seekToStageRatio(stageRatio);
            }
        };

        trimInnerRegion.addEventListener("pointermove", onMove);
        trimInnerRegion.addEventListener("pointerup", onUp);
        trimInnerRegion.addEventListener("pointercancel", onUp);
    });

    // Playhead Guide Mark & Line Drag Scrubbing
    playheadGuide.addEventListener("pointerenter", () => {
        playheadHead.style.transform = "translateX(-50%) scale(1.16)";
        playheadHead.style.background = "#fde047";
    });
    playheadGuide.addEventListener("pointerleave", () => {
        if (playheadTip.style.display === "none") {
            playheadHead.style.transform = "translateX(-50%)";
            playheadHead.style.background = "#facc15";
        }
    });
    playheadGuide.addEventListener("mousedown", (e) => e.stopPropagation());
    playheadGuide.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        try { playheadGuide.setPointerCapture(e.pointerId); } catch {}

        const wasPlaying = isPlayingComposite;
        if (wasPlaying) {
            stopCompositePlayback(false, true);
        }
        playheadHead.style.transform = "translateX(-50%) scale(1.22)";
        playheadHead.style.background = "#fef08a";
        playheadTip.style.display = "block";

        const updateScrub = (ev) => {
            const rect = waveStage.getBoundingClientRect();
            const stageRatio = clampNum((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
            seekToStageRatio(stageRatio, true);
            playheadTip.textContent = formatSec(currentElapsed);
            const pct = clampNum(parseFloat(playheadGuide.style.left) || 0, 0, 100, 50);
            if (pct < 12) {
                playheadTip.style.left = "0px";
                playheadTip.style.transform = "none";
            } else if (pct > 88) {
                playheadTip.style.left = "auto";
                playheadTip.style.right = "0px";
                playheadTip.style.transform = "none";
            } else {
                playheadTip.style.right = "auto";
                playheadTip.style.left = "50%";
                playheadTip.style.transform = "translateX(-50%)";
            }
        };

        updateScrub(e);

        const onMove = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            updateScrub(ev);
        };
        const onUp = (ev) => {
            try { playheadGuide.releasePointerCapture(ev.pointerId); } catch {}
            playheadGuide.removeEventListener("pointermove", onMove);
            playheadGuide.removeEventListener("pointerup", onUp);
            playheadGuide.removeEventListener("pointercancel", onUp);
            playheadTip.style.display = "none";
            playheadHead.style.transform = "translateX(-50%)";
            playheadHead.style.background = "#facc15";
            if (wasPlaying) {
                startCompositePlayback(currentElapsed);
            }
        };

        playheadGuide.addEventListener("pointermove", onMove);
        playheadGuide.addEventListener("pointerup", onUp);
        playheadGuide.addEventListener("pointercancel", onUp);
    });

    waveStage.addEventListener("mousedown", (e) => e.stopPropagation());
    waveStage.addEventListener("pointerdown", (e) => {
        if (
            e.target === playheadGuide ||
            e.target === trimStartGuide ||
            e.target === trimEndGuide ||
            e.target === extBeforeGuide ||
            e.target === extAfterGuide ||
            e.target === trimInnerRegion ||
            playheadGuide.contains(e.target) ||
            trimStartGuide.contains(e.target) ||
            trimEndGuide.contains(e.target) ||
            extBeforeGuide.contains(e.target) ||
            extAfterGuide.contains(e.target) ||
            e.target === fadeInGuide ||
            e.target === fadeOutGuide ||
            fadeInGuide.contains(e.target) ||
            fadeOutGuide.contains(e.target) ||
            beforeBadge.contains(e.target) ||
            afterBadge.contains(e.target)
        ) {
            return;
        }
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        try { waveStage.setPointerCapture(e.pointerId); } catch {}

        const applySeekEvent = (ev) => {
            const rect = waveStage.getBoundingClientRect();
            const stageRatio = clampNum((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0);
            seekToStageRatio(stageRatio);
        };
        applySeekEvent(e);

        const onMove = (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            applySeekEvent(ev);
        };
        const onUp = (ev) => {
            try { waveStage.releasePointerCapture(ev.pointerId); } catch {}
            waveStage.removeEventListener("pointermove", onMove);
            waveStage.removeEventListener("pointerup", onUp);
            waveStage.removeEventListener("pointercancel", onUp);
        };

        waveStage.addEventListener("pointermove", onMove);
        waveStage.addEventListener("pointerup", onUp);
        waveStage.addEventListener("pointercancel", onUp);
    });

    waveStage.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            e.stopPropagation();
        }
    });
    waveStage.addEventListener("drop", (e) => {
        const f = e.dataTransfer?.files?.[0];
        if (!f) return;
        e.preventDefault();
        e.stopPropagation();

        const m = getLayoutMetrics();
        const rect = waveStage.getBoundingClientRect();
        const ratio = clampNum((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1, 0.5);

        if (m.hasBefore && ratio < m.mainStartFrac) {
            ingestAudioFile(f, "before");
        } else if (m.hasAfter && ratio > m.mainEndFrac) {
            ingestAudioFile(f, "after");
        } else {
            ingestAudioFile(f, "main");
        }
    });

    function applyStartFromWidget(rawVal) {
        const dur = Math.max(0, state.duration || 0);
        if (dur <= 0) return;
        const sec = parseFloat(rawVal);
        if (!Number.isFinite(sec)) return;
        const maxS = Math.max(0, dur * state.trimEnd - 0.01);
        const clampedS = clampNum(sec, 0, maxS, 0);
        state.trimStart = clampedS / dur;
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    }

    function applyEndFromWidget(rawVal) {
        const dur = Math.max(0, state.duration || 0);
        if (dur <= 0) return;
        const sec = parseFloat(rawVal);
        if (!Number.isFinite(sec)) return;
        const minE = Math.min(dur, dur * state.trimStart + 0.01);
        const clampedE = clampNum(sec, minE, dur, dur);
        state.trimEnd = clampedE / dur;
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    }

    function applyDurationFromWidget(rawVal) {
        const dur = Math.max(0, state.duration || 0);
        const targetTotal = parseFloat(rawVal);
        if (!Number.isFinite(targetTotal) || targetTotal <= 0) return;

        const m = getLayoutMetrics();
        const pre = m.preSec;
        const post = m.postSec;
        const startSec = dur * state.trimStart;

        if (dur > 0) {
            const neededAfterPre = Math.max(0.01, targetTotal - pre);
            if (startSec + neededAfterPre <= dur && !m.hasAfter) {
                state.trimEnd = clampNum((startSec + neededAfterPre) / dur, state.trimStart + 0.01, 1.0, state.trimEnd);
            } else if (m.hasAfter) {
                const curMainSpan = Math.max(0.01, dur * (state.trimEnd - state.trimStart));
                if (neededAfterPre >= curMainSpan) {
                    state.afterExtSec = Math.round((neededAfterPre - curMainSpan) * 100) / 100;
                } else {
                    state.afterExtSec = 0;
                    state.trimEnd = clampNum((startSec + neededAfterPre) / dur, state.trimStart + 0.01, 1.0, state.trimEnd);
                }
            } else {
                state.trimEnd = clampNum((startSec + Math.max(0.01, neededAfterPre - post)) / dur, state.trimStart + 0.01, 1.0, 1.0);
            }
        }
        updateGuidesAndLabels();
        drawWaveform();
        persistState(node, state);
    }

    if (durationWidget) {
        const origCb = durationWidget.callback;
        durationWidget.callback = function (val) {
            const ret = origCb ? origCb.call(this, val) : val;
            if (!durationWidget.__jSilentSync) applyDurationFromWidget(val);
            return ret;
        };
        if (durationWidget.inputEl) {
            durationWidget.inputEl.addEventListener("change", () => {
                if (!durationWidget.__jSilentSync) applyDurationFromWidget(durationWidget.inputEl.value);
            });
        }
    }

    if (startWidget) {
        const origCb = startWidget.callback;
        startWidget.callback = function (val) {
            const ret = origCb ? origCb.call(this, val) : val;
            if (!startWidget.__jSilentSync) applyStartFromWidget(val);
            return ret;
        };
        if (startWidget.inputEl) {
            startWidget.inputEl.addEventListener("change", () => {
                if (!startWidget.__jSilentSync) applyStartFromWidget(startWidget.inputEl.value);
            });
        }
    }

    if (endWidget) {
        const origCb = endWidget.callback;
        endWidget.callback = function (val) {
            const ret = origCb ? origCb.call(this, val) : val;
            if (!endWidget.__jSilentSync) applyEndFromWidget(val);
            return ret;
        };
        if (endWidget.inputEl) {
            endWidget.inputEl.addEventListener("change", () => {
                if (!endWidget.__jSilentSync) applyEndFromWidget(endWidget.inputEl.value);
            });
        }
    }

    if (extModeWidget) {
        const origEmCb = extModeWidget.callback;
        extModeWidget.callback = function (val) {
            const ret = origEmCb ? origEmCb.call(this, val) : val;
            stopCompositePlayback();
            const mode = String(val || "none").toLowerCase();
            if ((mode === "before" || mode === "both") && state.beforeExtSec <= 0) {
                const wVal = Number(beforeSecWidget?.value);
                state.beforeExtSec = (Number.isFinite(wVal) && wVal > 0) ? wVal : 2.0;
            }
            if ((mode === "after" || mode === "both") && state.afterExtSec <= 0) {
                const wVal = Number(afterSecWidget?.value);
                state.afterExtSec = (Number.isFinite(wVal) && wVal > 0) ? wVal : 2.0;
            }
            updateGuidesAndLabels();
            drawWaveform();
            persistState(node, state);
            return ret;
        };
    }

    for (const [wName, propName] of [["before_sec", "beforeExtSec"], ["after_sec", "afterExtSec"]]) {
        const pw = node.widgets?.find((item) => item.name === wName);
        if (!pw) continue;
        const onChangeExt = (rawVal) => {
            const v = clampNum(parseFloat(rawVal), 0.0, 3600.0, 2.0);
            state[propName] = Math.round(v * 100) / 100;
            updateGuidesAndLabels();
            drawWaveform();
            persistState(node, state);
        };
        const origPCb = pw.callback;
        pw.callback = function (val) {
            const ret = origPCb ? origPCb.call(this, val) : val;
            if (!pw.__jSilentSync) onChangeExt(val);
            return ret;
        };
        if (pw.inputEl) {
            pw.inputEl.addEventListener("change", () => {
                if (!pw.__jSilentSync) onChangeExt(pw.inputEl.value);
            });
        }
    }

    hideAllAudioWidgets();

    const domWidget = node.addDOMWidget("jvx_audio_loader_ui", "JVX_AUDIO_LOADER_UI", root, {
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
        slotPattern: /^(audio|duration)$/i,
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
        updateGuidesAndLabels();
        drawWaveform();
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

    const obs = new ResizeObserver(() => {
        updateGuidesAndLabels();
        drawWaveform();
    });
    obs.observe(waveStage);

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        revokeAudioBlobUrl();
        stopCompositePlayback();
        obs.disconnect();
        if (playCtx && playCtx.state !== "closed") {
            try { playCtx.close(); } catch {}
        }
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
        hideAllAudioWidgets();

        const w = node.widgets?.find((item) => item.name === "audio_state");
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
        refreshInputAudioList(true).then(() => {
            const src = state.audioPath || state.audioName || "";
            if (src) {
                setAudioSource(src);
            } else {
                updateGuidesAndLabels();
                drawWaveform();
            }
        });
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        persistState(node, state);
        app.graph?.setDirtyCanvas(true, true);
        return ret;
    };

    refreshInputAudioList(true).then(() => {
        if (state.audioPath || state.audioName) {
            setAudioSource(state.audioPath || state.audioName);
        } else {
            updateGuidesAndLabels();
            drawWaveform();
        }
    });
    sizing.syncNow(true);
    ioCtrl.applyCollapse(true);
    persistState(node, state);
}

app.registerExtension({
    name: EXT_NAME,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;
        const prevCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const ret = prevCreated ? prevCreated.apply(this, arguments) : undefined;
            if (!this.__jAudioLoaderAttached) {
                this.__jAudioLoaderAttached = true;
                attachAudioLoaderUI(this);
            }
            return ret;
        };
    },
});
