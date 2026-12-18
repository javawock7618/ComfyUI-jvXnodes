import { app } from "../../scripts/app.js";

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

const THEMES = {
    green: {
        name: "Green",
        swatch: "#4ade80",
        barBg: "#16211b",
        barBorder: "#274031",
        cardBg: "#15211a",
        cardBorder: "#274734",
        labelColor: "#86efac",
        inputBg: "#0d1510",
        inputBorder: "#284233",
        inputFocus: "#4ade80",
        resBg: "#101a14",
        resBorder: "#2f5740",
        resText: "#bbf7d0",
        resLabel: "#7db894",
        btnBg: "#1d3528",
        btnBorder: "#346349",
        btnText: "#dcfce7",
        btnOnBg: "#1f4a33",
        btnOnBorder: "#4ade80",
        handleIdle: "#2d4c3b",
        handleHover: "#4ade80",
    },
    blue: {
        name: "Blue",
        swatch: "#60a5fa",
        barBg: "#18202c",
        barBorder: "#2b3b52",
        cardBg: "#171e29",
        cardBorder: "#2b3d59",
        labelColor: "#93c5fd",
        inputBg: "#0f141c",
        inputBorder: "#2e3f59",
        inputFocus: "#60a5fa",
        resBg: "#121824",
        resBorder: "#364d6e",
        resText: "#bfdbfe",
        resLabel: "#8aa4c7",
        btnBg: "#1f2e42",
        btnBorder: "#3b5478",
        btnText: "#dbeafe",
        btnOnBg: "#23405c",
        btnOnBorder: "#60a5fa",
        handleIdle: "#354761",
        handleHover: "#60a5fa",
    },
    teal: {
        name: "Teal",
        swatch: "#2dd4bf",
        barBg: "#142224",
        barBorder: "#244347",
        cardBg: "#142124",
        cardBorder: "#25484d",
        labelColor: "#5eead4",
        inputBg: "#0c1618",
        inputBorder: "#24444a",
        inputFocus: "#2dd4bf",
        resBg: "#0f1b1e",
        resBorder: "#2c5961",
        resText: "#ccfbf1",
        resLabel: "#78b5b8",
        btnBg: "#1a3538",
        btnBorder: "#2f6166",
        btnText: "#ccfbf1",
        btnOnBg: "#1c4a4f",
        btnOnBorder: "#2dd4bf",
        handleIdle: "#294d52",
        handleHover: "#2dd4bf",
    },
    amber: {
        name: "Amber",
        swatch: "#fbbf24",
        barBg: "#241e14",
        barBorder: "#473a24",
        cardBg: "#221c13",
        cardBorder: "#4a3b22",
        labelColor: "#fcd34d",
        inputBg: "#17130c",
        inputBorder: "#453720",
        inputFocus: "#fbbf24",
        resBg: "#1c170f",
        resBorder: "#594626",
        resText: "#fef3c7",
        resLabel: "#c4a872",
        btnBg: "#362b19",
        btnBorder: "#634e2c",
        btnText: "#fef3c7",
        btnOnBg: "#4d3b1d",
        btnOnBorder: "#fbbf24",
        handleIdle: "#524125",
        handleHover: "#fbbf24",
    },
    purple: {
        name: "Purple",
        swatch: "#c084fc",
        barBg: "#1f1829",
        barBorder: "#3b2c52",
        cardBg: "#1d1626",
        cardBorder: "#3d2c57",
        labelColor: "#d8b4fe",
        inputBg: "#130e1a",
        inputBorder: "#392952",
        inputFocus: "#c084fc",
        resBg: "#171120",
        resBorder: "#4b356b",
        resText: "#f3e8ff",
        resLabel: "#a88ec4",
        btnBg: "#2d2140",
        btnBorder: "#523b75",
        btnText: "#f3e8ff",
        btnOnBg: "#3f2a5e",
        btnOnBorder: "#c084fc",
        handleIdle: "#463263",
        handleHover: "#c084fc",
    },
    slate: {
        name: "Slate",
        swatch: "#94a3b8",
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
    },
};

const DEFAULT_THEME = "slate";

function getTheme(key) {
    return THEMES[key] || THEMES[DEFAULT_THEME];
}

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
    w.type = "hidden";
    w.computeSize = () => [0, -4];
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
        theme: DEFAULT_THEME,
        layout: "stack",
        showResults: true,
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
    const theme = typeof raw.theme === "string" && THEMES[raw.theme] ? raw.theme : DEFAULT_THEME;
    const layout = raw.layout === "side" ? "side" : "stack";
    const showResults = raw.showResults !== undefined ? Boolean(raw.showResults) : true;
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
    return { count, channel, theme, layout, showResults, fitWindow, boxScale, items };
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
        theme: THEMES[state.theme] ? state.theme : DEFAULT_THEME,
        layout: state.layout === "side" ? "side" : "stack",
        showResults: state.showResults,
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
    node.properties[PROP_KEY_HUB] = snapshot;

    const wState = getWidget(node, "hub_state");
    if (wState) wState.value = JSON.stringify(snapshot);
    const wCount = getWidget(node, "count");
    if (wCount) wCount.value = state.count;
    const wChan = getWidget(node, "channel");
    if (wChan) wChan.value = state.channel;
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
// Hub Node UI
// =========================================================================

