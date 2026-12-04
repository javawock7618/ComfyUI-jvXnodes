import { app } from "../../../scripts/app.js";

export function isSizePair(val) {
    return Boolean(val != null && typeof val.length === "number" && val.length >= 2);
}

/**
 * Returns true ONLY when `node` is an active node mounted inside a live graph.
 * Returns false for off-graph temporary clones created during Ctrl+C (`node.clone()`),
 * which copy `origNode.id` while having `node.graph === null`.
 */
export function isLiveGraphNode(node) {
    if (!node || !node.graph || node.id == null || node.id === -1) {
        return false;
    }
    if (typeof node.graph.getNodeById === "function") {
        return node.graph.getNodeById(node.id) === node;
    }
    if (Array.isArray(node.graph._nodes)) {
        return node.graph._nodes.includes(node);
    }
    return true;
}

export function clampNum(val, minVal, maxVal, fallback = 0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(maxVal, Math.max(minVal, n));
}

export function hideWidget(node, name) {
    const w = node?.widgets?.find((item) => item.name === name);
    if (!w) return null;
    w.hidden = true;
    if (!w.options) w.options = {};
    w.options.hidden = true;
    w.computeSize = () => [0, -4];
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    if (!window.LiteGraph || !window.LiteGraph.vueNodesMode) {
        w.draw = () => {};
    }
    if (w.element) {
        w.element.style.display = "none";
    }
    if (w.inputEl) {
        w.inputEl.style.display = "none";
    }
    return w;
}

export function installPersistentNodeSizing(node, { propKey, bounds, getState, onPersist }) {
    const applyExactNodeSize = (nw, nh) => {
        if (!isSizePair(node?.size)) return;
        node.__jvxApplyingSavedSize = true;
        try {
            node.size[0] = nw;
            node.size[1] = nh;
            if (typeof node.setSize === "function" && isLiveGraphNode(node)) {
                node.setSize([nw, nh]);
                // Guard against LiteGraph computeSize() clamping back up inside setSize()
                node.size[0] = nw;
                node.size[1] = nh;
            }
        } finally {
            node.__jvxApplyingSavedSize = false;
        }
    };

    const syncNow = (applyToNode = false) => {
        const st = typeof getState === "function" ? getState() : null;
        if (!st || !isSizePair(st.size)) return;
        const nw = Math.round(clampNum(st.size[0], bounds.minW, bounds.maxW, bounds.defaultW));
        const nh = Math.round(clampNum(st.size[1], bounds.minH, bounds.maxH, bounds.defaultH));
        st.size = [nw, nh];
        if (applyToNode) {
            applyExactNodeSize(nw, nh);
            if (isLiveGraphNode(node)) {
                requestAnimationFrame(() => {
                    if (!isLiveGraphNode(node)) return;
                    const curSt = typeof getState === "function" ? getState() : null;
                    if (!curSt || !isSizePair(curSt.size)) return;
                    const cw = Math.round(clampNum(curSt.size[0], bounds.minW, bounds.maxW, bounds.defaultW));
                    const ch = Math.round(clampNum(curSt.size[1], bounds.minH, bounds.maxH, bounds.defaultH));
                    applyExactNodeSize(cw, ch);
                    app.graph?.setDirtyCanvas(true, true);
                });
            }
        }
        if (typeof onPersist === "function") {
            onPersist(st);
        }
        if (isLiveGraphNode(node)) {
            app.graph?.setDirtyCanvas(true, true);
        }
    };
    return { syncNow };
}

function getStepDecimals(stepVal) {
    const s = String(stepVal ?? "1");
    const idx = s.indexOf(".");
    if (idx < 0) return 0;
    return Math.min(6, s.length - idx - 1);
}

function roundToStep(val, stepVal, minVal) {
    const step = Math.max(1e-6, Number(stepVal) || 1);
    const minN = Number.isFinite(Number(minVal)) ? Number(minVal) : 0;
    const steps = Math.round((val - minN) / step);
    const snapped = minN + steps * step;
    const dec = getStepDecimals(step);
    return dec > 0 ? Number(snapped.toFixed(dec)) : Math.round(snapped);
}

