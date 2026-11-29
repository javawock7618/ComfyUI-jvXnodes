import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { attachHorizontalDragNumber, clampNum, hideWidget, installCollapsibleIoSlots, installPersistentNodeSizing, isSizePair } from "./core_ui.js";

const EXT_NAME = "jvXnodes.MultiImageLoader";
const TARGET_NODE = "jvX_MultiImageLoader";
const MAX_IMAGES = 9;
const PROP_KEY = "jvXImageLoaderState";
const MIN_IMG_DOM_H = 180;

const BOUNDS = {
    minW: 360,
    minH: 240,
    maxW: 2600,
    maxH: 2200,
    defaultW: 660,
    defaultH: 540,
};

function getViewUrl(filename) {
    if (!filename || filename === "none") return "";
    const parts = String(filename).split("/");
    const name = encodeURIComponent(parts.pop() || "");
    const subfolder = encodeURIComponent(parts.join("/"));
    return api.apiURL(`/view?filename=${name}&type=input${subfolder ? `&subfolder=${subfolder}` : ""}`);
}

async function uploadImageFile(file) {
    const body = new FormData();
    body.append("image", file, file.name);
    body.append("type", "input");
    body.append("overwrite", "true");
    const res = await api.fetchApi("/upload/image", { method: "POST", body });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    const data = await res.json();
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

function snapToMultiple(val, multiple, minVal = 64, maxVal = 8192) {
    const m = Math.max(1, Math.round(Number(multiple) || 1));
    const num = Number(val);
    const base = clampNum(Number.isFinite(num) ? num : minVal, minVal, maxVal, minVal);
    if (m <= 1) {
        return Math.round(base);
    }
    const snapped = Math.round(base / m) * m;
    const minMult = Math.max(minVal, Math.ceil(minVal / m) * m);
    const maxMult = Math.max(minMult, Math.floor(maxVal / m) * m);
    return Math.round(clampNum(snapped, minMult, maxMult, minMult));
}

function setWidgetValueSilently(widget, val) {
    if (!widget) return;
    widget.__jSilentUpdate = true;
    try {
        widget.value = val;
        if (widget.inputEl) {
            widget.inputEl.value = String(val);
        }
    } finally {
        widget.__jSilentUpdate = false;
    }
}

function installFlexibleDomWidgetSizing(domWidget, minHeight, minWidth = 240) {
    if (!domWidget) return;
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
            const rawH = targetNode?.size?.[1];
            const nodeH = Number.isFinite(Number(rawH)) ? Number(rawH) : 0;
            const yNum = Number.isFinite(Number(y)) ? Number(y) : 0;
            const availH = nodeH > 0
                ? Math.max(minHeight, Math.round(nodeH - Math.max(0, yNum) - 10))
                : Math.max(minHeight, Math.round(Number(widgetHeight) || minHeight));
            this.computedHeight = availH;
            if (this.element && this.element.style) {
                if (this.element.style.display === "none") {
                    this.element.style.display = "flex";
                }
                if (this.element.style.visibility === "hidden") {
                    this.element.style.visibility = "visible";
                }
                if (this.element.style.opacity === "0") {
                    this.element.style.opacity = "1";
                }
            }
            return origDraw.call(this, ctx, targetNode, widgetWidth, yNum, availH);
        };
    }
}

