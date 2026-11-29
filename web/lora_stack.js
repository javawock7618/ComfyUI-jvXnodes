import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import {
    attachHorizontalDragNumber,
    clampNum,
    hideWidget,
    installCollapsibleIoSlots,
    installPersistentNodeSizing,
    isLiveGraphNode,
    isSizePair,
} from "./core_ui.js";

const EXT_NAME = "jvXnodes.LoraStack";
const TARGET_NODE = "jvX_LoraStack";
const PROP_KEY = "jvXLoraStackState";
const MIN_DOM_H = 115;

const BOUNDS = {
    minW: 320,
    minH: 155,
    maxW: 1400,
    maxH: 1600,
    defaultW: 480,
    defaultH: 250,
};

let cachedLoraList = ["None"];
let loraListFetchPromise = null;

function getGraph(node) {
    return node?.graph || app.graph || null;
}

function getGraphLink(node, linkId) {
    if (linkId == null) return null;
    const g = getGraph(node);
    if (!g) return null;
    if (typeof g.getLink === "function") {
        const lk = g.getLink(linkId);
        if (lk) return lk;
    }
    if (g._links instanceof Map && g._links.has(linkId)) {
        return g._links.get(linkId);
    }
    if (g.links) {
        if (g.links instanceof Map && g.links.has(linkId)) {
            return g.links.get(linkId);
        }
        if (g.links[linkId]) {
            return g.links[linkId];
        }
    }
    return null;
}

function readInputConn(node, slot) {
    if (!slot || slot.link == null) return null;
    const lk = getGraphLink(node, slot.link);
    if (!lk) return null;
    return {
        originId: lk.origin_id,
        originSlot: lk.origin_slot,
        parentId: lk.parentId,
    };
}

function sameConn(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return (
        a.originId === b.originId &&
        a.originSlot === b.originSlot &&
        (a.parentId ?? null) === (b.parentId ?? null)
    );
}

function connectSourceToSlot(node, targetSlotIdx, conn) {
    if (!conn) return;
    const g = getGraph(node);
    if (!g) return;
    const originNode = g.getNodeById?.(conn.originId);
    if (originNode && typeof originNode.connect === "function") {
        if (conn.parentId != null) {
            originNode.connect(conn.originSlot, node, targetSlotIdx, conn.parentId);
        } else {
            originNode.connect(conn.originSlot, node, targetSlotIdx);
        }
        return;
    }
    const sgSlot = g.inputNode?.slots?.[conn.originSlot] || g.inputNode?.outputs?.[conn.originSlot];
    const targetInp = node.inputs?.[targetSlotIdx];
    if (sgSlot && typeof sgSlot.connect === "function" && targetInp) {
        sgSlot.connect(targetInp, node);
    }
}

function isDynamicLoraSlot(inp) {
    if (!inp || !inp.name) return false;
    return /^lora\d+_(on|name|str)$/.test(String(inp.name));
}

async function fetchLoraList(force = false) {
    if (!force && loraListFetchPromise) {
        return loraListFetchPromise;
    }
    loraListFetchPromise = (async () => {
        try {
            const resp = await api.fetchApi("/jvx_lora_list");
            if (resp.ok) {
                const data = await resp.json();
                if (Array.isArray(data?.loras) && data.loras.length > 0) {
                    const list = data.loras.map((x) => String(x));
                    if (list[0] !== "None") {
                        const filtered = list.filter((x) => x !== "None");
                        cachedLoraList = ["None", ...filtered];
                    } else {
                        cachedLoraList = list;
                    }
                    return cachedLoraList;
                }
            }
        } catch {}
        return cachedLoraList;
    })();
    const res = await loraListFetchPromise;
    if (force) {
        loraListFetchPromise = null;
    }
    return res;
}

function formatStrength(val) {
    const n = Number(val);
    const clamped = Number.isFinite(n) ? Math.round(clampNum(n, -10.0, 10.0, 1.0) * 100) / 100 : 1.0;
    return clamped.toFixed(2);
}

function normalizeItem(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const nameRaw = String(src.lora_name ?? "None").trim();
    const lora_name = nameRaw === "" ? "None" : nameRaw;
    const strengthNum = Number(src.strength ?? src.strength_model ?? 0.0);
    const strength = Number.isFinite(strengthNum)
        ? Math.round(clampNum(strengthNum, -10.0, 10.0, 0.0) * 100) / 100
        : 0.0;
    const enabled = src.enabled !== undefined ? Boolean(src.enabled) : true;
    const exposeInputs = Boolean(src.exposeInputs);
    return { lora_name, strength, enabled, exposeInputs };
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        slotsCollapsed: false,
        items: [{ lora_name: "None", strength: 1.0, enabled: true, exposeInputs: false }],
    };
}