export function attachHorizontalDragNumber(
    inputEl,
    {
        min = 0,
        max = 8192,
        step = 1,
        pxPerStep = 6,
        shiftMultiplier = 5,
        dragThresholdPx = 4,
        hitTargetEl = null,
        onDragStart = null,
        onDragChange = null,
        onDragEnd = null,
    } = {}
) {
    if (!inputEl) return;
    const target = hitTargetEl || inputEl.parentElement || inputEl;

    target.style.cursor = "ew-resize";
    inputEl.style.cursor = "ew-resize";

    const readBounds = () => {
        const minV = Number.isFinite(Number(typeof min === "function" ? min() : min))
            ? Number(typeof min === "function" ? min() : min)
            : 0;
        const maxV = Number.isFinite(Number(typeof max === "function" ? max() : max))
            ? Number(typeof max === "function" ? max() : max)
            : 8192;
        const stepV = Math.max(1e-6, Number(typeof step === "function" ? step() : step) || 1);
        const pxV = Math.max(1, Number(typeof pxPerStep === "function" ? pxPerStep() : pxPerStep) || 6);
        return { minV, maxV, stepV, pxV };
    };

    target.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();

        const startX = e.clientX;
        const startNum = Number(inputEl.value);
        const { minV, maxV, stepV, pxV } = readBounds();
        const originVal = Number.isFinite(startNum) ? startNum : minV;

        let dragging = false;
        let lastCommitted = originVal;
        const origUserSelect = document.body?.style?.userSelect;

        const onMove = (ev) => {
            const dx = ev.clientX - startX;
            if (!dragging) {
                if (Math.abs(dx) < dragThresholdPx) return;
                dragging = true;
                try {
                    target.setPointerCapture(e.pointerId);
                } catch {}
                if (document.body?.style) {
                    document.body.style.userSelect = "none";
                }
                if (document.documentElement?.style) {
                    document.documentElement.style.cursor = "ew-resize";
                }
                if (typeof inputEl.blur === "function" && document.activeElement === inputEl) {
                    inputEl.blur();
                }
                if (typeof onDragStart === "function") {
                    onDragStart(originVal);
                }
            }

            ev.stopPropagation();
            ev.preventDefault();

            const b = readBounds();
            const mult = ev.shiftKey ? shiftMultiplier : 1;
            const deltaSteps = (dx / b.pxV) * mult;
            const rawNext = originVal + deltaSteps * b.stepV;
            const clamped = Math.min(b.maxV, Math.max(b.minV, rawNext));
            const rounded = roundToStep(clamped, b.stepV, b.minV);
            const finalVal = Math.min(b.maxV, Math.max(b.minV, rounded));

            inputEl.value = String(finalVal);
            if (finalVal !== lastCommitted) {
                lastCommitted = finalVal;
                if (typeof onDragChange === "function") {
                    onDragChange(finalVal);
                }
            }
        };

        const cleanup = (ev) => {
            if (dragging) {
                try {
                    if (ev?.pointerId != null) target.releasePointerCapture(ev.pointerId);
                } catch {}
                if (document.body?.style) {
                    document.body.style.userSelect = origUserSelect || "";
                }
                if (document.documentElement?.style) {
                    document.documentElement.style.cursor = "";
                }
                inputEl.dispatchEvent(new Event("change", { bubbles: false }));
                if (typeof onDragEnd === "function") {
                    onDragEnd(lastCommitted);
                }
            }
            window.removeEventListener("pointermove", onMove, true);
            window.removeEventListener("pointerup", cleanup, true);
            window.removeEventListener("pointercancel", cleanup, true);
        };

        window.addEventListener("pointermove", onMove, true);
        window.addEventListener("pointerup", cleanup, true);
        window.addEventListener("pointercancel", cleanup, true);
    });
}


const _vueDomRegistry = new Map();
let _vueDomStyleInjected = false;