function bindMultipleToDimensions(node) {
    const wWidget = node.widgets?.find((w) => w.name === "width");
    const hWidget = node.widgets?.find((w) => w.name === "height");
    const mWidget = node.widgets?.find((w) => w.name === "multiple");
    if (!wWidget || !hWidget || !mWidget) return;

    const getMult = () => {
        const minM = Number(mWidget.options?.min ?? 1);
        const maxM = Number(mWidget.options?.max ?? 256);
        return Math.round(clampNum(mWidget.value, minM, maxM, 8));
    };

    const normalizeDimValue = (dimWidget, incomingVal, prevVal) => {
        const mult = getMult();
        const minV = Number(dimWidget.options?.min ?? 64);
        const maxV = Number(dimWidget.options?.max ?? 8192);
        const oldNum = Number.isFinite(Number(prevVal))
            ? Number(prevVal)
            : snapToMultiple(dimWidget.value ?? 1024, mult, minV, maxV);
        const newNum = Number(incomingVal);

        let target = newNum;
        if (
            Number.isFinite(newNum) &&
            Number.isFinite(oldNum) &&
            Math.abs(newNum - oldNum) > 0 &&
            Math.abs(newNum - oldNum) < mult
        ) {
            target = newNum > oldNum ? oldNum + mult : oldNum - mult;
        }

        const snapped = snapToMultiple(target, mult, minV, maxV);
        setWidgetValueSilently(dimWidget, snapped);
        dimWidget.__jLastVal = snapped;
        return snapped;
    };

    const syncAllDims = () => {
        const mult = getMult();
        setWidgetValueSilently(mWidget, mult);
        mWidget.__jLastVal = mult;

        for (const dimW of [wWidget, hWidget]) {
            const minV = Number(dimW.options?.min ?? 64);
            const maxV = Number(dimW.options?.max ?? 8192);
            const snapped = snapToMultiple(dimW.value ?? 1024, mult, minV, maxV);
            setWidgetValueSilently(dimW, snapped);
            dimW.__jLastVal = snapped;
        }
        node.setDirtyCanvas?.(true, true);
    };

    for (const dimW of [wWidget, hWidget]) {
        if (dimW.__jMultBound) continue;
        dimW.__jMultBound = true;
        dimW.__jLastVal = Number(dimW.value ?? 1024);

        const origCb = dimW.callback;
        dimW.callback = function (val) {
            if (dimW.__jSilentUpdate) {
                return origCb ? origCb.call(this, val) : val;
            }
            const prev = dimW.__jLastVal;
            const snapped = normalizeDimValue(dimW, val, prev);
            return origCb ? origCb.call(this, snapped) : snapped;
        };

        if (dimW.inputEl) {
            dimW.inputEl.addEventListener("change", () => {
                if (dimW.__jSilentUpdate) return;
                const prev = dimW.__jLastVal;
                const snapped = normalizeDimValue(dimW, dimW.inputEl.value, prev);
                if (typeof origCb === "function") origCb.call(dimW, snapped);
            });
        }
    }

    if (!mWidget.__jMultBound) {
        mWidget.__jMultBound = true;
        mWidget.__jLastVal = Number(mWidget.value ?? 8);

        const origMCb = mWidget.callback;
        mWidget.callback = function (val) {
            if (mWidget.__jSilentUpdate) {
                return origMCb ? origMCb.call(this, val) : val;
            }
            const minM = Number(this.options?.min ?? 1);
            const maxM = Number(this.options?.max ?? 256);
            const snappedM = Math.round(clampNum(val, minM, maxM, 8));
            setWidgetValueSilently(this, snappedM);
            this.__jLastVal = snappedM;
            syncAllDims();
            return origMCb ? origMCb.call(this, snappedM) : snappedM;
        };

        if (mWidget.inputEl) {
            mWidget.inputEl.addEventListener("change", () => {
                if (mWidget.__jSilentUpdate) return;
                const minM = Number(this.options?.min ?? 1);
                const maxM = Number(this.options?.max ?? 256);
                const snappedM = Math.round(clampNum(mWidget.inputEl.value, minM, maxM, 8));
                setWidgetValueSilently(mWidget, snappedM);
                mWidget.__jLastVal = snappedM;
                syncAllDims();
                if (typeof origMCb === "function") origMCb.call(mWidget, snappedM);
            });
        }
    }

    syncAllDims();
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        emptyHeight: 180,
        slotsCollapsed: false,
        items: [],
    };
}

function normalizeItems(raw) {
    const list = Array.isArray(raw?.items)
        ? raw.items
        : (Array.isArray(raw?.slots) ? raw.slots.filter((s) => s && typeof s.path === "string" && s.path.trim() !== "") : []);

    const normalized = [];
    for (const item of list) {
        if (normalized.length >= MAX_IMAGES) break;
        const p = typeof item?.path === "string" ? item.path.trim() : "";
        if (!p) continue;
        normalized.push({
            path: p,
            bypass: Boolean(item?.bypass),
        });
    }
    return normalized;
}

function normalizeState(raw) {
    const def = defaultState();
    const cur = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(cur.uiSize)
        ? cur.uiSize
        : (isSizePair(cur.size) ? cur.size : def.size);
    const size = [
        Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
        Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
    ];
    const emptyHeight = Math.round(clampNum(cur.emptyHeight, 120, 600, def.emptyHeight));
    const slotsCollapsed = Boolean(cur.slotsCollapsed);
    const items = normalizeItems(cur);
    return { size, emptyHeight, slotsCollapsed, items };
}

function ensureState(node) {
    node.properties = node.properties || {};
    const normalized = normalizeState(node.properties[PROP_KEY]);
    node.properties[PROP_KEY] = {
        size: [...normalized.size],
        emptyHeight: normalized.emptyHeight,
        slotsCollapsed: Boolean(normalized.slotsCollapsed),
        items: normalized.items.map((it) => ({ ...it })),
    };
    return node.properties[PROP_KEY];
}

function syncHiddenStateWidget(node, state) {
    const slots = Array.from({ length: MAX_IMAGES }, (_, idx) => {
        const it = state.items[idx];
        return it ? { path: it.path, bypass: Boolean(it.bypass) } : { path: "", bypass: false };
    });

    node.properties = node.properties || {};
    node.properties[PROP_KEY] = {
        size: [...state.size],
        emptyHeight: state.emptyHeight,
        slotsCollapsed: Boolean(state.slotsCollapsed),
        items: state.items.map((it) => ({ ...it })),
    };

    const w = node.widgets?.find((item) => item.name === "loader_state");
    if (w) {
        w.value = JSON.stringify({
            uiSize: state.size,
            emptyHeight: state.emptyHeight,
            slotsCollapsed: Boolean(state.slotsCollapsed),
            items: state.items,
            slots,
        });
    }
}

