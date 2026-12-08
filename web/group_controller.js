import { app } from "../../../scripts/app.js";
import {
    clampNum,
    hideWidget,
    installCollapsibleIoSlots,
    installPersistentNodeSizing,
    isLiveGraphNode,
    isSizePair,
} from "./core_ui.js";

const EXT_NAME = "jvXnodes.GroupController";
const TARGET_NODE = "jvX_GroupController";
const PROP_KEY = "jvXGroupControllerState";
const MIN_DOM_H = 120;

const MODE_ALWAYS = 0;
const MODE_NEVER = 2; // Mute
const MODE_BYPASS = 4; // Bypass

const BOUNDS = {
    minW: 250,
    minH: 145,
    maxW: 1200,
    maxH: 1400,
    defaultW: 340,
    defaultH: 220,
};

function getGraph(node) {
    return node?.graph || app.graph || null;
}

function getGraphGroups(graph) {
    if (!graph) return [];
    if (Array.isArray(graph._groups)) return graph._groups;
    if (Array.isArray(graph.groups)) return graph.groups;
    return [];
}

function getGraphLink(graph, linkId) {
    if (!graph || linkId == null) return null;
    if (typeof graph.getLink === "function") {
        const lk = graph.getLink(linkId);
        if (lk) return lk;
    }
    if (graph._links instanceof Map && graph._links.has(linkId)) {
        return graph._links.get(linkId);
    }
    if (graph.links) {
        if (graph.links instanceof Map && graph.links.has(linkId)) {
            return graph.links.get(linkId);
        }
        if (graph.links[linkId]) {
            return graph.links[linkId];
        }
    }
    return null;
}

function getGroupTitle(group) {
    return String(group?.title ?? "").trim();
}

function getGroupId(group) {
    return group && group.id != null ? group.id : null;
}

function getGroupBounding(group) {
    if (!group) return null;
    if (group._bounding && group._bounding.length >= 4) {
        return group._bounding;
    }
    const pos = group.pos || group._pos;
    const size = group.size || group._size;
    if (pos && size && pos.length >= 2 && size.length >= 2) {
        return [pos[0], pos[1], size[0], size[1]];
    }
    return null;
}

function getNodesInGroup(graph, group) {
    if (!graph || !group) return [];
    if (typeof group.recomputeInsideNodes === "function") {
        try {
            group.recomputeInsideNodes();
        } catch {}
    }
    if (Array.isArray(group._nodes) && group._nodes.length > 0) {
        return group._nodes;
    }
    const bb = getGroupBounding(group);
    if (!bb) return [];
    const [gx, gy, gw, gh] = bb;
    const gx2 = gx + gw;
    const gy2 = gy + gh;
    const allNodes = Array.isArray(graph._nodes) ? graph._nodes : [];
    const inside = [];
    for (const n of allNodes) {
        if (!n || !n.pos || n.pos.length < 2) continue;
        const nx = n.pos[0];
        const ny = n.pos[1];
        const nw = isSizePair(n.size) ? n.size[0] : 100;
        const nh = isSizePair(n.size) ? n.size[1] : 60;
        const cx = nx + nw * 0.5;
        const cy = ny + nh * 0.5;
        if (cx >= gx && cx <= gx2 && cy >= gy && cy <= gy2) {
            inside.push(n);
        }
    }
    return inside;
}

function setNodeModeSafe(targetNode, desiredMode) {
    if (!targetNode || targetNode.mode === desiredMode) return false;
    if (typeof targetNode.changeMode === "function") {
        try {
            targetNode.changeMode(desiredMode);
            if (targetNode.mode === desiredMode) return true;
        } catch {}
    }
    targetNode.mode = desiredMode;
    return true;
}

function coerceBool(val) {
    if (typeof val === "boolean") return val;
    if (typeof val === "number") return val !== 0;
    if (typeof val === "string") {
        const s = val.trim().toLowerCase();
        return s !== "" && s !== "0" && s !== "false" && s !== "no" && s !== "off" && s !== "none";
    }
    return Boolean(val);
}

