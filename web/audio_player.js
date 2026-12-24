import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { clampNum, installPersistentNodeSizing, isLiveGraphNode, isSizePair } from "./core_ui.js";

const EXT_NAME = "jvXnodes.AudioPlayer";
const TARGET_NODE = "jvX_AudioPlayer";
const PROP_KEY = "jvXAudioPlayerState";
const MIN_DOM_H = 215;
const BOUNDS = { minW: 340, minH: 250, maxW: 1800, maxH: 1200, defaultW: 460, defaultH: 310 };

function isVueNodesMode() {
    if (typeof window !== "undefined" && window.LiteGraph && window.LiteGraph.vueNodesMode) return true;
    if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) return true;
    return false;
}

function cleanseNullMetaProps(node) {
    if (!node || !node.properties || typeof node.properties !== "object") return;
    for (const k of ["aux_id", "cnr_id", "ver"]) {
        if (node.properties[k] === null) delete node.properties[k];
    }
}

function getLocalX(el, clientX) {
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const ow = el.offsetWidth;
    const s = (rect.width > 0 && ow > 0) ? (rect.width / ow) : (Number(app?.canvas?.ds?.scale) || 1);
    return (clientX - rect.left) / Math.max(0.05, Number.isFinite(s) && s > 0.05 ? s : 1);
}

function formatTime(sec) {
    const val = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(val / 60);
    return `${mins}:${(val - mins * 60).toFixed(2).padStart(5, "0")}`;
}

function formatBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function ensureAudioPlayerStyles() {
    if (typeof document === "undefined" || document.getElementById("jvx-audio-player-layout-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-audio-player-layout-styles";
    style.textContent = `
        .lg-node-widgets:has(.jvx-audio-player-root) {
            flex: 1 1 0% !important; min-height: 0px !important; gap: 0px !important; row-gap: 0px !important;
            padding: 0px !important; display: flex !important; flex-direction: column !important;
        }
        .lg-node-widget:has(.jvx-audio-player-root) {
            flex: 1 1 0% !important; height: auto !important; min-height: 0px !important; align-self: stretch !important;
            justify-content: flex-start !important; margin-top: 0px !important; padding-top: 0px !important; overflow: hidden !important;
        }
        .lg-node-widgets:has(.jvx-audio-player-root) > *:not(:has(.jvx-audio-player-root)) { display: none !important; }
    `;
    document.head.appendChild(style);
}

function installFlexibleDomWidgetSizing(domWidget, minHeight, minWidth = 320) {
    if (!domWidget) return;
    domWidget.computeSize = () => [minWidth, minHeight];
    domWidget.computeLayoutSize = function () {
        if (this.options?.hideOnZoom && app.canvas?.ds?.scale < 0.5) return { minHeight: 0, maxHeight: 0, minWidth: 0 };
        return { minHeight, maxHeight: undefined, minWidth, maxWidth: undefined };
    };
    const origDraw = domWidget.draw;
    if (typeof origDraw === "function") {
        domWidget.draw = function (ctx, targetNode, widgetWidth, y, widgetHeight) {
            if (isVueNodesMode()) return origDraw.apply(this, arguments);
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

const _playerInstances = new Set();
let _playerKbInstalled = false;
let _suppressedPlayerSpace = false;

function isEditableEl(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.isContentEditable) return true;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
        const t = String(el.type || "text").toLowerCase();
        if (t !== "button" && t !== "submit" && t !== "reset" && t !== "checkbox" && t !== "radio") return true;
    }
    return false;
}

function ensurePlayerKeyboardShortcuts() {
    if (_playerKbInstalled || typeof window === "undefined") return;
    _playerKbInstalled = true;
    window.addEventListener("keydown", (e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
        if (e.code !== "Space" && e.key !== " ") return;
        if (isEditableEl(document.activeElement)) return;
        const live = [];
        for (const inst of _playerInstances) {
            if (!isLiveGraphNode(inst.node) || !inst.root?.isConnected) { _playerInstances.delete(inst); continue; }
            if (inst.hasAudio()) live.push(inst);
        }
        if (!live.length) return;
        const ae = document.activeElement;
        const target = live.find((inst) => ae && inst.root.contains(ae)) || live.find((inst) => inst.isHovered());
        if (!target) return;
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        _suppressedPlayerSpace = true;
        if (!e.repeat) target.togglePlay();
    }, true);
    window.addEventListener("keyup", (e) => {
        if (_suppressedPlayerSpace && (e.code === "Space" || e.key === " ")) {
            _suppressedPlayerSpace = false;
            e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        }
    }, true);
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        format: "wav", wavCodec: "pcm_s16le", flacBitDepth: 16, flacCompression: 5,
        mp3Mode: "cbr", mp3Bitrate: "192k", mp3VbrQuality: 2,
        filenamePrefix: "audio/jvx_audio", volume: 1.0, muted: false, loop: false,
    };
}

function normalizeState(raw) {
    const def = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(src.size) ? src.size : def.size;
    return {
        size: [Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)), Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH))],
        format: ["wav", "flac", "mp3"].includes(src.format) ? src.format : def.format,
        wavCodec: ["pcm_s16le", "pcm_s24le", "pcm_f32le"].includes(src.wavCodec) ? src.wavCodec : def.wavCodec,
        flacBitDepth: Number(src.flacBitDepth) >= 24 ? 24 : 16,
        flacCompression: Math.round(clampNum(src.flacCompression, 0, 8, def.flacCompression)),
        mp3Mode: src.mp3Mode === "vbr" ? "vbr" : "cbr",
        mp3Bitrate: ["128k", "160k", "192k", "256k", "320k"].includes(src.mp3Bitrate) ? src.mp3Bitrate : def.mp3Bitrate,
        mp3VbrQuality: [0, 2, 4, 6].includes(Number(src.mp3VbrQuality)) ? Number(src.mp3VbrQuality) : def.mp3VbrQuality,
        filenamePrefix: typeof src.filenamePrefix === "string" && src.filenamePrefix.trim() ? src.filenamePrefix.trim() : def.filenamePrefix,
        volume: clampNum(src.volume, 0.0, 1.0, 1.0),
        muted: Boolean(src.muted),
        loop: Boolean(src.loop),
    };
}