const COMPACT_WIDGET_NAMES = [
    "width",
    "height",
    "size_mode",
    "method",
    "resample",
    "multiple",
    "bypass_mode",
    "loader_state",
];

function hideCompactWidget(node, name) {
    const w = hideWidget(node, name);
    if (!w) return null;
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    return w;
}

function attachImageLoaderUI(node) {
    if (node && node.__jImageLoaderUI) {
        try {
            node.__jImageLoaderUI.refreshFromNode?.();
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

    let state = ensureState(node);
    bindMultipleToDimensions(node);

    const getW = (name) => node.widgets?.find((item) => item.name === name) || null;
    const hideAllNativeWidgets = () => {
        for (const wName of COMPACT_WIDGET_NAMES) {
            hideCompactWidget(node, wName);
        }
    };

    const root = document.createElement("div");
    root.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        min-height: ${MIN_IMG_DOM_H}px;
        max-width: 100%;
        margin: 0;
        display: flex;
        flex-direction: column;
        gap: 6px;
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

    const topBar = document.createElement("div");
    topBar.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 4px 7px;
        background: #1b212c;
        border: 1px solid #2b3446;
        border-radius: 4px;
        font-size: 10px;
        color: #9fb0c9;
        overflow: hidden;
    `;

    const leftGroup = document.createElement("div");
    leftGroup.style.cssText = "display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;";

    const toggleSlotsBtn = document.createElement("button");
    toggleSlotsBtn.type = "button";
    toggleSlotsBtn.title = "Collapse / expand top image0-image8 I/O slots";
    toggleSlotsBtn.style.cssText = `
        padding: 2px 6px;
        background: #202938;
        color: #93c5fd;
        border: 1px solid #38465e;
        border-radius: 3px;
        font-size: 9.5px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
    `;
    toggleSlotsBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    toggleSlotsBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    const leftHint = document.createElement("span");
    leftHint.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;";
    leftHint.textContent = "Drop images • Drag to reorder";

    leftGroup.append(toggleSlotsBtn, leftHint);

    const rightControls = document.createElement("div");
    rightControls.style.cssText = "display:flex;align-items:center;gap:5px;flex-shrink:0;";

    const countBadge = document.createElement("span");
    countBadge.style.cssText = "color:#8fd3ff;font-weight:700;white-space:nowrap;";

    const addFilesBtn = document.createElement("button");
    addFilesBtn.type = "button";
    addFilesBtn.textContent = "📁 Add";
    addFilesBtn.style.cssText = `
        padding: 2px 7px;
        background: #242f42;
        color: #e6ecf5;
        border: 1px solid #3d4f6e;
        border-radius: 3px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
    `;

    const clearAllBtn = document.createElement("button");
    clearAllBtn.type = "button";
    clearAllBtn.textContent = "Clear";
    clearAllBtn.style.cssText = `
        padding: 2px 7px;
        background: #2a1920;
        color: #fca5a5;
        border: 1px solid #4d2e3a;
        border-radius: 3px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
    `;

    const multiFileInput = document.createElement("input");
    multiFileInput.type = "file";
    multiFileInput.accept = "image/*,.png,.jpg,.jpeg,.webp,.bmp";
    multiFileInput.multiple = true;
    multiFileInput.style.display = "none";

    rightControls.append(countBadge, addFilesBtn, clearAllBtn, multiFileInput);
    topBar.append(leftGroup, rightControls);

    // Compact 2-row settings panel replacing 7 tall vertical native widgets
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
        flex: 1 1 88px;
        min-width: 0;
        background: #0f141d;
        border: 1px solid #2c374c;
        border-radius: 4px;
        padding: 2px 5px;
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

    const makeField = (labelText, inputEl, flexBasis = "92px", title = "") => {
        const wrap = document.createElement("div");
        wrap.style.cssText = fieldStyle;
        wrap.style.flex = `1 1 ${flexBasis}`;
        if (title) wrap.title = title;
        const lbl = document.createElement("span");
        lbl.textContent = labelText;
        lbl.style.cssText = labelStyle;
        inputEl.style.cssText = controlStyle;
        inputEl.addEventListener("pointerdown", (e) => e.stopPropagation());
        inputEl.addEventListener("mousedown", (e) => e.stopPropagation());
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

    const makeNumInput = (min, max, step, val) => {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = String(min);
        inp.max = String(max);
        inp.step = String(step);
        inp.value = String(val);
        return inp;
    };

    const wSizeMode = getW("size_mode");
    const wWidth = getW("width");
    const wHeight = getW("height");
    const wMultiple = getW("multiple");
    const wMethod = getW("method");
    const wResample = getW("resample");
    const wBypass = getW("bypass_mode");

    const defaultSizeModes = [
        "original",
        "manual",
        "scale_shorter",
        "scale_longer",
        "match_min_size",
        "match_max_size",
    ];
    const rawSizeModes = Array.isArray(wSizeMode?.options?.values)
        ? wSizeMode.options.values
        : defaultSizeModes;
    const sizeModeOpts = [...rawSizeModes];
    for (const reqMode of ["scale_shorter", "scale_longer"]) {
        if (!sizeModeOpts.includes(reqMode)) {
            const manIdx = sizeModeOpts.indexOf("manual");
            if (manIdx >= 0) {
                sizeModeOpts.splice(manIdx + (reqMode === "scale_longer" && sizeModeOpts.includes("scale_shorter") ? 2 : 1), 0, reqMode);
            } else {
                sizeModeOpts.push(reqMode);
            }
        }
    }
    if (wSizeMode?.options && Array.isArray(wSizeMode.options.values)) {
        wSizeMode.options.values = sizeModeOpts;
    }

    const methodOpts = Array.isArray(wMethod?.options?.values)
        ? wMethod.options.values
        : ["crop", "pad", "resize"];
    const resampleOpts = Array.isArray(wResample?.options?.values)
        ? wResample.options.values
        : ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"];
    const bypassOpts = Array.isArray(wBypass?.options?.values)
        ? wBypass.options.values
        : ["none", "1x1"];

    const selSizeMode = makeSelect(sizeModeOpts, wSizeMode?.value ?? "original");
    const inpWidth = makeNumInput(64, 8192, wMultiple?.value ?? 8, wWidth?.value ?? 1024);
    const inpHeight = makeNumInput(64, 8192, wMultiple?.value ?? 8, wHeight?.value ?? 1024);
    const inpMult = makeNumInput(1, 256, 1, wMultiple?.value ?? 8);

    const selMethod = makeSelect(methodOpts, wMethod?.value ?? "crop");
    const selResample = makeSelect(resampleOpts, wResample?.value ?? "lanczos");
    const selBypass = makeSelect(bypassOpts, wBypass?.value ?? "none");

    const fieldSizeMode = makeField("Mode", selSizeMode, "128px", "Size mode");
    const fieldWidth = makeField("W", inpWidth, "78px", "Output width");
    const lblWidth = fieldWidth.querySelector("span");
    const fieldHeight = makeField("H", inpHeight, "78px", "Output height");
    const fieldMult = makeField("×Mult", inpMult, "68px", "Snap multiple");

    const fieldMethod = makeField("Fit", selMethod, "88px", "Resize method");
    const fieldResample = makeField("Resample", selResample, "115px", "Resampling filter");
    const fieldBypass = makeField("Empty", selBypass, "84px", "Bypass / empty slot output");

    const row1 = document.createElement("div");
    row1.style.cssText = rowStyle;
    row1.append(fieldSizeMode, fieldWidth, fieldHeight, fieldMult);

    const row2 = document.createElement("div");
    row2.style.cssText = rowStyle;
    row2.append(fieldMethod, fieldResample, fieldBypass);

    settingsPanel.append(row1, row2);

    function syncCompactControlsFromWidgets() {
        const curMode = String(wSizeMode?.value ?? "original");
        const curMult = Math.round(clampNum(wMultiple?.value ?? 8, 1, 256, 8));
        const curW = snapToMultiple(wWidth?.value ?? 1024, curMult, 64, 8192);
        const curH = snapToMultiple(wHeight?.value ?? 1024, curMult, 64, 8192);

        selSizeMode.value = curMode;
        inpMult.value = String(curMult);
        inpWidth.step = String(curMult);
        inpHeight.step = String(curMult);
        inpWidth.value = String(curW);
        inpHeight.value = String(curH);
        selMethod.value = String(wMethod?.value ?? "crop");
        selResample.value = String(wResample?.value ?? "lanczos");
        selBypass.value = String(wBypass?.value ?? "none");

        const isOrig = curMode === "original";
        const isManual = curMode === "manual";
        const isSingleSideScale = curMode === "scale_shorter" || curMode === "scale_longer";

        if (isSingleSideScale) {
            if (lblWidth) lblWidth.textContent = "Size";
            fieldWidth.title = curMode === "scale_shorter"
                ? "Target shorter side size (px)"
                : "Target longer side size (px)";
            fieldWidth.style.flex = "1 1 161px";
            fieldWidth.style.opacity = "1";
            fieldHeight.style.display = "none";
        } else {
            if (lblWidth) lblWidth.textContent = "W";
            fieldWidth.title = "Output width";
            fieldWidth.style.flex = "1 1 78px";
            fieldWidth.style.opacity = isManual ? "1" : "0.52";
            fieldHeight.style.display = "flex";
            fieldHeight.style.opacity = isManual ? "1" : "0.52";
        }

        fieldMult.style.opacity = isOrig ? "0.52" : "1";
        fieldMethod.style.opacity = (isOrig || isSingleSideScale) ? "0.52" : "1";
        fieldResample.style.opacity = isOrig ? "0.52" : "1";
    }

    const commitWidget = (widget, val) => {
        if (!widget) return;
        widget.value = val;
        if (typeof widget.callback === "function") {
            widget.callback(val);
        }
        syncCompactControlsFromWidgets();
        node.setDirtyCanvas?.(true, true);
    };

    selSizeMode.addEventListener("change", () => commitWidget(wSizeMode, selSizeMode.value));
    selMethod.addEventListener("change", () => commitWidget(wMethod, selMethod.value));
    selResample.addEventListener("change", () => commitWidget(wResample, selResample.value));
    selBypass.addEventListener("change", () => commitWidget(wBypass, selBypass.value));

    const applyMultFromInput = () => {
        const m = Math.round(clampNum(inpMult.value, 1, 256, 8));
        commitWidget(wMultiple, m);
    };
    const applyWidthFromInput = () => {
        const curMult = Math.round(clampNum(wMultiple?.value ?? 8, 1, 256, 8));
        const snapped = snapToMultiple(inpWidth.value, curMult, 64, 8192);
        commitWidget(wWidth, snapped);
    };
    const applyHeightFromInput = () => {
        const curMult = Math.round(clampNum(wMultiple?.value ?? 8, 1, 256, 8));
        const snapped = snapToMultiple(inpHeight.value, curMult, 64, 8192);
        commitWidget(wHeight, snapped);
    };

    inpMult.addEventListener("change", applyMultFromInput);
    inpWidth.addEventListener("change", applyWidthFromInput);
    inpHeight.addEventListener("change", applyHeightFromInput);

    attachHorizontalDragNumber(inpMult, {
        min: 1,
        max: 256,
        step: 1,
        pxPerStep: 6,
        onDragChange: (val) => {
            if (!wMultiple) return;
            wMultiple.value = val;
            if (typeof wMultiple.callback === "function") wMultiple.callback(val);
            syncCompactControlsFromWidgets();
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyMultFromInput,
    });
    attachHorizontalDragNumber(inpWidth, {
        min: 64,
        max: 8192,
        step: () => Math.max(1, Math.round(clampNum(wMultiple?.value ?? 8, 1, 256, 8))),
        pxPerStep: 8,
        onDragChange: (val) => {
            const curMult = Math.round(clampNum(wMultiple?.value ?? 8, 1, 256, 8));
            const snapped = snapToMultiple(val, curMult, 64, 8192);
            inpWidth.value = String(snapped);
            if (!wWidth) return;
            wWidth.value = snapped;
            if (typeof wWidth.callback === "function") wWidth.callback(snapped);
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyWidthFromInput,
    });
    attachHorizontalDragNumber(inpHeight, {
        min: 64,
        max: 8192,
        step: () => Math.max(1, Math.round(clampNum(wMultiple?.value ?? 8, 1, 256, 8))),
        pxPerStep: 8,
        onDragChange: (val) => {
            const curMult = Math.round(clampNum(wMultiple?.value ?? 8, 1, 256, 8));
            const snapped = snapToMultiple(val, curMult, 64, 8192);
            inpHeight.value = String(snapped);
            if (!wHeight) return;
            wHeight.value = snapped;
            if (typeof wHeight.callback === "function") wHeight.callback(snapped);
            node.setDirtyCanvas?.(true, true);
        },
        onDragEnd: applyHeightFromInput,
    });

    const dropZone = document.createElement("div");
    dropZone.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        flex: 1 1 0%;
        min-height: 140px;
        padding: 8px;
        background: #0e1219;
        border: 1.5px dashed #364359;
        border-radius: 6px;
        display: flex;
        flex-direction: column;
        justify-content: center;
        overflow-y: auto;
        transition: border-color 0.12s ease, background 0.12s ease;
    `;

    const emptyPrompt = document.createElement("div");
    emptyPrompt.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        flex: 1 1 0%;
        min-height: 100px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 5px;
        color: #7c8ea9;
        text-align: center;
        cursor: pointer;
    `;
    emptyPrompt.innerHTML = `
        <div style="font-size:20px;line-height:1;opacity:0.85;">＋</div>
        <div style="font-size:11px;font-weight:700;color:#cbd5e1;">Drop images here (up to 9)</div>
        <div style="font-size:9.5px;color:#64748b;">or click here / "📁 Add" to select files</div>
    `;

    const cardsGrid = document.createElement("div");
    cardsGrid.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        flex: 0 0 auto;
        display: none;
        grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
        grid-auto-rows: auto;
        align-content: start;
        gap: 6px;
    `;

    dropZone.append(emptyPrompt, cardsGrid);
    dropZone.addEventListener("wheel", (e) => {
        if (dropZone.scrollHeight > dropZone.clientHeight + 1) {
            e.stopPropagation();
        }
    }, { passive: true });

    let dragFromIdx = null;
    const tempUrls = new Map();

    async function appendFiles(files, insertAtIdx = null) {
        const imageFiles = Array.from(files || []).filter(
            (f) => f && (f.type?.startsWith("image/") || /\.(png|jpe?g|webp|bmp|gif)$/i.test(f.name || ""))
        );
        if (!imageFiles.length) return;

        const available = MAX_IMAGES - state.items.length;
        if (available <= 0) return;

        const chosen = imageFiles.slice(0, available);
        const startPos = typeof insertAtIdx === "number" && insertAtIdx >= 0
            ? Math.min(state.items.length, insertAtIdx)
            : state.items.length;

        const addedEntries = chosen.map((file) => ({
            file,
            entry: { path: file.name, bypass: false },
        }));

        state.items.splice(startPos, 0, ...addedEntries.map((x) => x.entry));

        for (const { file, entry } of addedEntries) {
            const blobUrl = URL.createObjectURL(file);
            tempUrls.set(entry, blobUrl);
        }

        renderAll();
        syncHiddenStateWidget(node, state);

        for (const { file, entry } of addedEntries) {
            uploadImageFile(file)
                .then((uploadedName) => {
                    entry.path = uploadedName;
                    renderAll();
                    syncHiddenStateWidget(node, state);
                })
                .catch((err) => {
                    console.warn(`[${EXT_NAME}] upload error:`, err);
                })
                .finally(() => {
                    const u = tempUrls.get(entry);
                    if (u) {
                        URL.revokeObjectURL(u);
                        tempUrls.delete(entry);
                    }
                });
        }
    }

    emptyPrompt.addEventListener("click", (e) => {
        e.stopPropagation();
        multiFileInput.click();
    });

    addFilesBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        multiFileInput.click();
    });

    multiFileInput.addEventListener("change", () => {
        if (multiFileInput.files?.length) {
            appendFiles(multiFileInput.files, null);
        }
        multiFileInput.value = "";
    });

    clearAllBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.items = [];
        renderAll();
        syncHiddenStateWidget(node, state);
    });

    dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.style.borderColor = "#5ba4ff";
        dropZone.style.background = "#121824";
    });

    dropZone.addEventListener("dragleave", (e) => {
        if (e.target === dropZone || e.target === emptyPrompt) {
            dropZone.style.borderColor = "#364359";
            dropZone.style.background = "#0e1219";
        }
    });

    dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.style.borderColor = "#364359";
        dropZone.style.background = "#0e1219";

        if (e.dataTransfer?.files?.length) {
            appendFiles(e.dataTransfer.files, null);
        }
    });

    function buildCard(item, idx) {
        const card = document.createElement("div");
        card.draggable = true;
        card.style.cssText = `
            position: relative;
            width: 100%;
            aspect-ratio: 1 / 1;
            min-height: 112px;
            background: #171d28;
            border: 1px solid #2d3748;
            border-radius: 5px;
            overflow: hidden;
            display: flex;
            flex-direction: column;
            cursor: grab;
            box-sizing: border-box;
            opacity: ${item.bypass ? "0.52" : "1"};
        `;
        card.title = `image${idx}: ${item.path} (Drag to reorder)`;

        const imgWrap = document.createElement("div");
        imgWrap.style.cssText = `
            position: relative;
            flex: 1 1 0%;
            min-height: 0;
            width: 100%;
            background: #090c11;
            display: flex;
            align-items: center;
            justify-content: center;
            overflow: hidden;
            pointer-events: none;
        `;

        const img = document.createElement("img");
        img.src = tempUrls.get(item) || getViewUrl(item.path);
        img.style.cssText = `
            width: 100%;
            height: 100%;
            max-width: 100%;
            max-height: 100%;
            object-fit: contain;
            display: block;
            pointer-events: none;
        `;
        imgWrap.appendChild(img);

        const topBarCard = document.createElement("div");
        topBarCard.style.cssText = `
            position: relative;
            z-index: 3;
            flex-shrink: 0;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 3px;
            padding: 3px 4px;
            background: rgba(10, 13, 19, 0.88);
            border-bottom: 1px solid #232c3d;
        `;

        const badge = document.createElement("span");
        badge.textContent = `image${idx}`;
        badge.style.cssText = `
            font-size: 9.5px;
            font-weight: 800;
            color: #8fd3ff;
        `;

        const btns = document.createElement("div");
        btns.style.cssText = "display:flex;align-items:center;gap:2px;";

        const bypassBtn = document.createElement("button");
        bypassBtn.type = "button";
        bypassBtn.textContent = item.bypass ? "Bypassed" : "Bypass";
        bypassBtn.style.cssText = item.bypass
            ? `
                padding: 0 5px;
                height: 16px;
                border: 1px solid #d69e2e;
                border-radius: 2px;
                background: rgba(92, 58, 18, 0.92);
                color: #fbd38d;
                font-size: 8.5px;
                font-weight: 700;
                line-height: 1;
                cursor: pointer;
            `
            : `
                padding: 0 5px;
                height: 16px;
                border: 1px solid #3c485e;
                border-radius: 2px;
                background: rgba(25, 32, 45, 0.92);
                color: #cbd5e1;
                font-size: 8.5px;
                font-weight: 700;
                line-height: 1;
                cursor: pointer;
            `;

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.title = "Remove image";
        delBtn.textContent = "×";
        delBtn.style.cssText = `
            width: 16px;
            height: 16px;
            padding: 0;
            border: 1px solid #57333d;
            border-radius: 2px;
            background: rgba(48, 20, 29, 0.92);
            color: #fca5a5;
            font-size: 10px;
            font-weight: 700;
            line-height: 1;
            cursor: pointer;
        `;

        const caption = document.createElement("div");
        caption.textContent = item.path;
        caption.style.cssText = `
            position: relative;
            z-index: 3;
            padding: 2px 5px;
            background: rgba(10, 13, 19, 0.84);
            color: #dbe6f6;
            font-size: 9px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            pointer-events: none;
        `;

        caption.style.flexShrink = "0";
        caption.style.borderTop = "1px solid #232c3d";
        btns.append(bypassBtn, delBtn);
        topBarCard.append(badge, btns);
        card.append(topBarCard, imgWrap, caption);

        bypassBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            item.bypass = !item.bypass;
            renderAll();
            syncHiddenStateWidget(node, state);
        });

        delBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            state.items.splice(idx, 1);
            renderAll();
            syncHiddenStateWidget(node, state);
        });

        card.addEventListener("dragstart", (e) => {
            dragFromIdx = idx;
            card.style.opacity = "0.6";
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", String(idx));
            }
        });

        card.addEventListener("dragend", () => {
            dragFromIdx = null;
            card.style.opacity = item.bypass ? "0.52" : "1";
            for (const ch of cardsGrid.children) {
                ch.style.borderColor = "#2d3748";
            }
        });

        card.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.stopPropagation();
            card.style.borderColor = "#5ba4ff";
        });

        card.addEventListener("dragleave", (e) => {
            e.preventDefault();
            e.stopPropagation();
            card.style.borderColor = "#2d3748";
        });

        card.addEventListener("drop", (e) => {
            e.preventDefault();
            e.stopPropagation();
            card.style.borderColor = "#2d3748";

            if (e.dataTransfer?.files?.length) {
                appendFiles(e.dataTransfer.files, idx);
                dragFromIdx = null;
                return;
            }

            let srcIdx = dragFromIdx;
            if (srcIdx === null && e.dataTransfer) {
                const parsed = parseInt(e.dataTransfer.getData("text/plain"), 10);
                if (!Number.isNaN(parsed) && parsed >= 0 && parsed < state.items.length) {
                    srcIdx = parsed;
                }
            }
            if (srcIdx !== null && srcIdx !== idx && srcIdx >= 0 && srcIdx < state.items.length) {
                const [moved] = state.items.splice(srcIdx, 1);
                state.items.splice(idx, 0, moved);
                renderAll();
                syncHiddenStateWidget(node, state);
            }
            dragFromIdx = null;
        });

        return card;
    }

    function getConnectedInputCount() {
        if (!Array.isArray(node.inputs)) return 0;
        let n = 0;
        for (let i = 0; i < MAX_IMAGES; i++) {
            const inp = node.inputs.find((x) => x && x.name === `image${i}`);
            if (inp && inp.link != null) n += 1;
        }
        return n;
    }

    const ioCtrl = installCollapsibleIoSlots(node, {
        buttonEl: toggleSlotsBtn,
        getRoot: () => root,
        getCollapsed: () => Boolean(state.slotsCollapsed),
        setCollapsed: (v) => {
            state.slotsCollapsed = Boolean(v);
        },
        defaultW: BOUNDS.defaultW,
        slotPattern: /^image[0-8]$/i,
        onAfterChange: () => {
            syncHiddenStateWidget(node, state);
        },
    });

    function renderAll() {
        const count = state.items.length;
        const activeCount = state.items.filter((it) => it && !it.bypass).length;
        const extCount = getConnectedInputCount();
        const totalOut = Math.min(MAX_IMAGES, activeCount + extCount);
        countBadge.textContent = `Drop:${activeCount} + In:${extCount} → Out:${totalOut}/${MAX_IMAGES}`;
        addFilesBtn.disabled = count >= MAX_IMAGES;
        addFilesBtn.style.opacity = count >= MAX_IMAGES ? "0.45" : "1";

        cardsGrid.innerHTML = "";

        if (count === 0) {
            emptyPrompt.style.display = "flex";
            cardsGrid.style.display = "none";
            dropZone.style.justifyContent = "center";
        } else {
            emptyPrompt.style.display = "none";
            cardsGrid.style.display = "grid";
            dropZone.style.justifyContent = "flex-start";
            state.items.forEach((item, idx) => {
                cardsGrid.appendChild(buildCard(item, idx));
            });
        }
    }

    root.append(topBar, settingsPanel, dropZone);

    const hiddenStateWidget = getW("loader_state");
    hideAllNativeWidgets();

    const domWidget = node.addDOMWidget("jvx_image_loader_ui", "JVX_IMAGE_LOADER_UI", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => MIN_IMG_DOM_H,
    });
    installFlexibleDomWidgetSizing(domWidget, MIN_IMG_DOM_H, 240);

    const sizing = installPersistentNodeSizing(node, {
        propKey: PROP_KEY,
        bounds: BOUNDS,
        getState: () => state,
        onPersist: (st) => syncHiddenStateWidget(node, st),
    });

    const prevImgOnResize = node.onResize;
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
            syncHiddenStateWidget(node, state);
        }
        const res = prevImgOnResize ? prevImgOnResize.call(this, this.size) : undefined;
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function () {
        const res = prevOnConnectionsChange ? prevOnConnectionsChange.apply(this, arguments) : undefined;
        renderAll();
        ioCtrl.updateButtonLabel();
        ioCtrl.refreshCanvasIfCollapsed();
        return res;
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        bindMultipleToDimensions(node);
        let parsed = null;
        if (typeof hiddenStateWidget?.value === "string" && hiddenStateWidget.value.trim()) {
            try {
                parsed = JSON.parse(hiddenStateWidget.value);
            } catch {
                parsed = null;
            }
        }
        const fallbackNodeSize = isSizePair(data?.size) ? [data.size[0], data.size[1]] : undefined;
        const merged = normalizeState({
            ...(fallbackNodeSize ? { size: fallbackNodeSize } : {}),
            ...(node.properties?.[PROP_KEY] || {}),
            ...(parsed && typeof parsed === "object" ? parsed : {}),
        });
        state = merged;
        node.properties = node.properties || {};
        node.properties[PROP_KEY] = {
            size: [...state.size],
            emptyHeight: state.emptyHeight,
            slotsCollapsed: Boolean(state.slotsCollapsed),
            items: state.items.map((it) => ({ ...it })),
        };

        hideAllNativeWidgets();
        syncCompactControlsFromWidgets();
        renderAll();
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        syncHiddenStateWidget(node, state);
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const refreshFromNode = () => {
        bindMultipleToDimensions(node);
        let parsed = null;
        if (typeof hiddenStateWidget?.value === "string" && hiddenStateWidget.value.trim()) {
            try {
                parsed = JSON.parse(hiddenStateWidget.value);
            } catch {
                parsed = null;
            }
        }
        state = normalizeState({
            ...(node.properties?.[PROP_KEY] || {}),
            ...(parsed && typeof parsed === "object" ? parsed : {}),
        });
        if (root && root.style) {
            root.style.display = "flex";
            root.style.visibility = "visible";
            root.style.opacity = "1";
            if (!root.style.minHeight) {
                root.style.minHeight = `${MIN_IMG_DOM_H}px`;
            }
        }
        if (domWidget) {
            domWidget.hidden = false;
            if (!domWidget.element && root) {
                domWidget.element = root;
            }
            if (typeof domWidget.computeSize === "function" && domWidget.computeSize === (() => [0, -4])) {
                delete domWidget.computeSize;
            }
        }
        if (domWidget && Array.isArray(node.widgets) && !node.widgets.includes(domWidget)) {
            node.widgets.push(domWidget);
        }
        hideAllNativeWidgets();
        syncCompactControlsFromWidgets();
        renderAll();
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        syncHiddenStateWidget(node, state);
        app.graph?.setDirtyCanvas(true, true);
    };

    node.__jImageLoaderUI = { refreshFromNode };

    refreshFromNode();
    requestAnimationFrame(() => {
        if (root && !root.isConnected && domWidget) {
            domWidget.element = root;
        }
        sizing.syncNow(true);
        ioCtrl.applyCollapse(false);
        app.graph?.setDirtyCanvas(true, true);
    });
}

app.registerExtension({
    name: EXT_NAME,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;
        const origCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = origCreated ? origCreated.apply(this, arguments) : undefined;
            if (!this.__jImageLoaderAttached) {
                this.__jImageLoaderAttached = true;
                attachImageLoaderUI(this);
            } else {
                this.__jImageLoaderUI?.refreshFromNode?.();
            }
            return r;
        };
    },
});
