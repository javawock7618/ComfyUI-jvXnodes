import { app } from "../../../scripts/app.js";
import { hideWidget, isLiveGraphNode, isSizePair } from "./core_ui.js";

const EXT_NAME = "jvXnodes.MultiSwitch";
const TARGET_NODE = "jvX_MultiSwitch";
const MAX_PAIRS = 32;

const COLOR_A_BG = "rgba(14, 116, 144, 0.24)";
const COLOR_A_BORDER = "rgba(56, 189, 248, 0.72)";
const COLOR_A_TEXT = "#38bdf8";
const COLOR_A_DOT = "#0ea5e9";

const COLOR_B_BG = "rgba(180, 83, 9, 0.24)";
const COLOR_B_BORDER = "rgba(251, 191, 36, 0.72)";
const COLOR_B_TEXT = "#fbbf24";
const COLOR_B_DOT = "#f59e0b";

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

function normalizeType(rawType) {
    if (!rawType) return "*";
    if (typeof rawType === "object" && rawType != null) {
        return "*";
    }
    const t = String(rawType).trim();
    if (!t || t === "*") return "*";
    return t;
}

function typeSlug(rawType) {
    const t = normalizeType(rawType);
    if (t === "*") return "input";
    const clean = t.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return clean || "input";
}

function captureGenuineSelectBDescriptor(node) {
    if (!node || !Array.isArray(node.inputs)) return;
    const sb = node.inputs.find((inp) => inp && inp.name === "select_b");
    if (sb && sb.widget) {
        node.__jSelectBMeta = {
            widget: sb.widget,
        };
    }
}

function removeHiddenSchemaInputSlot(node) {
    if (!node || !Array.isArray(node.inputs)) return;
    for (let i = node.inputs.length - 1; i >= 0; i--) {
        const inp = node.inputs[i];
        if (inp && inp.name === "switch_schema") {
            node.removeInput(i);
        }
    }
}

function isSwitchPairSlot(inp) {
    if (!inp || inp.name === "select_b" || inp.widget) return false;
    return /^.+?_(a|b)$/.test(String(inp.name || ""));
}

function applyTypeToSlot(slot, newType) {
    if (!slot) return;
    slot.type = normalizeType(newType);
    if ("shape" in slot) {
        delete slot.shape;
    }
}

function readInputConnection(node, slot) {
    if (!slot || slot.link == null) return null;
    const lk = getGraphLink(node, slot.link);
    if (!lk) return null;
    const g = getGraph(node);
    const srcNode = g?.getNodeById?.(lk.origin_id);
    const srcOut = srcNode?.outputs?.[lk.origin_slot];
    const fromOut = normalizeType(srcOut?.type);
    const resolvedType = fromOut !== "*" ? fromOut : normalizeType(lk.type);
    return {
        originId: lk.origin_id,
        originSlot: lk.origin_slot,
        parentId: lk.parentId,
        type: resolvedType,
    };
}

function sameInputConnection(connA, connB) {
    if (!connA && !connB) return true;
    if (!connA || !connB) return false;
    return (
        connA.originId === connB.originId &&
        connA.originSlot === connB.originSlot &&
        (connA.parentId ?? null) === (connB.parentId ?? null)
    );
}

function connectSourceToInput(node, targetSlotIdx, conn) {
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

function readOutputTargets(node, outSlot) {
    if (!outSlot || !Array.isArray(outSlot.links) || outSlot.links.length === 0) return [];
    const targets = [];
    for (const lid of outSlot.links) {
        const lk = getGraphLink(node, lid);
        if (lk) {
            targets.push({
                targetId: lk.target_id,
                targetSlot: lk.target_slot,
                parentId: lk.parentId,
            });
        }
    }
    return targets;
}

function sameOutputTargets(listA, listB) {
    const a = listA || [];
    const b = listB || [];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (
            a[i].targetId !== b[i].targetId ||
            a[i].targetSlot !== b[i].targetSlot ||
            (a[i].parentId ?? null) !== (b[i].parentId ?? null)
        ) {
            return false;
        }
    }
    return true;
}

function clearRowHighlight(el) {
    if (!el || !el.style) return;
    el.style.background = "";
    el.style.borderLeft = "";
    el.style.borderRadius = "";
    el.style.paddingLeft = "";
    if (el.dataset) {
        delete el.dataset.jMsStyled;
    }
}

