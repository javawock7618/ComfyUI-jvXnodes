import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { installCollapsibleIoSlots } from "./core_ui.js";

const EXT_NAME = "jvXnodes.PromptList";
const HUB_CLASS = "jvX_PromptListHub";
const RET_CLASS = "jvX_PromptListReceiver";
const PROP_KEY_HUB = "jvXPromptListHubState";
const PROP_KEY_RET_SLOTS = "jvXPromptListReceiverSlots";

const MAX_SLOTS = 32;
const DEFAULT_COUNT = 6;
const DEFAULT_PROMPT_H = 112;
const DEFAULT_RESULT_H = 112;
const MIN_BOX_H = 38;
const MAX_BOX_H = 520;

const UI_THEME = {
    barBg: "#1b1e24",
    barBorder: "#323842",
    cardBg: "#191c21",
    cardBorder: "#303640",
    labelColor: "#cbd5e1",
    inputBg: "#101216",
    inputBorder: "#2e343d",
    inputFocus: "#94a3b8",
    resBg: "#14171c",
    resBorder: "#3c434f",
    resText: "#e2e8f0",
    resLabel: "#94a3b8",
    btnBg: "#262b33",
    btnBorder: "#434b59",
    btnText: "#e2e8f0",
    btnOnBg: "#333a47",
    btnOnBorder: "#94a3b8",
    handleIdle: "#3d4452",
    handleHover: "#94a3b8",
};

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function isSizePair(val) {
    return Boolean(val != null && typeof val.length === "number" && val.length >= 2);
}

function getDefaultSlotLabel(index) {
    return `Prompt #${index}`;
}

function getSlotDisplayLabel(item, index) {
    const custom = typeof item?.label === "string" ? item.label.trim() : "";
    return custom || getDefaultSlotLabel(index);
}

function getSlotOutputName(index) {
    return `prompt_${index}`;
}

function getWidget(node, name) {
    if (!node || !Array.isArray(node.widgets)) return null;
    return node.widgets.find((w) => w && w.name === name) || null;
}

function hideNativeWidget(w) {
    if (!w || w.__jvxHidden) return;
    w.__jvxHidden = true;
    w.hidden = true;
    if (!w.options || typeof w.options !== "object") w.options = {};
    w.options.hidden = true;
    w.type = "hidden";
    w.computeSize = () => [0, -4];
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    w.draw = () => {};
    if (w.inputEl) {
        w.inputEl.style.display = "none";
    }
}

// =========================================================================
// Graph Helpers (including subgraphs)
// =========================================================================

function getNodeSubgraph(node) {
    if (!node) return null;
    if (node.subgraph && typeof node.subgraph === "object") return node.subgraph;
    if (typeof node.isSubgraphNode === "function" && node.isSubgraphNode() && node.subgraph) {
        return node.subgraph;
    }
    return null;
}

function collectAllGraphs(rootGraph) {
    const graphs = [];
    const visited = new Set();
    const walk = (g) => {
        if (!g || visited.has(g)) return;
        visited.add(g);
        graphs.push(g);
        const nodes = g._nodes || g.nodes || [];
        for (const n of nodes) {
            const sg = getNodeSubgraph(n);
            if (sg) walk(sg);
        }
    };
    walk(rootGraph || app.graph);
    return graphs;
}

function getAllHubNodes() {
    const hubs = [];
    for (const g of collectAllGraphs(app.graph)) {
        for (const n of g._nodes || g.nodes || []) {
            if (n && n.comfyClass === HUB_CLASS && !hubs.includes(n)) {
                hubs.push(n);
            }
        }
    }
    return hubs;
}

function getAllReturnNodes() {
    const rets = [];
    for (const g of collectAllGraphs(app.graph)) {
        for (const n of g._nodes || g.nodes || []) {
            if (n && n.comfyClass === RET_CLASS && !rets.includes(n)) {
                rets.push(n);
            }
        }
    }
    return rets;
}

function getHubChannel(hubNode) {
    if (hubNode?.__jvxHubState?.channel) {
        return String(hubNode.__jvxHubState.channel).trim() || "default";
    }
    const wChan = getWidget(hubNode, "channel");
    if (wChan && typeof wChan.value === "string" && wChan.value.trim()) {
        return wChan.value.trim();
    }
    return "default";
}

function getAvailableChannels(currentValue = "") {
    const set = new Set();
    for (const h of getAllHubNodes()) {
        set.add(getHubChannel(h));
    }
    if (set.size === 0) {
        set.add("default");
    }
    const cur = typeof currentValue === "string" ? currentValue.trim() : "";
    if (cur && !set.has(cur)) {
        set.add(cur);
    }
    return Array.from(set);
}

function findHubsByChannel(channel) {
    const ch = (channel || "default").trim() || "default";
    return getAllHubNodes().filter((h) => getHubChannel(h) === ch);
}

// =========================================================================
// State Helpers
// =========================================================================

function defaultHubState() {
    return {
        count: DEFAULT_COUNT,
        channel: "default",
        layout: "stack",
        useLlm: true,
        showResults: true,
        slotsCollapsed: false,
        showFileBar: false,
        fileName: "",
        fileTitle: "",
        fitWindow: false,
        boxScale: 1.0,
        items: [],
    };
}

function normalizeHubState(raw) {
    const base = defaultHubState();
    if (!raw || typeof raw !== "object") return base;
    const count = clamp(parseInt(raw.count ?? DEFAULT_COUNT, 10) || DEFAULT_COUNT, 1, MAX_SLOTS);
    const channel = typeof raw.channel === "string" && raw.channel.trim() !== "" ? raw.channel.trim() : "default";
    const layout = raw.layout === "side" ? "side" : "stack";
    const useLlm = raw.useLlm !== undefined ? Boolean(raw.useLlm) : true;
    const showResults = raw.showResults !== undefined ? Boolean(raw.showResults) : true;
    const slotsCollapsed = Boolean(raw.slotsCollapsed);
    const showFileBar = Boolean(raw.showFileBar);
    const fileName = typeof raw.fileName === "string" ? raw.fileName.trim() : "";
    const fileTitle = typeof raw.fileTitle === "string" ? raw.fileTitle : "";
    const fitWindow = Boolean(raw.fitWindow);
    const boxScale = clamp(Number(raw.boxScale ?? 1.0) || 1.0, 0.5, 4.0);
    const rawItems = Array.isArray(raw.items) ? raw.items : [];
    const items = rawItems.slice(0, MAX_SLOTS).map((it) => ({
        label: typeof it?.label === "string" ? it.label : "",
        prompt: typeof it?.prompt === "string" ? it.prompt : "",
        result: typeof it?.result === "string" ? it.result : "",
        promptH: clamp(parseInt(it?.resultH ?? it?.promptH ?? DEFAULT_PROMPT_H, 10) || DEFAULT_PROMPT_H, MIN_BOX_H, MAX_BOX_H),
        resultH: clamp(parseInt(it?.resultH ?? it?.promptH ?? DEFAULT_RESULT_H, 10) || DEFAULT_RESULT_H, MIN_BOX_H, MAX_BOX_H),
    }));
    return { count, channel, layout, useLlm, showResults, slotsCollapsed, showFileBar, fileName, fileTitle, fitWindow, boxScale, items };
}

function ensureItemCount(state, count) {
    while (state.items.length < count) {
        state.items.push({
            label: "",
            prompt: "",
            result: "",
            promptH: DEFAULT_PROMPT_H,
            resultH: DEFAULT_RESULT_H,
        });
    }
}

function loadHubState(node) {
    const wState = getWidget(node, "hub_state");
    const wCount = getWidget(node, "count");
    const wChan = getWidget(node, "channel");

    let parsed = null;
    if (node.properties && node.properties[PROP_KEY_HUB] && typeof node.properties[PROP_KEY_HUB] === "object") {
        parsed = node.properties[PROP_KEY_HUB];
    } else if (wState && typeof wState.value === "string" && wState.value.trim()) {
        try {
            parsed = JSON.parse(wState.value);
        } catch (_) {
            parsed = null;
        }
    }

    const st = normalizeHubState(parsed);
    if (wCount && Number.isFinite(Number(wCount.value))) {
        st.count = clamp(parseInt(wCount.value, 10) || st.count, 1, MAX_SLOTS);
    }
    if (wChan && typeof wChan.value === "string" && wChan.value.trim()) {
        st.channel = wChan.value.trim();
    }
    ensureItemCount(st, st.count);
    return st;
}

function saveHubState(node, state) {
    ensureItemCount(state, state.count);
    const snapshot = {
        count: state.count,
        channel: state.channel,
        layout: state.layout === "side" ? "side" : "stack",
        useLlm: Boolean(state.useLlm),
        showResults: state.showResults,
        slotsCollapsed: Boolean(state.slotsCollapsed),
        showFileBar: Boolean(state.showFileBar),
        fileName: typeof state.fileName === "string" ? state.fileName : "",
        fileTitle: typeof state.fileTitle === "string" ? state.fileTitle : "",
        fitWindow: Boolean(state.fitWindow),
        boxScale: clamp(Number(state.boxScale ?? 1.0) || 1.0, 0.5, 4.0),
        items: state.items.map((it) => ({
            label: typeof it.label === "string" ? it.label : "",
            prompt: it.prompt || "",
            result: it.result || "",
            promptH: clamp(parseInt(it.promptH || DEFAULT_PROMPT_H, 10), MIN_BOX_H, MAX_BOX_H),
            resultH: clamp(parseInt(it.resultH || DEFAULT_RESULT_H, 10), MIN_BOX_H, MAX_BOX_H),
        })),
    };

    if (!node.properties) node.properties = {};
    for (const k of ["aux_id", "cnr_id", "ver"]) {
        if (node.properties[k] === null) delete node.properties[k];
    }
    node.properties[PROP_KEY_HUB] = snapshot;

    const wState = getWidget(node, "hub_state");
    if (wState) wState.value = JSON.stringify(snapshot);
    const wCount = getWidget(node, "count");
    if (wCount) wCount.value = state.count;
    const wChan = getWidget(node, "channel");
    if (wChan) wChan.value = state.channel;
}