function _ensureVueDomFixStyles() {
    if (_vueDomStyleInjected || typeof document === "undefined") return;
    if (document.getElementById("jvx-vue-dom-fix-styles")) {
        _vueDomStyleInjected = true;
        return;
    }
    const style = document.createElement("style");
    style.id = "jvx-vue-dom-fix-styles";
    style.textContent = `
        /* ComfyUI Frontend 1.61+ (Nodes 2.0): allow DOM widget wrapper to flex-fill node body cleanly */
        :has(> .lg-node-widgets > .lg-node-widget [data-jvx-dom-root="1"]) {
            min-height: 0px !important;
        }
        .lg-node-widget:has([data-jvx-dom-root="1"]) {
            flex: 1 1 0% !important;
            height: auto !important;
            min-height: 0px !important;
            align-items: stretch !important;
            grid-template-rows: minmax(0px, 1fr) !important;
            overflow: hidden !important;
        }
        .lg-node-widget:has([data-jvx-dom-root="1"]) > :has([data-jvx-dom-root="1"]) {
            align-self: stretch !important;
            height: 100% !important;
            min-height: 0px !important;
            grid-template-rows: minmax(0px, 1fr) !important;
        }
        .lg-node-widget:has([data-jvx-dom-root="1"]) > :has([data-jvx-dom-root="1"]) > :has([data-jvx-dom-root="1"]) {
            height: 100% !important;
            min-height: 0px !important;
            width: 100% !important;
            min-width: 0px !important;
            align-self: stretch !important;
        }
        .lg-node-widget [data-jvx-dom-root="1"] {
            height: 100% !important;
            max-height: 100% !important;
            min-height: 0px !important;
            width: 100% !important;
            box-sizing: border-box !important;
        }
    `;
    document.head.appendChild(style);
    _vueDomStyleInjected = true;
}

export function syncVueDomWidgetLayout(node) {
    const fn = _vueDomRegistry.get(node);
    if (typeof fn === "function") {
        fn();
    }
}

function _syncAllVueDomWidgets() {
    for (const [n, fn] of [..._vueDomRegistry.entries()]) {
        if (!isLiveGraphNode(n)) {
            if (n && n.graph === null) {
                _vueDomRegistry.delete(n);
            }
            continue;
        }
        try {
            fn();
        } catch {}
    }
}

/**
 * Keeps a custom DOM widget cleanly sized and anchored in BOTH:
 * - Nodes 1.0 (Canvas): via domWidget.draw() height tracking
 * - Nodes 2.0 (Vue / Frontend 1.61+): pure CSS flex-fill on .lg-node-widget (no self-center overflow, no bottom gap)
 */
export function installFlexibleDomWidgetSizing(
    node,
    domWidget,
    root,
    { minHeight = 140, minWidth = 220, bottomPadding = 10 } = {}
) {
    if (!node || !domWidget) return { syncNow: () => {} };
    _ensureVueDomFixStyles();

    const rootEl = root || domWidget.element || null;
    if (rootEl && rootEl.dataset) {
        rootEl.dataset.jvxDomRoot = "1";
    }

    domWidget.computeSize = function (width) {
        return [Math.max(minWidth, Number(width) || minWidth), minHeight];
    };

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
            if (_isVueNodesMode()) {
                return origDraw.apply(this, arguments);
            }
            const rawH = targetNode?.size?.[1];
            const nodeH = Number.isFinite(Number(rawH)) ? Number(rawH) : 0;
            const yNum = Number.isFinite(Number(y)) ? Number(y) : 0;
            const availH =
                nodeH > 0
                    ? Math.max(minHeight, Math.round(nodeH - Math.max(0, yNum) - bottomPadding))
                    : Math.max(minHeight, Math.round(Number(widgetHeight) || minHeight));
            this.computedHeight = availH;
            if (this.element && this.element.style) {
                if (this.element.style.display === "none") this.element.style.display = "flex";
                if (this.element.style.visibility === "hidden") this.element.style.visibility = "visible";
                if (this.element.style.opacity === "0") this.element.style.opacity = "1";
            }
            return origDraw.call(this, ctx, targetNode, widgetWidth, yNum, availH);
        };
    }

    const syncTag = () => {
        _ensureVueDomFixStyles();
        if (rootEl && rootEl.dataset && rootEl.dataset.jvxDomRoot !== "1") {
            rootEl.dataset.jvxDomRoot = "1";
        }
    };

    _vueDomRegistry.set(node, syncTag);

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        _vueDomRegistry.delete(this);
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    return { syncNow: syncTag };
}