function evalSimpleBoolExpression(exprStr, vars) {
    const raw = String(exprStr || "").trim();
    if (!raw) return null;
    // Allow only safe boolean/comparison expressions over a..f
    if (!/^[a-f0-9\s()&|!<>=.\w]+$/i.test(raw)) return null;
    try {
        const jsExpr = raw
            .replace(/\bTrue\b/g, "true")
            .replace(/\bFalse\b/g, "false")
            .replace(/\band\b/g, "&&")
            .replace(/\bor\b/g, "||")
            .replace(/\bnot\b/g, "!");
        const fn = new Function("a", "b", "c", "d", "e", "f", `return Boolean(${jsExpr});`);
        return fn(vars.a, vars.b, vars.c, vars.d, vars.e, vars.f);
    } catch {
        return null;
    }
}

/**
 * Resolves the live BOOLEAN value driving `inputSlot` on `node` by traversing
 * Reroutes, GetNode/SetNode, Subgraphs, PrimitiveBoolean, ComfySwitchNode, etc.
 * Returns `true`/`false` if resolved, or `null` if unconnected/unresolvable.
 */
function resolveBooleanInput(node, inputSlot, depth = 0, visited = new Set()) {
    if (!node || !inputSlot || inputSlot.link == null || depth > 16) return null;
    const graph = getGraph(node);
    if (!graph) return null;
    const lk = getGraphLink(graph, inputSlot.link);
    if (!lk) return null;

    const visitKey = `${graph.id || "root"}:${lk.origin_id}:${lk.origin_slot}`;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);

    // Handle Subgraph inputNode (-10) when called recursively inside a subgraph
    if (lk.origin_id === -10) {
        return null;
    }

    const originNode =
        typeof graph.getNodeById === "function"
            ? graph.getNodeById(lk.origin_id)
            : (graph._nodes || []).find((n) => n && n.id === lk.origin_id);
    if (!originNode) return null;

    const oType = String(originNode.type || originNode.comfyClass || "");

    // 1. Reroute passthrough
    if (oType === "Reroute") {
        const rIn = originNode.inputs?.[0];
        return resolveBooleanInput(originNode, rIn, depth + 1, visited);
    }

    // 2. KJNodes GetNode -> matching SetNode
    if (oType === "GetNode") {
        const varName = originNode.widgets?.[0]?.value ?? originNode.widgets_values?.[0];
        if (varName) {
            const setNode = (graph._nodes || []).find(
                (n) =>
                    n &&
                    (n.type === "SetNode" || n.comfyClass === "SetNode") &&
                    (n.widgets?.[0]?.value ?? n.widgets_values?.[0]) === varName
            );
            if (setNode && setNode.inputs?.[0]) {
                return resolveBooleanInput(setNode, setNode.inputs[0], depth + 1, visited);
            }
        }
        return null;
    }

    // 3. Subgraph node (has .subgraph or graph.definitions)
    if (originNode.subgraph && Array.isArray(originNode.subgraph._nodes || originNode.subgraph.nodes)) {
        const sg = originNode.subgraph;
        const sgOutputs = sg.outputs || sg.outputNode?.inputs || [];
        const outDef = sgOutputs[lk.origin_slot];
        const linkIds = outDef?.linkIds || (outDef?.link != null ? [outDef.link] : []);
        for (const sgLinkId of linkIds) {
            const sgLk = getGraphLink(sg, sgLinkId);
            if (!sgLk) continue;
            if (sgLk.origin_id === -10) {
                // Directly wired from subgraph input -> check outer node's matching input or widget!
                const outerInp = originNode.inputs?.[sgLk.origin_slot];
                if (outerInp && outerInp.link != null) {
                    return resolveBooleanInput(originNode, outerInp, depth + 1, visited);
                }
                const wName = outerInp?.widget?.name || outerInp?.name;
                const outerW = originNode.widgets?.find((w) => w && w.name === wName);
                if (outerW && outerW.value !== undefined) {
                    return coerceBool(outerW.value);
                }
            } else {
                const fakeSlot = { link: sgLinkId };
                const fakeTarget = { graph: sg };
                const res = resolveBooleanInput(fakeTarget, fakeSlot, depth + 1, visited);
                if (res !== null) return res;
            }
        }
        // Fallback: check proxy widgets on the subgraph node matching output slot index
        const boolWidgets = (originNode.widgets || []).filter(
            (w) => w && (typeof w.value === "boolean" || w.type === "toggle")
        );
        if (boolWidgets[lk.origin_slot] !== undefined) {
            return coerceBool(boolWidgets[lk.origin_slot].value);
        }
        return null;
    }

    // 4. ComfyMathExpression
    if (oType === "ComfyMathExpression") {
        const exprW = originNode.widgets?.find((w) => w && w.name === "expression");
        const exprStr = exprW?.value ?? originNode.widgets_values?.[0];
        const vars = {};
        for (const inp of originNode.inputs || []) {
            if (!inp || !inp.name) continue;
            const m = String(inp.name).match(/(?:values\.)?([a-f])$/i);
            if (!m) continue;
            const key = m[1].toLowerCase();
            if (inp.link != null) {
                const v = resolveBooleanInput(originNode, inp, depth + 1, visited);
                vars[key] = v !== null ? v : false;
            } else {
                vars[key] = false;
            }
        }
        return evalSimpleBoolExpression(exprStr, vars);
    }

    // 4.5 Another jvX_GroupController output -> resolve its live active boolean for that slot
    if (oType === TARGET_NODE) {
        const slotIdx = Number(lk.origin_slot) || 0;
        const originInp = originNode.inputs?.[slotIdx];
        const originProps = originNode.properties?.[PROP_KEY];
        const originCtrl = Array.isArray(originProps?.controls) ? originProps.controls[slotIdx] : null;
        let rawVal = originCtrl?.enabled !== undefined ? Boolean(originCtrl.enabled) : true;
        if (originInp && originInp.link != null) {
            const upstream = resolveBooleanInput(originNode, originInp, depth + 1, visited);
            if (upstream !== null) rawVal = upstream;
        }
        return originCtrl?.invert ? !rawVal : rawVal;
    }

    // 5. ComfySwitchNode
    if (oType === "ComfySwitchNode") {
        const swInp = originNode.inputs?.find((i) => i && i.name === "switch");
        let swVal = null;
        if (swInp && swInp.link != null) {
            swVal = resolveBooleanInput(originNode, swInp, depth + 1, visited);
        } else {
            const swW = originNode.widgets?.find((w) => w && w.name === "switch");
            swVal = coerceBool(swW?.value ?? false);
        }
        const branchName = swVal ? "on_true" : "on_false";
        const bInp = originNode.inputs?.find((i) => i && i.name === branchName);
        return resolveBooleanInput(originNode, bInp, depth + 1, visited);
    }

    // 6. Standard boolean widget source (PrimitiveBoolean, easy boolean, etc.)
    if (Array.isArray(originNode.widgets) && originNode.widgets.length > 0) {
        const boolW =
            originNode.widgets.find((w) => w && (typeof w.value === "boolean" || w.type === "toggle")) ||
            originNode.widgets[0];
        if (boolW && boolW.value !== undefined) {
            // Check if this widget itself is overridden by a connected input
            const linkedInp = originNode.inputs?.find(
                (i) => i && i.link != null && (i.name === boolW.name || i.widget?.name === boolW.name)
            );
            if (linkedInp) {
                return resolveBooleanInput(originNode, linkedInp, depth + 1, visited);
            }
            return coerceBool(boolW.value);
        }
    }

    return null;
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        slotsCollapsed: false,
        controls: [],
    };
}