let _jvxPromptVueStyleInjected = false;
function ensurePromptVueDomFixStyles() {
    if (_jvxPromptVueStyleInjected || typeof document === "undefined") return;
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

    const themeSelect = document.createElement("select");
    themeSelect.title = "Theme Color";
    themeSelect.style.cssText = `
        padding: 2px 5px;
        border-radius: 4px;
        font-size: 10px;
        color: #eefbf3;
        cursor: pointer;
    `;
    for (const [key, cfg] of Object.entries(THEMES)) {
        const opt = document.createElement("option");
        opt.value = key;
        opt.textContent = cfg.name;
        opt.style.background = "#14181f";
        opt.style.color = "#e5edf5";
        themeSelect.appendChild(opt);
    }
    themeSelect.value = state.theme;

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

    const toggleResBtn = document.createElement("button");
    toggleResBtn.type = "button";
    toggleResBtn.style.cssText = `
        padding: 3px 8px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
    `;

    const clearResBtn = document.createElement("button");
    clearResBtn.type = "button";
    clearResBtn.textContent = "Clear Results";
    clearResBtn.style.cssText = `
        margin-left: auto;
        padding: 3px 7px;
        border-radius: 4px;
        border: 1px solid #4f3640;
        background: #2b1d23;
        color: #f4bccb;
        font-size: 10px;
        cursor: pointer;
    `;

    topBar.append(
        mkLabel("Count"),
        countInput,
        mkLabel("Ch"),
        chanInput,
        themeSelect,
        layoutBtn,
        fitBtn,
        toggleResBtn,
        clearResBtn
    );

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

    root.append(topBar, listWrap);

    function applyTopBarTheme() {
        const t = getTheme(state.theme);
        topBar.style.background = t.barBg;
        topBar.style.border = `1px solid ${t.barBorder}`;

        countInput.style.background = t.inputBg;
        countInput.style.border = `1px solid ${t.inputBorder}`;

        chanInput.style.background = t.inputBg;
        chanInput.style.border = `1px solid ${t.inputBorder}`;

        themeSelect.style.background = t.inputBg;
        themeSelect.style.border = `1px solid ${t.inputBorder}`;
        themeSelect.style.color = t.labelColor;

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

        toggleResBtn.textContent = state.showResults ? "▾ LLM Results: ON" : "▸ LLM Results: OFF";
        toggleResBtn.style.background = state.showResults ? t.btnOnBg : t.btnBg;
        toggleResBtn.style.border = `1px solid ${state.showResults ? t.btnOnBorder : t.btnBorder}`;
        toggleResBtn.style.color = t.btnText;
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
        const t = getTheme(state.theme);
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
                resTa.readOnly = true;
                resTa.value = item.result || "";
                resTa.placeholder = "(Waiting for LLM result...)";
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

    themeSelect.addEventListener("change", () => {
        state.theme = THEMES[themeSelect.value] ? themeSelect.value : DEFAULT_THEME;
        saveHubState(node, state);
        renderList();
    });
    themeSelect.addEventListener("pointerdown", (e) => e.stopPropagation());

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

    toggleResBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.showResults = !state.showResults;
        saveHubState(node, state);
        renderList();
    });

    clearResBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        for (const it of state.items) it.result = "";
        saveHubState(node, state);
        renderList();
    });

    node.__jvxApplyResults = (results) => {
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

    const prevConfigure = node.onConfigure;
    node.onConfigure = function () {
        const res = prevConfigure?.apply(this, arguments);
        const reloaded = loadHubState(this);
        state.count = reloaded.count;
        state.channel = reloaded.channel;
        state.theme = reloaded.theme;
        state.layout = reloaded.layout;
        state.showResults = reloaded.showResults;
        state.fitWindow = reloaded.fitWindow;
        state.boxScale = reloaded.boxScale;
        baselineListH = 0;
        lastObservedListH = 0;
        state.items = reloaded.items;
        countInput.value = String(state.count);
        chanInput.value = state.channel;
        themeSelect.value = state.theme;
        saveHubState(this, state);
        renderList();
        setTimeout(() => refreshAllReturnNodes(false), 60);
        return res;
    };

    saveHubState(node, state);
    renderList();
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