function hasSwitchControlInside(el) {
    if (!el || typeof el.querySelector !== "function") return false;
    return Boolean(
        el.querySelector(
            'input, button, [role="switch"], [class*="toggle"], [class*="switch"]'
        )
    );
}

function isInsideMultiSwitchCard(el) {
    if (!el || typeof el.closest !== "function") return false;
    const card = el.closest(
        '[data-node-id], .lg-node, .comfy-node, [class*="node"]'
    );
    if (!card) return true;
    const txt = card.textContent || "";
    return txt.includes("Multi Switch") || txt.includes("jvX_MultiSwitch") || txt.includes("select_b");
}

function getPairSlotNameSets(node) {
    const namesA = new Set();
    const namesB = new Set();
    for (const inp of node?.inputs || []) {
        if (!isSwitchPairSlot(inp)) continue;
        const n = String(inp.name || "");
        if (n.endsWith("_b")) {
            namesB.add(n);
        } else if (n.endsWith("_a")) {
            namesA.add(n);
        }
    }
    return { namesA, namesB };
}

function styleDomSlotRows(node, namesA = null, namesB = null) {
    if (typeof document === "undefined" || !node) return;
    if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode === false) return;

    let setA = namesA instanceof Set ? namesA : null;
    let setB = namesB instanceof Set ? namesB : null;
    if (!setA || !setB) {
        const derived = getPairSlotNameSets(node);
        if (!setA) setA = derived.namesA;
        if (!setB) setB = derived.namesB;
    }

    const applyColor = (row, side) => {
        if (!row || !row.style) return;
        if (hasSwitchControlInside(row) || (row.textContent || "").includes("select_b")) {
            clearRowHighlight(row);
            return;
        }
        row.style.background = side === "a" ? COLOR_A_BG : COLOR_B_BG;
        row.style.borderLeft = `3px solid ${side === "a" ? COLOR_A_TEXT : COLOR_B_TEXT}`;
        row.style.borderRadius = "4px";
        row.style.paddingLeft = "4px";
        if (row.dataset) row.dataset.jMsStyled = "1";
    };

    const nodeId = node.id;
    const containers = nodeId != null
        ? Array.from(
              document.querySelectorAll(
                  `[data-node-id="${nodeId}"], .lg-node[data-id="${nodeId}"], .comfy-node[data-node-id="${nodeId}"]`
              )
          )
        : [];

    let roots = containers;
    if (roots.length === 0) {
        const candidateCards = Array.from(
            document.querySelectorAll("[data-node-id], .lg-node, .comfy-node")
        ).filter((card) => {
            const txt = card.textContent || "";
            return txt.includes("Multi Switch") || txt.includes("jvX_MultiSwitch") || txt.includes("select_b");
        });
        if (candidateCards.length === 0) return;
        roots = candidateCards;
    }

    for (const root of roots) {
        const prevStyled = root.querySelectorAll?.('[data-j-ms-styled="1"]') || [];
        for (const el of prevStyled) {
            const rawName = (el.getAttribute?.("data-slot-name") || el.dataset?.slotName || el.textContent || "").trim();
            if (rawName === "select_b" || hasSwitchControlInside(el) || (!setA.has(rawName) && !setB.has(rawName))) {
                clearRowHighlight(el);
            }
        }

        const slotEls = root.querySelectorAll?.(
            "[data-slot-name], .lg-slot, .comfy-slot, .slot-row"
        ) || [];
        for (const el of slotEls) {
            if (containers.length === 0 && !isInsideMultiSwitchCard(el)) continue;
            const nameAttr = (el.getAttribute?.("data-slot-name") || el.dataset?.slotName || "").trim();
            const txt = nameAttr || (el.textContent || "").trim();
            if (!txt || txt === "select_b") {
                clearRowHighlight(el);
                continue;
            }
            if (setA.has(txt)) {
                applyColor(el, "a");
            } else if (setB.has(txt)) {
                applyColor(el, "b");
            }
        }
    }

    for (const root of roots) {
        const labels = root.querySelectorAll("div, li, label, span");
        for (const el of labels) {
            if (el.children.length > 3) continue;
            const t = (el.textContent || "").trim();
            if (t === "select_b") {
                const wRow = el.closest("[data-j-ms-styled='1']") || el.parentElement;
                if (wRow?.dataset?.jMsStyled) clearRowHighlight(wRow);
                continue;
            }
            if (!setA.has(t) && !setB.has(t)) continue;
            if (containers.length === 0 && !isInsideMultiSwitchCard(el)) continue;
            const row = el.closest("[class*='slot'], [class*='input'], [class*='row']") || el.parentElement;
            if (!row || row.offsetHeight > 48 || row.offsetWidth > 420) continue;
            if (hasSwitchControlInside(row) || (row.textContent || "").includes("select_b")) {
                clearRowHighlight(row);
                continue;
            }
            applyColor(row, setA.has(t) ? "a" : "b");
        }
    }
}