function normalizeControl(raw, idx = 0) {
    const src = raw && typeof raw === "object" ? raw : {};
    const groupTitle = String(src.groupTitle ?? src.label ?? src.key ?? "").trim();
    const groupId = src.groupId != null ? src.groupId : null;
    const disableMode = src.disableMode === "mute" ? "mute" : "bypass";
    const invert = Boolean(src.invert);
    const enabled = src.enabled !== undefined ? Boolean(src.enabled) : true;
    const uid = typeof src.uid === "string" && src.uid ? src.uid : `grp_${Date.now().toString(36)}_${idx}`;
    return {
        uid,
        groupId,
        groupTitle,
        disableMode,
        invert,
        enabled,
        _groupRef: null,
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
    const rawControls = Array.isArray(src.controls) ? src.controls : [];
    const controls = rawControls
        .map((c, idx) => normalizeControl(c, idx))
        .filter((c) => c.groupTitle !== "" || c.groupId != null);
    return { size, slotsCollapsed, controls };
}

function serializeControls(controls) {
    return (controls || []).map((c) => ({
        uid: c.uid,
        groupId: c.groupId,
        groupTitle: c.groupTitle,
        disableMode: c.disableMode,
        invert: Boolean(c.invert),
        enabled: Boolean(c.enabled),
    }));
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
    const cleanControls = serializeControls(state.controls);
    node.properties = node.properties || {};
    cleanseNullMetaProps(node);
    node.properties[PROP_KEY] = {
        size: [...state.size],
        slotsCollapsed: Boolean(state.slotsCollapsed),
        controls: cleanControls,
    };
    const w = node.widgets?.find((item) => item && item.name === "controller_state");
    if (w) {
        w.value = JSON.stringify({
            uiSize: state.size,
            slotsCollapsed: Boolean(state.slotsCollapsed),
            controls: cleanControls,
        });
    }
}

function installFlexibleDomWidgetSizing(domWidget, minHeight, minWidth = 220) {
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
            if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) return origDraw.apply(this, arguments);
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

// Global registry of live GroupController instances for automatic rename tracking & pre-queue sync
const activeControllers = new Map(); // node -> { syncAll }
let globalSyncInterval = null;
let globalHooksInstalled = false;

function syncAllLiveControllers() {
    for (const [n, ctrl] of [...activeControllers.entries()]) {
        if (!isLiveGraphNode(n)) {
            if (!n || !n.graph) {
                // Keep briefly if still being added; prune only if truly orphaned after removal
                continue;
            }
            continue;
        }
        try {
            ctrl.syncAll(false);
        } catch {}
    }
}

function ensureGlobalSyncHooks() {
    if (!globalSyncInterval && typeof window !== "undefined") {
        globalSyncInterval = window.setInterval(() => {
            if (activeControllers.size === 0) return;
            syncAllLiveControllers();
        }, 250);
    }

    if (globalHooksInstalled) return;
    globalHooksInstalled = true;

    // Guarantee exact group bypass/active state right before every Queue Prompt!
    if (typeof app?.queuePrompt === "function" && !app.__jvxGroupCtrlQueueHooked) {
        app.__jvxGroupCtrlQueueHooked = true;
        const origQueuePrompt = app.queuePrompt.bind(app);
        app.queuePrompt = async function () {
            syncAllLiveControllers();
            return origQueuePrompt.apply(this, arguments);
        };
    }

    // Trigger immediate sync on user interactions (toggling a PrimitiveBoolean, renaming a group, etc.)
    if (typeof document !== "undefined") {
        const triggerSoon = () => {
            if (activeControllers.size === 0) return;
            requestAnimationFrame(syncAllLiveControllers);
        };
        document.addEventListener("pointerup", triggerSoon, true);
        document.addEventListener("change", triggerSoon, true);
        document.addEventListener("keyup", triggerSoon, true);
    }
}

function attachGroupControllerUI(node) {
    if (node && node.__jGroupCtrlUI) {
        try {
            node.__jGroupCtrlUI.refreshFromNode?.();
        } catch {}
        return;
    }

    let state = normalizeState(node.properties?.[PROP_KEY]);

    const hideNativeStateWidget = () => {
        const w = hideWidget(node, "controller_state");
        if (w) {
            w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
        }
        // Also remove any stray controller_state socket if WidgetInputs created one
        if (Array.isArray(node.inputs)) {
            for (let i = node.inputs.length - 1; i >= 0; i--) {
                if (node.inputs[i]?.name === "controller_state") {
                    node.removeInput(i);
                }
            }
        }
    };

    const root = document.createElement("div");
    root.dataset.jvxDomRoot = "1";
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

    // Top bar: [▾ I/O] [Group Selector] [+ Add]
    const topBar = document.createElement("div");
    topBar.style.cssText = `
        display: flex;
        align-items: center;
        gap: 5px;
        flex-shrink: 0;
        padding: 4px 5px;
        background: #1b212c;
        border: 1px solid #2b3446;
        border-radius: 4px;
    `;

    const toggleSlotsBtn = document.createElement("button");
    toggleSlotsBtn.type = "button";
    toggleSlotsBtn.title = "Collapse / expand BOOLEAN I/O slots";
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

    const groupSelect = document.createElement("select");
    groupSelect.title = "Select a canvas group to register";
    groupSelect.style.cssText = `
        flex: 1 1 0%;
        min-width: 0;
        height: 22px;
        padding: 0 6px;
        background: #0d1118;
        color: #e6ecf5;
        border: 1px solid #354157;
        border-radius: 3px;
        font-size: 10px;
        cursor: pointer;
        outline: none;
    `;
    groupSelect.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        populateGroupSelect();
    });
    groupSelect.addEventListener("mousedown", (e) => e.stopPropagation());
    groupSelect.addEventListener("focus", () => populateGroupSelect());

    const addGroupBtn = document.createElement("button");
    addGroupBtn.type = "button";
    addGroupBtn.textContent = "+ Add";
    addGroupBtn.title = "Add selected group to controller";
    addGroupBtn.style.cssText = `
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
        flex-shrink: 0;
    `;
    addGroupBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    addGroupBtn.addEventListener("mousedown", (e) => e.stopPropagation());

    topBar.append(toggleSlotsBtn, groupSelect, addGroupBtn);

    // List container for registered groups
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

    function findMatchingGroup(ctrl, groups) {
        // 1. Live JS reference match (handles live renames with 100% precision!)
        if (ctrl._groupRef && groups.includes(ctrl._groupRef)) {
            return ctrl._groupRef;
        }
        // 2. Group ID match (handles reload + renames!)
        if (ctrl.groupId != null) {
            const byId = groups.find((g) => g && g.id === ctrl.groupId);
            if (byId) {
                ctrl._groupRef = byId;
                return byId;
            }
        }
        // 3. Fallback title match (for imported workflows)
        if (ctrl.groupTitle) {
            const byTitle = groups.find((g) => g && getGroupTitle(g) === ctrl.groupTitle);
            if (byTitle) {
                ctrl._groupRef = byTitle;
                if (byTitle.id != null) ctrl.groupId = byTitle.id;
                return byTitle;
            }
        }
        return null;
    }

    function populateGroupSelect() {
        const g = getGraph(node);
        const groups = getGraphGroups(g);
        const prevVal = groupSelect.value;

        groupSelect.innerHTML = "";
        if (groups.length === 0) {
            const opt = document.createElement("option");
            opt.value = "";
            opt.textContent = "(No groups on canvas)";
            groupSelect.appendChild(opt);
            return;
        }

        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "Select group...";
        groupSelect.appendChild(placeholder);

        groups.forEach((grp, idx) => {
            const title = getGroupTitle(grp) || `Group #${idx + 1}`;
            const opt = document.createElement("option");
            opt.value = String(idx);
            opt.textContent = title;
            opt.style.background = "#141820";
            opt.style.color = "#e6ecf5";
            groupSelect.appendChild(opt);
        });

        if (prevVal && Number(prevVal) < groups.length) {
            groupSelect.value = prevVal;
        }
    }

    function syncSlotsToControls() {
        if (!Array.isArray(node.inputs)) {
            node.inputs = [];
        }
        if (!Array.isArray(node.outputs)) {
            node.outputs = [];
        }
        const targetCount = Math.min(32, state.controls.length);

        // 1. Ensure node.inputs has exactly targetCount BOOLEAN slots matching controls in order
        while (node.inputs.length < targetCount) {
            const idx = node.inputs.length;
            const ctrl = state.controls[idx];
            const label = ctrl.groupTitle || `Group ${idx + 1}`;
            node.addInput(label, "BOOLEAN");
        }
        while (node.inputs.length > targetCount) {
            node.removeInput(node.inputs.length - 1);
        }

        // 2. Ensure node.outputs has exactly targetCount BOOLEAN slots matching controls in order
        while (node.outputs.length < targetCount) {
            const idx = node.outputs.length;
            const ctrl = state.controls[idx];
            const label = ctrl.groupTitle || `Group ${idx + 1}`;
            node.addOutput(label, "BOOLEAN");
        }
        while (node.outputs.length > targetCount) {
            node.removeOutput(node.outputs.length - 1);
        }

        let slotMetaChanged = false;
        const allowLabelWrite = !node.__jvxSlotsCollapsed || (window.LiteGraph && window.LiteGraph.vueNodesMode);

        for (let i = 0; i < targetCount; i++) {
            const ctrl = state.controls[i];
            const desiredName = ctrl.groupTitle || `Group ${i + 1}`;
            const desiredLabel = ctrl.invert ? `${desiredName} (INV)` : desiredName;

            const inSlot = node.inputs[i];
            if (inSlot) {
                if (inSlot.name !== desiredName) {
                    inSlot.name = desiredName;
                    slotMetaChanged = true;
                }
                if (inSlot.label !== desiredLabel && allowLabelWrite) {
                    inSlot.label = desiredLabel;
                    slotMetaChanged = true;
                }
                inSlot.type = "BOOLEAN";
                inSlot.__jvxOrigLabel = desiredLabel;
            }

            const outSlot = node.outputs[i];
            if (outSlot) {
                if (outSlot.name !== desiredName) {
                    outSlot.name = desiredName;
                    slotMetaChanged = true;
                }
                if (outSlot.label !== desiredLabel && allowLabelWrite) {
                    outSlot.label = desiredLabel;
                    slotMetaChanged = true;
                }
                outSlot.type = "BOOLEAN";
                outSlot.__jvxOrigLabel = desiredLabel;
            }
        }
        return slotMetaChanged;
    }

    let lastRenderSignature = "";

    function renderControlRows(resolvedStatuses, forceRender = false) {
        const sig = JSON.stringify(
            state.controls.map((c, i) => [
                c.uid,
                c.groupTitle,
                c.invert,
                c.disableMode,
                c.enabled,
                resolvedStatuses[i]?.found,
                resolvedStatuses[i]?.linked,
                resolvedStatuses[i]?.active,
            ])
        );
        if (!forceRender && sig === lastRenderSignature) return;
        lastRenderSignature = sig;

        listWrap.innerHTML = "";
        if (state.controls.length === 0) {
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
                <div style="color:#cbd5e1;font-weight:600;">No groups registered</div>
                <div>Select a group above &amp; click "+ Add"</div>
                <div style="font-size:9px;color:#64748b;">Tip: Use INV on one of two groups with the same BOOLEAN for a Relay Switch</div>
            `;
            listWrap.appendChild(empty);
            return;
        }

        state.controls.forEach((ctrl, idx) => {
            const st = resolvedStatuses[idx] || { found: false, linked: false, active: ctrl.enabled };

            const row = document.createElement("div");
            row.style.cssText = `
                display: flex;
                align-items: center;
                gap: 5px;
                padding: 4px 6px;
                background: ${st.active ? "rgba(16, 185, 129, 0.10)" : "rgba(139, 92, 246, 0.10)"};
                border: 1px solid ${st.found ? (st.active ? "rgba(16, 185, 129, 0.45)" : "rgba(139, 92, 246, 0.45)") : "rgba(239, 68, 68, 0.55)"};
                border-radius: 4px;
                box-sizing: border-box;
            `;

            // Status / Manual toggle pill
            const stateBtn = document.createElement("button");
            stateBtn.type = "button";
            const modeLabel = st.active ? "ON" : ctrl.disableMode === "mute" ? "MUTE" : "BYPASS";
            stateBtn.textContent = modeLabel;
            stateBtn.title = st.linked
                ? "Controlled by connected BOOLEAN wire"
                : "Click to toggle group state manually";
            stateBtn.style.cssText = `
                min-width: 48px;
                height: 18px;
                padding: 0 5px;
                border-radius: 3px;
                border: 1px solid ${st.active ? "#10b981" : "#8b5cf6"};
                background: ${st.active ? "rgba(16, 185, 129, 0.25)" : "rgba(139, 92, 246, 0.25)"};
                color: ${st.active ? "#6ee7b7" : "#c4b5fd"};
                font-size: 9px;
                font-weight: 800;
                cursor: ${st.linked ? "default" : "pointer"};
                flex-shrink: 0;
            `;
            stateBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            stateBtn.addEventListener("mousedown", (e) => e.stopPropagation());
            stateBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (st.linked) return;
                ctrl.enabled = !ctrl.enabled;
                syncAll(true);
            });

            // Group title label (updates automatically when renamed!)
            const nameWrap = document.createElement("div");
            nameWrap.style.cssText = `
                flex: 1 1 0%;
                min-width: 0;
                display: flex;
                align-items: center;
                gap: 4px;
                overflow: hidden;
            `;

            const nameSpan = document.createElement("span");
            nameSpan.textContent = ctrl.groupTitle || "(Unnamed)";
            nameSpan.title = st.found
                ? `Group: ${ctrl.groupTitle}${st.linked ? " (BOOLEAN linked)" : ""}`
                : `Group "${ctrl.groupTitle}" not found on canvas`;
            nameSpan.style.cssText = `
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                font-size: 10.5px;
                font-weight: 600;
                color: ${st.found ? "#e6ecf5" : "#fca5a5"};
            `;
            nameWrap.appendChild(nameSpan);

            if (st.linked) {
                const linkTag = document.createElement("span");
                linkTag.textContent = "🔗";
                linkTag.title = "Driven by BOOLEAN input";
                linkTag.style.cssText = "font-size:9px;opacity:0.85;flex-shrink:0;";
                nameWrap.appendChild(linkTag);
            }
            if (!st.found) {
                const missTag = document.createElement("span");
                missTag.textContent = "(missing)";
                missTag.style.cssText = "font-size:8.5px;color:#f87171;flex-shrink:0;";
                nameWrap.appendChild(missTag);
            }

            // INV (Invert / Relay) toggle button
            const invBtn = document.createElement("button");
            invBtn.type = "button";
            invBtn.textContent = "INV";
            invBtn.title = ctrl.invert
                ? "Inverted: TRUE -> Bypass, FALSE -> Active (Relay partner)"
                : "Normal: TRUE -> Active, FALSE -> Bypass (Click to invert for Relay)";
            invBtn.style.cssText = `
                height: 18px;
                padding: 0 5px;
                border-radius: 3px;
                border: 1px solid ${ctrl.invert ? "#f59e0b" : "#38465e"};
                background: ${ctrl.invert ? "rgba(245, 158, 11, 0.25)" : "#1c2432"};
                color: ${ctrl.invert ? "#fcd34d" : "#8fa1bc"};
                font-size: 8.5px;
                font-weight: 800;
                cursor: pointer;
                flex-shrink: 0;
            `;
            invBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            invBtn.addEventListener("mousedown", (e) => e.stopPropagation());
            invBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                ctrl.invert = !ctrl.invert;
                syncAll(true);
            });

            // Disable mode toggle: Bypass / Mute
            const modeBtn = document.createElement("button");
            modeBtn.type = "button";
            modeBtn.textContent = ctrl.disableMode === "mute" ? "Mute" : "Byp";
            modeBtn.title = "Switch disable action between Bypass (mode 4) and Mute (mode 2)";
            modeBtn.style.cssText = `
                height: 18px;
                padding: 0 5px;
                border-radius: 3px;
                border: 1px solid #38465e;
                background: #1c2432;
                color: #a5b4fc;
                font-size: 8.5px;
                font-weight: 700;
                cursor: pointer;
                flex-shrink: 0;
            `;
            modeBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            modeBtn.addEventListener("mousedown", (e) => e.stopPropagation());
            modeBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                ctrl.disableMode = ctrl.disableMode === "mute" ? "bypass" : "mute";
                syncAll(true);
            });

            // Remove button
            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.textContent = "×";
            delBtn.title = "Remove group from controller";
            delBtn.style.cssText = `
                width: 18px;
                height: 18px;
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
                // Remove corresponding input & output slots cleanly via LiteGraph API so other links stay intact
                if (Array.isArray(node.inputs) && idx < node.inputs.length) {
                    node.removeInput(idx);
                }
                if (Array.isArray(node.outputs) && idx < node.outputs.length) {
                    node.removeOutput(idx);
                }
                state.controls.splice(idx, 1);
                syncAll(true);
            });

            row.append(stateBtn, nameWrap, invBtn, modeBtn, delBtn);
            listWrap.appendChild(row);
        });
    }

    function syncAll(forceRender = false) {
        if (!isLiveGraphNode(node)) return;
        const graph = getGraph(node);
        const groups = getGraphGroups(graph);

        let renamed = false;
        let graphChanged = false;
        const resolvedStatuses = [];

        // 1. Track group renames automatically
        for (const ctrl of state.controls) {
            const grp = findMatchingGroup(ctrl, groups);
            if (grp) {
                const liveTitle = getGroupTitle(grp);
                const liveId = getGroupId(grp);
                if (liveTitle && liveTitle !== ctrl.groupTitle) {
                    ctrl.groupTitle = liveTitle;
                    renamed = true;
                }
                if (liveId != null && liveId !== ctrl.groupId) {
                    ctrl.groupId = liveId;
                    renamed = true;
                }
            }
        }

        // 2. Keep input & output slots synchronized with controls (including renamed titles!)
        const slotChanged = syncSlotsToControls();

        // 3. Evaluate BOOLEAN inputs & apply Bypass/Mute/Active mode to nodes inside each group
        for (let i = 0; i < state.controls.length; i++) {
            const ctrl = state.controls[i];
            const grp = findMatchingGroup(ctrl, groups);
            const inpSlot = node.inputs?.[i];
            const isLinked = Boolean(inpSlot && inpSlot.link != null);

            let rawBool = ctrl.enabled;
            if (isLinked) {
                const resolved = resolveBooleanInput(node, inpSlot);
                if (resolved !== null) {
                    rawBool = resolved;
                    ctrl.enabled = resolved;
                }
            }

            const isActive = ctrl.invert ? !rawBool : rawBool;
            const desiredMode = isActive
                ? MODE_ALWAYS
                : ctrl.disableMode === "mute"
                    ? MODE_NEVER
                    : MODE_BYPASS;

            if (grp) {
                const insideNodes = getNodesInGroup(graph, grp);
                for (const targetNode of insideNodes) {
                    if (!targetNode || targetNode === node) continue;
                    if (setNodeModeSafe(targetNode, desiredMode)) {
                        graphChanged = true;
                    }
                }
            }

            resolvedStatuses.push({
                found: Boolean(grp),
                linked: isLinked,
                active: isActive,
            });
        }

        if (renamed || slotChanged || forceRender) {
            persistState(node, state);
            ioCtrl.updateButtonLabel();
            if (renamed) {
                populateGroupSelect();
            }
        }

        renderControlRows(resolvedStatuses, forceRender || renamed);

        if (graphChanged || renamed || slotChanged) {
            node.setDirtyCanvas?.(true, true);
            app.graph?.setDirtyCanvas?.(true, true);
        }
    }

    addGroupBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const g = getGraph(node);
        const groups = getGraphGroups(g);
        const selIdx = parseInt(groupSelect.value, 10);
        if (Number.isNaN(selIdx) || selIdx < 0 || selIdx >= groups.length) return;
        const grp = groups[selIdx];
        if (!grp) return;

        const title = getGroupTitle(grp) || `Group #${selIdx + 1}`;
        const gid = getGroupId(grp);

        if (state.controls.length >= 32) return;

        // Prevent exact duplicate registration of the same group object
        const already = state.controls.some(
            (c) => (c._groupRef && c._groupRef === grp) || (gid != null && c.groupId === gid)
        );
        if (already) return;

        const entry = normalizeControl(
            {
                groupId: gid,
                groupTitle: title,
                disableMode: "bypass",
                invert: false,
                enabled: true,
            },
            state.controls.length
        );
        entry._groupRef = grp;
        state.controls.push(entry);

        groupSelect.value = "";
        syncAll(true);
    });

    hideNativeStateWidget();

    const domWidget = node.addDOMWidget("jvx_group_controller_ui", "JVX_GROUP_CONTROLLER_UI", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => MIN_DOM_H,
    });
    installFlexibleDomWidgetSizing(domWidget, MIN_DOM_H, 220);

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
        slotPattern: /.+/,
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
        ioCtrl.updateButtonLabel();
        ioCtrl.refreshCanvasIfCollapsed();
        requestAnimationFrame(() => syncAll(true));
        return res;
    };

    const refreshFromNode = (data = null) => {
        hideNativeStateWidget();
        const w = node.widgets?.find((item) => item && item.name === "controller_state");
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
        cleanseNullMetaProps(node);
        syncSlotsToControls();
        populateGroupSelect();
        sizing.syncNow(true);
        ioCtrl.applyCollapse(true);
        syncAll(true);
        persistState(node, state);
        app.graph?.setDirtyCanvas(true, true);
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        refreshFromNode(data);
        return res;
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        activeControllers.delete(this);
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    node.__jGroupCtrlUI = { refreshFromNode, syncAll };
    activeControllers.set(node, { syncAll });
    ensureGlobalSyncHooks();

    refreshFromNode();
    requestAnimationFrame(() => {
        populateGroupSelect();
        sizing.syncNow(true);
        ioCtrl.applyCollapse(false);
        syncAll(true);
    });
}

app.registerExtension({
    name: EXT_NAME,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;
        const prevCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const ret = prevCreated ? prevCreated.apply(this, arguments) : undefined;
            if (!this.__jGroupCtrlAttached) {
                this.__jGroupCtrlAttached = true;
                attachGroupControllerUI(this);
            } else {
                this.__jGroupCtrlUI?.refreshFromNode?.();
            }
            return ret;
        };
    },
});