function ensureHubOutputs(hubNode) {
    if (!hubNode) return;
    if (!Array.isArray(hubNode.outputs)) hubNode.outputs = [];
    const expected = [
        { name: "prompts", type: "STRING" },
        { name: "results", type: "STRING" },
        { name: "use_llm", type: "BOOLEAN" },
    ];
    let changed = false;
    for (let i = 0; i < expected.length; i++) {
        const spec = expected[i];
        if (i < hubNode.outputs.length) {
            if (hubNode.outputs[i].name !== spec.name) {
                hubNode.outputs[i].name = spec.name;
                changed = true;
            }
            if (hubNode.outputs[i].type !== spec.type) {
                hubNode.outputs[i].type = spec.type;
                changed = true;
            }
        } else {
            hubNode.addOutput(spec.name, spec.type);
            changed = true;
        }
    }
    if (changed) {
        hubNode.setDirtyCanvas?.(true, true);
    }
}

function getHubSlotSpecs(hubNode) {
    const st = hubNode?.__jvxHubState || loadHubState(hubNode);
    const specs = [];
    for (let i = 0; i < st.count; i++) {
        specs.push({
            name: getSlotOutputName(i),
            label: getSlotDisplayLabel(st.items[i], i),
        });
    }
    return specs;
}

// =========================================================================
// Return Node Synchronization (Channel Dropdown + Dynamic Outputs)
// =========================================================================

function syncReturnNodeOutputs(retNode, slotSpecs) {
    if (!retNode || retNode.__jvxSyncingReturn) return;
    retNode.__jvxSyncingReturn = true;
    try {
        const specs = Array.isArray(slotSpecs) && slotSpecs.length > 0
            ? slotSpecs.slice(0, MAX_SLOTS)
            : Array.from({ length: DEFAULT_COUNT }, (_, i) => ({
                  name: getSlotOutputName(i),
                  label: getDefaultSlotLabel(i),
              }));

        const count = specs.length;
        if (!retNode.properties) retNode.properties = {};
        retNode.properties[PROP_KEY_RET_SLOTS] = specs;

        if (!Array.isArray(retNode.outputs)) retNode.outputs = [];

        for (let i = 0; i < count; i++) {
            const sp = specs[i];
            if (i < retNode.outputs.length) {
                retNode.outputs[i].name = sp.name;
                retNode.outputs[i].label = sp.label;
                retNode.outputs[i].type = "STRING";
            } else {
                retNode.addOutput(sp.name, "STRING");
                const added = retNode.outputs[retNode.outputs.length - 1];
                if (added) added.label = sp.label;
            }
        }

        // Trim trailing unconnected outputs above count
        while (retNode.outputs.length > count) {
            const lastIdx = retNode.outputs.length - 1;
            const lastOut = retNode.outputs[lastIdx];
            if (lastOut && Array.isArray(lastOut.links) && lastOut.links.length > 0) {
                break;
            }
            retNode.removeOutput(lastIdx);
        }

        const minSize = typeof retNode.computeSize === "function" ? retNode.computeSize() : [200, 80];
        const targetW = Math.max(200, Math.round(minSize?.[0] || 200), Math.round(retNode.size?.[0] || 200));
        const targetH = Math.max(64, Math.round(minSize?.[1] || 64), 56 + retNode.outputs.length * 20);
        if (isSizePair(retNode.size)) {
            retNode.size[0] = targetW;
            retNode.size[1] = targetH;
        }
        if (typeof retNode.setSize === "function") {
            retNode.setSize([targetW, targetH]);
        }
        retNode.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    } finally {
        retNode.__jvxSyncingReturn = false;
    }
}

function refreshReturnChannelDropdown(retNode, autoPickIfMissing = false) {
    if (!retNode) return;
    const wChan = getWidget(retNode, "channel");
    if (!wChan) return;

    const hubChannels = [];
    for (const h of getAllHubNodes()) {
        const ch = getHubChannel(h);
        if (!hubChannels.includes(ch)) hubChannels.push(ch);
    }

    let cur = typeof wChan.value === "string" ? wChan.value.trim() : "";
    if (!cur) cur = hubChannels[0] || "default";

    if (autoPickIfMissing && hubChannels.length > 0 && !hubChannels.includes(cur)) {
        cur = hubChannels[0];
        wChan.value = cur;
    }

    const values = getAvailableChannels(cur);
    wChan.type = "combo";
    if (!wChan.options || typeof wChan.options !== "object") {
        wChan.options = {};
    }
    wChan.options.values = values;
    wChan.value = cur;

    const matchingHubs = findHubsByChannel(cur);
    if (matchingHubs.length > 0) {
        syncReturnNodeOutputs(retNode, getHubSlotSpecs(matchingHubs[0]));
    } else {
        const saved = retNode.properties?.[PROP_KEY_RET_SLOTS];
        if (Array.isArray(saved) && saved.length > 0) {
            syncReturnNodeOutputs(retNode, saved);
        } else {
            syncReturnNodeOutputs(retNode, null);
        }
    }
}

function refreshAllReturnNodes(autoPickIfMissing = false) {
    for (const r of getAllReturnNodes()) {
        refreshReturnChannelDropdown(r, autoPickIfMissing);
    }
}

function dispatchResultsToHubs(channel, results) {
    const matchingHubs = findHubsByChannel(channel);
    for (const h of matchingHubs) {
        if (typeof h.__jvxApplyResults === "function") {
            h.__jvxApplyResults(results);
        }
    }
}

// =========================================================================
// Resize Handle Helper
// =========================================================================

function createResizeHandle(theme, onResizeDelta) {
    const handle = document.createElement("div");
    handle.title = "Drag vertically to resize (Shift: resize all)";
    handle.style.cssText = `
        position: relative;
        height: 12px;
        width: 100%;
        cursor: ns-resize;
        display: flex;
        align-items: center;
        justify-content: center;
        user-select: none;
        flex-shrink: 0;
        background: transparent;
        z-index: 2;
    `;
    const bar = document.createElement("div");
    bar.style.cssText = `
        display: block;
        width: 44px;
        height: 3px;
        margin: 0 auto;
        border-radius: 2px;
        background: ${theme.handleIdle};
        transition: background 0.12s;
    `;
    handle.appendChild(bar);

    handle.addEventListener("mouseenter", () => {
        bar.style.background = theme.handleHover;
    });
    handle.addEventListener("mouseleave", () => {
        bar.style.background = theme.handleIdle;
    });

    handle.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const startY = ev.clientY;
        const shiftAll = Boolean(ev.shiftKey);
        handle.setPointerCapture?.(ev.pointerId);

        const onMove = (mv) => {
            mv.preventDefault();
            mv.stopPropagation();
            onResizeDelta(mv.clientY - startY, shiftAll, false);
        };
        const onUp = (up) => {
            up.preventDefault();
            up.stopPropagation();
            onResizeDelta(up.clientY - startY, shiftAll, true);
            window.removeEventListener("pointermove", onMove, true);
            window.removeEventListener("pointerup", onUp, true);
            window.removeEventListener("pointercancel", onUp, true);
        };

        window.addEventListener("pointermove", onMove, true);
        window.addEventListener("pointerup", onUp, true);
        window.addEventListener("pointercancel", onUp, true);
    });

    return handle;
}

// =========================================================================
// In-App Modal Helpers
// =========================================================================

function showPromptListConfirmModal({ title, message, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false, dialogType = null }) {
    try {
        const dlg = app?.extensionManager?.dialog;
        if (dlg && typeof dlg.confirm === "function") {
            const resolvedType = dialogType || (danger ? "delete" : "default");
            return Promise.resolve(
                dlg.confirm({
                    title: title || "Confirm",
                    message: message || "",
                    type: resolvedType,
                })
            ).then((res) => Boolean(res));
        }
    } catch {}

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
            font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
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
        btnOk.style.cssText = danger
            ? `height:28px;padding:0 12px;background:#4c1d24;color:#fecdd3;border:1px solid #ef4444;border-radius:5px;font-size:11px;font-weight:700;cursor:pointer;`
            : `height:28px;padding:0 12px;background:#1e3a5f;color:#e0f2fe;border:1px solid #38bdf8;border-radius:5px;font-size:11px;font-weight:700;cursor:pointer;`;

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
        btnCancel.addEventListener("click", (ev) => { ev.stopPropagation(); cleanup(false); });
        btnOk.addEventListener("click", (ev) => { ev.stopPropagation(); cleanup(true); });

        btnRow.append(btnCancel, btnOk);
        card.append(h, body, btnRow);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
        window.addEventListener("keydown", onKey, true);
        try { btnCancel.focus(); } catch {}
    });
}