function persistState(node, state) {
    node.properties = node.properties || {};
    cleanseNullMetaProps(node);
    node.properties[PROP_KEY] = { ...state, size: [...state.size] };
}

function attachAudioPlayerUI(node) {
    ensureAudioPlayerStyles();
    cleanseNullMetaProps(node);
    if (node && node.__jvxAudioPlayerUI) {
        try { node.__jvxAudioPlayerUI.refreshFromNode?.(); } catch {}
        return;
    }

    let state = normalizeState(node.properties?.[PROP_KEY]);
    let currentItem = null;
    let lastSaved = null;
    let hoverFrac = null;
    let rafId = null;
    let wfResizeObserver = null;
    let isPointerInside = false;

    const audioEl = new Audio();
    audioEl.preload = "auto";

    const root = document.createElement("div");
    root.className = "jvx-audio-player-root";
    root.dataset.jvxDomRoot = "1";
    root.tabIndex = 0;
    root.addEventListener("pointerenter", () => { isPointerInside = true; });
    root.addEventListener("pointerleave", () => { isPointerInside = false; });
    root.addEventListener("pointerdown", (e) => {
        const tag = (e.target?.tagName || "").toUpperCase();
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && tag !== "OPTION") {
            try { root.focus({ preventScroll: true }); } catch {}
        }
    }, true);
    root.style.cssText = `outline:none;box-sizing:border-box;width:100%;height:100%;min-height:${MIN_DOM_H}px;display:flex;flex-direction:column;gap:6px;padding:7px;background:#141820;border:1px solid #2b3446;border-radius:6px;color:#e6ecf5;font-family:system-ui,-apple-system,sans-serif;font-size:11px;user-select:none;overflow:hidden;`;

    const btnCss = "height:22px;min-width:24px;padding:0 6px;background:#1b2330;color:#e2e8f0;border:1px solid #334155;border-radius:4px;font-size:10px;font-weight:600;cursor:pointer;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;gap:3px;white-space:nowrap;";
    const fieldCss = "display:flex;align-items:center;gap:4px;min-width:0;background:#0f141d;border:1px solid #2c374c;border-radius:4px;padding:1px 5px;box-sizing:border-box;";
    const lblCss = "font-size:9px;color:#8fa1bc;font-weight:600;white-space:nowrap;flex-shrink:0;";
    const ctrlCss = "flex:1 1 0%;min-width:0;width:100%;height:20px;background:transparent;color:#e6ecf5;border:none;outline:none;font-size:10px;padding:0;";

    const makeField = (labelText, inputEl, flexSpec = "", title = "") => {
        const wrap = document.createElement("div");
        wrap.style.cssText = fieldCss;
        if (flexSpec) wrap.style.flex = flexSpec;
        if (title) wrap.title = title;
        const lbl = document.createElement("span");
        lbl.textContent = labelText; lbl.style.cssText = lblCss;
        inputEl.style.cssText = ctrlCss;
        inputEl.addEventListener("pointerdown", (e) => e.stopPropagation());
        inputEl.addEventListener("mousedown", (e) => e.stopPropagation());
        inputEl.addEventListener("keydown", (e) => e.stopPropagation());
        wrap.append(lbl, inputEl);
        return wrap;
    };

    const makeSelect = (options, val) => {
        const sel = document.createElement("select");
        sel.style.cursor = "pointer";
        for (const opt of options) {
            const o = document.createElement("option");
            o.value = String(opt.value); o.textContent = String(opt.label);
            o.style.background = "#141820"; o.style.color = "#e6ecf5";
            sel.appendChild(o);
        }
        if (val !== undefined) sel.value = String(val);
        return sel;
    };

    // 1. Header Info Bar
    const headerRow = document.createElement("div");
    headerRow.style.cssText = "display:flex;align-items:center;gap:5px;flex-shrink:0;";
    const metaBadge = document.createElement("span");
    metaBadge.textContent = "Waiting for audio...";
    metaBadge.style.cssText = "flex:1 1 0%;min-width:0;font-size:10px;font-weight:600;color:#94a3b8;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button"; refreshBtn.textContent = "↻"; refreshBtn.title = "Reload latest audio from server cache";
    refreshBtn.style.cssText = btnCss + "height:20px;min-width:22px;padding:0 5px;";
    refreshBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    headerRow.append(metaBadge, refreshBtn);

    // 2. Interactive Waveform Display
    const wfWrap = document.createElement("div");
    wfWrap.style.cssText = "position:relative;flex:1 1 0%;min-height:68px;background:#0a0e16;border:1px solid #263144;border-radius:5px;overflow:hidden;cursor:pointer;";
    const wfCanvas = document.createElement("canvas");
    wfCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
    const wfPlaceholder = document.createElement("div");
    wfPlaceholder.textContent = "Connect AUDIO and run workflow to preview & save";
    wfPlaceholder.style.cssText = "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#64748b;font-size:10.5px;text-align:center;padding:8px;pointer-events:none;";
    const wfHoverTip = document.createElement("div");
    wfHoverTip.style.cssText = "position:absolute;top:4px;padding:1px 5px;background:rgba(9,13,20,0.88);border:1px solid #38bdf8;border-radius:3px;font-size:9px;color:#bae6fd;font-variant-numeric:tabular-nums;pointer-events:none;display:none;transform:translateX(-50%);";
    wfWrap.append(wfCanvas, wfPlaceholder, wfHoverTip);

    // 3. Transport Bar
    const transportRow = document.createElement("div");
    transportRow.style.cssText = "display:flex;align-items:center;gap:4px;flex-shrink:0;";
    const restartBtn = document.createElement("button");
    restartBtn.type = "button"; restartBtn.textContent = "⏮"; restartBtn.title = "Jump to start"; restartBtn.style.cssText = btnCss;
    const playBtn = document.createElement("button");
    playBtn.type = "button"; playBtn.textContent = "▶"; playBtn.title = "Play / Pause (Space)";
    playBtn.style.cssText = btnCss + "min-width:30px;background:#102c26;border-color:#10b981;color:#6ee7b7;";
    const loopBtn = document.createElement("button");
    loopBtn.type = "button"; loopBtn.textContent = "🔁"; loopBtn.title = "Toggle Loop playback"; loopBtn.style.cssText = btnCss;
    const timeReadout = document.createElement("span");
    timeReadout.textContent = "0:00.00 / 0:00.00";
    timeReadout.style.cssText = "flex:1 1 0%;min-width:0;text-align:center;font-size:10px;color:#cbd5e1;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    const muteBtn = document.createElement("button");
    muteBtn.type = "button"; muteBtn.textContent = "🔊"; muteBtn.title = "Mute / Unmute"; muteBtn.style.cssText = btnCss;
    const volSlider = document.createElement("input");
    volSlider.type = "range"; volSlider.min = "0"; volSlider.max = "100"; volSlider.step = "1";
    volSlider.value = String(Math.round(state.volume * 100)); volSlider.title = "Volume";
    volSlider.style.cssText = "width:54px;height:14px;cursor:pointer;accent-color:#38bdf8;flex-shrink:0;";
    for (const el of [restartBtn, playBtn, loopBtn, muteBtn, volSlider]) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    }
    transportRow.append(restartBtn, playBtn, loopBtn, timeReadout, muteBtn, volSlider);

    // 4. Format / Compression / Bitrate & Save Panel
    const savePanel = document.createElement("div");
    savePanel.style.cssText = "display:flex;flex-direction:column;gap:5px;padding:6px;background:#171d28;border:1px solid #2b3446;border-radius:5px;flex-shrink:0;box-sizing:border-box;";
    const fmtRow = document.createElement("div");
    fmtRow.style.cssText = "display:flex;align-items:center;gap:4px;min-width:0;";

    const selFormat = makeSelect([{ value: "wav", label: "WAV" }, { value: "flac", label: "FLAC" }, { value: "mp3", label: "MP3" }], state.format);
    const fFormat = makeField("Fmt", selFormat, "0 0 84px", "Output audio format");
    const selWavCodec = makeSelect([{ value: "pcm_s16le", label: "PCM 16-bit" }, { value: "pcm_s24le", label: "PCM 24-bit" }, { value: "pcm_f32le", label: "Float 32-bit" }], state.wavCodec);
    const fWavCodec = makeField("Enc", selWavCodec, "1 1 0%", "WAV sample format");
    const selFlacBits = makeSelect([{ value: "16", label: "16-bit" }, { value: "24", label: "24-bit" }], String(state.flacBitDepth));
    const fFlacBits = makeField("Bit", selFlacBits, "0 0 82px", "FLAC bit depth");
    const selFlacComp = makeSelect([
        { value: "0", label: "Lv 0 (Fast)" }, { value: "1", label: "Lv 1" }, { value: "2", label: "Lv 2" },
        { value: "3", label: "Lv 3" }, { value: "4", label: "Lv 4" }, { value: "5", label: "Lv 5 (Std)" },
        { value: "6", label: "Lv 6" }, { value: "7", label: "Lv 7" }, { value: "8", label: "Lv 8 (Max)" },
    ], String(state.flacCompression));
    const fFlacComp = makeField("Comp", selFlacComp, "1 1 0%", "FLAC lossless compression level (0–8)");
    const selMp3Mode = makeSelect([{ value: "cbr", label: "CBR" }, { value: "vbr", label: "VBR" }], state.mp3Mode);
    const fMp3Mode = makeField("Mode", selMp3Mode, "0 0 84px", "MP3 bitrate mode (CBR / VBR)");
    const selMp3Bitrate = makeSelect([
        { value: "128k", label: "128 kbps" }, { value: "160k", label: "160 kbps" },
        { value: "192k", label: "192 kbps" }, { value: "256k", label: "256 kbps" }, { value: "320k", label: "320 kbps" },
    ], state.mp3Bitrate);
    const fMp3Bitrate = makeField("Rate", selMp3Bitrate, "1 1 0%", "MP3 constant bitrate");
    const selMp3Vbr = makeSelect([
        { value: "0", label: "V0 (~245k Best)" }, { value: "2", label: "V2 (~190k High)" },
        { value: "4", label: "V4 (~165k Std)" }, { value: "6", label: "V6 (~115k Small)" },
    ], String(state.mp3VbrQuality));
    const fMp3Vbr = makeField("Qual", selMp3Vbr, "1 1 0%", "LAME VBR quality");
    fmtRow.append(fFormat, fWavCodec, fFlacBits, fFlacComp, fMp3Mode, fMp3Bitrate, fMp3Vbr);

    const actionRow = document.createElement("div");
    actionRow.style.cssText = "display:flex;align-items:center;gap:4px;min-width:0;";
    const inpPrefix = document.createElement("input");
    inpPrefix.type = "text"; inpPrefix.value = state.filenamePrefix; inpPrefix.placeholder = "audio/jvx_audio";
    const fPrefix = makeField("Name", inpPrefix, "1 1 0%", "Filename prefix under ComfyUI/output/");
    const saveBtn = document.createElement("button");
    saveBtn.type = "button"; saveBtn.textContent = "💾 Save"; saveBtn.title = "Save audio to ComfyUI/output/ in selected format";
    saveBtn.style.cssText = btnCss + "background:#102c26;border-color:#10b981;color:#6ee7b7;padding:0 8px;";
    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button"; downloadBtn.textContent = "⬇"; downloadBtn.title = "Download encoded audio file via browser";
    downloadBtn.style.cssText = btnCss + "background:#1e3a5f;border-color:#38bdf8;color:#bae6fd;padding:0 8px;";
    for (const b of [saveBtn, downloadBtn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }
    actionRow.append(fPrefix, saveBtn, downloadBtn);
    savePanel.append(fmtRow, actionRow);

    // 5. Post-Save Status Bar
    const statusBar = document.createElement("div");
    statusBar.style.cssText = "display:none;align-items:center;gap:4px;padding:3px 6px;background:#101925;border:1px solid #253449;border-radius:4px;flex-shrink:0;min-width:0;";
    const statusText = document.createElement("span");
    statusText.style.cssText = "flex:1 1 0%;min-width:0;font-size:9.5px;color:#6ee7b7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    const openFileBtn = document.createElement("button");
    openFileBtn.type = "button"; openFileBtn.textContent = "▶ Open"; openFileBtn.title = "Open saved audio in OS default player";
    openFileBtn.style.cssText = btnCss + "height:18px;padding:0 5px;background:#102c26;border-color:#10b981;color:#6ee7b7;font-size:9px;display:none;";
    const openFolderBtn = document.createElement("button");
    openFolderBtn.type = "button"; openFolderBtn.textContent = "📁 Folder"; openFolderBtn.title = "Reveal saved audio in folder";
    openFolderBtn.style.cssText = btnCss + "height:18px;padding:0 5px;background:#192638;border-color:#38bdf8;color:#7dd3fc;font-size:9px;display:none;";
    const dismissStatusBtn = document.createElement("button");
    dismissStatusBtn.type = "button"; dismissStatusBtn.textContent = "×"; dismissStatusBtn.title = "Dismiss status";
    dismissStatusBtn.style.cssText = btnCss + "height:18px;min-width:18px;padding:0 4px;font-size:10px;";
    for (const b of [openFileBtn, openFolderBtn, dismissStatusBtn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }
    statusBar.append(statusText, openFileBtn, openFolderBtn, dismissStatusBtn);
    root.append(headerRow, wfWrap, transportRow, savePanel, statusBar);

    function syncFormatVisibility() {
        const fmt = state.format;
        fWavCodec.style.display = fmt === "wav" ? "flex" : "none";
        fFlacBits.style.display = fmt === "flac" ? "flex" : "none";
        fFlacComp.style.display = fmt === "flac" ? "flex" : "none";
        fMp3Mode.style.display = fmt === "mp3" ? "flex" : "none";
        fMp3Bitrate.style.display = fmt === "mp3" && state.mp3Mode === "cbr" ? "flex" : "none";
        fMp3Vbr.style.display = fmt === "mp3" && state.mp3Mode === "vbr" ? "flex" : "none";
        selFormat.value = state.format;
        selWavCodec.value = state.wavCodec;
        selFlacBits.value = String(state.flacBitDepth);
        selFlacComp.value = String(state.flacCompression);
        selMp3Mode.value = state.mp3Mode;
        selMp3Bitrate.value = state.mp3Bitrate;
        selMp3Vbr.value = String(state.mp3VbrQuality);
        if (document.activeElement !== inpPrefix) inpPrefix.value = state.filenamePrefix;
    }

    function syncAudioControls() {
        audioEl.volume = clampNum(state.volume, 0, 1, 1);
        audioEl.muted = Boolean(state.muted);
        audioEl.loop = Boolean(state.loop);
        muteBtn.textContent = state.muted || state.volume === 0 ? "🔇" : "🔊";
        volSlider.value = String(Math.round(state.volume * 100));
        loopBtn.style.borderColor = state.loop ? "#f59e0b" : "#334155";
        loopBtn.style.color = state.loop ? "#fcd34d" : "#94a3b8";
        loopBtn.style.background = state.loop ? "rgba(245, 158, 11, 0.18)" : "#1b2330";
        const playing = !audioEl.paused && !audioEl.ended;
        playBtn.textContent = playing ? "❚❚" : "▶";
        playBtn.style.borderColor = playing ? "#f59e0b" : "#10b981";
        playBtn.style.color = playing ? "#fcd34d" : "#6ee7b7";
        const hasAud = Boolean(currentItem?.cache_id);
        saveBtn.disabled = !hasAud; downloadBtn.disabled = !hasAud;
        saveBtn.style.opacity = hasAud ? "1" : "0.45";
        downloadBtn.style.opacity = hasAud ? "1" : "0.45";
    }

    function getEffectiveDuration() {
        if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) return audioEl.duration;
        return Number(currentItem?.duration) || 0;
    }

    function drawWaveform() {
        const cw = Math.max(80, Math.floor(wfWrap.clientWidth || 320));
        const ch = Math.max(48, Math.floor(wfWrap.clientHeight || 72));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const tw = Math.floor(cw * dpr), th = Math.floor(ch * dpr);
        if (wfCanvas.width !== tw || wfCanvas.height !== th) { wfCanvas.width = tw; wfCanvas.height = th; }
        const ctx = wfCanvas.getContext("2d");
        if (!ctx) return;
        ctx.save(); ctx.scale(dpr, dpr); ctx.clearRect(0, 0, cw, ch);

        const peaks = currentItem?.peaks;
        const dur = getEffectiveDuration();
        const curT = Math.max(0, Number(audioEl.currentTime) || 0);
        const playFrac = dur > 0 ? clampNum(curT / dur, 0, 1, 0) : 0;
        timeReadout.textContent = `${formatTime(curT)} / ${formatTime(dur)}`;

        const midY = ch * 0.5;
        ctx.fillStyle = "rgba(148, 163, 184, 0.16)";
        ctx.fillRect(0, Math.round(midY), cw, 1);

        if (!peaks || !peaks.length) { wfPlaceholder.style.display = "flex"; ctx.restore(); return; }
        wfPlaceholder.style.display = "none";

        if (dur > 0) {
            const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
            let step = steps[steps.length - 1];
            for (const s of steps) { if ((s / dur) * cw >= 56) { step = s; break; } }
            ctx.strokeStyle = "rgba(51, 65, 85, 0.45)"; ctx.fillStyle = "rgba(148, 163, 184, 0.65)"; ctx.font = "8.5px system-ui, sans-serif";
            for (let t = step; t < dur; t += step) {
                const gx = Math.round((t / dur) * cw) + 0.5;
                ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, ch); ctx.stroke();
                const lbl = t >= 60 ? `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, "0")}` : `${t < 1 ? t.toFixed(1) : Math.round(t)}s`;
                ctx.fillText(lbl, gx + 2, ch - 3);
            }
        }

        const stepPx = 2.5, nBars = Math.max(8, Math.floor(cw / stepPx)), maxBarH = Math.max(12, ch - 14), playX = playFrac * cw;
        for (let i = 0; i < nBars; i++) {
            const x = i * stepPx;
            const pIdx = Math.min(peaks.length - 1, Math.floor((i / Math.max(1, nBars - 1)) * peaks.length));
            const bh = Math.max(2, clampNum(peaks[pIdx], 0, 1, 0) * maxBarH);
            ctx.fillStyle = x <= playX ? "#38bdf8" : "#475569";
            ctx.fillRect(x, midY - bh * 0.5, 1.75, bh);
        }

        if (hoverFrac !== null && dur > 0) {
            const hx = Math.round(hoverFrac * cw) + 0.5;
            ctx.strokeStyle = "rgba(186, 230, 253, 0.45)";
            ctx.beginPath(); ctx.moveTo(hx, 0); ctx.lineTo(hx, ch); ctx.stroke();
        }

        const px = Math.round(playX) + 0.5;
        ctx.strokeStyle = "#facc15"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, ch); ctx.stroke();
        ctx.fillStyle = "#facc15";
        ctx.beginPath(); ctx.moveTo(px - 4.5, 0); ctx.lineTo(px + 4.5, 0); ctx.lineTo(px, 6); ctx.closePath(); ctx.fill();
        ctx.restore();
    }

    function stopAnimLoop() { if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; } }
    function startAnimLoop() {
        stopAnimLoop();
        const tick = () => {
            if (!root.isConnected || audioEl.paused || audioEl.ended) { rafId = null; syncAudioControls(); drawWaveform(); return; }
            drawWaveform(); rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
    }

    function showStatus(text, ok = true, savedInfo = null) {
        statusBar.style.display = "flex";
        statusText.textContent = text;
        statusText.style.color = ok ? "#6ee7b7" : "#fca5a5";
        lastSaved = savedInfo;
        const hasSaved = Boolean(ok && savedInfo?.filename);
        openFileBtn.style.display = hasSaved ? "inline-flex" : "none";
        openFolderBtn.style.display = hasSaved ? "inline-flex" : "none";
    }

    function loadAudioItem(item) {
        if (!item || !item.cache_id) {
            currentItem = null; metaBadge.textContent = "Waiting for audio..."; metaBadge.style.color = "#94a3b8";
            try { audioEl.pause(); audioEl.removeAttribute("src"); } catch {}
            stopAnimLoop(); syncAudioControls(); drawWaveform(); return;
        }
        currentItem = item;
        const chStr = item.channels === 1 ? "Mono" : `${item.channels || 2}ch Stereo`;
        metaBadge.textContent = `♪ ${((Number(item.sample_rate) || 44100) / 1000).toFixed(1)} kHz • ${chStr} • ${formatTime(item.duration)}`;
        metaBadge.style.color = "#7dd3fc";
        try { audioEl.pause(); } catch {}
        audioEl.src = api.apiURL(`/jvx_audio_player/stream?id=${encodeURIComponent(item.cache_id)}`);
        audioEl.load();
        syncAudioControls(); drawWaveform();
    }

    async function fetchLatestAudio(forceAny = false) {
        if (!isLiveGraphNode(node)) return;
        try {
            const q = `node_id=${encodeURIComponent(String(node.id ?? ""))}` + (forceAny ? "&any=1" : "");
            const resp = await api.fetchApi(`/jvx_audio_player/latest?${q}`);
            if (!resp.ok) return;
            const data = await resp.json();
            if (data?.ok && data?.item) loadAudioItem(data.item);
        } catch {}
    }

    function togglePlay() {
        if (!currentItem?.cache_id) return;
        if (!audioEl.paused && !audioEl.ended) {
            audioEl.pause(); stopAnimLoop(); syncAudioControls(); drawWaveform();
        } else {
            if (audioEl.ended) audioEl.currentTime = 0;
            audioEl.play().then(() => { syncAudioControls(); startAnimLoop(); }).catch(() => {});
        }
    }

    audioEl.addEventListener("loadedmetadata", () => drawWaveform());
    audioEl.addEventListener("timeupdate", () => { if (audioEl.paused) drawWaveform(); });
    audioEl.addEventListener("play", () => { syncAudioControls(); startAnimLoop(); });
    audioEl.addEventListener("pause", () => { stopAnimLoop(); syncAudioControls(); drawWaveform(); });
    audioEl.addEventListener("ended", () => { stopAnimLoop(); syncAudioControls(); drawWaveform(); });

    const seekByClientX = (clientX) => {
        const dur = getEffectiveDuration();
        if (!currentItem?.cache_id || dur <= 0) return;
        const w = Math.max(1, wfWrap.clientWidth || 1);
        const x = clampNum(getLocalX(wfWrap, clientX), 0, w, 0);
        try { audioEl.currentTime = clampNum((x / w) * dur, 0, Math.max(0, dur - 0.005), 0); } catch {}
        drawWaveform();
    };

    wfWrap.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        if (!currentItem?.cache_id) return;
        e.preventDefault();
        try { wfWrap.setPointerCapture(e.pointerId); } catch {}
        seekByClientX(e.clientX);
        const onMove = (ev) => seekByClientX(ev.clientX);
        const onUp = (ev) => {
            try { wfWrap.releasePointerCapture(ev.pointerId); } catch {}
            wfWrap.removeEventListener("pointermove", onMove);
            wfWrap.removeEventListener("pointerup", onUp);
            wfWrap.removeEventListener("pointercancel", onUp);
        };
        wfWrap.addEventListener("pointermove", onMove);
        wfWrap.addEventListener("pointerup", onUp);
        wfWrap.addEventListener("pointercancel", onUp);
    });

    wfWrap.addEventListener("pointermove", (e) => {
        const dur = getEffectiveDuration();
        if (!currentItem?.cache_id || dur <= 0) { hoverFrac = null; wfHoverTip.style.display = "none"; return; }
        const w = Math.max(1, wfWrap.clientWidth || 1);
        const x = clampNum(getLocalX(wfWrap, e.clientX), 0, w, 0);
        hoverFrac = x / w;
        wfHoverTip.textContent = formatTime(hoverFrac * dur);
        wfHoverTip.style.left = `${clampNum(x, 26, w - 26, x)}px`;
        wfHoverTip.style.display = "block";
        if (audioEl.paused) drawWaveform();
    });

    wfWrap.addEventListener("pointerleave", () => { hoverFrac = null; wfHoverTip.style.display = "none"; if (audioEl.paused) drawWaveform(); });
    restartBtn.addEventListener("click", (e) => { e.stopPropagation(); if (!currentItem?.cache_id) return; try { audioEl.currentTime = 0; } catch {} drawWaveform(); });
    playBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
    loopBtn.addEventListener("click", (e) => { e.stopPropagation(); state.loop = !state.loop; syncAudioControls(); persistState(node, state); });
    muteBtn.addEventListener("click", (e) => { e.stopPropagation(); state.muted = !state.muted; if (!state.muted && state.volume === 0) state.volume = 0.5; syncAudioControls(); persistState(node, state); });
    volSlider.addEventListener("input", () => { const v = clampNum((parseFloat(volSlider.value) || 0) / 100, 0, 1, 1); state.volume = v; state.muted = v === 0; syncAudioControls(); persistState(node, state); });
    refreshBtn.addEventListener("click", (e) => { e.stopPropagation(); fetchLatestAudio(true); });

    const onSettingChange = () => {
        state.format = selFormat.value; state.wavCodec = selWavCodec.value;
        state.flacBitDepth = Number(selFlacBits.value) >= 24 ? 24 : 16;
        state.flacCompression = Math.round(clampNum(Number(selFlacComp.value), 0, 8, 5));
        state.mp3Mode = selMp3Mode.value === "vbr" ? "vbr" : "cbr";
        state.mp3Bitrate = selMp3Bitrate.value; state.mp3VbrQuality = Number(selMp3Vbr.value);
        state.filenamePrefix = inpPrefix.value.trim() || "audio/jvx_audio";
        syncFormatVisibility(); persistState(node, state);
    };
    for (const sEl of [selFormat, selWavCodec, selFlacBits, selFlacComp, selMp3Mode, selMp3Bitrate, selMp3Vbr]) sEl.addEventListener("change", onSettingChange);
    inpPrefix.addEventListener("change", onSettingChange);

    saveBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!currentItem?.cache_id) return;
        onSettingChange();
        saveBtn.disabled = true;
        const prevTxt = saveBtn.textContent; saveBtn.textContent = "⏳ Saving...";
        try {
            const resp = await api.fetchApi("/jvx_audio_player/save", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    cache_id: currentItem.cache_id, format: state.format, wav_codec: state.wavCodec,
                    flac_bit_depth: state.flacBitDepth, flac_compression: state.flacCompression,
                    mp3_mode: state.mp3Mode, mp3_bitrate: state.mp3Bitrate, mp3_vbr_quality: state.mp3VbrQuality,
                    filename_prefix: state.filenamePrefix,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) showStatus(`⚠ Save failed: ${data?.error || `HTTP ${resp.status}`}`, false, null);
            else showStatus(`✓ Saved: ${data.filename} (${formatBytes(data.size_bytes)} • ${data.detail})`, true, { filename: data.filename, subfolder: data.subfolder || "" });
        } catch (err) {
            showStatus(`⚠ Save error: ${String(err?.message || err)}`, false, null);
        } finally {
            saveBtn.textContent = prevTxt; syncAudioControls();
        }
    });

    downloadBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!currentItem?.cache_id) return;
        onSettingChange();
        const params = new URLSearchParams({
            id: currentItem.cache_id, format: state.format, wav_codec: state.wavCodec,
            flac_bit_depth: String(state.flacBitDepth), flac_compression: String(state.flacCompression),
            mp3_mode: state.mp3Mode, mp3_bitrate: state.mp3Bitrate, mp3_vbr_quality: String(state.mp3VbrQuality),
            prefix: state.filenamePrefix,
        });
        const a = document.createElement("a");
        a.href = api.apiURL(`/jvx_audio_player/download?${params.toString()}`); a.download = "";
        document.body.appendChild(a); a.click(); a.remove();
    });

    const openSavedAudio = async (action) => {
        if (!lastSaved?.filename) return;
        try {
            await api.fetchApi("/jvx_audio_player/open", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action, filename: lastSaved.filename, subfolder: lastSaved.subfolder || "" }),
            });
        } catch (err) { console.warn(`[${EXT_NAME}] Open audio failed:`, err); }
    };
    openFileBtn.addEventListener("click", (e) => { e.stopPropagation(); openSavedAudio("player"); });
    openFolderBtn.addEventListener("click", (e) => { e.stopPropagation(); openSavedAudio("folder"); });
    dismissStatusBtn.addEventListener("click", (e) => { e.stopPropagation(); statusBar.style.display = "none"; });

    if (typeof ResizeObserver !== "undefined") {
        wfResizeObserver = new ResizeObserver(() => { if (isLiveGraphNode(node) && wfWrap.isConnected) drawWaveform(); });
        wfResizeObserver.observe(wfWrap);
    }

    const domWidget = node.addDOMWidget("jvx_audio_player_ui", "JVX_AUDIO_PLAYER_UI", root, {
        serialize: false, hideOnZoom: false, getMinHeight: () => MIN_DOM_H,
    });
    installFlexibleDomWidgetSizing(domWidget, MIN_DOM_H, 320);

    const sizing = installPersistentNodeSizing(node, {
        propKey: PROP_KEY, bounds: BOUNDS, getState: () => state, onPersist: (st) => persistState(node, st),
    });

    const prevOnResize = node.onResize;
    node.onResize = function (size) {
        const target = isSizePair(size) ? size : this.size;
        if (isSizePair(target) && !this.__jvxApplyingSavedSize) {
            const nw = Math.round(clampNum(target[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW));
            const nh = Math.round(clampNum(target[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH));
            if (isSizePair(this.size)) { this.size[0] = nw; this.size[1] = nh; }
            if (isSizePair(size)) { size[0] = nw; size[1] = nh; }
            state.size = [nw, nh]; persistState(node, state); drawWaveform();
        }
        const res = prevOnResize ? prevOnResize.call(this, this.size) : undefined;
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const refreshFromNode = (data = null) => {
        cleanseNullMetaProps(node);
        const fallbackSize = isSizePair(data?.size) ? [data.size[0], data.size[1]] : undefined;
        state = normalizeState({ ...(fallbackSize ? { size: fallbackSize } : {}), ...(node.properties?.[PROP_KEY] || {}) });
        if (domWidget) {
            domWidget.hidden = false;
            if (!domWidget.element && root) domWidget.element = root;
            if (Array.isArray(node.widgets) && !node.widgets.includes(domWidget)) node.widgets.push(domWidget);
        }
        syncFormatVisibility(); syncAudioControls(); sizing.syncNow(true); persistState(node, state); drawWaveform();
        app.graph?.setDirtyCanvas(true, true);
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        refreshFromNode(data); fetchLatestAudio(false); return res;
    };

    const prevOnSerialize = node.onSerialize;
    node.onSerialize = function (o) {
        cleanseNullMetaProps(this); persistState(this, state);
        if (prevOnSerialize) return prevOnSerialize.apply(this, arguments);
    };

    const prevOnExecuted = node.onExecuted;
    node.onExecuted = function (message) {
        const res = prevOnExecuted ? prevOnExecuted.apply(this, arguments) : undefined;
        const list = message?.jvx_audio_player;
        if (Array.isArray(list) && list.length > 0 && list[0]?.cache_id) loadAudioItem(list[0]);
        return res;
    };

    const playerHandle = { node, root, isHovered: () => isPointerInside, hasAudio: () => Boolean(currentItem?.cache_id), togglePlay: () => togglePlay() };
    ensurePlayerKeyboardShortcuts();
    _playerInstances.add(playerHandle);

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        _playerInstances.delete(playerHandle);
        stopAnimLoop();
        try { audioEl.pause(); audioEl.removeAttribute("src"); } catch {}
        try { wfResizeObserver?.disconnect(); } catch {}
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    node.__jvxAudioPlayerUI = { refreshFromNode, loadAudioItem };
    refreshFromNode();
    requestAnimationFrame(() => {
        if (!isLiveGraphNode(node)) return;
        if (root && !root.isConnected && domWidget) domWidget.element = root;
        sizing.syncNow(true); drawWaveform(); fetchLatestAudio(false);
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
            if (!this.__jvxAudioPlayerAttached) {
                this.__jvxAudioPlayerAttached = true;
                attachAudioPlayerUI(this);
            } else {
                this.__jvxAudioPlayerUI?.refreshFromNode?.();
            }
            return ret;
        };
    },
});