function collectCurrentLogicalPairs(node) {
    const inputs = Array.isArray(node.inputs) ? node.inputs : [];
    const aSlots = [];
    const bSlots = [];
    for (const inp of inputs) {
        if (!isSwitchPairSlot(inp)) continue;
        if (String(inp.name).endsWith("_b")) {
            bSlots.push(inp);
        } else {
            aSlots.push(inp);
        }
    }

    const pairCount = Math.max(aSlots.length, bSlots.length);
    const logicalPairs = [];

    // Map currently connected pairs to their existing output targets in order
    let activeOutCursor = 0;
    const curOutputs = Array.isArray(node.outputs) ? node.outputs : [];

    for (let p = 0; p < pairCount; p++) {
        const aSlot = aSlots[p] || null;
        const bSlot = bSlots[p] || null;
        const aConn = readInputConnection(node, aSlot);
        const bConn = readInputConnection(node, bSlot);
        const hasConn = Boolean(aConn || bConn);

        let outTargets = [];
        if (hasConn && activeOutCursor < curOutputs.length) {
            outTargets = readOutputTargets(node, curOutputs[activeOutCursor]);
            activeOutCursor++;
        }

        logicalPairs.push({
            aConn,
            bConn,
            hasConn,
            outTargets,
        });
    }

    return logicalPairs;
}