const _ioRegistry = new Map();
let _sharedIoObserver = null;
let _sharedIoTimer = null;
let _copyGuardInstalled = false;

function _isVueNodesMode() {
    if (typeof window !== "undefined" && window.LiteGraph && window.LiteGraph.vueNodesMode) {
        return true;
    }
    if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) {
        return true;
    }
    return false;
}

function _findNodeCard(node, rootEl) {
    // CRITICAL: Never allow an off-graph clone (created during Ctrl+C with the same node.id)
    // or a detached DOM root to query or mutate the live node's DOM card!
    if (!isLiveGraphNode(node)) return null;
    if (rootEl && !rootEl.isConnected) return null;

    if (rootEl && typeof rootEl.closest === "function") {
        const viaLgNode = rootEl.closest(".lg-node, .comfy-node");
        if (viaLgNode) return viaLgNode;
    }
    if (node?.id != null && typeof document !== "undefined") {
        const matches = document.querySelectorAll(
            `.lg-node[data-node-id="${node.id}"], .lg-node[data-id="${node.id}"], .comfy-node[data-node-id="${node.id}"], [data-node-id="${node.id}"]`
        );
        for (const el of matches) {
            if (el.querySelector?.('[data-slot-key], [data-slot-name], .lg-slot, .comfy-slot, [class*="slot"]')) {
                return el;
            }
        }
        if (matches.length > 0) {
            return matches[0];
        }
    }
    return null;
}

function _restoreSlotEl(el) {
    if (!el || !el.style) return;
    el.style.maxHeight = "";
    el.style.minHeight = "";
    el.style.height = "";
    el.style.overflow = "";
    el.style.paddingTop = "";
    el.style.paddingBottom = "";
    el.style.marginTop = "";
    el.style.marginBottom = "";
    el.style.borderTopWidth = "";
    el.style.borderBottomWidth = "";
    el.style.opacity = "";
    el.style.pointerEvents = "";
    if (el.dataset) {
        delete el.dataset.jvxIoCollapsed;
    }
}

function _collapseSlotEl(el) {
    if (!el || !el.style) return;
    el.style.maxHeight = "0px";
    el.style.minHeight = "0px";
    el.style.height = "0px";
    el.style.overflow = "hidden";
    el.style.paddingTop = "0px";
    el.style.paddingBottom = "0px";
    el.style.marginTop = "0px";
    el.style.marginBottom = "0px";
    el.style.borderTopWidth = "0px";
    el.style.borderBottomWidth = "0px";
    el.style.opacity = "0";
    el.style.pointerEvents = "none";
    if (el.dataset) {
        el.dataset.jvxIoCollapsed = "1";
    }
}

function _isHeaderEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const cls = String(el.className || "").toLowerCase();
    return cls.includes("header") || cls.includes("title");
}

function _isForbiddenCollapseContainer(el, rootEl, card) {
    if (!el || el.nodeType !== 1 || el === card) return true;
    if (rootEl && (el === rootEl || el.contains(rootEl) || rootEl.contains(el))) return true;
    if (_isHeaderEl(el)) return true;

    const testId = String(el.getAttribute?.("data-testid") || "").toLowerCase();
    if (testId && !testId.includes("slot")) return true;

    const cls = String(el.className || "").toLowerCase();
    if (
        cls.includes("widget") ||
        cls.includes("node-body") ||
        cls.includes("node-content") ||
        cls.includes("inner-wrapper")
    ) {
        return true;
    }

    if (
        el.querySelector?.(
            '[class*="widget"], [data-widget-name], .dom-widget, canvas, video, audio, input, select, textarea'
        )
    ) {
        return true;
    }

    for (const ch of el.children || []) {
        if (_isHeaderEl(ch)) return true;
    }
    return false;
}

