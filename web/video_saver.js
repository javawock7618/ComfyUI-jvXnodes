import { app } from "../../../scripts/app.js";
import { attachHorizontalDragNumber, clampNum, hideWidget, isSizePair } from "./core_ui.js";

const EXT_NAME = "jvXnodes.VideoSaver";
const TARGET_NODE = "jvX_VideoSaver";

const COMPACT_SAVER_WIDGETS = [
    "filename_prefix",
    "fps_value",
    "format",
    "codec",
    "bit_depth",
    "color_space",
    "chroma_subsampling",
];

function hideCompactSaverWidget(node, name) {
    const w = hideWidget(node, name);
    if (!w) return null;
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    return w;
}

function attachVideoSaverUI(node) {
    if (node && node.__jVideoSaverUI) {
        try {
            node.__jVideoSaverUI.refreshFromNode?.();
        } catch {}
        return;
    }

    const getW = (name) => node.widgets?.find((item) => item && item.name === name) || null;
    const hideAllNativeWidgets = () => {
        for (const wName of COMPACT_SAVER_WIDGETS) {
            hideCompactSaverWidget(node, wName);
        }
    };

    const root = document.createElement("div");
    root.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px;
        background: #141820;
        border: 1px solid #2b3446;
        border-radius: 6px;
        color: #e6ecf5;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        user-select: none;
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

    const makeField = (labelText, inputEl, flexSpec = "1 1 88px", title = "") => {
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

    const fieldPrefix = makeField("Prefix", inpPrefix, "2.4 1 140px", "Output filename prefix (subfolder/name)");
    inpPrefix.style.userSelect = "text";
    const fieldFps = makeField("FPS", inpFps, "0.9 1 76px", "Output frame rate (drag horizontally or click to edit)");

    const fieldFormat = makeField("Format", selFormat, "1 1 84px", "Video container format");
    const fieldCodec = makeField("Codec", selCodec, "1 1 88px", "Video codec");
    const fieldBitDepth = makeField("Bit", selBitDepth, "0.85 1 70px", "Bit depth (auto / 8 / 10)");

    const fieldColorSpace = makeField("Color", selColorSpace, "1.1 1 92px", "Color space (sRGB / HDR / HDR PQ)");
    const fieldChroma = makeField("Chroma", selChroma, "1 1 86px", "Chroma subsampling (auto / 444 / 422 / 420)");

    const row1 = document.createElement("div");
    row1.style.cssText = rowStyle;
    row1.append(fieldPrefix, fieldFps);

    const row2 = document.createElement("div");
    row2.style.cssText = rowStyle;
    row2.append(fieldFormat, fieldCodec, fieldBitDepth);

    const row3 = document.createElement("div");
    row3.style.cssText = rowStyle;
    row3.append(fieldColorSpace, fieldChroma);

    root.append(row1, row2, row3);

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

    hideAllNativeWidgets();

    let measuredHeight = 96;
    const domWidget = node.addDOMWidget("jvx_video_saver_ui", "JVX_VIDEO_SAVER_UI", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => measuredHeight,
    });

    if (domWidget) {
        domWidget.computeSize = (w) => [Math.max(300, Number(w) || 360), measuredHeight];
        domWidget.computeLayoutSize = () => ({
            minHeight: measuredHeight,
            maxHeight: measuredHeight,
            minWidth: 280,
            maxWidth: undefined,
        });
    }

    const panelObserver = new ResizeObserver(() => {
        const h = Math.ceil(root.scrollHeight || 0);
        if (h >= 72 && Math.abs(h - measuredHeight) >= 2) {
            measuredHeight = h;
            node.setDirtyCanvas?.(true, true);
        }
    });
    panelObserver.observe(root);

    if (!isSizePair(node.size) || node.size[0] < 360) {
        const targetW = Math.max(380, isSizePair(node.size) ? Number(node.size[0]) || 380 : 380);
        const targetH = Math.max(185, isSizePair(node.size) ? Number(node.size[1]) || 185 : 185);
        if (typeof node.setSize === "function") {
            node.setSize([targetW, targetH]);
        } else {
            node.size = [targetW, targetH];
        }
    }

    const refreshFromNode = () => {
        hideAllNativeWidgets();
        syncControlsFromWidgets();
        if (domWidget) {
            domWidget.hidden = false;
            if (!domWidget.element && root) {
                domWidget.element = root;
            }
            if (Array.isArray(node.widgets) && !node.widgets.includes(domWidget)) {
                node.widgets.push(domWidget);
            }
        }
        node.setDirtyCanvas?.(true, true);
    };

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function () {
        const res = prevOnConnectionsChange ? prevOnConnectionsChange.apply(this, arguments) : undefined;
        syncControlsFromWidgets();
        return res;
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function () {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        refreshFromNode();
        return res;
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        panelObserver.disconnect();
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    node.__jVideoSaverUI = { refreshFromNode };
    refreshFromNode();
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