function syncMultiSwitchSlots(node, allowSynthesize = false) {
    if (!node || node.__jSyncing) return;

    captureGenuineSelectBDescriptor(node);

    // If graph links are not yet hydrated during loadGraphData, retry shortly
    if (Array.isArray(node.inputs)) {
        for (const inp of node.inputs) {
            if (inp && inp.link != null && !getGraphLink(node, inp.link)) {
                setTimeout(() => syncMultiSwitchSlots(node, allowSynthesize), 30);
                return;
            }
        }
    }

    node.__jSyncing = true;
    try {
        node.inputs = node.inputs || [];
        node.outputs = node.outputs || [];

        // Remove internal switch_schema socket if WidgetInputs created one
        removeHiddenSchemaInputSlot(node);
        captureGenuineSelectBDescriptor(node);

        const rawPairs = collectCurrentLogicalPairs(node);

        // Ensure select_b widget-bound input slot stays intact at index 0 so:
        // 1) select_b remains a native toggle switch WITH a connectable BOOLEAN socket dot, and
        // 2) growing/shrinking pair slots at indices [1..N] never disconnects or deletes select_b.
        let sbIdx = node.inputs.findIndex((inp) => inp && inp.name === "select_b");
        if (sbIdx > 0) {
            // Remove pair slots sitting before select_b via official removeInput() so LiteGraph
            // shifts the genuine select_b slot (and its link target_slot if connected) to index 0.
            // Pair connections were already captured in rawPairs above and will be reconnected below.
            for (let idx = sbIdx - 1; idx >= 0; idx--) {
                node.removeInput(idx);
            }
            sbIdx = node.inputs.findIndex((inp) => inp && inp.name === "select_b");
        } else if (sbIdx < 0 && allowSynthesize) {
            const sbWidget = node.widgets?.find((w) => w && w.name === "select_b");
            if (sbWidget && typeof node.addInput === "function") {
                for (let idx = node.inputs.length - 1; idx >= 0; idx--) {
                    node.removeInput(idx);
                }
                const wRef = node.__jSelectBMeta?.widget || { name: "select_b" };
                node.addInput("select_b", "BOOLEAN", { widget: wRef });
                sbIdx = node.inputs.findIndex((inp) => inp && inp.name === "select_b");
            }
        }
        if (sbIdx >= 0 && node.inputs[sbIdx]) {
            node.inputs[sbIdx].type = "BOOLEAN";
            if (!node.inputs[sbIdx].widget) {
                node.inputs[sbIdx].widget = node.__jSelectBMeta?.widget || { name: "select_b" };
            }
        }
        const connectedPairs = rawPairs.filter((p) => p.hasConn);

        // Build desired pairs: all connected pairs in order + 1 trailing empty pair (up to MAX_PAIRS)
        const desiredPairs = [...connectedPairs];
        if (desiredPairs.length < MAX_PAIRS) {
            desiredPairs.push({
                aConn: null,
                bConn: null,
                hasConn: false,
                outTargets: [],
            });
        }

        // Compute dynamic names for each pair
        const typeCounts = new Map();
        const activeOutputs = [];
        const namesA = new Set();
        const namesB = new Set();

        for (let p = 0; p < desiredPairs.length; p++) {
            const pair = desiredPairs[p];
            const aType = pair.aConn?.type || "*";
            const bType = pair.bConn?.type || "*";
            const inferredType = aType !== "*" ? aType : (bType !== "*" ? bType : "*");

            let baseLabel;
            let outName;

            if (pair.hasConn && inferredType !== "*") {
                const slug = typeSlug(inferredType);
                const cnt = (typeCounts.get(slug) || 0) + 1;
                typeCounts.set(slug, cnt);
                baseLabel = cnt === 1 ? slug : `${slug}${cnt}`;
                outName = baseLabel;
            } else {
                const cnt = (typeCounts.get("input") || 0) + 1;
                typeCounts.set("input", cnt);
                baseLabel = cnt === 1 ? "input" : `input${cnt}`;
                outName = cnt === 1 ? "output" : `output${cnt}`;
            }

            pair.aName = `${baseLabel}_a`;
            pair.bName = `${baseLabel}_b`;
            pair.inferredType = inferredType;

            namesA.add(pair.aName);
            namesB.add(pair.bName);

            if (pair.hasConn) {
                activeOutputs.push({
                    index: activeOutputs.length + 1,
                    a_name: pair.aName,
                    b_name: pair.bName,
                    name: outName,
                    type: inferredType,
                    outTargets: pair.outTargets,
                });
            }
        }

        // Build flat desired pair-slot array: [A_0 .. A_{N-1}, B_0 .. B_{N-1}]
        const desiredSlots = [];
        for (const pair of desiredPairs) {
            desiredSlots.push({
                name: pair.aName,
                conn: pair.aConn,
                dotColor: COLOR_A_DOT,
            });
        }
        for (const pair of desiredPairs) {
            desiredSlots.push({
                name: pair.bName,
                conn: pair.bConn,
                dotColor: COLOR_B_DOT,
            });
        }

        // Locate fixed non-pair inputs at front (e.g. select_b widget input)
        let firstPairIdx = node.inputs.findIndex((inp) => isSwitchPairSlot(inp));
        if (firstPairIdx < 0) {
            firstPairIdx = node.inputs.length;
        }
        const currentPairSlotCount = node.inputs.length - firstPairIdx;
        const desiredPairSlotCount = desiredSlots.length;

        // 1. Disconnect any existing pair slot whose connection differs from desiredSlots (or will be removed)
        for (let k = 0; k < currentPairSlotCount; k++) {
            const actualIdx = firstPairIdx + k;
            const curSlot = node.inputs[actualIdx];
            const curConn = readInputConnection(node, curSlot);
            if (!curConn) continue;

            if (k >= desiredPairSlotCount || !sameInputConnection(curConn, desiredSlots[k].conn)) {
                node.disconnectInput?.(actualIdx);
            }
        }

        // 2. Grow or shrink pair slots at the end using official LiteGraph addInput / removeInput ONLY
        while (node.inputs.length - firstPairIdx < desiredPairSlotCount) {
            const k = node.inputs.length - firstPairIdx;
            const spec = desiredSlots[k];
            node.addInput(spec.name, "*");
        }
        while (node.inputs.length - firstPairIdx > desiredPairSlotCount) {
            node.removeInput(node.inputs.length - 1);
        }

        // 3. Apply names, labels, universal "*" type, and dot colors to all pair slots
        for (let k = 0; k < desiredPairSlotCount; k++) {
            const actualIdx = firstPairIdx + k;
            const slot = node.inputs[actualIdx];
            const spec = desiredSlots[k];
            if (!slot) continue;
            slot.name = spec.name;
            slot.label = spec.name;
            applyTypeToSlot(slot, "*");
            slot.color_on = spec.dotColor;
        }

        // 4. Reconnect shifted connections (e.g. Group B slots shifted down when a new pair was added) via official connect()
        for (let k = 0; k < desiredPairSlotCount; k++) {
            const actualIdx = firstPairIdx + k;
            const slot = node.inputs[actualIdx];
            const spec = desiredSlots[k];
            if (spec.conn && slot && slot.link == null) {
                connectSourceToInput(node, actualIdx, spec.conn);
            }
        }

        // 5. Sync outputs using official addOutput / removeOutput / connect
        const g = getGraph(node);
        if (activeOutputs.length === 0) {
            for (let k = node.outputs.length - 1; k >= 1; k--) {
                node.disconnectOutput?.(k);
                node.removeOutput(k);
            }
            if (node.outputs.length === 0) {
                node.addOutput("output", "*");
            } else {
                node.disconnectOutput?.(0);
            }
            node.outputs[0].name = "output";
            node.outputs[0].label = "output";
            applyTypeToSlot(node.outputs[0], "*");

            const schemaW = node.widgets?.find((w) => w.name === "switch_schema");
            if (schemaW) schemaW.value = "[]";
        } else {
            // Disconnect output slots whose target list changed or that will be removed
            for (let k = 0; k < node.outputs.length; k++) {
                const curTargets = readOutputTargets(node, node.outputs[k]);
                if (curTargets.length === 0) continue;
                if (k >= activeOutputs.length || !sameOutputTargets(curTargets, activeOutputs[k].outTargets)) {
                    node.disconnectOutput?.(k);
                }
            }

            while (node.outputs.length < activeOutputs.length) {
                const info = activeOutputs[node.outputs.length];
                node.addOutput(info.name, info.type);
            }
            while (node.outputs.length > activeOutputs.length) {
                node.removeOutput(node.outputs.length - 1);
            }

            for (let k = 0; k < activeOutputs.length; k++) {
                const info = activeOutputs[k];
                const outSlot = node.outputs[k];
                if (!outSlot) continue;
                outSlot.name = info.name;
                outSlot.label = info.name;
                applyTypeToSlot(outSlot, info.type);

                // Validate or restore output links
                const curTargets = readOutputTargets(node, outSlot);
                if (curTargets.length === 0 && info.outTargets.length > 0 && g) {
                    for (const t of info.outTargets) {
                        const targetNode = g.getNodeById?.(t.targetId);
                        const targetInp = targetNode?.inputs?.[t.targetSlot];
                        const targetType = normalizeType(targetInp?.type);
                        if (targetNode && (targetType === "*" || info.type === "*" || targetType === info.type)) {
                            if (t.parentId != null) {
                                node.connect(k, targetNode, t.targetSlot, t.parentId);
                            } else {
                                node.connect(k, targetNode, t.targetSlot);
                            }
                        }
                    }
                } else if (curTargets.length > 0 && info.type !== "*" && g) {
                    for (const lid of [...(outSlot.links || [])]) {
                        const lk = getGraphLink(node, lid);
                        const targetNode = lk ? g.getNodeById?.(lk.target_id) : null;
                        const targetInp = targetNode?.inputs?.[lk.target_slot];
                        const targetType = normalizeType(targetInp?.type);
                        if (targetType !== "*" && targetType !== info.type) {
                            g.removeLink?.(lid);
                        }
                    }
                }
            }

            const schemaW = node.widgets?.find((w) => w.name === "switch_schema");
            if (schemaW) {
                schemaW.value = JSON.stringify(
                    activeOutputs.map(({ index, a_name, b_name, name, type }) => ({
                        index,
                        a_name,
                        b_name,
                        name,
                        type,
                    }))
                );
            }
        }

        const computed = node.computeSize?.();
        const savedUserSize = node.properties?.jvXMultiSwitchSize;
        if (isSizePair(computed)) {
            const minAutoW = Math.max(140, computed[0] || 180);
            const minAutoH = Math.max(60, computed[1] || 80);
            const targetW = isSizePair(savedUserSize)
                ? Math.max(140, Math.round(savedUserSize[0]))
                : Math.max(200, minAutoW);
            const targetH = isSizePair(savedUserSize)
                ? Math.max(minAutoH, Math.round(savedUserSize[1]))
                : Math.max(80, minAutoH);
            node.__jvxApplyingSavedSize = true;
            try {
                if (typeof node.setSize === "function" && isLiveGraphNode(node)) {
                    node.setSize([targetW, targetH]);
                } else if (isSizePair(node.size)) {
                    node.size[0] = targetW;
                    node.size[1] = targetH;
                }
            } finally {
                node.__jvxApplyingSavedSize = false;
            }
        }
        styleDomSlotRows(node, namesA, namesB);
        node.setDirtyCanvas?.(true, true);

        setTimeout(() => {
            if (!isLiveGraphNode(node)) return;
            const c2 = node.computeSize?.();
            const saved2 = node.properties?.jvXMultiSwitchSize;
            if (isSizePair(c2) && typeof node.setSize === "function") {
                const minAutoW2 = Math.max(140, c2[0] || 180);
                const minAutoH2 = Math.max(60, c2[1] || 80);
                const tw2 = isSizePair(saved2) ? Math.max(140, Math.round(saved2[0])) : Math.max(200, minAutoW2);
                const th2 = isSizePair(saved2) ? Math.max(minAutoH2, Math.round(saved2[1])) : Math.max(80, minAutoH2);
                node.__jvxApplyingSavedSize = true;
                try {
                    node.setSize([tw2, th2]);
                } finally {
                    node.__jvxApplyingSavedSize = false;
                }
            }
            styleDomSlotRows(node, namesA, namesB);
            node.setDirtyCanvas?.(true, true);
        }, 50);
    } finally {
        node.__jSyncing = false;
    }
}