function _applyDomCollapse(node, rootEl, collapsed, slotPattern) {
    if (typeof document === "undefined" || !isLiveGraphNode(node) || !_isVueNodesMode()) return;

    const card = _findNodeCard(node, rootEl);
    if (!card) return;

    if (!collapsed) {
        const prev = card.querySelectorAll('[data-jvx-io-collapsed="1"]');
        for (const el of prev) {
            _restoreSlotEl(el);
        }
        return;
    }

    const prev = card.querySelectorAll('[data-jvx-io-collapsed="1"]');
    for (const el of prev) {
        if (_isForbiddenCollapseContainer(el, rootEl, card)) {
            _restoreSlotEl(el);
        }
    }

    const candidates = new Set();
    const explicitSlots = card.querySelectorAll(
        '[data-slot-key], [data-slot-name], .lg-slot, .comfy-slot, .slot-row, [class*="node-slot"], [class*="lg-slot"]'
    );
    for (const el of explicitSlots) {
        if (_isForbiddenCollapseContainer(el, rootEl, card)) continue;
        candidates.add(el);
    }

    if (candidates.size === 0) {
        const leaves = card.querySelectorAll("div, span, li, label");
        for (const el of leaves) {
            if (rootEl && (el === rootEl || rootEl.contains(el) || el.contains(rootEl))) continue;
            if (el.children.length > 2) continue;
            const t = (el.textContent || "").trim();
            if (t && slotPattern.test(t)) {
                const row = el.closest('[class*="slot"], [class*="row"]') || el.parentElement;
                if (row && !_isForbiddenCollapseContainer(row, rootEl, card)) {
                    candidates.add(row);
                }
            }
        }
    }

    if (candidates.size === 0) return;

    const containers = new Set();
    for (const sc of candidates) {
        let cur = sc;
        while (cur.parentElement && cur.parentElement !== card) {
            const parent = cur.parentElement;
            if (_isForbiddenCollapseContainer(parent, rootEl, card)) break;
            cur = parent;
        }
        containers.add(cur);
    }

    for (const c of containers) {
        _collapseSlotEl(c);
    }
}

function _recoverAllTrackedDomWidgets() {
    for (const [n, cfg] of [..._ioRegistry.entries()]) {
        // Purge any off-graph temporary clone (e.g. from Ctrl+C) or removed node immediately!
        if (!isLiveGraphNode(n)) {
            _ioRegistry.delete(n);
            continue;
        }
        cfg.ensureDomVisible();
        const isCollapsedNow = cfg.readAuthoritativeCollapsed();
        if (_isVueNodesMode()) {
            cfg.clearCanvasSlotPositionsOnly();
            n.widgets_start_y = undefined;
            _applyDomCollapse(n, cfg.getRoot(), isCollapsedNow, cfg.slotPattern);
        }
        cfg.updateButtonLabel();
        n.setDirtyCanvas?.(true, true);
    }
    _syncAllVueDomWidgets();
    app.graph?.setDirtyCanvas?.(true, true);
}

function _ensureCopyGuard() {
    if (_copyGuardInstalled || typeof document === "undefined") return;
    _copyGuardInstalled = true;

    const scheduleRecovery = () => {
        if (_ioRegistry.size === 0 && _vueDomRegistry.size === 0) return;
        queueMicrotask(_recoverAllTrackedDomWidgets);
        requestAnimationFrame(_recoverAllTrackedDomWidgets);
        setTimeout(_recoverAllTrackedDomWidgets, 45);
    };

    document.addEventListener("copy", scheduleRecovery, true);
    document.addEventListener(
        "keydown",
        (e) => {
            if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || "").toLowerCase() === "c") {
                scheduleRecovery();
            }
        },
        true
    );
}

function _scheduleSharedIoSync(delayMs = 50) {
    if (_ioRegistry.size === 0 && _vueDomRegistry.size === 0) return;
    if (_sharedIoTimer) clearTimeout(_sharedIoTimer);
    _sharedIoTimer = setTimeout(() => {
        _sharedIoTimer = null;
        if (!_isVueNodesMode()) return;
        _recoverAllTrackedDomWidgets();
    }, delayMs);
}