function showNewFileModal({ defaultName = "prompts", defaultExt = ".txt" }) {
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
            font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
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
        h.textContent = "Save New Prompt List (Tab-Separated)";
        h.style.cssText = "font-size:13px;font-weight:700;color:#f8fafc;";

        const row = document.createElement("div");
        row.style.cssText = "display:flex;gap:6px;align-items:center;";

        const nameInp = document.createElement("input");
        nameInp.type = "text";
        nameInp.value = defaultName;
        nameInp.placeholder = "filename";
        nameInp.style.cssText = `
            flex: 1 1 auto;
            min-width: 0;
            height: 28px;
            padding: 0 8px;
            background: #0d1118;
            color: #f1f5f9;
            border: 1px solid #475569;
            border-radius: 5px;
            font-size: 12px;
            outline: none;
        `;

        const extSel = document.createElement("select");
        extSel.style.cssText = `
            height: 28px;
            padding: 0 8px;
            background: #0d1118;
            color: #f1f5f9;
            border: 1px solid #475569;
            border-radius: 5px;
            font-size: 12px;
            cursor: pointer;
        `;
        for (const ext of [".txt", ".tsv"]) {
            const o = document.createElement("option");
            o.value = ext;
            o.textContent = ext;
            o.style.background = "#14181f";
            extSel.appendChild(o);
        }
        extSel.value = defaultExt === ".tsv" ? ".tsv" : ".txt";
        row.append(nameInp, extSel);

        const hint = document.createElement("div");
        hint.textContent = "Format: Title [TAB] Prompt #0 ... ([TAB] __RESULTS__ [TAB] Result #0 ...)";
        hint.style.cssText = "font-size:10px;color:#94a3b8;";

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
        const btnOk = document.createElement("button");
        btnOk.type = "button";
        btnOk.textContent = "Save";
        btnOk.style.cssText = `
            height: 28px;
            padding: 0 14px;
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
            resolve(val);
        };
        const submit = () => {
            const nm = nameInp.value.trim();
            if (!nm) {
                nameInp.focus();
                return;
            }
            cleanup({ name: nm, ext: extSel.value });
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
            if (ev.target === overlay) cleanup(false);
        });
        card.addEventListener("pointerdown", (ev) => ev.stopPropagation());
        nameInp.addEventListener("keydown", (ev) => ev.stopPropagation());
        btnCancel.addEventListener("click", (ev) => { ev.stopPropagation(); cleanup(null); });
        btnOk.addEventListener("click", (ev) => { ev.stopPropagation(); submit(); });

        btnRow.append(btnCancel, btnOk);
        card.append(h, row, hint, btnRow);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
        window.addEventListener("keydown", onKey, true);
        try {
            nameInp.focus();
            nameInp.select();
        } catch {}
    });
}

// =========================================================================
// Hub Node UI
// =========================================================================

let _jvxPromptVueStyleInjected = false;
function ensurePromptVueDomFixStyles() {
    if (typeof document === "undefined") return;
    if (!document.getElementById("jvx-prompt-list-io-btn-styles")) {
        const ioStyle = document.createElement("style");
        ioStyle.id = "jvx-prompt-list-io-btn-styles";
        ioStyle.textContent = `
            .jvx-prompt-hub-root .jvx-prompt-io-btn {
                background: #1a2636 !important;
                color: #7dd3fc !important;
                border: 1px solid #38bdf8 !important;
            }
            .jvx-prompt-hub-root .jvx-prompt-io-btn:hover {
                background: #1f3147 !important;
                color: #bae6fd !important;
                border-color: #7dd3fc !important;
            }
        `;
        document.head.appendChild(ioStyle);
    }
    if (_jvxPromptVueStyleInjected) return;
    if (document.getElementById("jvx-vue-dom-fix-styles")) {
        _jvxPromptVueStyleInjected = true;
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
    _jvxPromptVueStyleInjected = true;
}

function attachPromptListHubUI(node) {
    ensurePromptVueDomFixStyles();
    if (!node || node.__jvxPromptHubAttached) return;
    node.__jvxPromptHubAttached = true;

    const state = loadHubState(node);
    node.__jvxHubState = state;

    hideNativeWidget(getWidget(node, "count"));
    hideNativeWidget(getWidget(node, "channel"));
    hideNativeWidget(getWidget(node, "hub_state"));

    const root = document.createElement("div");
    root.className = "jvx-prompt-hub-root";
    root.dataset.jvxDomRoot = "1";
    root.style.cssText = `
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 4px 2px 2px 2px;
        color: #e2f2e8;
        font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
        font-size: 11px;
        overflow: hidden;
    `;

    const handleHubWheel = (e) => {
        if (!root.isConnected || !e.target || !root.contains(e.target)) return;

        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= 16;
        else if (e.deltaMode === 2) dy *= 120;

        const ta = typeof e.target.closest === "function" ? e.target.closest("textarea") : null;
        if (ta && root.contains(ta)) {
            const canScrollDown = dy > 0 && ta.scrollTop + ta.clientHeight < ta.scrollHeight - 1;
            const canScrollUp = dy < 0 && ta.scrollTop > 0;
            if (canScrollDown || canScrollUp) {
                ta.scrollTop += dy;
                return;
            }
        }
        if (listWrap && listWrap.scrollHeight > listWrap.clientHeight + 1) {
            listWrap.scrollTop += dy;
        }
    };

    window.addEventListener("wheel", handleHubWheel, { passive: false, capture: true });
    root.addEventListener("wheel", handleHubWheel, { passive: false, capture: true });

    // Top control bar
    const topBar = document.createElement("div");
    topBar.style.cssText = `
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 5px 7px;
        border-radius: 5px;
        flex-shrink: 0;
    `;

    const mkLabel = (txt) => {
        const s = document.createElement("span");
        s.textContent = txt;
        s.style.cssText = "color:#9ab5a3;font-size:10px;font-weight:600;";
        return s;
    };

    const toggleSlotsBtn = document.createElement("button");
    toggleSlotsBtn.type = "button";
    toggleSlotsBtn.className = "jvx-prompt-io-btn";
    toggleSlotsBtn.title = "Collapse / expand I/O slots";
    toggleSlotsBtn.style.cssText = `
        padding: 3px 7px;
        background: #1a2636;
        color: #7dd3fc;
        border: 1px solid #38bdf8;
        border-radius: 4px;
        font-size: 9.5px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
    `;
    toggleSlotsBtn.addEventListener("pointerdown", (e) => e.stopPropagation());

    const countInput = document.createElement("input");
    countInput.type = "number";
    countInput.min = "1";
    countInput.max = String(MAX_SLOTS);
    countInput.step = "1";
    countInput.value = String(state.count);
    countInput.style.cssText = `
        width: 46px;
        padding: 2px 5px;
        border-radius: 4px;
        font-size: 11px;
        text-align: center;
        color: #eefbf3;
    `;

    const chanInput = document.createElement("input");
    chanInput.type = "text";
    chanInput.value = state.channel;
    chanInput.placeholder = "default";
    chanInput.style.cssText = `
        width: 82px;
        padding: 2px 6px;
        border-radius: 4px;
        font-size: 11px;
        color: #eefbf3;
    `;

    const layoutBtn = document.createElement("button");
    layoutBtn.type = "button";
    layoutBtn.title = "Toggle Stack (vertical) / Side (right result) layout";
    layoutBtn.style.cssText = `
        padding: 3px 7px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
    `;

    const fitBtn = document.createElement("button");
    fitBtn.type = "button";
    fitBtn.title = "Auto-fit all prompt/result boxes evenly to window height";
    fitBtn.style.cssText = `
        padding: 3px 7px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
    `;

    const useLlmBtn = document.createElement("button");
    useLlmBtn.type = "button";
    useLlmBtn.title = "Toggle use_llm output (ON: run LLM / OFF: skip LLM via Switch & reuse saved Results)";
    useLlmBtn.style.cssText = `
        padding: 3px 7px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 700;
        cursor: pointer;
    `;
    useLlmBtn.addEventListener("pointerdown", (e) => e.stopPropagation());

    const toggleResBtn = document.createElement("button");
    toggleResBtn.type = "button";
    toggleResBtn.style.cssText = `
        padding: 3px 8px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
    `;

    const fileToggleBtn = document.createElement("button");
    fileToggleBtn.type = "button";
    fileToggleBtn.title = "Open / close Tab-Separated (.txt / .tsv) Prompt File I/O bar";
    fileToggleBtn.style.cssText = `
        padding: 3px 7px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
    `;

    const clearAllBtn = document.createElement("button");
    clearAllBtn.type = "button";
    clearAllBtn.textContent = "Clear All";
    clearAllBtn.title = "Clear all prompts and LLM results (slot labels are preserved)";
    clearAllBtn.style.cssText = `
        margin-left: auto;
        padding: 3px 7px;
        border-radius: 4px;
        border: 1px solid #4f3640;
        background: #2b1d23;
        color: #f4bccb;
        font-size: 10px;
        cursor: pointer;
    `;
    clearAllBtn.addEventListener("pointerdown", (e) => e.stopPropagation());

    topBar.append(
        toggleSlotsBtn,
        mkLabel("Count"),
        countInput,
        mkLabel("Ch"),
        chanInput,
        layoutBtn,
        fitBtn,
        useLlmBtn,
        toggleResBtn,
        fileToggleBtn,
        clearAllBtn
    );

    // Collapsible Tab-Separated (.txt / .tsv) Prompt File I/O Bar
    const fileBar = document.createElement("div");
    fileBar.style.cssText = `
        display: none;
        flex-direction: column;
        gap: 5px;
        padding: 6px 7px;
        border-radius: 5px;
        flex-shrink: 0;
    `;

    const mkFileRow = () => {
        const r = document.createElement("div");
        r.style.cssText = "display:flex;align-items:center;gap:5px;min-width:0;";
        return r;
    };

    const mkFileLbl = (txt) => {
        const s = document.createElement("span");
        s.textContent = txt;
        s.style.cssText = "width:30px;flex-shrink:0;font-size:9.5px;font-weight:600;";
        return s;
    };

    const mkFileBtn = (txt, title) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = txt;
        if (title) b.title = title;
        b.style.cssText = `
            padding: 2px 7px;
            border-radius: 4px;
            font-size: 10px;
            font-weight: 600;
            cursor: pointer;
            white-space: nowrap;
            flex-shrink: 0;
        `;
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        return b;
    };

    // Row 1: File selector, refresh, delete
    const fileRow1 = mkFileRow();
    const lblFile = mkFileLbl("File");
    const fileSelect = document.createElement("select");
    fileSelect.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        padding: 2px 6px;
        border-radius: 4px;
        font-size: 10.5px;
        color: #eefbf3;
        cursor: pointer;
    `;
    fileSelect.addEventListener("pointerdown", (e) => e.stopPropagation());
    const fileRefreshBtn = mkFileBtn("↻", "Refresh file list");
    const fileDeleteBtn = mkFileBtn("🗑 Del", "Delete selected file");
    fileDeleteBtn.style.border = "1px solid #57333d";
    fileDeleteBtn.style.background = "#2b1d23";
    fileDeleteBtn.style.color = "#f4bccb";
    fileRow1.append(lblFile, fileSelect, fileRefreshBtn, fileDeleteBtn);

    // Row 2: Entry (Title) selector + Load
    const fileRow2 = mkFileRow();
    const lblEntry = mkFileLbl("Row");
    const rowSelect = document.createElement("select");
    rowSelect.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        padding: 2px 6px;
        border-radius: 4px;
        font-size: 10.5px;
        color: #eefbf3;
        cursor: pointer;
    `;
    rowSelect.addEventListener("pointerdown", (e) => e.stopPropagation());
    const rowLoadBtn = mkFileBtn("Load", "Load selected row into Prompt & LLM Result boxes (auto-adjusts Count)");
    const rowDeleteBtn = mkFileBtn("🗑 Del", "Delete selected row from file");
    rowDeleteBtn.style.border = "1px solid #57333d";
    rowDeleteBtn.style.background = "#2b1d23";
    rowDeleteBtn.style.color = "#f4bccb";
    fileRow2.append(lblEntry, rowSelect, rowLoadBtn, rowDeleteBtn);

    // Row 3: Title input + Append + Rewrite + Save New
    const fileRow3 = mkFileRow();
    const lblTitle = mkFileLbl("Title");
    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.value = state.fileTitle || "";
    titleInput.placeholder = "Row title (col 1)...";
    titleInput.spellcheck = false;
    titleInput.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        padding: 2px 6px;
        border-radius: 4px;
        font-size: 10.5px;
        color: #eefbf3;
        outline: none;
    `;
    titleInput.addEventListener("pointerdown", (e) => e.stopPropagation());
    titleInput.addEventListener("keydown", (e) => e.stopPropagation());
    const appendFileBtn = mkFileBtn("+ Append", "Append current prompts & LLM results as a new TSV row to selected file");
    const rewriteFileBtn = mkFileBtn("Rewrite", "Overwrite selected row with current title, prompts & LLM results");
    const saveNewFileBtn = mkFileBtn("Save New", "Save current prompts & LLM results to a new .txt / .tsv file");
    fileRow3.append(lblTitle, titleInput, appendFileBtn, rewriteFileBtn, saveNewFileBtn);

    fileBar.append(fileRow1, fileRow2, fileRow3);

    const listWrap = document.createElement("div");
    listWrap.style.cssText = `
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding-right: 3px;
    `;

    root.append(topBar, fileBar, listWrap);

    function applyTopBarTheme() {
        const t = UI_THEME;
        topBar.style.background = t.barBg;
        topBar.style.border = `1px solid ${t.barBorder}`;

        countInput.style.background = t.inputBg;
        countInput.style.border = `1px solid ${t.inputBorder}`;

        chanInput.style.background = t.inputBg;
        chanInput.style.border = `1px solid ${t.inputBorder}`;

        const isSide = state.layout === "side";
        layoutBtn.textContent = isSide ? "⇆ Side" : "⇅ Stack";
        layoutBtn.style.background = isSide ? t.btnOnBg : t.btnBg;
        layoutBtn.style.border = `1px solid ${isSide ? t.btnOnBorder : t.btnBorder}`;
        layoutBtn.style.color = t.btnText;

        const isFit = Boolean(state.fitWindow);
        fitBtn.textContent = isFit ? "⤢ Fit: ON" : "⤢ Fit: OFF";
        fitBtn.style.background = isFit ? t.btnOnBg : t.btnBg;
        fitBtn.style.border = `1px solid ${isFit ? t.btnOnBorder : t.btnBorder}`;
        fitBtn.style.color = t.btnText;

        const isLlmOn = Boolean(state.useLlm);
        useLlmBtn.textContent = isLlmOn ? "⚡ LLM: ON" : "⚡ LLM: OFF";
        useLlmBtn.style.background = isLlmOn ? t.btnOnBg : t.btnBg;
        useLlmBtn.style.border = `1px solid ${isLlmOn ? t.btnOnBorder : t.btnBorder}`;
        useLlmBtn.style.color = isLlmOn ? t.labelColor : t.resLabel;

        toggleResBtn.textContent = state.showResults ? "▾ LLM Results: ON" : "▸ LLM Results: OFF";
        toggleResBtn.style.background = state.showResults ? t.btnOnBg : t.btnBg;
        toggleResBtn.style.border = `1px solid ${state.showResults ? t.btnOnBorder : t.btnBorder}`;
        toggleResBtn.style.color = t.btnText;

        const isFileOpen = Boolean(state.showFileBar);
        fileToggleBtn.textContent = isFileOpen ? "▾ File" : "▸ File";
        fileToggleBtn.style.background = isFileOpen ? t.btnOnBg : t.btnBg;
        fileToggleBtn.style.border = `1px solid ${isFileOpen ? t.btnOnBorder : t.btnBorder}`;
        fileToggleBtn.style.color = t.btnText;

        fileBar.style.display = isFileOpen ? "flex" : "none";
        fileBar.style.background = t.barBg;
        fileBar.style.border = `1px solid ${t.barBorder}`;
        for (const l of [lblFile, lblEntry, lblTitle]) {
            l.style.color = t.resLabel;
        }
        for (const el of [fileSelect, rowSelect, titleInput]) {
            el.style.background = t.inputBg;
            el.style.border = `1px solid ${t.inputBorder}`;
        }
        for (const b of [fileRefreshBtn, rowLoadBtn, appendFileBtn, rewriteFileBtn, saveNewFileBtn]) {
            b.style.background = t.btnBg;
            b.style.border = `1px solid ${t.btnBorder}`;
            b.style.color = t.btnText;
        }
    }

    function persistAndSyncReturn() {
        saveHubState(node, state);
        refreshAllReturnNodes(false);
        node.setDirtyCanvas?.(true, true);
    }

    function getScaledBoxH(baseH) {
        const rawBase = clamp(parseInt(baseH || DEFAULT_PROMPT_H, 10) || DEFAULT_PROMPT_H, MIN_BOX_H, MAX_BOX_H);
        const scale = clamp(Number(state.boxScale ?? 1.0) || 1.0, 0.5, 4.0);
        return clamp(Math.round(rawBase * scale), MIN_BOX_H, MAX_BOX_H);
    }

    function applyBoxScaleToDom() {
        const scale = clamp(Number(state.boxScale ?? 1.0) || 1.0, 0.5, 4.0);
        listWrap.style.setProperty("--jvx-box-scale", String(scale));
    }

    function exitFitWindowForManualResize() {
        if (!state.fitWindow) return;
        const scale = clamp(Number(state.boxScale ?? 1.0) || 1.0, 0.5, 4.0);
        const cards = listWrap.children;
        for (let c = 0; c < cards.length; c++) {
            const cardEl = cards[c];
            cardEl.style.flex = "";
            cardEl.style.minHeight = "";
            cardEl.style.flexShrink = "0";
            cardEl.querySelectorAll("[data-jvx-fit-pane='1']").forEach((paneEl) => {
                paneEl.style.flex = "";
                paneEl.style.minHeight = "";
            });
            cardEl.querySelectorAll("textarea[data-role='prompt'], textarea[data-role='result']").forEach((taEl) => {
                const curH = clamp(Math.round(taEl.getBoundingClientRect().height || DEFAULT_PROMPT_H), MIN_BOX_H, MAX_BOX_H);
                const baseH = clamp(Math.round(curH / scale), MIN_BOX_H, MAX_BOX_H);
                taEl.dataset.baseH = String(baseH);
                taEl.style.flex = "";
                taEl.style.minHeight = "";
                taEl.style.setProperty("--base-h", `${baseH}px`);
                taEl.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                if (state.items[c]) {
                    if (taEl.dataset.role === "prompt") state.items[c].promptH = baseH;
                    else state.items[c].resultH = baseH;
                }
            });
        }
        state.fitWindow = false;
        applyTopBarTheme();
    }

    function renderList() {
        ensureItemCount(state, state.count);
        applyTopBarTheme();
        const t = UI_THEME;
        listWrap.innerHTML = "";
        applyBoxScaleToDom();

        for (let i = 0; i < state.count; i++) {
            const item = state.items[i];
            const defLabel = getDefaultSlotLabel(i);

            const isFit = Boolean(state.fitWindow);
            const card = document.createElement("div");
            card.style.cssText = `
                display: flex;
                flex-direction: column;
                gap: 4px;
                padding: 6px 6px 2px 6px;
                border-radius: 5px;
                background: ${t.cardBg};
                border: 1px solid ${t.cardBorder};
                contain: layout style;
                ${isFit ? "flex: 1 1 0%; min-height: 0;" : "flex-shrink: 0;"}
            `;

            const header = document.createElement("div");
            header.style.cssText = `
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                font-size: 10px;
            `;

            const labelInput = document.createElement("input");
            labelInput.type = "text";
            labelInput.value = item.label || "";
            labelInput.placeholder = defLabel;
            labelInput.title = "Click to rename this prompt slot";
            labelInput.spellcheck = false;
            labelInput.style.cssText = `
                flex: 1 1 auto;
                min-width: 80px;
                max-width: 240px;
                padding: 1px 5px;
                border-radius: 3px;
                border: 1px solid transparent;
                background: transparent;
                color: ${t.labelColor};
                font-family: inherit;
                font-size: 11px;
                font-weight: 700;
                outline: none;
            `;
            labelInput.addEventListener("focus", () => {
                labelInput.style.background = t.inputBg;
                labelInput.style.borderColor = t.inputFocus;
            });
            labelInput.addEventListener("blur", () => {
                labelInput.style.background = "transparent";
                labelInput.style.borderColor = "transparent";
            });
            labelInput.addEventListener("input", () => {
                item.label = labelInput.value;
                persistAndSyncReturn();
            });
            labelInput.addEventListener("keydown", (e) => e.stopPropagation());
            labelInput.addEventListener("pointerdown", (e) => e.stopPropagation());

            const isSideWithResults = state.layout === "side" && state.showResults;

            const rightMeta = document.createElement("div");
            rightMeta.style.cssText = "display:flex;align-items:center;gap:6px;flex-shrink:0;";

            const charCount = document.createElement("span");
            charCount.style.cssText = `color:${t.resLabel};font-weight:400;font-size:9px;`;
            charCount.textContent = `${(item.prompt || "").length} chars`;
            if (!isSideWithResults) {
                rightMeta.appendChild(charCount);
            }

            let copyPrevBtn = null;
            if (i > 0) {
                copyPrevBtn = document.createElement("button");
                copyPrevBtn.type = "button";
                copyPrevBtn.title = "Copy prompt from previous slot (Shift+Click: append)";
                copyPrevBtn.style.cssText = `
                    display: inline-flex;
                    align-items: center;
                    gap: 3px;
                    padding: 1px 6px;
                    font-size: 9px;
                    line-height: 1.2;
                    border-radius: 3px;
                    border: 1px solid ${t.btnBorder};
                    background: ${t.btnBg};
                    color: ${t.btnText};
                    cursor: pointer;
                `;
                const iconSpan = document.createElement("span");
                iconSpan.style.cssText = "display:inline-flex;align-items:center;flex-shrink:0;";
                iconSpan.innerHTML = `<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8.5" rx="1.4"/><path d="M10.5 5.5V3.4A1.4 1.4 0 0 0 9.1 2H3.9A1.4 1.4 0 0 0 2.5 3.4v5.7a1.4 1.4 0 0 0 1.4 1.4h1.6"/></svg>`;
                const btnTextSpan = document.createElement("span");
                btnTextSpan.textContent = "Copy Prev";
                copyPrevBtn.append(iconSpan, btnTextSpan);

                let copyPrevTimer = null;
                copyPrevBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                copyPrevBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    const prevTxt = state.items[i - 1]?.prompt || "";
                    if (copyPrevTimer) clearTimeout(copyPrevTimer);
                    if (!prevTxt) {
                        btnTextSpan.textContent = "Empty";
                        copyPrevTimer = setTimeout(() => {
                            btnTextSpan.textContent = "Copy Prev";
                            copyPrevTimer = null;
                        }, 800);
                        return;
                    }
                    const nextTxt = e.shiftKey && item.prompt
                        ? `${item.prompt}\n${prevTxt}`
                        : prevTxt;
                    item.prompt = nextTxt;
                    if (promptTa) {
                        promptTa.value = nextTxt;
                    }
                    charCount.textContent = `${nextTxt.length} chars`;
                    saveHubState(node, state);
                    node.setDirtyCanvas?.(true, true);
                    btnTextSpan.textContent = e.shiftKey ? "Appended!" : "Copied!";
                    copyPrevTimer = setTimeout(() => {
                        btnTextSpan.textContent = "Copy Prev";
                        copyPrevTimer = null;
                    }, 900);
                });
                if (!isSideWithResults) {
                    rightMeta.appendChild(copyPrevBtn);
                }
            }

            let copyBtn = null;
            if (state.showResults) {
                copyBtn = document.createElement("button");
                copyBtn.type = "button";
                copyBtn.title = "Copy LLM Result to clipboard";
                copyBtn.style.cssText = `
                    display: inline-flex;
                    align-items: center;
                    gap: 3px;
                    padding: 1px 6px;
                    font-size: 9px;
                    line-height: 1.2;
                    border-radius: 3px;
                    border: 1px solid ${t.btnBorder};
                    background: ${t.btnBg};
                    color: ${t.btnText};
                    cursor: pointer;
                `;
                const resIconSpan = document.createElement("span");
                resIconSpan.style.cssText = "display:inline-flex;align-items:center;flex-shrink:0;";
                resIconSpan.innerHTML = `<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8.5" rx="1.4"/><path d="M10.5 5.5V3.4A1.4 1.4 0 0 0 9.1 2H3.9A1.4 1.4 0 0 0 2.5 3.4v5.7a1.4 1.4 0 0 0 1.4 1.4h1.6"/></svg>`;
                const resBtnTextSpan = document.createElement("span");
                resBtnTextSpan.textContent = "Copy Result";
                copyBtn.append(resIconSpan, resBtnTextSpan);

                let copyResTimer = null;
                copyBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                copyBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    const txt = item.result || "";
                    if (copyResTimer) clearTimeout(copyResTimer);
                    if (navigator.clipboard && txt) {
                        navigator.clipboard.writeText(txt).catch(() => {});
                        resBtnTextSpan.textContent = "Copied!";
                        copyResTimer = setTimeout(() => {
                            resBtnTextSpan.textContent = "Copy Result";
                            copyResTimer = null;
                        }, 900);
                    }
                });
            }

            header.append(labelInput, rightMeta);
            card.appendChild(header);

            // Prompt pane
            const promptPane = document.createElement("div");
            promptPane.dataset.jvxFitPane = "1";
            promptPane.style.cssText = isSideWithResults
                ? "display:flex;flex-direction:column;gap:2px;min-width:0;min-height:0;height:100%;"
                : (isFit
                    ? "display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 0%;min-height:0;"
                    : "display:flex;flex-direction:column;gap:2px;min-width:0;");

            if (isSideWithResults) {
                const promptHeaderRow = document.createElement("div");
                promptHeaderRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;min-height:17px;";
                const promptLabel = document.createElement("div");
                promptLabel.textContent = "Prompt";
                promptLabel.style.cssText = `font-size:9px;line-height:1.2;color:${t.resLabel};`;
                const promptActions = document.createElement("div");
                promptActions.style.cssText = "display:flex;align-items:center;gap:6px;flex-shrink:0;";
                promptActions.appendChild(charCount);
                if (copyPrevBtn) {
                    promptActions.appendChild(copyPrevBtn);
                }
                promptHeaderRow.append(promptLabel, promptActions);
                promptPane.appendChild(promptHeaderRow);
            }

            const initPromptBaseH = clamp(parseInt(item.promptH || DEFAULT_PROMPT_H, 10) || DEFAULT_PROMPT_H, MIN_BOX_H, MAX_BOX_H);
            const promptTa = document.createElement("textarea");
            promptTa.value = item.prompt || "";
            promptTa.placeholder = `${getSlotDisplayLabel(item, i)}...`;
            promptTa.spellcheck = false;
            promptTa.dataset.role = "prompt";
            promptTa.dataset.baseH = String(initPromptBaseH);
            promptTa.style.setProperty("--base-h", `${initPromptBaseH}px`);
            promptTa.style.cssText = `
                --base-h: ${initPromptBaseH}px;
                box-sizing: border-box;
                width: 100%;
                ${isFit
                    ? `flex: 1 1 0%; min-height: ${MIN_BOX_H}px; height: auto;`
                    : `height: clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px);`}
                resize: none;
                padding: 5px 7px;
                border-radius: 4px;
                border: 1px solid ${t.inputBorder};
                background: ${t.inputBg};
                color: #eef6f0;
                font-family: inherit;
                font-size: 11px;
                line-height: 1.4;
                outline: none;
            `;
            promptTa.addEventListener("input", () => {
                item.prompt = promptTa.value;
                charCount.textContent = `${item.prompt.length} chars`;
                saveHubState(node, state);
            });
            promptTa.addEventListener("keydown", (e) => e.stopPropagation());
            promptPane.appendChild(promptTa);

            if (state.showResults) {
                const resPane = document.createElement("div");
                resPane.dataset.jvxFitPane = "1";
                resPane.style.cssText = isSideWithResults
                    ? "display:flex;flex-direction:column;gap:2px;min-width:0;min-height:0;height:100%;"
                    : (isFit
                        ? "display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 0%;min-height:0;"
                        : "display:flex;flex-direction:column;gap:2px;min-width:0;");

                const resHeaderRow = document.createElement("div");
                resHeaderRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;min-height:17px;";
                const resLabel = document.createElement("div");
                resLabel.textContent = "LLM Result";
                resLabel.style.cssText = `font-size:9px;line-height:1.2;color:${t.resLabel};`;
                resHeaderRow.appendChild(resLabel);
                if (copyBtn) {
                    resHeaderRow.appendChild(copyBtn);
                }
                resPane.appendChild(resHeaderRow);

                const initResBaseH = clamp(parseInt(item.resultH || DEFAULT_RESULT_H, 10) || DEFAULT_RESULT_H, MIN_BOX_H, MAX_BOX_H);
                const resTa = document.createElement("textarea");
                resTa.value = item.result || "";
                resTa.placeholder = "(LLM result — editable, falls back to Prompt when empty)";
                resTa.spellcheck = false;
                resTa.dataset.role = "result";
                resTa.dataset.baseH = String(initResBaseH);
                resTa.style.cssText = `
                    --base-h: ${initResBaseH}px;
                    box-sizing: border-box;
                    width: 100%;
                    ${isFit
                        ? `flex: 1 1 0%; min-height: ${MIN_BOX_H}px; height: auto;`
                        : `height: clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px);`}
                    resize: none;
                    padding: 5px 7px;
                    border-radius: 4px;
                    border: 1px dashed ${t.resBorder};
                    background: ${t.resBg};
                    color: ${t.resText};
                    font-family: inherit;
                    font-size: 11px;
                    line-height: 1.4;
                    outline: none;
                `;
                resTa.addEventListener("input", () => {
                    item.result = resTa.value;
                    saveHubState(node, state);
                });
                resTa.addEventListener("keydown", (e) => e.stopPropagation());
                resPane.appendChild(resTa);

                if (isSideWithResults) {
                    const equalBaseH = Math.max(
                        MIN_BOX_H,
                        parseInt(item.resultH || DEFAULT_RESULT_H, 10) || DEFAULT_RESULT_H,
                        parseInt(item.promptH || DEFAULT_PROMPT_H, 10) || DEFAULT_PROMPT_H
                    );
                    item.promptH = equalBaseH;
                    item.resultH = equalBaseH;
                    promptTa.dataset.baseH = String(equalBaseH);
                    resTa.dataset.baseH = String(equalBaseH);
                    const equalDispH = getScaledBoxH(equalBaseH);
                    promptTa.style.setProperty("--base-h", `${equalBaseH}px`);
                    resTa.style.setProperty("--base-h", `${equalBaseH}px`);

                    const rowGrid = document.createElement("div");
                    rowGrid.dataset.jvxFitPane = "1";
                    rowGrid.style.cssText = isFit
                        ? "display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:stretch;flex:1 1 0%;min-height:0;"
                        : "display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:stretch;";
                    rowGrid.append(promptPane, resPane);

                    const curScale = clamp(Number(state.boxScale ?? 1.0) || 1.0, 0.5, 4.0);
                    let baseSharedDispH = equalDispH;
                    const sharedHandle = createResizeHandle(t, (dy, shiftAll, isEnd) => {
                        exitFitWindowForManualResize();
                        const nextDispH = clamp(Math.round(baseSharedDispH + dy), MIN_BOX_H, MAX_BOX_H);
                        const nextBaseH = clamp(Math.round(nextDispH / curScale), MIN_BOX_H, MAX_BOX_H);
                        if (shiftAll) {
                            for (let k = 0; k < state.items.length; k++) {
                                state.items[k].promptH = nextBaseH;
                                state.items[k].resultH = nextBaseH;
                            }
                            listWrap.querySelectorAll("textarea[data-role='prompt'], textarea[data-role='result']").forEach((el) => {
                                el.dataset.baseH = String(nextBaseH);
                                el.style.setProperty("--base-h", `${nextBaseH}px`);
                                el.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                            });
                        } else {
                            item.promptH = nextBaseH;
                            item.resultH = nextBaseH;
                            promptTa.dataset.baseH = String(nextBaseH);
                            resTa.dataset.baseH = String(nextBaseH);
                            promptTa.style.setProperty("--base-h", `${nextBaseH}px`);
                            resTa.style.setProperty("--base-h", `${nextBaseH}px`);
                            promptTa.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                            resTa.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                        }
                        if (isEnd) {
                            baseSharedDispH = nextDispH;
                            saveHubState(node, state);
                        }
                    });
                    sharedHandle.style.marginTop = "2px";
                    sharedHandle.style.paddingBottom = "2px";

                    card.append(rowGrid, sharedHandle);
                } else {
                    const curScaleStack = clamp(Number(state.boxScale ?? 1.0) || 1.0, 0.5, 4.0);
                    let basePromptDispH = getScaledBoxH(item.promptH || DEFAULT_PROMPT_H);
                    const promptHandle = createResizeHandle(t, (dy, shiftAll, isEnd) => {
                        exitFitWindowForManualResize();
                        const nextDispH = clamp(Math.round(basePromptDispH + dy), MIN_BOX_H, MAX_BOX_H);
                        const nextBaseH = clamp(Math.round(nextDispH / curScaleStack), MIN_BOX_H, MAX_BOX_H);
                        if (shiftAll) {
                            for (let k = 0; k < state.items.length; k++) {
                                state.items[k].promptH = nextBaseH;
                            }
                            listWrap.querySelectorAll("textarea[data-role='prompt']").forEach((el) => {
                                el.dataset.baseH = String(nextBaseH);
                                el.style.setProperty("--base-h", `${nextBaseH}px`);
                                el.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                            });
                        } else {
                            item.promptH = nextBaseH;
                            promptTa.dataset.baseH = String(nextBaseH);
                            promptTa.style.setProperty("--base-h", `${nextBaseH}px`);
                            promptTa.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                        }
                        if (isEnd) {
                            basePromptDispH = nextDispH;
                            saveHubState(node, state);
                        }
                    });
                    promptPane.appendChild(promptHandle);

                    let baseResDispH = getScaledBoxH(item.resultH || DEFAULT_RESULT_H);
                    const resHandle = createResizeHandle(t, (dy, shiftAll, isEnd) => {
                        exitFitWindowForManualResize();
                        const nextDispH = clamp(Math.round(baseResDispH + dy), MIN_BOX_H, MAX_BOX_H);
                        const nextBaseH = clamp(Math.round(nextDispH / curScaleStack), MIN_BOX_H, MAX_BOX_H);
                        if (shiftAll) {
                            for (let k = 0; k < state.items.length; k++) {
                                state.items[k].resultH = nextBaseH;
                            }
                            listWrap.querySelectorAll("textarea[data-role='result']").forEach((el) => {
                                el.dataset.baseH = String(nextBaseH);
                                el.style.setProperty("--base-h", `${nextBaseH}px`);
                                el.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                            });
                        } else {
                            item.resultH = nextBaseH;
                            resTa.dataset.baseH = String(nextBaseH);
                            resTa.style.setProperty("--base-h", `${nextBaseH}px`);
                            resTa.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                        }
                        if (isEnd) {
                            baseResDispH = nextDispH;
                            saveHubState(node, state);
                        }
                    });
                    resPane.appendChild(resHandle);
                    card.append(promptPane, resPane);
                }
            } else {
                const curScaleSolo = clamp(Number(state.boxScale ?? 1.0) || 1.0, 0.5, 4.0);
                let basePromptSoloDispH = getScaledBoxH(item.promptH || DEFAULT_PROMPT_H);
                const promptHandle = createResizeHandle(t, (dy, shiftAll, isEnd) => {
                        exitFitWindowForManualResize();
                    const nextDispH = clamp(Math.round(basePromptSoloDispH + dy), MIN_BOX_H, MAX_BOX_H);
                    const nextBaseH = clamp(Math.round(nextDispH / curScaleSolo), MIN_BOX_H, MAX_BOX_H);
                    if (shiftAll) {
                        for (let k = 0; k < state.items.length; k++) {
                            state.items[k].promptH = nextBaseH;
                        }
                        listWrap.querySelectorAll("textarea[data-role='prompt']").forEach((el) => {
                            el.dataset.baseH = String(nextBaseH);
                            el.style.setProperty("--base-h", `${nextBaseH}px`);
                            el.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                        });
                    } else {
                        item.promptH = nextBaseH;
                        promptTa.dataset.baseH = String(nextBaseH);
                        promptTa.style.setProperty("--base-h", `${nextBaseH}px`);
                        promptTa.style.height = `clamp(${MIN_BOX_H}px, calc(var(--base-h) * var(--jvx-box-scale, 1)), ${MAX_BOX_H}px)`;
                    }
                    if (isEnd) {
                        basePromptSoloDispH = nextDispH;
                        saveHubState(node, state);
                    }
                });
                promptPane.appendChild(promptHandle);
                card.appendChild(promptPane);
            }

            listWrap.appendChild(card);
        }
    }

    countInput.addEventListener("change", () => {
        state.count = clamp(parseInt(countInput.value, 10) || 1, 1, MAX_SLOTS);
        countInput.value = String(state.count);
        persistAndSyncReturn();
        renderList();
    });
    countInput.addEventListener("keydown", (e) => e.stopPropagation());

    chanInput.addEventListener("input", () => {
        state.channel = chanInput.value.trim() || "default";
        persistAndSyncReturn();
    });
    chanInput.addEventListener("change", () => {
        state.channel = chanInput.value.trim() || "default";
        chanInput.value = state.channel;
        persistAndSyncReturn();
    });
    chanInput.addEventListener("keydown", (e) => e.stopPropagation());

    layoutBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.layout = state.layout === "side" ? "stack" : "side";
        if (state.layout === "side" && isSizePair(node.size) && node.size[0] < 720) {
            node.size[0] = 760;
            if (typeof node.setSize === "function") {
                node.setSize([node.size[0], node.size[1]]);
            }
        }
        saveHubState(node, state);
        renderList();
        if (state.fitWindow) requestAnimationFrame(() => applyBoxScaleToDom());
        node.setDirtyCanvas?.(true, true);
    });

    fitBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.fitWindow = !state.fitWindow;
        saveHubState(node, state);
        renderList();
        node.setDirtyCanvas?.(true, true);
    });

    useLlmBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.useLlm = !state.useLlm;
        saveHubState(node, state);
        applyTopBarTheme();
        node.setDirtyCanvas?.(true, true);
    });

    toggleResBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.showResults = !state.showResults;
        saveHubState(node, state);
        renderList();
    });

    clearAllBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const hasAnyText = state.items.some((it) => (it?.prompt || "") !== "" || (it?.result || "") !== "");
        if (!hasAnyText) return;
        const ok = await showPromptListConfirmModal({
            title: "Clear All Prompts & Results?",
            message: "Clear all prompt inputs and LLM results across all slots?\n(Slot labels and count will be preserved.)",
            confirmLabel: "Clear All",
            cancelLabel: "Cancel",
            danger: true,
            dialogType: "default",
        });
        if (!ok) return;
        for (const it of state.items) {
            it.prompt = "";
            it.result = "";
        }
        saveHubState(node, state);
        renderList();
        node.setDirtyCanvas?.(true, true);
    });

    // =========================================================================
    // Tab-Separated (.txt / .tsv) File I/O Logic
    // =========================================================================
    let loadedFileRows = [];
    const btnFlashTimers = new WeakMap();

    function flashFileBtn(btn, msg, origText, ms = 950) {
        const prevT = btnFlashTimers.get(btn);
        if (prevT) clearTimeout(prevT);
        btn.textContent = msg;
        const tid = setTimeout(() => {
            btn.textContent = origText;
            btnFlashTimers.delete(btn);
        }, ms);
        btnFlashTimers.set(btn, tid);
    }

    function getCurrentPromptsList() {
        ensureItemCount(state, state.count);
        const out = [];
        for (let k = 0; k < state.count; k++) {
            out.push(String(state.items[k]?.prompt || ""));
        }
        return out;
    }

    function getCurrentResultsList() {
        if (!state.showResults) return [];
        ensureItemCount(state, state.count);
        const out = [];
        for (let k = 0; k < state.count; k++) {
            out.push(String(state.items[k]?.result || ""));
        }
        return out;
    }

    function populateRowSelect(rows, preferredIndex = 0) {
        loadedFileRows = Array.isArray(rows) ? rows : [];
        rowSelect.innerHTML = "";
        if (loadedFileRows.length === 0) {
            const o = document.createElement("option");
            o.value = "";
            o.textContent = "(No rows)";
            o.style.background = "#14181f";
            rowSelect.appendChild(o);
            rowSelect.disabled = true;
            rowLoadBtn.disabled = true;
            rowLoadBtn.style.opacity = "0.5";
            rowDeleteBtn.disabled = true;
            rowDeleteBtn.style.opacity = "0.45";
            rewriteFileBtn.disabled = true;
            rewriteFileBtn.style.opacity = "0.45";
            return;
        }
        rowSelect.disabled = false;
        rowLoadBtn.disabled = false;
        rowLoadBtn.style.opacity = "1";
        rowDeleteBtn.disabled = false;
        rowDeleteBtn.style.opacity = "1";
        rewriteFileBtn.disabled = false;
        rewriteFileBtn.style.opacity = "1";
        loadedFileRows.forEach((r, idx) => {
            const o = document.createElement("option");
            o.value = String(idx);
            const tLabel = (r.title || "").trim() || "(Untitled)";
            const pCount = Array.isArray(r.prompts) ? r.prompts.length : 0;
            const hasRes = Boolean(r.has_results) || (Array.isArray(r.results) && r.results.some((x) => String(x || "").trim() !== ""));
            o.textContent = `#${idx + 1}: ${tLabel} (${pCount}${hasRes ? " +R" : ""})`;
            o.style.background = "#14181f";
            rowSelect.appendChild(o);
        });
        const selIdx = clamp(preferredIndex, 0, loadedFileRows.length - 1);
        rowSelect.value = String(selIdx);
    }

    async function loadSelectedFileRows(fileName, preferredRowIndex = 0) {
        if (!fileName) {
            populateRowSelect([]);
            return;
        }
        try {
            const resp = await api.fetchApi(`/jvx_prompt_list/read?file=${encodeURIComponent(fileName)}`);
            if (!resp.ok) {
                populateRowSelect([]);
                return;
            }
            const data = await resp.json();
            populateRowSelect(data?.rows || [], preferredRowIndex);
        } catch (err) {
            console.warn(`[${EXT_NAME}] Failed to read prompt list file:`, err);
            populateRowSelect([]);
        }
    }

    async function refreshPromptFileList(preferredFile = null, preferredRowIndex = 0) {
        try {
            const resp = await api.fetchApi("/jvx_prompt_list/files");
            if (!resp.ok) return;
            const data = await resp.json();
            const files = Array.isArray(data?.files) ? data.files : [];
            if (data?.dir) {
                fileSelect.title = `Folder: ${data.dir}`;
            }

            const prevChoice = preferredFile !== null ? preferredFile : (state.fileName || fileSelect.value || "");
            fileSelect.innerHTML = "";

            if (files.length === 0) {
                const o = document.createElement("option");
                o.value = "";
                o.textContent = "(No .txt / .tsv files)";
                o.style.background = "#14181f";
                fileSelect.appendChild(o);
                state.fileName = "";
                fileDeleteBtn.disabled = true;
                fileDeleteBtn.style.opacity = "0.45";
                populateRowSelect([]);
                return;
            }

            fileDeleteBtn.disabled = false;
            fileDeleteBtn.style.opacity = "1";
            for (const fn of files) {
                const o = document.createElement("option");
                o.value = fn;
                o.textContent = fn;
                o.style.background = "#14181f";
                fileSelect.appendChild(o);
            }
            const chosen = files.includes(prevChoice) ? prevChoice : files[0];
            fileSelect.value = chosen;
            state.fileName = chosen;
            await loadSelectedFileRows(chosen, preferredRowIndex);
        } catch (err) {
            console.warn(`[${EXT_NAME}] Failed to list prompt files:`, err);
        }
    }

    fileToggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.showFileBar = !state.showFileBar;
        saveHubState(node, state);
        applyTopBarTheme();
        if (state.showFileBar) {
            refreshPromptFileList(state.fileName || null);
        }
        node.setDirtyCanvas?.(true, true);
    });

    fileSelect.addEventListener("change", () => {
        state.fileName = fileSelect.value || "";
        saveHubState(node, state);
        loadSelectedFileRows(state.fileName, 0);
    });

    fileRefreshBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await refreshPromptFileList(state.fileName || null);
        flashFileBtn(fileRefreshBtn, "✓", "↻", 650);
    });

    titleInput.addEventListener("input", () => {
        state.fileTitle = titleInput.value;
        saveHubState(node, state);
    });

    rowLoadBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = parseInt(rowSelect.value, 10);
        if (!Number.isFinite(idx) || idx < 0 || idx >= loadedFileRows.length) return;
        const row = loadedFileRows[idx];
        const loadedPrompts = Array.isArray(row.prompts) && row.prompts.length > 0 ? row.prompts : [""];
        const loadedResults = Array.isArray(row.results) ? row.results : [];
        const nextCount = clamp(Math.max(loadedPrompts.length, loadedResults.length), 1, MAX_SLOTS);
        state.count = nextCount;
        countInput.value = String(nextCount);
        ensureItemCount(state, nextCount);
        for (let k = 0; k < nextCount; k++) {
            state.items[k].prompt = String(loadedPrompts[k] ?? "");
            state.items[k].result = String(loadedResults[k] ?? "");
        }
        state.fileTitle = String(row.title || "");
        titleInput.value = state.fileTitle;
        persistAndSyncReturn();
        renderList();
        flashFileBtn(rowLoadBtn, "Loaded!", "Load");
    });

    rowDeleteBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const targetFile = fileSelect.value || state.fileName || "";
        const idx = parseInt(rowSelect.value, 10);
        if (!targetFile || !Number.isFinite(idx) || idx < 0 || idx >= loadedFileRows.length) return;
        const row = loadedFileRows[idx];
        const tLabel = (row?.title || "").trim() || "(Untitled)";
        const ok = await showPromptListConfirmModal({
            title: "Delete Selected Row",
            message: `Delete row #${idx + 1}: "${tLabel}" from "${targetFile}"?`,
            confirmLabel: "Delete",
            cancelLabel: "Cancel",
            danger: true,
        });
        if (!ok) return;
        try {
            const resp = await api.fetchApi("/jvx_prompt_list/delete_row", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ file: targetFile, index: idx }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) {
                flashFileBtn(rowDeleteBtn, "Error", "🗑 Del", 1100);
                return;
            }
            const nextRows = Array.isArray(data.rows) ? data.rows : [];
            const nextIdx = nextRows.length > 0 ? Math.min(idx, nextRows.length - 1) : 0;
            populateRowSelect(nextRows, nextIdx);
            flashFileBtn(rowDeleteBtn, "Deleted!", "🗑 Del");
        } catch (err) {
            console.warn(`[${EXT_NAME}] Delete row failed:`, err);
            flashFileBtn(rowDeleteBtn, "Error", "🗑 Del", 1100);
        }
    });

    async function executeSaveNewFlow() {
        const curBase = (state.fileName || "").replace(/\.(txt|tsv)$/i, "") || (state.channel || "prompts");
        const curExt = (state.fileName || "").toLowerCase().endsWith(".tsv") ? ".tsv" : ".txt";
        const res = await showNewFileModal({ defaultName: curBase, defaultExt: curExt });
        if (!res || !res.name) return;

        const titleVal = (titleInput.value || "").trim() || "Untitled";
        const prompts = getCurrentPromptsList();
        const results = getCurrentResultsList();

        try {
            let resp = await api.fetchApi("/jvx_prompt_list/save", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    file: res.name,
                    ext: res.ext,
                    mode: "new",
                    title: titleVal,
                    prompts,
                    results,
                }),
            });
            let data = await resp.json().catch(() => ({}));
            if (resp.status === 409 && data?.exists) {
                const okOverwrite = await showPromptListConfirmModal({
                    title: "Overwrite Existing File?",
                    message: `"${data.file || res.name}" already exists.
Overwrite it with the current prompt set?`,
                    confirmLabel: "Overwrite",
                    cancelLabel: "Cancel",
                    danger: true,
                    dialogType: "overwrite",
                });
                if (!okOverwrite) return;
                resp = await api.fetchApi("/jvx_prompt_list/save", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        file: data.file || res.name,
                        ext: res.ext,
                        mode: "overwrite",
                        title: titleVal,
                        prompts,
                        results,
                    }),
                });
                data = await resp.json().catch(() => ({}));
            }
            if (!resp.ok || !data?.ok) {
                flashFileBtn(saveNewFileBtn, "Error", "Save New", 1100);
                return;
            }
            state.fileName = data.file || "";
            state.fileTitle = titleVal;
            titleInput.value = titleVal;
            saveHubState(node, state);
            await refreshPromptFileList(state.fileName, Math.max(0, (data.row_count || 1) - 1));
            flashFileBtn(saveNewFileBtn, "Saved!", "Save New");
        } catch (err) {
            console.warn(`[${EXT_NAME}] Save new failed:`, err);
            flashFileBtn(saveNewFileBtn, "Error", "Save New", 1100);
        }
    }

    appendFileBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const targetFile = fileSelect.value || state.fileName || "";
        if (!targetFile) {
            await executeSaveNewFlow();
            return;
        }
        const titleVal = (titleInput.value || "").trim() || `Row #${loadedFileRows.length + 1}`;
        const prompts = getCurrentPromptsList();
        const results = getCurrentResultsList();
        try {
            const resp = await api.fetchApi("/jvx_prompt_list/save", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    file: targetFile,
                    mode: "append",
                    title: titleVal,
                    prompts,
                    results,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) {
                flashFileBtn(appendFileBtn, "Error", "+ Append", 1100);
                return;
            }
            state.fileName = data.file || targetFile;
            state.fileTitle = titleVal;
            titleInput.value = titleVal;
            saveHubState(node, state);
            await refreshPromptFileList(state.fileName, Math.max(0, (data.row_count || 1) - 1));
            flashFileBtn(appendFileBtn, "Appended!", "+ Append");
        } catch (err) {
            console.warn(`[${EXT_NAME}] Append failed:`, err);
            flashFileBtn(appendFileBtn, "Error", "+ Append", 1100);
        }
    });

    rewriteFileBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const targetFile = fileSelect.value || state.fileName || "";
        const idx = parseInt(rowSelect.value, 10);
        if (!targetFile || !Number.isFinite(idx) || idx < 0 || idx >= loadedFileRows.length) return;
        const origRow = loadedFileRows[idx];
        const origLabel = (origRow?.title || "").trim() || "(Untitled)";
        const titleVal = (titleInput.value || "").trim() || (origRow?.title || "").trim() || `Row #${idx + 1}`;
        const ok = await showPromptListConfirmModal({
            title: "Overwrite Selected Row?",
            message: `Overwrite row #${idx + 1}: "${origLabel}" in "${targetFile}" with the current prompts & LLM results?`,
            confirmLabel: "Overwrite",
            cancelLabel: "Cancel",
            danger: true,
            dialogType: "overwrite",
        });
        if (!ok) return;
        const prompts = getCurrentPromptsList();
        const results = getCurrentResultsList();
        try {
            const resp = await api.fetchApi("/jvx_prompt_list/save", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    file: targetFile,
                    mode: "rewrite",
                    index: idx,
                    title: titleVal,
                    prompts,
                    results,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) {
                flashFileBtn(rewriteFileBtn, "Error", "Rewrite", 1100);
                return;
            }
            state.fileName = data.file || targetFile;
            state.fileTitle = titleVal;
            titleInput.value = titleVal;
            saveHubState(node, state);
            if (Array.isArray(data.rows)) {
                populateRowSelect(data.rows, Math.min(idx, Math.max(0, data.rows.length - 1)));
            } else {
                await refreshPromptFileList(state.fileName, idx);
            }
            flashFileBtn(rewriteFileBtn, "Rewritten!", "Rewrite");
        } catch (err) {
            console.warn(`[${EXT_NAME}] Rewrite row failed:`, err);
            flashFileBtn(rewriteFileBtn, "Error", "Rewrite", 1100);
        }
    });

    saveNewFileBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await executeSaveNewFlow();
    });

    fileDeleteBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const targetFile = fileSelect.value || state.fileName || "";
        if (!targetFile) return;
        const ok = await showPromptListConfirmModal({
            title: "Delete Prompt List File",
            message: `Permanently delete "${targetFile}"?`,
            confirmLabel: "Delete",
            cancelLabel: "Cancel",
            danger: true,
        });
        if (!ok) return;
        try {
            const resp = await api.fetchApi("/jvx_prompt_list/delete", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ file: targetFile }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) {
                flashFileBtn(fileDeleteBtn, "Error", "🗑 Del", 1100);
                return;
            }
            state.fileName = "";
            saveHubState(node, state);
            await refreshPromptFileList("", 0);
            flashFileBtn(fileDeleteBtn, "Deleted!", "🗑 Del");
        } catch (err) {
            console.warn(`[${EXT_NAME}] Delete failed:`, err);
            flashFileBtn(fileDeleteBtn, "Error", "🗑 Del", 1100);
        }
    });

    node.__jvxApplyResults = (results) => {
        if (!state.useLlm) return;
        const list = Array.isArray(results) ? results : [];
        ensureItemCount(state, Math.max(state.count, list.length));
        for (let i = 0; i < list.length && i < MAX_SLOTS; i++) {
            state.items[i].result = typeof list[i] === "string" ? list[i] : String(list[i] ?? "");
        }
        saveHubState(node, state);
        renderList();
    };

    const domWidget = node.addDOMWidget("jvx_prompt_hub_ui", "JVX_PROMPT_HUB_UI", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => 220,
    });
    if (domWidget) {
        domWidget.computeSize = (w) => [Math.max(360, w || 520), 220];
        domWidget.computeLayoutSize = () => ({
            minHeight: 220,
            maxHeight: undefined,
            minWidth: 360,
            maxWidth: undefined,
        });
        const origDraw = domWidget.draw;
        if (typeof origDraw === "function") {
            domWidget.draw = function (ctx, targetNode, widgetWidth, y, widgetHeight) {
                if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) {
                    return origDraw.apply(this, arguments);
                }
                const nodeH = isSizePair(targetNode?.size) ? Number(targetNode.size[1]) || 0 : 0;
                const yNum = Number.isFinite(Number(y)) ? Number(y) : 0;
                const availH = nodeH > 0
                    ? Math.max(220, Math.round(nodeH - Math.max(0, yNum) - 10))
                    : Math.max(220, Math.round(Number(widgetHeight) || 220));
                this.computedHeight = availH;
                return origDraw.call(this, ctx, targetNode, widgetWidth, yNum, availH);
            };
        }
    }

    if (!isSizePair(node.size) || node.size[0] < 360 || node.size[1] < 280) {
        node.size = [540, 620];
    }

    let baselineListH = 0;
    let lastObservedListH = 0;
    let resizeRafId = null;
    let resizeScaleTimer = null;

    const syncScaleFromWrapHeight = () => {
        const curH = Math.round(listWrap.clientHeight || 0);
        if (curH <= 40 || curH === lastObservedListH) return;
        lastObservedListH = curH;

        if (state.fitWindow) {
            baselineListH = curH;
            return;
        }
        if (baselineListH <= 0) {
            baselineListH = curH;
            return;
        }
        const ratio = clamp(curH / baselineListH, 0.5, 4.0);
        if (Math.abs(ratio - (state.boxScale ?? 1.0)) < 0.015) return;
        state.boxScale = Number(ratio.toFixed(3));
        applyBoxScaleToDom();
        if (resizeScaleTimer) clearTimeout(resizeScaleTimer);
        resizeScaleTimer = setTimeout(() => {
            resizeScaleTimer = null;
            saveHubState(node, state);
        }, 300);
    };

    const listResizeObserver = new ResizeObserver(() => {
        if (resizeRafId !== null) return;
        resizeRafId = requestAnimationFrame(() => {
            resizeRafId = null;
            syncScaleFromWrapHeight();
        });
    });
    listResizeObserver.observe(listWrap);

    const prevRemoved = node.onRemoved;
    node.onRemoved = function () {
        window.removeEventListener("wheel", handleHubWheel, { capture: true });
        listResizeObserver.disconnect();
        if (resizeRafId !== null) {
            cancelAnimationFrame(resizeRafId);
            resizeRafId = null;
        }
        if (resizeScaleTimer) {
            clearTimeout(resizeScaleTimer);
            resizeScaleTimer = null;
        }
        const res = prevRemoved?.apply(this, arguments);
        setTimeout(() => refreshAllReturnNodes(false), 30);
        return res;
    };

    const ioCtrl = installCollapsibleIoSlots(node, {
        buttonEl: toggleSlotsBtn,
        getRoot: () => root,
        getCollapsed: () => Boolean(state.slotsCollapsed),
        setCollapsed: (v) => {
            state.slotsCollapsed = Boolean(v);
        },
        defaultW: 540,
        slotPattern: /^(prompts|results|use_llm)$/i,
        onAfterChange: () => {
            applyTopBarTheme();
            saveHubState(node, state);
        },
    });

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function () {
        const res = prevOnConnectionsChange?.apply(this, arguments);
        ioCtrl.updateButtonLabel();
        ioCtrl.refreshCanvasIfCollapsed();
        return res;
    };

    const prevOnResize = node.onResize;
    node.onResize = function () {
        const res = prevOnResize?.apply(this, arguments);
        ioCtrl.refreshCanvasIfCollapsed();
        return res;
    };

    const prevOnSerialize = node.onSerialize;
    node.onSerialize = function () {
        saveHubState(this, state);
        return prevOnSerialize?.apply(this, arguments);
    };

    const prevConfigure = node.onConfigure;
    node.onConfigure = function () {
        const res = prevConfigure?.apply(this, arguments);
        const reloaded = loadHubState(this);
        state.count = reloaded.count;
        state.channel = reloaded.channel;
        state.layout = reloaded.layout;
        state.useLlm = reloaded.useLlm;
        state.showResults = reloaded.showResults;
        state.slotsCollapsed = reloaded.slotsCollapsed;
        state.showFileBar = reloaded.showFileBar;
        state.fileName = reloaded.fileName;
        state.fileTitle = reloaded.fileTitle;
        titleInput.value = state.fileTitle;
        state.fitWindow = reloaded.fitWindow;
        state.boxScale = reloaded.boxScale;
        baselineListH = 0;
        lastObservedListH = 0;
        state.items = reloaded.items;
        countInput.value = String(state.count);
        chanInput.value = state.channel;
        ensureHubOutputs(this);
        saveHubState(this, state);
        renderList();
        ioCtrl.applyCollapse(true);
        if (state.showFileBar) {
            refreshPromptFileList(state.fileName || null);
        }
        setTimeout(() => refreshAllReturnNodes(false), 60);
        return res;
    };

    ensureHubOutputs(node);
    saveHubState(node, state);
    renderList();
    ioCtrl.applyCollapse(false);
    if (state.showFileBar) {
        refreshPromptFileList(state.fileName || null);
    }
    setTimeout(() => refreshAllReturnNodes(false), 60);
}