function drawGroupAreas(node, ctx) {
    if (!ctx || !Array.isArray(node.inputs) || node.flags?.collapsed) return;
    if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode) return;

    const slotGap = typeof LiteGraph !== "undefined" && LiteGraph.NODE_SLOT_HEIGHT ? LiteGraph.NODE_SLOT_HEIGHT : 20;
    const titleH = typeof LiteGraph !== "undefined" && LiteGraph.NODE_TITLE_HEIGHT ? LiteGraph.NODE_TITLE_HEIGHT : 30;
    const w = node.size?.[0] || 200;

    let firstA = -1, lastA = -1;
    let firstB = -1, lastB = -1;

    for (let i = 0; i < node.inputs.length; i++) {
        const inp = node.inputs[i];
        if (!isSwitchPairSlot(inp)) continue;
        const n = String(inp.name || "");
        if (n.endsWith("_a")) {
            if (firstA < 0) firstA = i;
            lastA = i;
        } else if (n.endsWith("_b")) {
            if (firstB < 0) firstB = i;
            lastB = i;
        }
    }

    const slotYTop = (idx) => {
        const pos = node.getConnectionPos?.(true, idx, [0, 0]);
        if (isSizePair(pos)) {
            return (pos[1] - (node.pos?.[1] || 0)) - slotGap * 0.5;
        }
        return titleH + idx * slotGap + 6;
    };

    ctx.save();
    ctx.font = "bold 9px sans-serif";
    ctx.textBaseline = "middle";

    if (firstA >= 0 && lastA >= firstA) {
        const y1 = slotYTop(firstA) - 2;
        const y2 = slotYTop(lastA) + slotGap + 2;
        const h = Math.max(18, y2 - y1);
        ctx.fillStyle = COLOR_A_BG;
        ctx.strokeStyle = COLOR_A_BORDER;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect?.(4, y1, w - 8, h, 4);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = COLOR_A_TEXT;
        ctx.textAlign = "right";
        ctx.fillText("A", w - 10, y1 + 8);
    }

    if (firstB >= 0 && lastB >= firstB) {
        const y1 = slotYTop(firstB) - 2;
        const y2 = slotYTop(lastB) + slotGap + 2;
        const h = Math.max(18, y2 - y1);
        ctx.fillStyle = COLOR_B_BG;
        ctx.strokeStyle = COLOR_B_BORDER;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect?.(4, y1, w - 8, h, 4);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = COLOR_B_TEXT;
        ctx.textAlign = "right";
        ctx.fillText("B", w - 10, y1 + 8);
    }

    ctx.restore();
}