function normalizeState(raw) {
    const def = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(src.uiSize)
        ? src.uiSize
        : isSizePair(src.size)
            ? src.size
            : def.size;
    const size = [
        Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
        Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
    ];
    const slotsCollapsed = Boolean(src.slotsCollapsed);
    const items = Array.isArray(src.items)
        ? src.items.map((it) => normalizeItem(it))
        : def.items.map((it) => ({ ...it }));
    return { size, slotsCollapsed, items };
}

function persistState(node, state) {
    const cleanItems = (state.items || []).map((it) => ({
        lora_name: it.lora_name || "None",
        strength: Number(it.strength ?? 0.0),
        enabled: Boolean(it.enabled),
        exposeInputs: Boolean(it.exposeInputs),
    }));
    node.properties = node.properties || {};
    node.properties[PROP_KEY] = {
        size: [...state.size],
        slotsCollapsed: Boolean(state.slotsCollapsed),
        items: cleanItems,
    };
    const w = node.widgets?.find((item) => item && item.name === "lora_state");
    if (w) {
        w.value = JSON.stringify({
            uiSize: state.size,
            slotsCollapsed: Boolean(state.slotsCollapsed),
            items: cleanItems,
        });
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
            const nodeH = isSizePair(targetNode?.size) ? Number(targetNode.size[1]) || 0 : 0;
            const yNum = Number.isFinite(Number(y)) ? Number(y) : 0;
            const availH = nodeH > 0
                ? Math.max(minHeight, Math.round(nodeH - Math.max(0, yNum) - 10))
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
}

function attachLoraStackUI(node) {
    if (node && node.__jLoraStackUI) {
        try {
            node.__jLoraStackUI.refreshFromNode?.();
        } catch {}
        return;
    }

    let state = normalizeState(node.properties?.[PROP_KEY]);
    let dragFromIdx = null;
    let syncingSlots = false;
    let ioCtrl = null;

    const hideNativeStateWidget = () => {
        const w = hideWidget(node, "lora_state");
        if (w) {
            w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
        }
        if (Array.isArray(node.inputs)) {
            for (let i = node.inputs.length - 1; i >= 0; i--) {
                if (node.inputs[i]?.name === "lora_state") {
                    node.removeInput(i);
                }
            }
        }
    };

    /**
     * Snapshot existing dynamic slot connections mapped by item object reference.
     * Call BEFORE reordering or removing items so wires follow their moved row cleanly.
     */
    function snapshotConnectionsByItem() {
        const map = new Map();
        if (!Array.isArray(node.inputs)) return map;
        for (const inp of node.inputs) {
            if (!isDynamicLoraSlot(inp)) continue;
            const m = String(inp.name).match(/^lora(\d+)_(on|name|str)$/);
            if (!m) continue;
            const rowIdx = parseInt(m[1], 10) - 1;
            const field = m[2];
            const item = state.items[rowIdx];
            if (!item) continue;
            const conn = readInputConn(node, inp);
            if (!conn) continue;
            if (!map.has(item)) map.set(item, {});
            map.get(item)[field] = conn;
        }
        return map;
    }

    function syncDynamicInputSlots(explicitConnByItem = null) {
        if (!node || syncingSlots) return;

        // Wait for link hydration during loadGraphData if any dynamic input link is not ready yet
        if (!explicitConnByItem && Array.isArray(node.inputs)) {
            for (const inp of node.inputs) {
                if (isDynamicLoraSlot(inp) && inp.link != null && !getGraphLink(node, inp.link)) {
                    setTimeout(() => syncDynamicInputSlots(null), 30);
                    return;
                }
            }
        }

        syncingSlots = true;
        try {
            node.inputs = node.inputs || [];
            hideNativeStateWidget();

            const connByItem = explicitConnByItem || snapshotConnectionsByItem();

            // Build desired dynamic slot list ONLY for rows with exposeInputs === true
            const desired = [];
            for (let idx = 0; idx < state.items.length; idx++) {
                const item = state.items[idx];
                if (!item || !item.exposeInputs) continue;
                const num = idx + 1;
                const saved = connByItem.get(item) || {};
                desired.push({ name: `lora${num}_on`, type: "BOOLEAN", conn: saved.on || null });
                desired.push({ name: `lora${num}_name`, type: "*", conn: saved.name || null });
                desired.push({ name: `lora${num}_str`, type: "FLOAT", conn: saved.str || null });
            }

            // Locate start of dynamic slots (after fixed inputs like model, clip)
            let firstDynIdx = node.inputs.findIndex((inp) => isDynamicLoraSlot(inp));
            if (firstDynIdx < 0) {
                firstDynIdx = node.inputs.length;
            }
            const curDynCount = node.inputs.length - firstDynIdx;
            const desiredCount = desired.length;

            // 1. Disconnect dynamic slots whose connection changed or will be removed
            for (let k = 0; k < curDynCount; k++) {
                const actualIdx = firstDynIdx + k;
                const curSlot = node.inputs[actualIdx];
                const curConn = readInputConn(node, curSlot);
                if (!curConn) continue;
                if (k >= desiredCount || !sameConn(curConn, desired[k].conn)) {
                    node.disconnectInput?.(actualIdx);
                }
            }

            // 2. Grow / shrink dynamic slots using official LiteGraph API
            while (node.inputs.length - firstDynIdx < desiredCount) {
                const spec = desired[node.inputs.length - firstDynIdx];
                node.addInput(spec.name, spec.type);
            }
            while (node.inputs.length - firstDynIdx > desiredCount) {
                node.removeInput(node.inputs.length - 1);
            }

            // 3. Apply exact slot names, labels, and types (preserving collapsed label override in Canvas mode)
            for (let k = 0; k < desiredCount; k++) {
                const actualIdx = firstDynIdx + k;
                const slot = node.inputs[actualIdx];
                const spec = desired[k];
                if (!slot) continue;
                slot.name = spec.name;
                slot.__jvxOrigLabel = spec.name;
                if (!node.__jvxSlotsCollapsed || (window.LiteGraph && window.LiteGraph.vueNodesMode)) {
                    slot.label = spec.name;
                }
                slot.type = spec.type;
            }

            // 4. Reconnect moved wires to their new slot indices
            for (let k = 0; k < desiredCount; k++) {
                const actualIdx = firstDynIdx + k;
                const slot = node.inputs[actualIdx];
                const spec = desired[k];
                if (spec.conn && slot && slot.link == null) {
                    connectSourceToSlot(node, actualIdx, spec.conn);
                }
            }

            if (ioCtrl) {
                ioCtrl.applyCollapse(true);
            }
            node.setDirtyCanvas?.(true, true);
            app.graph?.setDirtyCanvas?.(true, true);
        } finally {
            syncingSlots = false;
        }
    }

    function getLinkedFieldsForRow(rowIdx) {
        const num = rowIdx + 1;
        const result = { on: false, name: false, str: false };
        if (!Array.isArray(node.inputs)) return result;
        for (const inp of node.inputs) {
            if (!inp || inp.link == null) continue;
            if (inp.name === `lora${num}_on`) result.on = true;
            else if (inp.name === `lora${num}_name`) result.name = true;
            else if (inp.name === `lora${num}_str`) result.str = true;
        }
        return result;
    }

    const root = document.createElement("div");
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
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        user-select: none;
        overflow: hidden;
    `;

    // Top bar: [+ Add LoRA] [↻] ... [active badge] [Clear]
    const topBar = document.createElement("div");
    topBar.style.cssText = `
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        flex-shrink: 0;
        padding: 4px 6px;
        background: #1b212c;
        border: 1px solid #2b3446;
        border-radius: 4px;
    `;

    const leftBar = document.createElement("div");
    leftBar.style.cssText = "display:flex;align-items:center;gap:5px;";

    const toggleSlotsBtn = document.createElement("button");
    toggleSlotsBtn.type = "button";
    toggleSlotsBtn.title = "Collapse / expand I/O slots";
    toggleSlotsBtn.style.cssText = `
        height: 22px;
        padding: 0 6px;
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

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.textContent = "+ Add LoRA";
    addBtn.style.cssText = `
        height: 22px;
        padding: 0 8px;
        background: #24344c;
        color: #e6ecf5;
        border: 1px solid #3d567a;
        border-radius: 3px;
        font-size: 10px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
    `;

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.textContent = "↻";
    refreshBtn.title = "Refresh LoRA file list";
    refreshBtn.style.cssText = `
        width: 22px;
        height: 22px;
        padding: 0;
        background: #202938;
        color: #93c5fd;
        border: 1px solid #38465e;
        border-radius: 3px;
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
        flex-shrink: 0;
    `;

    leftBar.append(toggleSlotsBtn, addBtn, refreshBtn);

    const rightBar = document.createElement("div");
    rightBar.style.cssText = "display:flex;align-items:center;gap:6px;flex-shrink:0;";

    const countBadge = document.createElement("span");
    countBadge.style.cssText = "font-size:9.5px;color:#8fd3ff;font-weight:700;white-space:nowrap;";

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.textContent = "Clear";
    clearBtn.title = "Remove all LoRA rows";
    clearBtn.style.cssText = `
        height: 22px;
        padding: 0 7px;
        background: #2a1920;
        color: #fca5a5;
        border: 1px solid #4d2e3a;
        border-radius: 3px;
        font-size: 9.5px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
    `;

    for (const b of [addBtn, refreshBtn, clearBtn]) {
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    rightBar.append(countBadge, clearBtn);
    topBar.append(leftBar, rightBar);

    const listWrap = document.createElement("div");
    listWrap.style.cssText = `
        flex: 1 1 0%;
        min-height: 60px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 5px;
        background: #0e1219;
        border: 1px solid #263042;
        border-radius: 5px;
        overflow-y: auto;
    `;
    listWrap.addEventListener(
        "wheel",
        (e) => {
            if (listWrap.scrollHeight > listWrap.clientHeight + 1) {
                e.stopPropagation();
            }
        },
        { passive: true }
    );

    root.append(topBar, listWrap);

    function updateBadge() {
        const total = state.items.length;
        const active = state.items.filter((it, idx) => {
            if (!it) return false;
            const lk = getLinkedFieldsForRow(idx);
            const hasOn = lk.on || Boolean(it.enabled);
            const hasName = lk.name || (Boolean(it.lora_name) && it.lora_name.toLowerCase() !== "none");
            const hasStr = lk.str || Number(it.strength) !== 0;
            return hasOn && hasName && hasStr;
        }).length;
        countBadge.textContent = `${active}/${total} active`;
    }

    function populateSelectOptions(sel, currentVal) {
        const cur = String(currentVal || "None").trim() || "None";
        const options = [...cachedLoraList];
        if (cur && cur !== "None" && !options.includes(cur)) {
            options.splice(1, 0, cur);
        }
        sel.innerHTML = "";
        for (const name of options) {
            const o = document.createElement("option");
            o.value = name;
            o.textContent = name;
            o.style.background = "#141820";
            o.style.color = name === "None" ? "#94a3b8" : "#e6ecf5";
            sel.appendChild(o);
        }
        sel.value = cur;
    }

    function renderList() {
        updateBadge();
        listWrap.innerHTML = "";

        if (state.items.length === 0) {
            const empty = document.createElement("div");
            empty.style.cssText = `
                flex: 1;
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: 4px;
                color: #7c8ea9;
                font-size: 10px;
                text-align: center;
                padding: 12px 6px;
            `;
            empty.innerHTML = `
                <div style="color:#cbd5e1;font-weight:600;">No LoRAs in stack</div>
                <div>Click "+ Add LoRA" to add a slot</div>
            `;
            listWrap.appendChild(empty);
            return;
        }

        state.items.forEach((item, idx) => {
            const lk = getLinkedFieldsForRow(idx);
            const anyLinked = lk.on || lk.name || lk.str;
            const isEffective =
                (lk.on || Boolean(item.enabled)) &&
                (lk.name || (Boolean(item.lora_name) && item.lora_name.toLowerCase() !== "none")) &&
                (lk.str || Number(item.strength) !== 0);

            const row = document.createElement("div");
            row.draggable = false;
            let allowRowDrag = false;
            row.style.cssText = `
                display: flex;
                align-items: center;
                gap: 4px;
                padding: 4px 5px;
                background: ${isEffective ? "rgba(56, 189, 248, 0.08)" : "#151a24"};
                border: 1px solid ${isEffective ? "rgba(56, 189, 248, 0.35)" : "#263042"};
                border-radius: 4px;
                box-sizing: border-box;
                opacity: ${(lk.on || item.enabled) ? "1" : "0.52"};
            `;

            // Drag handle (ONLY dragging from this handle initiates row reorder)
            const grip = document.createElement("span");
            grip.textContent = "⋮⋮";
            grip.title = `Row #${idx + 1} — Drag handle to reorder`;
            grip.style.cssText = `
                color: #94a3b8;
                font-size: 11px;
                cursor: grab;
                padding: 2px 2px;
                flex-shrink: 0;
                line-height: 1;
                touch-action: none;
            `;
            const armRowDrag = (e) => {
                e.stopPropagation();
                allowRowDrag = true;
                row.draggable = true;
            };
            const disarmRowDrag = () => {
                allowRowDrag = false;
                row.draggable = false;
            };
            grip.addEventListener("pointerdown", armRowDrag);
            grip.addEventListener("mousedown", armRowDrag);
            grip.addEventListener("pointerup", disarmRowDrag);
            grip.addEventListener("mouseup", disarmRowDrag);

            // Row index badge (#1, #2, ...)
            const idxBadge = document.createElement("span");
            idxBadge.textContent = `#${idx + 1}`;
            idxBadge.style.cssText = `
                font-size: 9px;
                font-weight: 700;
                color: ${item.exposeInputs ? "#38bdf8" : "#64748b"};
                min-width: 15px;
                text-align: center;
                flex-shrink: 0;
            `;

            // 🔌 Expose inputs toggle button for this row
            const plugBtn = document.createElement("button");
            plugBtn.type = "button";
            plugBtn.textContent = "🔌";
            plugBtn.title = item.exposeInputs
                ? `Hide lora${idx + 1}_on / lora${idx + 1}_name / lora${idx + 1}_str input slots`
                : `Expose lora${idx + 1}_on / lora${idx + 1}_name / lora${idx + 1}_str input slots`;
            plugBtn.style.cssText = `
                width: 22px;
                height: 20px;
                padding: 0;
                border-radius: 3px;
                border: 1px solid ${item.exposeInputs ? "#38bdf8" : "#354157"};
                background: ${item.exposeInputs ? "rgba(56, 189, 248, 0.22)" : "#1a2230"};
                color: ${item.exposeInputs ? "#7dd3fc" : "#94a3b8"};
                font-size: 10px;
                line-height: 1;
                cursor: pointer;
                flex-shrink: 0;
            `;
            plugBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            plugBtn.addEventListener("mousedown", (e) => e.stopPropagation());
            plugBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                const snap = snapshotConnectionsByItem();
                item.exposeInputs = !item.exposeInputs;
                syncDynamicInputSlots(snap);
                persistState(node, state);
                renderList();
            });

            // ON / OFF toggle button
            const toggleBtn = document.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.textContent = lk.on ? "🔗ON" : (item.enabled ? "ON" : "OFF");
            toggleBtn.title = lk.on
                ? `Controlled by lora${idx + 1}_on input`
                : "Enable / disable this LoRA";
            toggleBtn.style.cssText = `
                min-width: 34px;
                height: 20px;
                padding: 0 4px;
                border-radius: 3px;
                border: 1px solid ${lk.on ? "#38bdf8" : (item.enabled ? "#10b981" : "#475569")};
                background: ${lk.on ? "rgba(56, 189, 248, 0.18)" : (item.enabled ? "rgba(16, 185, 129, 0.22)" : "#1e2636")};
                color: ${lk.on ? "#7dd3fc" : (item.enabled ? "#6ee7b7" : "#94a3b8")};
                font-size: 8.5px;
                font-weight: 800;
                cursor: ${lk.on ? "default" : "pointer"};
                flex-shrink: 0;
            `;
            toggleBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            toggleBtn.addEventListener("mousedown", (e) => e.stopPropagation());
            toggleBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (lk.on) return;
                item.enabled = !item.enabled;
                persistState(node, state);
                renderList();
                node.setDirtyCanvas?.(true, true);
            });

            // Searchable LoRA selector (filter input + dropdown; "None" always first)
            const loraPickerWrap = document.createElement("div");
            loraPickerWrap.draggable = false;
            loraPickerWrap.style.cssText = `
                flex: 1 1 0%;
                min-width: 0;
                display: flex;
                align-items: center;
                gap: 3px;
                height: 20px;
            `;
            loraPickerWrap.addEventListener("dragstart", (e) => e.preventDefault());

            const loraSearchInp = document.createElement("input");
            loraSearchInp.type = "text";
            loraSearchInp.draggable = false;
            loraSearchInp.disabled = lk.name;
            loraSearchInp.placeholder = "🔍";
            loraSearchInp.title = lk.name
                ? `Controlled by lora${idx + 1}_name input`
                : "Filter LoRA list (space-separated keywords; Esc to clear)";
            loraSearchInp.style.cssText = `
                width: 58px;
                min-width: 44px;
                max-width: 92px;
                height: 20px;
                padding: 0 4px;
                background: #0b0f16;
                color: #e6ecf5;
                border: 1px solid #354157;
                border-radius: 3px;
                font-size: 9.5px;
                user-select: text;
                box-sizing: border-box;
                flex-shrink: 1;
                opacity: ${lk.name ? "0.55" : "1"};
                outline: none;
            `;
            loraSearchInp.addEventListener("pointerdown", (e) => e.stopPropagation());
            loraSearchInp.addEventListener("mousedown", (e) => e.stopPropagation());
            loraSearchInp.addEventListener("dragstart", (e) => e.preventDefault());

            const loraSel = document.createElement("select");
            loraSel.disabled = lk.name;
            loraSel.title = lk.name
                ? `Controlled by lora${idx + 1}_name input`
                : (item.lora_name || "None");
            loraSel.style.cssText = `
                flex: 1.4 1 0%;
                min-width: 0;
                height: 20px;
                padding: 0 5px;
                background: #0d1118;
                color: ${lk.name ? "#7dd3fc" : (item.lora_name === "None" ? "#94a3b8" : "#e6ecf5")};
                border: 1px solid ${lk.name ? "#38bdf8" : "#354157"};
                border-radius: 3px;
                font-size: 10px;
                cursor: ${lk.name ? "default" : "pointer"};
                opacity: ${lk.name ? "0.72" : "1"};
                outline: none;
            `;

            const rebuildFilteredSelect = (queryStr) => {
                if (lk.name) {
                    loraSel.innerHTML = "";
                    const o = document.createElement("option");
                    o.value = "__linked__";
                    o.textContent = `🔗 lora${idx + 1}_name`;
                    loraSel.appendChild(o);
                    return;
                }
                const cur = String(item.lora_name || "None").trim() || "None";
                const tokens = String(queryStr || "")
                    .trim()
                    .toLowerCase()
                    .split(/\s+/)
                    .filter(Boolean);

                const baseOptions = [...cachedLoraList];
                if (cur && cur !== "None" && !baseOptions.includes(cur)) {
                    baseOptions.splice(1, 0, cur);
                }

                const filtered = tokens.length === 0
                    ? baseOptions
                    : baseOptions.filter((name, i) => {
                        if (i === 0 && name === "None") return true;
                        const low = name.toLowerCase();
                        return tokens.every((tk) => low.includes(tk));
                    });

                loraSel.innerHTML = "";
                for (const name of filtered) {
                    const o = document.createElement("option");
                    o.value = name;
                    o.textContent = name;
                    o.style.background = "#141820";
                    o.style.color = name === "None" ? "#94a3b8" : "#e6ecf5";
                    loraSel.appendChild(o);
                }
                if (filtered.includes(cur)) {
                    loraSel.value = cur;
                } else if (filtered.length > 0) {
                    loraSel.selectedIndex = 0;
                }
            };

            rebuildFilteredSelect("");

            loraSearchInp.addEventListener("input", () => {
                if (lk.name) return;
                rebuildFilteredSelect(loraSearchInp.value);
                const tokens = loraSearchInp.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
                if (tokens.length > 0 && loraSel.options.length > 0) {
                    // Prefer first non-"None" match when typing a filter query
                    let pickIdx = 0;
                    for (let oi = 0; oi < loraSel.options.length; oi++) {
                        if (loraSel.options[oi].value !== "None") {
                            pickIdx = oi;
                            break;
                        }
                    }
                    loraSel.selectedIndex = pickIdx;
                    const chosen = loraSel.value || "None";
                    if (chosen !== item.lora_name) {
                        item.lora_name = chosen;
                        loraSel.title = chosen;
                        persistState(node, state);
                        updateBadge();
                        node.setDirtyCanvas?.(true, true);
                    }
                }
            });

            loraSearchInp.addEventListener("keydown", (e) => {
                if (e.key === "Escape") {
                    e.stopPropagation();
                    loraSearchInp.value = "";
                    rebuildFilteredSelect("");
                }
            });

            loraSel.addEventListener("pointerdown", (e) => e.stopPropagation());
            loraSel.addEventListener("mousedown", (e) => e.stopPropagation());
            loraSel.addEventListener("change", () => {
                if (lk.name) return;
                item.lora_name = loraSel.value || "None";
                loraSel.title = item.lora_name;
                persistState(node, state);
                renderList();
                node.setDirtyCanvas?.(true, true);
            });

            loraPickerWrap.append(loraSearchInp, loraSel);

            // Strength numeric input with horizontal drag (0.01 step, 0.00 default)
            const strWrap = document.createElement("div");
            strWrap.draggable = false;
            strWrap.title = lk.str
                ? `Controlled by lora${idx + 1}_str input`
                : "LoRA strength (drag horizontally or click to edit; 0.01 step, Shift = 5x)";
            strWrap.style.cssText = `
                display: flex;
                align-items: center;
                gap: 3px;
                width: 76px;
                flex-shrink: 0;
                height: 20px;
                padding: 0 4px;
                background: #0d1118;
                border: 1px solid ${lk.str ? "#38bdf8" : "#354157"};
                border-radius: 3px;
                box-sizing: border-box;
                opacity: ${lk.str ? "0.72" : "1"};
                touch-action: none;
            `;
            strWrap.addEventListener("dragstart", (e) => e.preventDefault());

            const strLbl = document.createElement("span");
            strLbl.textContent = lk.str ? "🔗" : "Str";
            strLbl.style.cssText = `font-size:9px;color:${lk.str ? "#7dd3fc" : "#8fa1bc"};font-weight:600;flex-shrink:0;`;

            const strInp = document.createElement("input");
            strInp.type = "number";
            strInp.draggable = false;
            strInp.disabled = lk.str;
            strInp.min = "-10";
            strInp.max = "10";
            strInp.step = "0.01";
            strInp.value = formatStrength(item.strength);
            strInp.style.cssText = `
                flex: 1 1 0%;
                min-width: 0;
                width: 100%;
                height: 18px;
                background: transparent;
                color: ${lk.str ? "#7dd3fc" : "#e6ecf5"};
                border: none;
                outline: none;
                font-size: 10px;
                font-variant-numeric: tabular-nums;
                padding: 0;
                text-align: right;
            `;
            strInp.addEventListener("mousedown", (e) => e.stopPropagation());
            strInp.addEventListener("dragstart", (e) => e.preventDefault());

            const commitStrength = (rawVal) => {
                if (lk.str) return;
                const num = parseFloat(rawVal);
                const val = Number.isFinite(num)
                    ? Math.round(clampNum(num, -10.0, 10.0, 0.0) * 100) / 100
                    : 0.0;
                item.strength = val;
                strInp.value = formatStrength(val);
                persistState(node, state);
                updateBadge();
                node.setDirtyCanvas?.(true, true);
            };

            if (!lk.str) {
                strInp.addEventListener("change", () => commitStrength(strInp.value));
                attachHorizontalDragNumber(strInp, {
                    min: -10.0,
                    max: 10.0,
                    step: 0.01,
                    pxPerStep: 4,
                    hitTargetEl: strWrap,
                    onDragChange: (val) => {
                        const rounded = Math.round(clampNum(val, -10.0, 10.0, 0.0) * 100) / 100;
                        item.strength = rounded;
                        strInp.value = formatStrength(rounded);
                        persistState(node, state);
                        updateBadge();
                        node.setDirtyCanvas?.(true, true);
                    },
                    onDragEnd: (val) => {
                        commitStrength(val);
                        renderList();
                    },
                });
            }

            strWrap.append(strLbl, strInp);

            // Delete button
            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.textContent = "×";
            delBtn.title = anyLinked
                ? "Remove LoRA slot (disconnects linked wires on this row)"
                : "Remove LoRA slot";
            delBtn.style.cssText = `
                width: 18px;
                height: 20px;
                padding: 0;
                border-radius: 3px;
                border: 1px solid #57333d;
                background: rgba(48, 20, 29, 0.9);
                color: #fca5a5;
                font-size: 11px;
                font-weight: 700;
                line-height: 1;
                cursor: pointer;
                flex-shrink: 0;
            `;
            delBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            delBtn.addEventListener("mousedown", (e) => e.stopPropagation());
            delBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                const snap = snapshotConnectionsByItem();
                state.items.splice(idx, 1);
                syncDynamicInputSlots(snap);
                persistState(node, state);
                renderList();
                node.setDirtyCanvas?.(true, true);
            });

            // Drag & drop reorder (fires ONLY when initiated from the grip handle)
            row.addEventListener("dragstart", (e) => {
                if (!allowRowDrag) {
                    e.preventDefault();
                    return;
                }
                dragFromIdx = idx;
                row.style.opacity = "0.5";
                if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", String(idx));
                }
            });
            row.addEventListener("dragend", () => {
                dragFromIdx = null;
                allowRowDrag = false;
                row.draggable = false;
                row.style.opacity = (lk.on || item.enabled) ? "1" : "0.52";
                for (const ch of listWrap.children) {
                    ch.style.borderColor = "";
                }
            });
            row.addEventListener("dragover", (e) => {
                e.preventDefault();
                e.stopPropagation();
                row.style.borderColor = "#38bdf8";
            });
            row.addEventListener("dragleave", () => {
                row.style.borderColor = isEffective ? "rgba(56, 189, 248, 0.35)" : "#263042";
            });
            row.addEventListener("drop", (e) => {
                e.preventDefault();
                e.stopPropagation();
                let srcIdx = dragFromIdx;
                if (srcIdx === null && e.dataTransfer) {
                    const parsed = parseInt(e.dataTransfer.getData("text/plain"), 10);
                    if (!Number.isNaN(parsed)) srcIdx = parsed;
                }
                if (srcIdx !== null && srcIdx !== idx && srcIdx >= 0 && srcIdx < state.items.length) {
                    const snap = snapshotConnectionsByItem();
                    const [moved] = state.items.splice(srcIdx, 1);
                    state.items.splice(idx, 0, moved);
                    syncDynamicInputSlots(snap);
                    persistState(node, state);
                    renderList();
                    node.setDirtyCanvas?.(true, true);
                }
                dragFromIdx = null;
            });

            row.append(grip, idxBadge, plugBtn, toggleBtn, loraPickerWrap, strWrap, delBtn);
            listWrap.appendChild(row);
        });
    }

    addBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.items.push({ lora_name: "None", strength: 1.0, enabled: true, exposeInputs: false });
        persistState(node, state);
        renderList();
        node.setDirtyCanvas?.(true, true);
    });

    refreshBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        refreshBtn.textContent = "…";
        await fetchLoraList(true);
        refreshBtn.textContent = "↻";
        renderList();
    });

    clearBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.items = [];
        syncDynamicInputSlots(new Map());
        persistState(node, state);
        renderList();
        node.setDirtyCanvas?.(true, true);
    });

    hideNativeStateWidget();

    const domWidget = node.addDOMWidget("jvx_lora_stack_ui", "JVX_LORA_STACK_UI", root, {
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

    ioCtrl = installCollapsibleIoSlots(node, {
        buttonEl: toggleSlotsBtn,
        getRoot: () => root,
        getCollapsed: () => Boolean(state.slotsCollapsed),
        setCollapsed: (v) => {
            state.slotsCollapsed = Boolean(v);
        },
        defaultW: BOUNDS.defaultW,
        slotPattern: /^(model|clip|lora\d+_(on|name|str))$/i,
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
        if (!syncingSlots) {
            renderList();
        }
        ioCtrl.updateButtonLabel();
        ioCtrl.refreshCanvasIfCollapsed();
        return res;
    };

    const refreshFromNode = (data = null) => {
        hideNativeStateWidget();
        const w = node.widgets?.find((item) => item && item.name === "lora_state");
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
        if (root && root.style) {
            root.style.display = "flex";
            root.style.visibility = "visible";
            root.style.opacity = "1";
        }
        if (domWidget) {
            domWidget.hidden = false;
            if (!domWidget.element && root) {
                domWidget.element = root;
            }
            if (Array.isArray(node.widgets) && !node.widgets.includes(domWidget)) {
                node.widgets.push(domWidget);
            }
        }
        syncDynamicInputSlots(null);
        renderList();
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        persistState(node, state);
        app.graph?.setDirtyCanvas(true, true);
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        refreshFromNode(data);
        return res;
    };

    node.__jLoraStackUI = { refreshFromNode };

    refreshFromNode();
    fetchLoraList(false).then(() => {
        if (isLiveGraphNode(node) || root.isConnected) {
            renderList();
        }
    });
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
        const prevCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const ret = prevCreated ? prevCreated.apply(this, arguments) : undefined;
            if (!this.__jLoraStackAttached) {
                this.__jLoraStackAttached = true;
                attachLoraStackUI(this);
            } else {
                this.__jLoraStackUI?.refreshFromNode?.();
            }
            return ret;
        };
    },
});