// =========================================================================
// Return Node Logic (Auto-fetched Channel Dropdown + Dynamic Outputs)
// =========================================================================

function attachPromptListReturnLogic(node) {
    if (!node || node.__jvxPromptRetAttached) return;
    node.__jvxPromptRetAttached = true;

    const wChan = getWidget(node, "channel");
    if (wChan) {
        wChan.type = "combo";
        if (!wChan.options || typeof wChan.options !== "object") {
            wChan.options = {};
        }
        wChan.options.values = getAvailableChannels(wChan.value);

        const prevCb = wChan.callback;
        wChan.callback = function () {
            const res = prevCb?.apply(this, arguments);
            refreshReturnChannelDropdown(node, false);
            return res;
        };
    }

    const prevMouseDown = node.onMouseDown;
    node.onMouseDown = function () {
        refreshReturnChannelDropdown(this, false);
        return prevMouseDown?.apply(this, arguments);
    };

    const prevExecuted = node.onExecuted;
    node.onExecuted = function (message) {
        const res = prevExecuted?.apply(this, arguments);
        const payload = message?.jvx_prompt_results;
        if (Array.isArray(payload) && payload.length > 0) {
            const entry = payload[0];
            if (entry && Array.isArray(entry.results)) {
                dispatchResultsToHubs(entry.channel || getWidget(this, "channel")?.value || "default", entry.results);
            }
        }
        return res;
    };

    const prevConfigure = node.onConfigure;
    node.onConfigure = function () {
        const res = prevConfigure?.apply(this, arguments);
        setTimeout(() => refreshReturnChannelDropdown(this, false), 60);
        return res;
    };

    refreshReturnChannelDropdown(node, true);
    requestAnimationFrame(() => refreshReturnChannelDropdown(node, true));
    setTimeout(() => refreshReturnChannelDropdown(node, true), 40);
}

app.registerExtension({
    name: EXT_NAME,
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name === HUB_CLASS) {
            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                const r = onNodeCreated?.apply(this, arguments);
                attachPromptListHubUI(this);
                return r;
            };
        } else if (nodeData.name === RET_CLASS) {
            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                const r = onNodeCreated?.apply(this, arguments);
                attachPromptListReturnLogic(this);
                return r;
            };
        }
    },
});