function scheduleSync(node, delayMs = 15, allowSynthesize = true) {
    if (!node || node.__jSyncing) return;
    if (node.__jSyncTimer) {
        clearTimeout(node.__jSyncTimer);
    }
    node.__jSyncTimer = setTimeout(() => {
        node.__jSyncTimer = null;
        syncMultiSwitchSlots(node, allowSynthesize);
    }, delayMs);
}

function hideSchemaWidget(node) {
    const w = hideWidget(node, "switch_schema");
    if (!w) return;
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
}

const trackedMultiSwitchNodes = new Set();
let domStyleObserver = null;
let domRestyleTimer = null;

function restyleAllTrackedNodes() {
    if (trackedMultiSwitchNodes.size === 0) return;
    for (const node of [...trackedMultiSwitchNodes]) {
        if (!node) {
            trackedMultiSwitchNodes.delete(node);
            continue;
        }
        styleDomSlotRows(node);
    }
}

function scheduleDomRestyleAll(delayMs = 60) {
    if (trackedMultiSwitchNodes.size === 0) return;
    if (domRestyleTimer) {
        clearTimeout(domRestyleTimer);
    }
    domRestyleTimer = setTimeout(() => {
        domRestyleTimer = null;
        restyleAllTrackedNodes();
    }, delayMs);
}

