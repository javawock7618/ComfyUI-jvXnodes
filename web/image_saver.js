import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import {
    attachHorizontalDragNumber,
    clampNum,
    installCollapsibleIoSlots,
    installPersistentNodeSizing,
    isSizePair,
} from "./core_ui.js";

const EXT_NAME = "jvXnodes.ImageSaver";
const TARGET_NODE = "jvX_ImageSaver";
const PROP_KEY = "jvXImageSaverState";
const MIN_DOM_H = 260;

const BOUNDS = {
    minW: 340,
    minH: 280,
    maxW: 2400,
    maxH: 2000,
    defaultW: 520,
    defaultH: 540,
};

const RASTER_FORMATS = ["png", "exr", "avif", "webp", "jpg", "gif", "ico"];
const ALL_FORMATS = ["png", "exr", "avif", "webp", "jpg", "gif", "ico", "svg"];

function ensureImageSaverLayoutStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById("jvx-image-saver-layout-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-image-saver-layout-styles";
    style.textContent = `
        /* ComfyUI Frontend 1.61+ (Nodes 2.0): full-flex DOM layout for jvX-Image Saver */
        .lg-node-widgets:has(.jvx-image-saver-root) {
            flex: 1 1 0% !important;
            min-height: 0px !important;
            gap: 0px !important;
            row-gap: 0px !important;
            padding: 0px !important;
            display: flex !important;
            flex-direction: column !important;
        }
        .lg-node-widget:has(.jvx-image-saver-root) {
            flex: 1 1 0% !important;
            height: auto !important;
            min-height: 0px !important;
            align-self: stretch !important;
            justify-content: flex-start !important;
            margin-top: 0px !important;
            padding-top: 0px !important;
            overflow: hidden !important;
        }
        .lg-node-widgets:has(.jvx-image-saver-root) > *:not(:has(.jvx-image-saver-root)) {
            display: none !important;
        }
        .jvx-isav-checker {
            background-color: #10141c !important;
            background-image:
                linear-gradient(45deg, #1b2230 25%, transparent 25%),
                linear-gradient(-45deg, #1b2230 25%, transparent 25%),
                linear-gradient(45deg, transparent 75%, #1b2230 75%),
                linear-gradient(-45deg, transparent 75%, #1b2230 75%) !important;
            background-size: 16px 16px !important;
            background-position: 0 0, 0 8px, 8px -8px, -8px 0px !important;
        }
        .jvx-isav-thumb-strip::-webkit-scrollbar {
            height: 5px;
        }
        .jvx-isav-thumb-strip::-webkit-scrollbar-track {
            background: #0c1017;
        }
        .jvx-isav-thumb-strip::-webkit-scrollbar-thumb {
            background: #2f3d54;
            border-radius: 3px;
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

function isLiveGraphNode(node) {
    return Boolean(node && node.graph && Array.isArray(node.graph._nodes) && node.graph._nodes.includes(node));
}

function formatBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        slotsCollapsed: false,
        filenamePrefix: "ComfyUI",
        format: "png",
        lastRasterFormat: "png",
        pngBitDepth: "8-bit",
        pngChannels: "auto",
        exrBitDepth: "16-bit float",
        exrColorSpace: "sRGB",
        avifBitDepth: "auto",
        avifColorSpace: "sRGB",
        avifCrf: 23,
        avifSaveMode: "still images",
        avifFps: 12.0,
        avifLoopCount: 0,
        webpQuality: 90,
        webpLossless: false,
        jpgQuality: 92,
        gifFps: 12.0,
        gifLoopCount: 0,
        icoSizes: "multi",
        embedWorkflow: true,
        checkerBg: false,
    };
}

function normalizeState(raw) {
    const def = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(src.uiSize)
        ? src.uiSize
        : (isSizePair(src.size) ? src.size : def.size);
    let fmt = String(src.format || def.format).toLowerCase();
    if (fmt === "jpeg") fmt = "jpg";
    if (!ALL_FORMATS.includes(fmt)) fmt = "png";
    let lastRaster = String(src.lastRasterFormat || (fmt !== "svg" ? fmt : "png")).toLowerCase();
    if (lastRaster === "jpeg") lastRaster = "jpg";
    if (!RASTER_FORMATS.includes(lastRaster)) lastRaster = "png";
    const ico = String(src.icoSizes || def.icoSizes).toLowerCase();
    return {
        size: [
            Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
            Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
        ],
        slotsCollapsed: Boolean(src.slotsCollapsed),
        filenamePrefix: typeof src.filenamePrefix === "string" && src.filenamePrefix.trim() ? src.filenamePrefix.trim() : def.filenamePrefix,
        format: fmt,
        lastRasterFormat: lastRaster,
        pngBitDepth: src.pngBitDepth === "16-bit" ? "16-bit" : "8-bit",
        pngChannels: ["auto", "RGB", "RGBA", "grayscale"].includes(src.pngChannels) ? src.pngChannels : "auto",
        exrBitDepth: src.exrBitDepth === "32-bit float" ? "32-bit float" : "16-bit float",
        exrColorSpace: ["sRGB", "HDR", "HDR PQ", "linear sRGB", "linear ACEScg"].includes(src.exrColorSpace) ? src.exrColorSpace : "sRGB",
        avifBitDepth: ["auto", "8-bit", "10-bit", "12-bit"].includes(src.avifBitDepth) ? src.avifBitDepth : "auto",
        avifColorSpace: ["sRGB", "HDR", "HDR PQ"].includes(src.avifColorSpace) ? src.avifColorSpace : "sRGB",
        avifCrf: Math.round(clampNum(src.avifCrf, 0, 63, 23)),
        avifSaveMode: src.avifSaveMode === "animated" ? "animated" : "still images",
        avifFps: Math.round(clampNum(src.avifFps, 0.5, 120, 12.0) * 10) / 10,
        avifLoopCount: Math.round(clampNum(src.avifLoopCount, 0, 1000, 0)),
        webpQuality: Math.round(clampNum(src.webpQuality, 1, 100, 90)),
        webpLossless: Boolean(src.webpLossless),
        jpgQuality: Math.round(clampNum(src.jpgQuality ?? src.jpegQuality, 1, 100, 92)),
        gifFps: Math.round(clampNum(src.gifFps, 0.5, 60, 12.0) * 10) / 10,
        gifLoopCount: Math.round(clampNum(src.gifLoopCount, 0, 1000, 0)),
        icoSizes: ["multi", "256", "128", "64", "48", "32", "16"].includes(ico) ? ico : "multi",
        embedWorkflow: src.embedWorkflow !== undefined ? Boolean(src.embedWorkflow) : true,
        checkerBg: Boolean(src.checkerBg),
    };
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
            if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) {
                return origDraw.apply(this, arguments);
            }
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

function attachImageSaverUI(node) {
    ensureImageSaverLayoutStyles();
    cleanseNullMetaProps(node);
    if (node && node.__jImageSaverUI) {
        try {
            node.__jImageSaverUI.refreshFromNode?.();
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
    let currentItem = null;
    let activeIdx = 0;
    let selectedSet = new Set();
    let zoomScale = 1.0; // 1.0 = Fit, up to 16.0
    let panX = 0;
    let panY = 0;
    let isPanning = false;
    let panPointerId = null;
    let panStartClientX = 0;
    let panStartClientY = 0;
    let panOriginX = 0;
    let panOriginY = 0;
    let lastSaved = null;
    let isHovered = false;

    const root = document.createElement("div");
    root.className = "jvx-image-saver-root";
    root.dataset.jvxDomRoot = "1";
    root.tabIndex = -1;
    root.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        min-height: ${MIN_DOM_H}px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 7px;
        background: #141820;
        border: 1px solid #2b3446;
        border-radius: 6px;
        color: #e6ecf5;
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        font-size: 11px;
        user-select: none;
        overflow: hidden;
        outline: none;
    `;

    root.addEventListener("pointerenter", () => { isHovered = true; });
    root.addEventListener("pointerleave", () => { isHovered = false; });

    const btnBase = `
        height: 22px;
        padding: 0 7px;
        background: #202938;
        color: #dce4f2;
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

    const stopEvt = (el) => {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    };

    const headerRow = document.createElement("div");
    headerRow.style.cssText = "display:flex;align-items:center;gap:5px;flex-shrink:0;min-width:0;";

    const toggleSlotsBtn = document.createElement("button");
    toggleSlotsBtn.type = "button";
    toggleSlotsBtn.title = "Collapse / expand I/O slots";
    toggleSlotsBtn.style.cssText = btnBase + "font-size:9.5px;font-weight:700;color:#93c5fd;";
    stopEvt(toggleSlotsBtn);

    const infoLabel = document.createElement("span");
    infoLabel.textContent = "No image";
    infoLabel.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        font-size: 10px;
        color: #9fb2cc;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    `;

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.textContent = "◀";
    prevBtn.title = "Previous image in batch (←)";
    prevBtn.style.cssText = btnBase + "padding:0 6px;display:none;";
    stopEvt(prevBtn);

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.textContent = "▶";
    nextBtn.title = "Next image in batch (→)";
    nextBtn.style.cssText = btnBase + "padding:0 6px;display:none;";
    stopEvt(nextBtn);

    const checkerBtn = document.createElement("button");
    checkerBtn.type = "button";
    checkerBtn.textContent = "▦";
    checkerBtn.title = "Toggle checkerboard background (for transparent RGBA / SVG)";
    checkerBtn.style.cssText = btnBase + "padding:0 6px;";
    stopEvt(checkerBtn);

    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.textContent = "Fit";
    zoomBtn.title = "Toggle Fit / 1:1 zoom (Wheel: zoom in/out, Drag: pan)";
    zoomBtn.style.cssText = btnBase + "padding:0 6px;font-variant-numeric:tabular-nums;";
    stopEvt(zoomBtn);

    const reloadBtn = document.createElement("button");
    reloadBtn.type = "button";
    reloadBtn.textContent = "↻";
    reloadBtn.title = "Restore latest preview from server cache";
    reloadBtn.style.cssText = btnBase + "padding:0 6px;";
    stopEvt(reloadBtn);

    headerRow.append(toggleSlotsBtn, infoLabel, prevBtn, nextBtn, checkerBtn, zoomBtn, reloadBtn);

    const stageWrap = document.createElement("div");
    stageWrap.style.cssText = `
        position: relative;
        flex: 1 1 0%;
        min-height: 110px;
        width: 100%;
        background: #0a0d12;
        border: 1px solid #263042;
        border-radius: 5px;
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
    `;

    const imgScrollBox = document.createElement("div");
    imgScrollBox.style.cssText = `
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        touch-action: none;
    `;
    stopEvt(imgScrollBox);

    const previewImg = document.createElement("img");
    previewImg.alt = "Preview";
    previewImg.draggable = false;
    previewImg.style.cssText = `
        max-width: 100%;
        max-height: 100%;
        width: auto;
        height: auto;
        object-fit: contain;
        display: none;
        image-rendering: auto;
        transform-origin: center center;
        will-change: transform;
    `;
    imgScrollBox.appendChild(previewImg);

    const placeholderEl = document.createElement("div");
    placeholderEl.textContent = "Connect IMAGE or SVG and run workflow to preview (not saved until you click Save)";
    placeholderEl.style.cssText = `
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 12px;
        text-align: center;
        color: #64748b;
        font-size: 10.5px;
        pointer-events: none;
    `;

    const navOverlayCss = `
        position: absolute;
        top: 50%;
        transform: translateY(-50%);
        width: 26px;
        height: 44px;
        background: rgba(10, 14, 22, 0.72);
        color: #e6ecf5;
        border: 1px solid rgba(56, 189, 248, 0.4);
        border-radius: 4px;
        font-size: 15px;
        font-weight: 700;
        cursor: pointer;
        display: none;
        align-items: center;
        justify-content: center;
        z-index: 4;
    `;
    const overlayPrev = document.createElement("button");
    overlayPrev.type = "button";
    overlayPrev.textContent = "‹";
    overlayPrev.style.cssText = navOverlayCss + "left:6px;";
    stopEvt(overlayPrev);

    const overlayNext = document.createElement("button");
    overlayNext.type = "button";
    overlayNext.textContent = "›";
    overlayNext.style.cssText = navOverlayCss + "right:6px;";
    stopEvt(overlayNext);

    const unsavedBadge = document.createElement("div");
    unsavedBadge.textContent = "PREVIEW ONLY";
    unsavedBadge.style.cssText = `
        position: absolute;
        top: 6px;
        left: 6px;
        padding: 1px 6px;
        background: rgba(14, 22, 34, 0.84);
        border: 1px solid rgba(56, 189, 248, 0.45);
        border-radius: 3px;
        color: #7dd3fc;
        font-size: 9px;
        font-weight: 700;
        letter-spacing: 0.04em;
        pointer-events: none;
        display: none;
        z-index: 3;
    `;

    stageWrap.append(imgScrollBox, placeholderEl, overlayPrev, overlayNext, unsavedBadge);

    const batchBar = document.createElement("div");
    batchBar.style.cssText = `
        display: none;
        align-items: center;
        gap: 6px;
        padding: 4px 5px;
        background: #171d29;
        border: 1px solid #263144;
        border-radius: 5px;
        flex-shrink: 0;
        min-width: 0;
    `;

    const batchSelCol = document.createElement("div");
    batchSelCol.style.cssText = "display:flex;flex-direction:column;gap:3px;flex-shrink:0;";

    const batchSelInfo = document.createElement("span");
    batchSelInfo.style.cssText = "font-size:9px;color:#9fb2cc;font-variant-numeric:tabular-nums;text-align:center;";

    const batchAllBtn = document.createElement("button");
    batchAllBtn.type = "button";
    batchAllBtn.textContent = "All";
    batchAllBtn.title = "Toggle select all / none for batch save";
    batchAllBtn.style.cssText = btnBase + "height:18px;padding:0 6px;font-size:9px;";
    stopEvt(batchAllBtn);

    batchSelCol.append(batchSelInfo, batchAllBtn);

    const thumbStrip = document.createElement("div");
    thumbStrip.className = "jvx-isav-thumb-strip";
    thumbStrip.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 5px;
        overflow-x: auto;
        overflow-y: hidden;
        padding-bottom: 2px;
    `;
    stopEvt(thumbStrip);
    const handleThumbWheel = (e) => {
        if (!root.isConnected || thumbStrip.scrollWidth <= thumbStrip.clientWidth + 1) return;
        const path = typeof e.composedPath === "function" ? e.composedPath() : null;
        const insideStrip = path
            ? path.includes(thumbStrip)
            : (e.target instanceof Node && thumbStrip.contains(e.target));
        if (!insideStrip) return;
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") {
            e.stopImmediatePropagation();
        }
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            thumbStrip.scrollLeft += e.deltaY;
            e.preventDefault();
        }
    };
    window.addEventListener("wheel", handleThumbWheel, { capture: true, passive: false });

    batchBar.append(batchSelCol, thumbStrip);

    const savePanel = document.createElement("div");
    savePanel.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 5px;
        padding: 6px;
        background: #171d29;
        border: 1px solid #263144;
        border-radius: 5px;
        flex-shrink: 0;
        box-sizing: border-box;
    `;

    const fieldStyle = `
        display: flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
        height: 22px;
        padding: 0 5px;
        background: #0d1118;
        border: 1px solid #2a364a;
        border-radius: 4px;
        box-sizing: border-box;
    `;
    const labelStyle = "font-size:9.5px;color:#94a3b8;font-weight:700;white-space:nowrap;flex-shrink:0;";
    const ctrlStyle = `
        flex: 1 1 0%;
        min-width: 0;
        width: 100%;
        height: 18px;
        background: transparent;
        color: #f1f5f9;
        border: none;
        outline: none;
        font-size: 10px;
        font-variant-numeric: tabular-nums;
        padding: 0;
    `;

    const makeField = (lblText, inputEl, flexVal = "0 1 auto", title = "") => {
        const w = document.createElement("div");
        w.style.cssText = fieldStyle;
        w.style.flex = flexVal;
        if (title) w.title = title;
        const l = document.createElement("span");
        l.textContent = lblText;
        l.style.cssText = labelStyle;
        inputEl.style.cssText = ctrlStyle;
        stopEvt(inputEl);
        w.append(l, inputEl);
        return w;
    };

    const makeSelect = (options, val) => {
        const s = document.createElement("select");
        s.style.cursor = "pointer";
        for (const opt of options) {
            const o = document.createElement("option");
            const v = typeof opt === "object" ? opt.value : opt;
            const lb = typeof opt === "object" ? opt.label : opt;
            o.value = String(v);
            o.textContent = String(lb);
            o.style.background = "#141820";
            o.style.color = "#e6ecf5";
            s.appendChild(o);
        }
        if (val !== undefined) s.value = String(val);
        return s;
    };

    const makeNum = (min, max, step, val) => {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = String(min);
        inp.max = String(max);
        inp.step = String(step);
        inp.value = String(val);
        inp.style.textAlign = "right";
        inp.style.userSelect = "text";
        inp.addEventListener("keydown", (e) => e.stopPropagation());
        return inp;
    };

    const fmtRow = document.createElement("div");
    fmtRow.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-width:0;";

    const selFmt = makeSelect([
        { value: "png", label: "PNG" },
        { value: "jpg", label: "JPG" },
        { value: "webp", label: "WebP" },
        { value: "avif", label: "AVIF" },
        { value: "exr", label: "EXR" },
        { value: "ico", label: "ICO" },
        { value: "gif", label: "GIF (Batch)" },
        { value: "svg", label: "SVG (Vector)" },
    ], state.format);
    const fFmt = makeField("Fmt", selFmt, "0 0 98px", "Output file format");

    const selPngBit = makeSelect(["8-bit", "16-bit"], state.pngBitDepth);
    const fPngBit = makeField("Bit", selPngBit, "0 1 82px", "PNG bit depth");
    const selPngCh = makeSelect(["auto", "RGB", "RGBA", "grayscale"], state.pngChannels);
    const fPngCh = makeField("Ch", selPngCh, "0 1 92px", "PNG channel layout");

    const selExrBit = makeSelect(["16-bit float", "32-bit float"], state.exrBitDepth);
    const fExrBit = makeField("Bit", selExrBit, "0 1 106px", "EXR float precision");
    const selExrCs = makeSelect(["sRGB", "HDR", "HDR PQ", "linear sRGB", "linear ACEScg"], state.exrColorSpace);
    const fExrCs = makeField("CS", selExrCs, "1 1 116px", "Input tensor color space");

    const selAvifBit = makeSelect(["auto", "8-bit", "10-bit", "12-bit"], state.avifBitDepth);
    const fAvifBit = makeField("Bit", selAvifBit, "0 1 78px", "AVIF bit depth");
    const selAvifCs = makeSelect(["sRGB", "HDR", "HDR PQ"], state.avifColorSpace);
    const fAvifCs = makeField("CS", selAvifCs, "0 1 84px", "Input tensor color space");
    const inpAvifCrf = makeNum(0, 63, 1, state.avifCrf);
    const fAvifCrf = makeField("CRF", inpAvifCrf, "0 0 64px", "AVIF quality CRF (0=best, 63=smallest)");
    const selAvifMode = makeSelect(["still images", "animated"], state.avifSaveMode);
    const fAvifMode = makeField("Mode", selAvifMode, "0 1 104px", "Save each image or animated AVIF");
    const inpAvifFps = makeNum(0.5, 120, 0.5, state.avifFps);
    const fAvifFps = makeField("FPS", inpAvifFps, "0 0 64px", "Animated AVIF FPS");
    const inpAvifLoop = makeNum(0, 1000, 1, state.avifLoopCount);
    const fAvifLoop = makeField("Loop", inpAvifLoop, "0 0 68px", "Animated AVIF loop count (0=infinite)");

    const btnWebpLossless = document.createElement("button");
    btnWebpLossless.type = "button";
    btnWebpLossless.title = "Toggle WebP lossless compression";
    btnWebpLossless.style.cssText = btnBase + "font-size:9.5px;";
    stopEvt(btnWebpLossless);
    const inpWebpQ = makeNum(1, 100, 1, state.webpQuality);
    const fWebpQ = makeField("Q", inpWebpQ, "0 0 64px", "WebP quality (1-100)");

    const inpJpgQ = makeNum(1, 100, 1, state.jpgQuality);
    const fJpgQ = makeField("Q", inpJpgQ, "0 0 64px", "JPG quality (1-100)");

    const inpGifFps = makeNum(0.5, 60, 0.5, state.gifFps);
    const fGifFps = makeField("FPS", inpGifFps, "0 0 66px", "Animated GIF playback FPS");
    const inpGifLoop = makeNum(0, 1000, 1, state.gifLoopCount);
    const fGifLoop = makeField("Loop", inpGifLoop, "0 0 68px", "GIF loop count (0 = infinite)");

    const selIcoSize = makeSelect([
        { value: "multi", label: "Multi (16–256)" },
        { value: "256", label: "256×256" },
        { value: "128", label: "128×128" },
        { value: "64", label: "64×64" },
        { value: "48", label: "48×48" },
        { value: "32", label: "32×32" },
        { value: "16", label: "16×16" },
    ], state.icoSizes);
    const fIcoSize = makeField("Size", selIcoSize, "0 1 130px", "ICO icon resolution(s)");

    const svgHint = document.createElement("span");
    svgHint.textContent = "Vector SVG passthrough";
    svgHint.style.cssText = "font-size:9.5px;color:#7dd3fc;padding:0 4px;display:none;";

    fmtRow.append(
        fFmt,
        fPngBit, fPngCh,
        fExrBit, fExrCs,
        fAvifBit, fAvifCs, fAvifCrf, fAvifMode, fAvifFps, fAvifLoop,
        btnWebpLossless, fWebpQ,
        fJpgQ,
        fGifFps, fGifLoop,
        fIcoSize,
        svgHint
    );

    const actionRow = document.createElement("div");
    actionRow.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-width:0;";

    const inpPrefix = document.createElement("input");
    inpPrefix.type = "text";
    inpPrefix.value = state.filenamePrefix;
    inpPrefix.placeholder = "ComfyUI or %date:yyyy-MM-dd%/img";
    inpPrefix.style.userSelect = "text";
    inpPrefix.addEventListener("keydown", (e) => e.stopPropagation());
    const fPrefix = makeField("Prefix", inpPrefix, "1 1 120px", "Output filename prefix (supports %date:yyyy-MM-dd%)");

    const wfBtn = document.createElement("button");
    wfBtn.type = "button";
    wfBtn.title = "Embed ComfyUI workflow & prompt metadata into saved file";
    wfBtn.style.cssText = btnBase + "font-size:9.5px;padding:0 6px;";
    stopEvt(wfBtn);

    const saveCurrentBtn = document.createElement("button");
    saveCurrentBtn.type = "button";
    saveCurrentBtn.textContent = "💾 Save";
    saveCurrentBtn.title = "Save currently previewed image to ComfyUI/output/";
    saveCurrentBtn.style.cssText = btnBase + "background:#102c26;border-color:#10b981;color:#6ee7b7;padding:0 9px;";
    stopEvt(saveCurrentBtn);

    const saveBatchBtn = document.createElement("button");
    saveBatchBtn.type = "button";
    saveBatchBtn.textContent = "💾 Save All";
    saveBatchBtn.title = "Save all checked images in the batch to ComfyUI/output/";
    saveBatchBtn.style.cssText = btnBase + "background:#162844;border-color:#38bdf8;color:#7dd3fc;padding:0 8px;display:none;";
    stopEvt(saveBatchBtn);

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.textContent = "⬇";
    downloadBtn.title = "Download via browser";
    downloadBtn.style.cssText = btnBase + "background:#1e3a5f;border-color:#38bdf8;color:#bae6fd;padding:0 7px;";
    stopEvt(downloadBtn);

    actionRow.append(fPrefix, wfBtn, saveCurrentBtn, saveBatchBtn, downloadBtn);
    savePanel.append(fmtRow, actionRow);

    const statusBar = document.createElement("div");
    statusBar.style.cssText = `
        display: none;
        align-items: center;
        gap: 4px;
        padding: 3px 6px;
        background: #101925;
        border: 1px solid #253449;
        border-radius: 4px;
        flex-shrink: 0;
        min-width: 0;
    `;
    const statusText = document.createElement("span");
    statusText.style.cssText = "flex:1 1 0%;min-width:0;font-size:9.5px;color:#6ee7b7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;";

    const openFileBtn = document.createElement("button");
    openFileBtn.type = "button";
    openFileBtn.textContent = "▶ Open";
    openFileBtn.title = "Open saved file in OS default viewer";
    openFileBtn.style.cssText = btnBase + "height:19px;font-size:9.5px;padding:0 6px;";
    stopEvt(openFileBtn);

    const openFolderBtn = document.createElement("button");
    openFolderBtn.type = "button";
    openFolderBtn.textContent = "📁 Folder";
    openFolderBtn.title = "Reveal saved file in folder";
    openFolderBtn.style.cssText = btnBase + "height:19px;font-size:9.5px;padding:0 6px;";
    stopEvt(openFolderBtn);

    const dismissStatusBtn = document.createElement("button");
    dismissStatusBtn.type = "button";
    dismissStatusBtn.textContent = "×";
    dismissStatusBtn.title = "Dismiss status";
    dismissStatusBtn.style.cssText = btnBase + "height:19px;font-size:10px;padding:0 5px;color:#94a3b8;";
    stopEvt(dismissStatusBtn);

    statusBar.append(statusText, openFileBtn, openFolderBtn, dismissStatusBtn);
    root.append(headerRow, stageWrap, batchBar, savePanel, statusBar);

    function showStatus(text, ok = true, savedInfo = null) {
        statusBar.style.display = "flex";
        statusText.textContent = text;
        statusText.style.color = ok ? "#6ee7b7" : "#fca5a5";
        lastSaved = savedInfo;
        const hasSaved = Boolean(ok && savedInfo?.filename);
        openFileBtn.style.display = hasSaved ? "inline-flex" : "none";
        openFolderBtn.style.display = hasSaved ? "inline-flex" : "none";
    }

    function syncFormatAvailability() {
        const isVec = Boolean(currentItem?.is_vector);
        const isBatchRaster = Boolean(currentItem && !isVec && currentItem.count > 1);
        for (const opt of selFmt.options) {
            const v = opt.value;
            if (isVec) {
                opt.disabled = v !== "svg";
            } else if (v === "svg") {
                opt.disabled = true;
            } else if (v === "gif") {
                opt.disabled = !isBatchRaster;
            } else {
                opt.disabled = false;
            }
        }
        if (isVec && state.format !== "svg") {
            state.format = "svg";
        } else if (!isVec && state.format === "svg") {
            state.format = state.lastRasterFormat || "png";
        } else if (!isBatchRaster && state.format === "gif" && currentItem) {
            state.format = state.lastRasterFormat && state.lastRasterFormat !== "gif" ? state.lastRasterFormat : "png";
        }
    }

    function syncFormatControls() {
        syncFormatAvailability();
        const f = state.format;
        selFmt.value = f;

        fPngBit.style.display = f === "png" ? "flex" : "none";
        fPngCh.style.display = f === "png" ? "flex" : "none";

        fExrBit.style.display = f === "exr" ? "flex" : "none";
        fExrCs.style.display = f === "exr" ? "flex" : "none";

        const isAvif = f === "avif";
        const isAvifAnim = isAvif && state.avifSaveMode === "animated";
        fAvifBit.style.display = isAvif ? "flex" : "none";
        fAvifCs.style.display = isAvif ? "flex" : "none";
        fAvifCrf.style.display = isAvif ? "flex" : "none";
        fAvifMode.style.display = isAvif ? "flex" : "none";
        fAvifFps.style.display = isAvifAnim ? "flex" : "none";
        fAvifLoop.style.display = isAvifAnim ? "flex" : "none";

        btnWebpLossless.style.display = f === "webp" ? "inline-flex" : "none";
        fWebpQ.style.display = f === "webp" ? "flex" : "none";
        btnWebpLossless.textContent = state.webpLossless ? "Lossless: ON" : "Lossless: OFF";
        btnWebpLossless.style.borderColor = state.webpLossless ? "#38bdf8" : "#38465e";
        btnWebpLossless.style.color = state.webpLossless ? "#7dd3fc" : "#94a3b8";
        fWebpQ.style.opacity = state.webpLossless ? "0.5" : "1";

        fJpgQ.style.display = f === "jpg" ? "flex" : "none";

        fGifFps.style.display = f === "gif" ? "flex" : "none";
        fGifLoop.style.display = f === "gif" ? "flex" : "none";

        fIcoSize.style.display = f === "ico" ? "flex" : "none";
        svgHint.style.display = f === "svg" ? "inline" : "none";

        selPngBit.value = state.pngBitDepth;
        selPngCh.value = state.pngChannels;
        selExrBit.value = state.exrBitDepth;
        selExrCs.value = state.exrColorSpace;
        selAvifBit.value = state.avifBitDepth;
        selAvifCs.value = state.avifColorSpace;
        if (document.activeElement !== inpAvifCrf) inpAvifCrf.value = String(state.avifCrf);
        selAvifMode.value = state.avifSaveMode;
        if (document.activeElement !== inpAvifFps) inpAvifFps.value = String(state.avifFps);
        if (document.activeElement !== inpAvifLoop) inpAvifLoop.value = String(state.avifLoopCount);
        if (document.activeElement !== inpWebpQ) inpWebpQ.value = String(state.webpQuality);
        if (document.activeElement !== inpJpgQ) inpJpgQ.value = String(state.jpgQuality);
        if (document.activeElement !== inpGifFps) inpGifFps.value = String(state.gifFps);
        if (document.activeElement !== inpGifLoop) inpGifLoop.value = String(state.gifLoopCount);
        selIcoSize.value = state.icoSizes;
        if (document.activeElement !== inpPrefix) inpPrefix.value = state.filenamePrefix;

        const wfSupported = ["png", "webp", "jpg", "avif", "svg"].includes(f);
        const wfOn = Boolean(state.embedWorkflow);
        wfBtn.textContent = wfOn ? "WF: ON" : "WF: OFF";
        wfBtn.style.opacity = wfSupported ? "1" : "0.45";
        wfBtn.style.borderColor = wfOn && wfSupported ? "#34d399" : "#38465e";
        wfBtn.style.background = wfOn && wfSupported ? "rgba(16, 185, 129, 0.16)" : "#202938";
        wfBtn.style.color = wfOn && wfSupported ? "#6ee7b7" : "#94a3b8";

        stageWrap.classList.toggle("jvx-isav-checker", Boolean(state.checkerBg));
        checkerBtn.style.borderColor = state.checkerBg ? "#38bdf8" : "#38465e";
        checkerBtn.style.color = state.checkerBg ? "#7dd3fc" : "#dce4f2";
    }

    function getStageCssMetrics() {
        const rect = imgScrollBox.getBoundingClientRect();
        const domW = Math.max(1, imgScrollBox.clientWidth || rect.width || 1);
        const domH = Math.max(1, imgScrollBox.clientHeight || rect.height || 1);
        const cssScaleX = (rect.width > 0 ? rect.width / domW : 1) || 1;
        const cssScaleY = (rect.height > 0 ? rect.height / domH : 1) || 1;
        return { rect, domW, domH, cssScaleX, cssScaleY };
    }

    function getOneToOneRelScale() {
        const baseW = previewImg.offsetWidth || 0;
        const natW = previewImg.naturalWidth || currentItem?.width || 0;
        if (baseW > 0 && natW > 0) {
            const ratio = natW / baseW;
            if (ratio > 1.05) return clampNum(ratio, 1.0, 16.0, 2.0);
        }
        return 2.0;
    }

    function clampPan() {
        if (zoomScale <= 1.001) {
            panX = 0;
            panY = 0;
            return;
        }
        const domW = Math.max(1, imgScrollBox.clientWidth || 1);
        const domH = Math.max(1, imgScrollBox.clientHeight || 1);
        const baseW = previewImg.offsetWidth || domW;
        const baseH = previewImg.offsetHeight || domH;
        const maxPanX = Math.max(0, (baseW * zoomScale - domW) * 0.5);
        const maxPanY = Math.max(0, (baseH * zoomScale - domH) * 0.5);
        panX = clampNum(panX, -maxPanX, maxPanX, 0);
        panY = clampNum(panY, -maxPanY, maxPanY, 0);
    }

    function applyZoomStyle() {
        const isZoomed = zoomScale > 1.001;
        clampPan();
        if (!isZoomed) {
            zoomScale = 1.0;
            panX = 0;
            panY = 0;
            zoomBtn.textContent = "Fit";
            zoomBtn.style.borderColor = "#38465e";
            zoomBtn.style.color = "#dce4f2";
            previewImg.style.transform = "";
            previewImg.style.imageRendering = "auto";
            imgScrollBox.style.cursor = currentItem ? "zoom-in" : "default";
        } else {
            const pct = Math.round(zoomScale * 100);
            zoomBtn.textContent = `${pct}%`;
            zoomBtn.style.borderColor = "#38bdf8";
            zoomBtn.style.color = "#7dd3fc";
            previewImg.style.transform = `translate(${panX.toFixed(1)}px, ${panY.toFixed(1)}px) scale(${zoomScale.toFixed(4)})`;
            previewImg.style.imageRendering = (!currentItem?.is_vector && zoomScale >= 3.0) ? "pixelated" : "auto";
            imgScrollBox.style.cursor = isPanning ? "grabbing" : "grab";
        }
    }

    function resetZoom() {
        zoomScale = 1.0;
        panX = 0;
        panY = 0;
        isPanning = false;
        applyZoomStyle();
    }

    function zoomAtPoint(newScale, clientX, clientY) {
        const clamped = clampNum(newScale, 1.0, 16.0, 1.0);
        if (clamped <= 1.001) {
            resetZoom();
            return;
        }
        const { rect, domW, domH, cssScaleX, cssScaleY } = getStageCssMetrics();
        const mx = (clientX - rect.left) / cssScaleX - domW * 0.5;
        const my = (clientY - rect.top) / cssScaleY - domH * 0.5;
        const ratio = clamped / Math.max(1e-4, zoomScale);
        panX = mx - (mx - panX) * ratio;
        panY = my - (my - panY) * ratio;
        zoomScale = clamped;
        applyZoomStyle();
    }

    function toggleFitOrZoom(clientX = null, clientY = null) {
        if (!currentItem) return;
        if (zoomScale > 1.001) {
            resetZoom();
        } else {
            const targetScale = getOneToOneRelScale();
            if (clientX !== null && clientY !== null) {
                zoomAtPoint(targetScale, clientX, clientY);
            } else {
                zoomScale = targetScale;
                panX = 0;
                panY = 0;
                applyZoomStyle();
            }
        }
    }

    function syncBatchButtonsAndHeader() {
        const hasItem = Boolean(currentItem && currentItem.count > 0);
        const count = hasItem ? currentItem.count : 0;
        const canSave = Boolean(hasItem && currentItem.can_save !== false);
        const isVec = Boolean(currentItem?.is_vector);
        const isGifMode = state.format === "gif";

        if (!hasItem) {
            infoLabel.textContent = "No image";
            prevBtn.style.display = "none";
            nextBtn.style.display = "none";
            overlayPrev.style.display = "none";
            overlayNext.style.display = "none";
            unsavedBadge.style.display = "none";
            batchBar.style.display = "none";
            saveCurrentBtn.style.display = "inline-flex";
            saveCurrentBtn.textContent = "💾 Save";
            saveBatchBtn.style.display = "none";
        } else {
            const dimTxt = (currentItem.width > 0 && currentItem.height > 0)
                ? `${currentItem.width}×${currentItem.height}`
                : "Vector";
            const typeLbl = isVec ? "SVG" : (currentItem.channels === 4 ? "RGBA" : (currentItem.channels === 1 ? "L" : "RGB"));
            infoLabel.textContent = count > 1
                ? `${activeIdx + 1} / ${count} • ${dimTxt} • ${typeLbl}`
                : `${dimTxt} • ${typeLbl}`;
            const multi = count > 1;
            prevBtn.style.display = multi ? "inline-flex" : "none";
            nextBtn.style.display = multi ? "inline-flex" : "none";
            overlayPrev.style.display = multi ? "flex" : "none";
            overlayNext.style.display = multi ? "flex" : "none";
            unsavedBadge.style.display = "block";
            batchBar.style.display = multi ? "flex" : "none";

            if (multi) {
                const selCount = selectedSet.size;
                batchSelInfo.textContent = `${selCount}/${count}`;
                batchAllBtn.textContent = selCount === count ? "None" : "All";
                if (isGifMode) {
                    saveCurrentBtn.style.display = "none";
                    saveBatchBtn.style.display = "inline-flex";
                    saveBatchBtn.textContent = `💾 Save GIF (${selCount}f)`;
                    saveBatchBtn.disabled = !canSave || selCount === 0;
                    saveBatchBtn.style.opacity = (!canSave || selCount === 0) ? "0.45" : "1";
                } else {
                    saveCurrentBtn.style.display = "inline-flex";
                    saveCurrentBtn.textContent = `💾 #${activeIdx + 1}`;
                    saveBatchBtn.style.display = "inline-flex";
                    saveBatchBtn.textContent = selCount === count
                        ? `💾 Save All (${count})`
                        : `💾 Save Sel (${selCount})`;
                    saveBatchBtn.disabled = !canSave || selCount === 0;
                    saveBatchBtn.style.opacity = (!canSave || selCount === 0) ? "0.45" : "1";
                }
            } else {
                saveCurrentBtn.style.display = "inline-flex";
                saveCurrentBtn.textContent = "💾 Save";
                saveBatchBtn.style.display = "none";
            }
        }

        saveCurrentBtn.disabled = !canSave;
        saveCurrentBtn.style.opacity = canSave ? "1" : "0.45";
        downloadBtn.disabled = !canSave || (isGifMode && selectedSet.size === 0);
        downloadBtn.style.opacity = downloadBtn.disabled ? "0.45" : "1";
    }

    function renderThumbnails() {
        thumbStrip.innerHTML = "";
        if (!currentItem || currentItem.count <= 1) return;
        const cid = currentItem.cache_id;
        for (let i = 0; i < currentItem.count; i++) {
            const card = document.createElement("div");
            const isAct = i === activeIdx;
            const isSel = selectedSet.has(i);
            card.style.cssText = `
                position: relative;
                width: 48px;
                height: 48px;
                flex: 0 0 48px;
                background: #0b0f17;
                border: 2px solid ${isAct ? "#38bdf8" : (isSel ? "#34d399" : "#263144")};
                border-radius: 4px;
                overflow: hidden;
                cursor: pointer;
                box-sizing: border-box;
            `;
            const img = document.createElement("img");
            img.src = api.apiURL(`/jvx_image_saver/img?id=${encodeURIComponent(cid)}&idx=${i}&thumb=1`);
            img.draggable = false;
            img.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;";

            const idxTag = document.createElement("span");
            idxTag.textContent = String(i + 1);
            idxTag.style.cssText = `
                position: absolute;
                left: 2px;
                bottom: 2px;
                padding: 0 3px;
                background: rgba(9, 12, 18, 0.82);
                color: ${isAct ? "#7dd3fc" : "#cbd5e1"};
                border-radius: 2px;
                font-size: 8.5px;
                font-weight: 700;
                font-variant-numeric: tabular-nums;
                pointer-events: none;
            `;

            const chk = document.createElement("button");
            chk.type = "button";
            chk.textContent = isSel ? "✓" : "";
            chk.title = isSel ? "Exclude from batch save" : "Include in batch save";
            chk.style.cssText = `
                position: absolute;
                top: 2px;
                right: 2px;
                width: 14px;
                height: 14px;
                padding: 0;
                border-radius: 3px;
                border: 1px solid ${isSel ? "#34d399" : "#64748b"};
                background: ${isSel ? "rgba(16, 185, 129, 0.9)" : "rgba(10, 14, 22, 0.72)"};
                color: #052e16;
                font-size: 9px;
                font-weight: 900;
                line-height: 12px;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
            `;
            stopEvt(chk);
            chk.addEventListener("click", (e) => {
                e.stopPropagation();
                if (selectedSet.has(i)) selectedSet.delete(i);
                else selectedSet.add(i);
                renderThumbnails();
                syncBatchButtonsAndHeader();
            });

            stopEvt(card);
            card.addEventListener("click", (e) => {
                e.stopPropagation();
                setActiveIndex(i);
            });

            card.append(img, idxTag, chk);
            thumbStrip.appendChild(card);
        }
    }

    function setActiveIndex(idx) {
        if (!currentItem || currentItem.count <= 0) {
            previewImg.style.display = "none";
            placeholderEl.style.display = "flex";
            syncBatchButtonsAndHeader();
            return;
        }
        activeIdx = ((idx % currentItem.count) + currentItem.count) % currentItem.count;
        const url = api.apiURL(`/jvx_image_saver/img?id=${encodeURIComponent(currentItem.cache_id)}&idx=${activeIdx}&thumb=0`);
        previewImg.src = url;
        previewImg.style.display = "block";
        placeholderEl.style.display = "none";
        applyZoomStyle();
        syncBatchButtonsAndHeader();
        if (currentItem.count > 1) {
            renderThumbnails();
        }
    }

    function applyPreviewItem(item) {
        if (!item || !item.cache_id || !(item.count > 0)) {
            currentItem = null;
            activeIdx = 0;
            selectedSet.clear();
            previewImg.removeAttribute("src");
            previewImg.style.display = "none";
            placeholderEl.style.display = "flex";
            syncFormatControls();
            syncBatchButtonsAndHeader();
            return;
        }
        currentItem = item;
        activeIdx = 0;
        selectedSet = new Set();
        for (let i = 0; i < item.count; i++) selectedSet.add(i);
        unsavedBadge.textContent = item.is_vector ? "VECTOR PREVIEW" : "PREVIEW ONLY";
        unsavedBadge.style.borderColor = "rgba(56, 189, 248, 0.45)";
        unsavedBadge.style.color = "#7dd3fc";
        resetZoom();
        syncFormatControls();
        setActiveIndex(0);
    }

    async function restoreFromCache(forceAny = false) {
        try {
            const q = `node_id=${encodeURIComponent(String(node.id ?? ""))}` + (forceAny ? "&any=1" : "");
            const resp = await api.fetchApi(`/jvx_image_saver/latest?${q}`);
            if (!resp.ok) return;
            const data = await resp.json();
            if (data?.ok && data?.item) {
                applyPreviewItem(data.item);
            }
        } catch {}
    }

    function buildSavePayload(indices) {
        const f = state.format;
        let bitDepth = state.pngBitDepth;
        let colorSpace = "sRGB";
        if (f === "exr") {
            bitDepth = state.exrBitDepth;
            colorSpace = state.exrColorSpace;
        } else if (f === "avif") {
            bitDepth = state.avifBitDepth;
            colorSpace = state.avifColorSpace;
        }
        const quality = f === "jpg" ? state.jpgQuality : state.webpQuality;
        const fpsVal = f === "gif" ? state.gifFps : state.avifFps;
        const loopVal = f === "gif" ? state.gifLoopCount : state.avifLoopCount;
        return {
            cache_id: currentItem?.cache_id || "",
            indices,
            filename_prefix: state.filenamePrefix || "ComfyUI",
            format: f,
            bit_depth: bitDepth,
            input_color_space: colorSpace,
            channels: state.pngChannels,
            crf: state.avifCrf,
            save_mode: state.avifSaveMode,
            fps: fpsVal,
            loop_count: loopVal,
            quality,
            lossless: state.webpLossless,
            ico_sizes: state.icoSizes,
            embed_workflow: state.embedWorkflow,
        };
    }

    async function triggerSave(indices, triggerBtn) {
        if (!currentItem || !currentItem.cache_id) return;
        const prevTxt = triggerBtn.textContent;
        saveCurrentBtn.disabled = true;
        saveBatchBtn.disabled = true;
        triggerBtn.textContent = "⏳ Saving...";
        try {
            const resp = await api.fetchApi("/jvx_image_saver/save", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(buildSavePayload(indices)),
            });
            const data = await resp.json();
            if (!resp.ok || !data?.ok) {
                showStatus(`⚠ Save failed: ${data?.error || `HTTP ${resp.status}`}`, false, null);
            } else {
                const cnt = Number(data.count || 1);
                const msg = cnt > 1
                    ? `✓ Saved ${cnt} files: ${data.filename}… (${formatBytes(data.size_bytes)} • ${data.detail})`
                    : `✓ Saved: ${data.filename} (${formatBytes(data.size_bytes)} • ${data.detail})`;
                showStatus(msg, true, { filename: data.filename, subfolder: data.subfolder || "" });
                unsavedBadge.textContent = "SAVED";
                unsavedBadge.style.borderColor = "rgba(52, 211, 153, 0.55)";
                unsavedBadge.style.color = "#6ee7b7";
            }
        } catch (err) {
            showStatus(`⚠ Save error: ${String(err?.message || err)}`, false, null);
        } finally {
            triggerBtn.textContent = prevTxt;
            syncBatchButtonsAndHeader();
        }
    }

    const commitState = () => {
        syncFormatControls();
        syncBatchButtonsAndHeader();
        persistState(node, state);
        node.setDirtyCanvas?.(true, true);
    };

    selFmt.addEventListener("change", () => {
        state.format = selFmt.value;
        if (RASTER_FORMATS.includes(state.format) && state.format !== "gif") {
            state.lastRasterFormat = state.format;
        }
        commitState();
    });
    selPngBit.addEventListener("change", () => { state.pngBitDepth = selPngBit.value; commitState(); });
    selPngCh.addEventListener("change", () => { state.pngChannels = selPngCh.value; commitState(); });
    selExrBit.addEventListener("change", () => { state.exrBitDepth = selExrBit.value; commitState(); });
    selExrCs.addEventListener("change", () => { state.exrColorSpace = selExrCs.value; commitState(); });
    selAvifBit.addEventListener("change", () => { state.avifBitDepth = selAvifBit.value; commitState(); });
    selAvifCs.addEventListener("change", () => { state.avifColorSpace = selAvifCs.value; commitState(); });
    selAvifMode.addEventListener("change", () => { state.avifSaveMode = selAvifMode.value; commitState(); });
    selIcoSize.addEventListener("change", () => { state.icoSizes = selIcoSize.value; commitState(); });

    inpAvifCrf.addEventListener("change", () => { state.avifCrf = Math.round(clampNum(parseFloat(inpAvifCrf.value), 0, 63, 23)); commitState(); });
    inpAvifFps.addEventListener("change", () => { state.avifFps = Math.round(clampNum(parseFloat(inpAvifFps.value), 0.5, 120, 12.0) * 10) / 10; commitState(); });
    inpAvifLoop.addEventListener("change", () => { state.avifLoopCount = Math.round(clampNum(parseFloat(inpAvifLoop.value), 0, 1000, 0)); commitState(); });
    inpWebpQ.addEventListener("change", () => { state.webpQuality = Math.round(clampNum(parseFloat(inpWebpQ.value), 1, 100, 90)); commitState(); });
    inpJpgQ.addEventListener("change", () => { state.jpgQuality = Math.round(clampNum(parseFloat(inpJpgQ.value), 1, 100, 92)); commitState(); });
    inpGifFps.addEventListener("change", () => { state.gifFps = Math.round(clampNum(parseFloat(inpGifFps.value), 0.5, 60, 12.0) * 10) / 10; commitState(); });
    inpGifLoop.addEventListener("change", () => { state.gifLoopCount = Math.round(clampNum(parseFloat(inpGifLoop.value), 0, 1000, 0)); commitState(); });
    inpPrefix.addEventListener("change", () => { state.filenamePrefix = inpPrefix.value.trim() || "ComfyUI"; commitState(); });

    attachHorizontalDragNumber(inpAvifCrf, { min: 0, max: 63, step: 1, pxPerStep: 5, onDragChange: (v) => { state.avifCrf = Math.round(v); inpAvifCrf.value = String(state.avifCrf); }, onDragEnd: commitState });
    attachHorizontalDragNumber(inpAvifFps, { min: 0.5, max: 120, step: 0.5, pxPerStep: 6, onDragChange: (v) => { state.avifFps = Math.round(v * 10) / 10; inpAvifFps.value = String(state.avifFps); }, onDragEnd: commitState });
    attachHorizontalDragNumber(inpAvifLoop, { min: 0, max: 1000, step: 1, pxPerStep: 5, onDragChange: (v) => { state.avifLoopCount = Math.round(v); inpAvifLoop.value = String(state.avifLoopCount); }, onDragEnd: commitState });
    attachHorizontalDragNumber(inpWebpQ, { min: 1, max: 100, step: 1, pxPerStep: 4, onDragChange: (v) => { state.webpQuality = Math.round(v); inpWebpQ.value = String(state.webpQuality); }, onDragEnd: commitState });
    attachHorizontalDragNumber(inpJpgQ, { min: 1, max: 100, step: 1, pxPerStep: 4, onDragChange: (v) => { state.jpgQuality = Math.round(v); inpJpgQ.value = String(state.jpgQuality); }, onDragEnd: commitState });
    attachHorizontalDragNumber(inpGifFps, { min: 0.5, max: 60, step: 0.5, pxPerStep: 6, onDragChange: (v) => { state.gifFps = Math.round(v * 10) / 10; inpGifFps.value = String(state.gifFps); }, onDragEnd: commitState });
    attachHorizontalDragNumber(inpGifLoop, { min: 0, max: 1000, step: 1, pxPerStep: 5, onDragChange: (v) => { state.gifLoopCount = Math.round(v); inpGifLoop.value = String(state.gifLoopCount); }, onDragEnd: commitState });

    btnWebpLossless.addEventListener("click", (e) => { e.stopPropagation(); state.webpLossless = !state.webpLossless; commitState(); });
    wfBtn.addEventListener("click", (e) => { e.stopPropagation(); state.embedWorkflow = !state.embedWorkflow; commitState(); });
    checkerBtn.addEventListener("click", (e) => { e.stopPropagation(); state.checkerBg = !state.checkerBg; commitState(); });
    zoomBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleFitOrZoom(); });
    imgScrollBox.addEventListener("dblclick", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleFitOrZoom(e.clientX, e.clientY);
    });
    previewImg.addEventListener("load", () => {
        applyZoomStyle();
    });

    const handleStageWheel = (e) => {
        if (!root.isConnected || !currentItem || currentItem.count <= 0) return;
        const path = typeof e.composedPath === "function" ? e.composedPath() : null;
        const insideStage = path
            ? path.includes(imgScrollBox)
            : (e.target instanceof Node && imgScrollBox.contains(e.target));
        if (!insideStage) return;
        // Ignore wheel on overlay nav buttons if needed; otherwise capture before Nodes 2.0 canvas zoom
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") {
            e.stopImmediatePropagation();
        }
        const stepFactor = e.shiftKey ? 1.35 : 1.18;
        const dir = e.deltaY < 0 ? 1 : -1;
        const nextScale = dir > 0 ? zoomScale * stepFactor : zoomScale / stepFactor;
        zoomAtPoint(nextScale <= 1.03 && dir < 0 ? 1.0 : nextScale, e.clientX, e.clientY);
    };
    window.addEventListener("wheel", handleStageWheel, { capture: true, passive: false });

    imgScrollBox.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        if (e.button !== 0 || !currentItem || zoomScale <= 1.001) return;
        isPanning = true;
        panPointerId = e.pointerId;
        panStartClientX = e.clientX;
        panStartClientY = e.clientY;
        panOriginX = panX;
        panOriginY = panY;
        try { imgScrollBox.setPointerCapture(e.pointerId); } catch {}
        applyZoomStyle();
    });

    imgScrollBox.addEventListener("pointermove", (e) => {
        if (!isPanning || e.pointerId !== panPointerId) return;
        e.preventDefault();
        e.stopPropagation();
        const { cssScaleX, cssScaleY } = getStageCssMetrics();
        panX = panOriginX + (e.clientX - panStartClientX) / cssScaleX;
        panY = panOriginY + (e.clientY - panStartClientY) / cssScaleY;
        applyZoomStyle();
    });

    const endPan = (e) => {
        if (!isPanning || (panPointerId !== null && e.pointerId !== panPointerId)) return;
        isPanning = false;
        try { imgScrollBox.releasePointerCapture(panPointerId); } catch {}
        panPointerId = null;
        applyZoomStyle();
    };
    imgScrollBox.addEventListener("pointerup", endPan);
    imgScrollBox.addEventListener("pointercancel", endPan);

    prevBtn.addEventListener("click", (e) => { e.stopPropagation(); setActiveIndex(activeIdx - 1); });
    nextBtn.addEventListener("click", (e) => { e.stopPropagation(); setActiveIndex(activeIdx + 1); });
    overlayPrev.addEventListener("click", (e) => { e.stopPropagation(); setActiveIndex(activeIdx - 1); });
    overlayNext.addEventListener("click", (e) => { e.stopPropagation(); setActiveIndex(activeIdx + 1); });

    batchAllBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!currentItem) return;
        if (selectedSet.size === currentItem.count) {
            selectedSet.clear();
        } else {
            selectedSet = new Set();
            for (let i = 0; i < currentItem.count; i++) selectedSet.add(i);
        }
        renderThumbnails();
        syncBatchButtonsAndHeader();
    });

    reloadBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        restoreFromCache(true);
    });

    saveCurrentBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        triggerSave([activeIdx], saveCurrentBtn);
    });

    saveBatchBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const sorted = Array.from(selectedSet).sort((a, b) => a - b);
        if (sorted.length > 0) {
            triggerSave(sorted, saveBatchBtn);
        }
    });

    downloadBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!currentItem || !currentItem.cache_id) return;
        const sorted = Array.from(selectedSet).sort((a, b) => a - b);
        const p = buildSavePayload(state.format === "gif" ? sorted : [activeIdx]);
        const qs = new URLSearchParams({
            id: p.cache_id,
            idx: String(activeIdx),
            prefix: p.filename_prefix,
            format: p.format,
            bit_depth: p.bit_depth,
            input_color_space: p.input_color_space,
            channels: p.channels,
            crf: String(p.crf),
            fps: String(p.fps),
            loop_count: String(p.loop_count),
            quality: String(p.quality),
            lossless: p.lossless ? "1" : "0",
            ico_sizes: p.ico_sizes,
            embed_workflow: p.embed_workflow ? "1" : "0",
        });
        if (p.format === "gif" && sorted.length > 0) {
            qs.set("indices", sorted.join(","));
        }
        const a = document.createElement("a");
        a.href = api.apiURL(`/jvx_image_saver/download?${qs.toString()}`);
        a.download = "";
        document.body.appendChild(a);
        a.click();
        a.remove();
    });

    const openSavedTarget = async (action) => {
        if (!lastSaved?.filename) return;
        try {
            const resp = await api.fetchApi("/jvx_image_saver/open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action, filename: lastSaved.filename, subfolder: lastSaved.subfolder || "" }),
            });
            if (!resp.ok) {
                const d = await resp.json().catch(() => ({}));
                showStatus(`⚠ Open failed: ${d?.error || `HTTP ${resp.status}`}`, false, lastSaved);
            }
        } catch {}
    };

    openFileBtn.addEventListener("click", (e) => { e.stopPropagation(); openSavedTarget("player"); });
    openFolderBtn.addEventListener("click", (e) => { e.stopPropagation(); openSavedTarget("folder"); });
    dismissStatusBtn.addEventListener("click", (e) => { e.stopPropagation(); statusBar.style.display = "none"; });

    const onKeyDown = (e) => {
        if (!isHovered || !root.isConnected || !currentItem || currentItem.count <= 1) return;
        const tag = String(document.activeElement?.tagName || "").toUpperCase();
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (e.key === "ArrowLeft") {
            e.preventDefault();
            e.stopPropagation();
            setActiveIndex(activeIdx - 1);
        } else if (e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            setActiveIndex(activeIdx + 1);
        }
    };
    window.addEventListener("keydown", onKeyDown);

    const domWidget = node.addDOMWidget("jvx_image_saver_ui", "JVX_IMAGE_SAVER_UI", root, {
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
        setCollapsed: (v) => { state.slotsCollapsed = Boolean(v); },
        defaultW: BOUNDS.defaultW,
        slotPattern: /^(images|svg)$/i,
        onAfterChange: () => { persistState(node, state); },
    });

    const prevOnExecuted = node.onExecuted;
    node.onExecuted = function (message) {
        const res = prevOnExecuted ? prevOnExecuted.apply(this, arguments) : undefined;
        const list = message?.jvx_image_saver;
        if (Array.isArray(list) && list.length > 0) {
            applyPreviewItem(list[0]);
        }
        return res;
    };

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
        applyZoomStyle();
        const res = prevOnResize ? prevOnResize.call(this, this.size) : undefined;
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

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("wheel", handleStageWheel, { capture: true });
        window.removeEventListener("wheel", handleThumbWheel, { capture: true });
        if (prevOnRemoved) prevOnRemoved.apply(this, arguments);
    };

    const prevOnSerialize = node.onSerialize;
    node.onSerialize = function (o) {
        cleanseNullMetaProps(this);
        persistState(this, state);
        if (prevOnSerialize) return prevOnSerialize.apply(this, arguments);
    };

    const refreshFromNode = (data) => {
        cleanseNullMetaProps(node);
        const fallbackNodeSize = isSizePair(data?.size) ? [data.size[0], data.size[1]] : undefined;
        state = normalizeState({
            ...(fallbackNodeSize ? { size: fallbackNodeSize } : {}),
            ...(node.properties?.[PROP_KEY] || {}),
        });
        if (root && !root.isConnected && domWidget) {
            domWidget.element = root;
        }
        if (domWidget && Array.isArray(node.widgets) && !node.widgets.includes(domWidget)) {
            node.widgets.push(domWidget);
        }
        syncFormatControls();
        applyZoomStyle();
        syncBatchButtonsAndHeader();
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        persistState(node, state);
        if (isLiveGraphNode(node) && !currentItem) {
            restoreFromCache(false);
        }
        app.graph?.setDirtyCanvas(true, true);
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const ret = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        refreshFromNode(data);
        return ret;
    };

    node.__jImageSaverUI = { refreshFromNode, applyPreviewItem };

    syncFormatControls();
    applyZoomStyle();
    syncBatchButtonsAndHeader();
    sizing.syncNow(true);
    ioCtrl.applyCollapse(true);
    persistState(node, state);
    requestAnimationFrame(() => {
        if (root && !root.isConnected && domWidget) {
            domWidget.element = root;
        }
        sizing.syncNow(true);
        ioCtrl.applyCollapse(false);
        if (isLiveGraphNode(node) && !currentItem) {
            restoreFromCache(false);
        }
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
            if (!this.__jImageSaverAttached) {
                this.__jImageSaverAttached = true;
                attachImageSaverUI(this);
            } else {
                this.__jImageSaverUI?.refreshFromNode?.();
            }
            return ret;
        };
    },
});