function _ensureSharedIoObserver() {
    if (_sharedIoObserver || typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const target = document.body || document.documentElement;
    if (!target) return;
    _sharedIoObserver = new MutationObserver((mutations) => {
        if ((_ioRegistry.size === 0 && _vueDomRegistry.size === 0) || !_isVueNodesMode()) return;
        for (const m of mutations) {
            if (!m.addedNodes || m.addedNodes.length === 0) continue;
            for (const added of m.addedNodes) {
                if (added && added.nodeType === 1) {
                    _scheduleSharedIoSync(50);
                    return;
                }
            }
        }
    });
    _sharedIoObserver.observe(target, { childList: true, subtree: true });
}

export function installCollapsibleIoSlots(
    node,
    {
        buttonEl,
        getRoot,
        getCollapsed,
        setCollapsed,
        defaultW = 540,
        slotPattern = /^(image\d+|images|audio|video|duration|frame_count|fps)$/i,
        onAfterChange = null,
    }
) {
    try {
        const desc = Object.getOwnPropertyDescriptor(node, "imgs");
        if (desc && desc.configurable && typeof desc.get === "function") {
            delete node.imgs;
        }
    } catch {}

    const readAuthoritativeCollapsed = () => {
        if (typeof node?.__jvxSlotsCollapsed === "boolean") {
            return node.__jvxSlotsCollapsed;
        }
        const fromProp = Boolean(getCollapsed?.());
        if (node) {
            node.__jvxSlotsCollapsed = fromProp;
        }
        return fromProp;
    };

    const writeAuthoritativeCollapsed = (val) => {
        const next = Boolean(val);
        if (node) {
            node.__jvxSlotsCollapsed = next;
        }
        if (typeof setCollapsed === "function") {
            setCollapsed(next);
        }
        return next;
    };

    let followupRafId = null;
    let followupTimerId = null;
    const cancelFollowups = () => {
        if (followupRafId !== null) {
            cancelAnimationFrame(followupRafId);
            followupRafId = null;
        }
        if (followupTimerId !== null) {
            clearTimeout(followupTimerId);
            followupTimerId = null;
        }
    };

    const getOrigSlotLabel = (slot) => {
        if (!slot) return "";
        if (typeof slot.__jvxOrigLabel === "string" && slot.__jvxOrigLabel.trim() !== "") {
            return slot.__jvxOrigLabel;
        }
        const candidate =
            typeof slot.label === "string" && slot.label.trim() !== ""
                ? slot.label
                : String(slot.name || "");
        slot.__jvxOrigLabel = candidate;
        return candidate;
    };

    const ensureDomVisible = () => {
        if (!isLiveGraphNode(node)) return;
        const rootEl = typeof getRoot === "function" ? getRoot() : null;
        if (rootEl && rootEl.style) {
            if (rootEl.style.display === "none") rootEl.style.display = "flex";
            if (rootEl.style.visibility === "hidden") rootEl.style.visibility = "visible";
            if (rootEl.style.opacity === "0") rootEl.style.opacity = "1";
        }

        if (!Array.isArray(node?.widgets)) return;
        for (const w of node.widgets) {
            if (!w) continue;
            const isMainDomWidget =
                (rootEl && w.element === rootEl) || String(w.name || "").startsWith("jvx_");
            if (!isMainDomWidget) continue;

            w.hidden = false;
            if (w.options && w.options.hidden) {
                w.options.hidden = false;
            }
            if (rootEl && !w.element) {
                w.element = rootEl;
            }

            if (!w.__jvxDrawGuarded && typeof w.draw === "function") {
                const origDraw = w.draw;
                w.__jvxDrawGuarded = true;
                w.draw = function (ctx, targetNode, widgetWidth, y, widgetHeight) {
                    const hasSize = isSizePair(targetNode?.size);
                    const nodeH = hasSize ? Number(targetNode.size[1]) || 0 : 0;
                    let safeY = Number.isFinite(Number(y)) ? Number(y) : 0;
                    if (readAuthoritativeCollapsed() && nodeH > 0) {
                        safeY = Math.min(safeY, Math.max(6, nodeH - 180));
                    }
                    const minH = 150;
                    const availH =
                        nodeH > 0
                            ? Math.max(minH, Math.round(nodeH - Math.max(0, safeY) - 10))
                            : Math.max(minH, Math.round(Number(widgetHeight) || minH));
                    this.computedHeight = availH;
                    if (this.element && this.element.style) {
                        if (this.element.style.display === "none") this.element.style.display = "flex";
                        if (this.element.style.visibility === "hidden") this.element.style.visibility = "visible";
                        if (this.element.style.opacity === "0") this.element.style.opacity = "1";
                    }
                    return origDraw.call(this, ctx, targetNode, widgetWidth, safeY, availH);
                };
            }
        }
    };

    const syncCanvasPositions = () => {
        if (!node) return;
        const nodeW = isSizePair(node.size) && node.size[0] > 0 ? node.size[0] : defaultW;
        const titleH =
            typeof LiteGraph !== "undefined" && LiteGraph.NODE_TITLE_HEIGHT
                ? LiteGraph.NODE_TITLE_HEIGHT
                : 30;
        const cy = -Math.round(titleH * 0.5);

        if (Array.isArray(node.inputs)) {
            for (const inp of node.inputs) {
                if (!inp) continue;
                getOrigSlotLabel(inp);
                if (!isSizePair(inp.pos)) {
                    inp.pos = [0, cy];
                } else {
                    inp.pos[0] = 0;
                    inp.pos[1] = cy;
                }
                inp.label = " ";
            }
        }
        if (Array.isArray(node.outputs)) {
            for (const out of node.outputs) {
                if (!out) continue;
                getOrigSlotLabel(out);
                if (!isSizePair(out.pos)) {
                    out.pos = [nodeW, cy];
                } else {
                    out.pos[0] = nodeW;
                    out.pos[1] = cy;
                }
                out.label = " ";
            }
        }
        node.widgets_start_y = 6;
    };

    const clearCanvasSlotPositionsOnly = () => {
        if (!node) return;
        if (Array.isArray(node.inputs)) {
            for (const inp of node.inputs) {
                if (!inp) continue;
                const orig = getOrigSlotLabel(inp);
                if (inp.pos !== undefined) delete inp.pos;
                if (inp.label !== orig) inp.label = orig;
            }
        }
        if (Array.isArray(node.outputs)) {
            for (const out of node.outputs) {
                if (!out) continue;
                const orig = getOrigSlotLabel(out);
                if (out.pos !== undefined) delete out.pos;
                if (out.label !== orig) out.label = orig;
            }
        }
    };

    const clearCanvasOverrides = () => {
        if (!node) return;
        clearCanvasSlotPositionsOnly();
        if (node.widgets_start_y !== undefined) {
            node.widgets_start_y = undefined;
        }
    };

    const applyCanvasMode = (collapsed) => {
        if (!isLiveGraphNode(node)) return;
        if (_isVueNodesMode()) {
            clearCanvasSlotPositionsOnly();
            node.widgets_start_y = undefined;
            return;
        }
        if (collapsed) {
            syncCanvasPositions();
        } else {
            clearCanvasOverrides();
        }
    };

    const countConnections = () => {
        let inCount = 0;
        let outCount = 0;
        if (Array.isArray(node?.inputs)) {
            for (const inp of node.inputs) {
                if (inp && inp.link != null) inCount++;
            }
        }
        if (Array.isArray(node?.outputs)) {
            for (const out of node.outputs) {
                if (out && Array.isArray(out.links) && out.links.length > 0) outCount++;
            }
        }
        return { inCount, outCount };
    };

    const updateButtonLabel = () => {
        if (!buttonEl) return;
        const collapsed = readAuthoritativeCollapsed();
        const { inCount, outCount } = countConnections();
        const arrow = collapsed ? "▸" : "▾";
        const badge = inCount > 0 || outCount > 0 ? ` (${inCount}→${outCount})` : "";
        buttonEl.textContent = `${arrow} I/O${badge}`;
        buttonEl.style.background = collapsed ? "#1a2636" : "#243247";
    };

    const registryEntry = {
        getRoot,
        getCollapsed: readAuthoritativeCollapsed,
        readAuthoritativeCollapsed,
        updateButtonLabel,
        slotPattern,
        clearCanvasSlotPositionsOnly,
        ensureDomVisible,
    };

    const registerIfLive = () => {
        if (isLiveGraphNode(node)) {
            _ioRegistry.set(node, registryEntry);
            return true;
        }
        return false;
    };

    const renderCurrentState = (scheduleFollowup = true) => {
        cancelFollowups();
        updateButtonLabel();

        if (!registerIfLive()) {
            // Node may still be inside onNodeCreated right before app.graph.add(node).
            // Schedule a single post-add check; if it was a Ctrl+C off-graph clone, isLiveGraphNode
            // stays false and nothing touches the DOM or _ioRegistry!
            if (scheduleFollowup) {
                followupRafId = requestAnimationFrame(() => {
                    followupRafId = null;
                    if (!registerIfLive()) return;
                    renderCurrentState(false);
                });
            }
            return;
        }

        const collapsed = readAuthoritativeCollapsed();
        ensureDomVisible();
        applyCanvasMode(collapsed);
        _applyDomCollapse(node, getRoot(), collapsed, slotPattern);
        syncVueDomWidgetLayout(node);
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);

        if (scheduleFollowup) {
            followupRafId = requestAnimationFrame(() => {
                followupRafId = null;
                if (!isLiveGraphNode(node)) return;
                const cur = readAuthoritativeCollapsed();
                ensureDomVisible();
                if (_isVueNodesMode()) {
                    clearCanvasSlotPositionsOnly();
                    node.widgets_start_y = undefined;
                    _applyDomCollapse(node, getRoot(), cur, slotPattern);
                    syncVueDomWidgetLayout(node);
                } else if (cur) {
                    syncCanvasPositions();
                }
                updateButtonLabel();
                app.graph?.setDirtyCanvas?.(true, true);
            });
            followupTimerId = setTimeout(() => {
                followupTimerId = null;
                if (!isLiveGraphNode(node)) return;
                const cur = readAuthoritativeCollapsed();
                ensureDomVisible();
                if (_isVueNodesMode()) {
                    clearCanvasSlotPositionsOnly();
                    node.widgets_start_y = undefined;
                    _applyDomCollapse(node, getRoot(), cur, slotPattern);
                    syncVueDomWidgetLayout(node);
                } else if (cur) {
                    syncCanvasPositions();
                }
                updateButtonLabel();
                app.graph?.setDirtyCanvas?.(true, true);
            }, 60);
        }
    };

    const applyCollapse = (scheduleFollowup = true) => {
        const fromCaller = Boolean(getCollapsed?.());
        writeAuthoritativeCollapsed(fromCaller);
        renderCurrentState(scheduleFollowup);
    };

    if (buttonEl) {
        buttonEl.addEventListener("pointerdown", (e) => e.stopPropagation());
        buttonEl.addEventListener("mousedown", (e) => e.stopPropagation());
        buttonEl.addEventListener("click", (e) => {
            e.stopPropagation();
            e.preventDefault();
            const next = !readAuthoritativeCollapsed();
            writeAuthoritativeCollapsed(next);
            renderCurrentState(true);
            if (typeof onAfterChange === "function") {
                onAfterChange(next);
            }
        });
    }

    registerIfLive();
    _ensureSharedIoObserver();
    _ensureCopyGuard();

    const prevOnAdded = node.onAdded;
    node.onAdded = function () {
        const res = prevOnAdded ? prevOnAdded.apply(this, arguments) : undefined;
        registerIfLive();
        renderCurrentState(true);
        return res;
    };

    const prevOnDrawBackground = node.onDrawBackground;
    node.onDrawBackground = function () {
        if (!_isVueNodesMode() && isLiveGraphNode(this)) {
            if (readAuthoritativeCollapsed()) {
                syncCanvasPositions();
            } else if (this.widgets_start_y !== undefined) {
                clearCanvasOverrides();
            }
        }
        return prevOnDrawBackground ? prevOnDrawBackground.apply(this, arguments) : undefined;
    };

    const prevGetConnectionPos = node.getConnectionPos;
    node.getConnectionPos = function (isInput, slotNumber, out) {
        if (!_isVueNodesMode() && isLiveGraphNode(this) && readAuthoritativeCollapsed()) {
            syncCanvasPositions();
        }
        return prevGetConnectionPos ? prevGetConnectionPos.apply(this, arguments) : out;
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        cancelFollowups();
        _ioRegistry.delete(this);
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    return {
        applyCollapse,
        updateButtonLabel,
        refreshCanvasIfCollapsed: () => {
            if (!isLiveGraphNode(node)) return;
            ensureDomVisible();
            if (!_isVueNodesMode() && readAuthoritativeCollapsed()) {
                syncCanvasPositions();
            }
        },
    };
}