function ensureDomStyleObserver() {
    if (domStyleObserver || typeof MutationObserver === "undefined" || typeof document === "undefined") {
        return;
    }
    const target = document.body || document.documentElement;
    if (!target) return;

    domStyleObserver = new MutationObserver((mutations) => {
        if (trackedMultiSwitchNodes.size === 0) return;
        if (typeof LiteGraph !== "undefined" && LiteGraph.vueNodesMode === false) return;
        for (const m of mutations) {
            if (!m.addedNodes || m.addedNodes.length === 0) continue;
            for (const added of m.addedNodes) {
                if (added && added.nodeType === 1) {
                    scheduleDomRestyleAll(80);
                    return;
                }
            }
        }
    });

    // Observe childList only (not attributes/style) to avoid any feedback loop
    domStyleObserver.observe(target, { childList: true, subtree: true });
}

function attachMultiSwitch(node) {
    trackedMultiSwitchNodes.add(node);
    ensureDomStyleObserver();

    hideSchemaWidget(node);
    captureGenuineSelectBDescriptor(node);
    // Defer initial slot restructuring until after Comfy.WidgetInputs.nodeCreated(node)
    // has attached the native select_b widget-input descriptor.
    scheduleSync(node, 15, true);

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function () {
        const res = prevOnConnectionsChange ? prevOnConnectionsChange.apply(this, arguments) : undefined;
        if (!this.__jSyncing) {
            scheduleSync(this, 15, true);
        }
        return res;
    };

    const prevOnResize = node.onResize;
    node.onResize = function (size) {
        const target = isSizePair(size) ? size : this.size;
        if (isSizePair(target) && !this.__jSyncing && !this.__jvxApplyingSavedSize) {
            this.properties = this.properties || {};
            this.properties.jvXMultiSwitchSize = [Math.round(target[0]), Math.round(target[1])];
        }
        return prevOnResize ? prevOnResize.apply(this, arguments) : undefined;
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function () {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        hideSchemaWidget(this);
        captureGenuineSelectBDescriptor(this);
        scheduleSync(this, 30, true);
        return res;
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        if (this.__jSyncTimer) {
            clearTimeout(this.__jSyncTimer);
            this.__jSyncTimer = null;
        }
        trackedMultiSwitchNodes.delete(this);
        if (prevOnRemoved) {
            return prevOnRemoved.apply(this, arguments);
        }
    };

    const prevOnDrawForeground = node.onDrawForeground;
    node.onDrawForeground = function (ctx) {
        drawGroupAreas(this, ctx);
        if (prevOnDrawForeground) {
            return prevOnDrawForeground.apply(this, arguments);
        }
    };
}

app.registerExtension({
    name: EXT_NAME,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;
        const prevCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const ret = prevCreated ? prevCreated.apply(this, arguments) : undefined;
            if (!this.__jMultiSwitchAttached) {
                this.__jMultiSwitchAttached = true;
                attachMultiSwitch(this);
            }
            return ret;
        };
    },
    nodeCreated(node) {
        if (node?.comfyClass !== TARGET_NODE && node?.type !== TARGET_NODE) return;
        captureGenuineSelectBDescriptor(node);
        hideSchemaWidget(node);
        syncMultiSwitchSlots(node, false);
        scheduleSync(node, 15, true);
    },
});
