import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

const EXT_NAME = "jvXnodes.UniversalPipe";
const PIPE_IN_TYPE = "jvX_PipeIn";
const PIPE_OUT_TYPE = "jvX_PipeOut";
const PIPE_LINK_TYPE = "JVX_PIPE";
const SUBGRAPH_INPUT_NODE_ID = -10;

function ensurePipeId(node, prefix) {
    node.properties = node.properties || {};
    if (!node.properties.jvXPipeId) {
        node.properties.jvXPipeId = `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    }
    const idWidget = node.widgets?.find((w) => w.name === "pipe_id");
    if (idWidget) {
        idWidget.value = node.properties.jvXPipeId;
    }
    return node.properties.jvXPipeId;
}

function getHiddenWidget(node, name) {
    return node.widgets?.find((w) => w.name === name) || null;
}

function hideUtilityWidget(widget) {
    if (!widget) return;
    widget.hidden = true;
    if (!widget.options) widget.options = {};
    widget.options.hidden = true;
    widget.computeSize = () => [0, -4];
    widget.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    if (!window.LiteGraph || !window.LiteGraph.vueNodesMode) {
        widget.draw = () => {};
    }
    if (widget.element) {
        widget.element.style.display = "none";
    }
    if (widget.inputEl) {
        widget.inputEl.style.display = "none";
    }
}

function sanitizeSlotBaseName(rawName, fallback = "input") {
    const cleaned = String(rawName || fallback)
        .trim()
        .replace(/[^a-zA-Z0-9_]/g, "_")
        .replace(/^_+|_+$/g, "");
    return cleaned || fallback;
}

function makeUniqueSlotName(baseName, node, excludeInput = null) {
    const used = new Set();
    if (Array.isArray(node.inputs)) {
        for (const inp of node.inputs) {
            if (inp && inp !== excludeInput && inp.name) {
                used.add(String(inp.name));
            }
        }
    }
    const base = sanitizeSlotBaseName(baseName, "input");
    if (!used.has(base)) return base;
    let i = 1;
    while (used.has(`${base}_${i}`)) {
        i += 1;
    }
    return `${base}_${i}`;
}

function normalizeSlotType(rawType) {
    if (rawType == null || rawType === 0 || rawType === "0" || rawType === "*" || rawType === "") {
        return "*";
    }
    if (Array.isArray(rawType)) {
        return "COMBO";
    }
    const s = String(rawType).trim();
    if (!s || s === "*" || s === "0" || s === "undefined" || s === "null") {
        return "*";
    }
    return s;
}

function getGraph(node) {
    return node?.graph || app.graph || null;
}

function getLinkFromGraph(graph, linkId) {
    if (!graph || linkId == null) return null;
    if (typeof graph.getLink === "function") {
        const lk = graph.getLink(linkId) || graph.getLink(Number(linkId));
        if (lk) return lk;
    }
    if (graph._links instanceof Map) {
        const lk = graph._links.get(linkId) || graph._links.get(Number(linkId));
        if (lk) return lk;
    }
    if (graph.links) {
        if (graph.links instanceof Map) {
            const lk = graph.links.get(linkId) || graph.links.get(Number(linkId));
            if (lk) return lk;
        }
        if (graph.links[linkId]) return graph.links[linkId];
        if (graph.links[String(linkId)]) return graph.links[String(linkId)];
    }
    return null;
}

function getGraphLink(node, linkId) {
    return getLinkFromGraph(getGraph(node), linkId);
}

// =========================================================================
// Subgraph & Reroute Graph Traversal Helpers
// =========================================================================

function getNodeSubgraph(node) {
    if (!node) return null;
    if (node.subgraph && typeof node.subgraph === "object") return node.subgraph;
    if (typeof node.isSubgraphNode === "function" && node.isSubgraphNode() && node.subgraph) {
        return node.subgraph;
    }
    return null;
}

function findParentSubgraphNode(targetGraph) {
    if (!targetGraph || !app.graph || targetGraph === app.graph) return null;

    const visited = new Set();
    const search = (g) => {
        if (!g || visited.has(g)) return null;
        visited.add(g);
        const nodes = g._nodes || g.nodes || [];
        for (const n of nodes) {
            const sg = getNodeSubgraph(n);
            if (!sg) continue;
            if (sg === targetGraph || (targetGraph.id && sg.id === targetGraph.id)) {
                return { parentGraph: g, subgraphNode: n };
            }
            const nested = search(sg);
            if (nested) return nested;
        }
        return null;
    };
    return search(app.graph);
}

function isSubgraphInputOrigin(graph, originId) {
    if (!graph) return false;
    if (originId === SUBGRAPH_INPUT_NODE_ID) return true;
    if (graph.inputNode && originId === graph.inputNode.id) return true;
    return false;
}

function isRerouteNode(node) {
    if (!node) return false;
    const t = String(node.type || node.comfyClass || "").toLowerCase();
    if (t === "reroute" || t.includes("reroute")) return true;
    if (
        (!node.widgets || node.widgets.length === 0) &&
        Array.isArray(node.inputs) &&
        node.inputs.length === 1 &&
        Array.isArray(node.outputs) &&
        node.outputs.length === 1 &&
        node.comfyClass !== PIPE_IN_TYPE &&
        node.comfyClass !== PIPE_OUT_TYPE
    ) {
        return true;
    }
    return false;
}

function resolveUpstreamOrigin(startGraph, startLinkId, maxDepth = 16) {
    let curGraph = startGraph;
    let curLinkId = startLinkId;
    const visited = new Set();

    for (let depth = 0; depth < maxDepth; depth++) {
        if (!curGraph || curLinkId == null) return null;
        const visitKey = `${curGraph.id || "root"}:${curLinkId}`;
        if (visited.has(visitKey)) return null;
        visited.add(visitKey);

        const link = getLinkFromGraph(curGraph, curLinkId);
        if (!link) return null;

        // Cross out of subgraph boundary (origin is SubgraphInputNode, id = -10)
        if (isSubgraphInputOrigin(curGraph, link.origin_id)) {
            const parentInfo = findParentSubgraphNode(curGraph);
            if (!parentInfo) {
                // Fallback: inspect subgraph's own input slot metadata
                const sgIn =
                    curGraph.inputs?.[link.origin_slot] ||
                    curGraph.inputNode?.slots?.[link.origin_slot];
                if (sgIn) {
                    return {
                        graph: curGraph,
                        originNode: curGraph.inputNode || null,
                        originSlot: sgIn,
                        originName: String(sgIn.name || sgIn.label || "data"),
                        type: normalizeSlotType(sgIn.type),
                    };
                }
                return null;
            }
            const parentInp = parentInfo.subgraphNode.inputs?.[link.origin_slot];
            if (!parentInp || parentInp.link == null) return null;
            curGraph = parentInfo.parentGraph;
            curLinkId = parentInp.link;
            continue;
        }

        const originNode = curGraph.getNodeById?.(link.origin_id);
        if (!originNode) return null;

        // Traverse Reroute
        if (isRerouteNode(originNode) && originNode.inputs?.[0]?.link != null) {
            curLinkId = originNode.inputs[0].link;
            continue;
        }

        // Traverse SubgraphNode output (enter subgraph to find its internal source)
        const originSg = getNodeSubgraph(originNode);
        if (originSg) {
            const sgOut =
                originSg.outputs?.[link.origin_slot] ||
                originSg.outputNode?.slots?.[link.origin_slot];
            const innerLinkIds = sgOut?.linkIds || (sgOut?.link != null ? [sgOut.link] : []);
            if (innerLinkIds.length > 0) {
                curGraph = originSg;
                curLinkId = innerLinkIds[0];
                continue;
            }
        }

        const originOut = originNode.outputs?.[link.origin_slot];
        if (!originOut) return null;

        return {
            graph: curGraph,
            originNode,
            originSlot: originOut,
            originName: String(originOut.name || originOut.label || "data"),
            type: normalizeSlotType(originOut.type),
        };
    }
    return null;
}

function getConnectedOriginSlotInfo(node, inputSlot) {
    const g = getGraph(node);
    if (!inputSlot || inputSlot.link == null || !g) return null;
    return resolveUpstreamOrigin(g, inputSlot.link);
}

function getPipeInSlots(pipeInNode) {
    const slots = [];
    if (!Array.isArray(pipeInNode.inputs)) return slots;
    for (const inp of pipeInNode.inputs) {
        if (!inp || inp.name === "pipe" || inp.type === PIPE_LINK_TYPE) continue;
        if (inp.link != null) {
            const info = getConnectedOriginSlotInfo(pipeInNode, inp);
            const resolvedType = info ? normalizeSlotType(info.type) : normalizeSlotType(inp.type);
            slots.push({
                name: String(inp.name),
                type: resolvedType,
                sourceName: info ? info.originName : String(inp.name),
            });
        }
    }
    return slots;
}

function syncPipeInSchemaAndTrailingSlot(pipeInNode) {
    if (!pipeInNode || pipeInNode.__jSyncingIn) return;
    pipeInNode.__jSyncingIn = true;
    try {
        ensurePipeId(pipeInNode, "pipe_in");

        if (!Array.isArray(pipeInNode.inputs)) {
            pipeInNode.inputs = [];
        }

        for (const inp of pipeInNode.inputs) {
            if (!inp || inp.type === PIPE_LINK_TYPE) continue;
            if (inp.link != null) {
                const info = getConnectedOriginSlotInfo(pipeInNode, inp);
                if (info && info.originName) {
                    const desired = makeUniqueSlotName(info.originName, pipeInNode, inp);
                    if (inp.name !== desired) {
                        inp.name = desired;
                        inp.label = desired;
                    }
                }
                if (info && info.type && info.type !== "*") {
                    inp.type = info.type;
                }
            }
        }

        // Keep exactly one trailing empty input slot (remove extra empties without disturbing connected ones)
        const emptyIndices = [];
        for (let i = 0; i < pipeInNode.inputs.length; i++) {
            const inp = pipeInNode.inputs[i];
            if (inp && inp.type !== PIPE_LINK_TYPE && inp.link == null) {
                emptyIndices.push(i);
            }
        }

        // Remove all empty inputs except if the very last input is already an empty wildcard slot
        const lastIdx = pipeInNode.inputs.length - 1;
        const keepLastEmpty =
            emptyIndices.length > 0 && emptyIndices[emptyIndices.length - 1] === lastIdx;

        for (let k = emptyIndices.length - 1; k >= 0; k--) {
            const idx = emptyIndices[k];
            if (keepLastEmpty && idx === lastIdx) {
                pipeInNode.inputs[idx].type = "*";
                continue;
            }
            pipeInNode.removeInput(idx);
        }

        if (!keepLastEmpty) {
            const slotName = makeUniqueSlotName("input", pipeInNode, null);
            pipeInNode.addInput(slotName, "*");
        }

        const activeSlots = getPipeInSlots(pipeInNode);
        const schemaWidget = getHiddenWidget(pipeInNode, "pipe_schema");
        if (schemaWidget) {
            schemaWidget.value = JSON.stringify(activeSlots);
        }

        api.fetchApi("/jvx_pipe_schema", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                pipe_id: pipeInNode.properties.jvXPipeId,
                slots: activeSlots,
            }),
        }).catch(() => {});

        pipeInNode.setSize?.(pipeInNode.computeSize());
        pipeInNode.setDirtyCanvas?.(true, true);

        syncAllConnectedPipeOuts(pipeInNode, activeSlots);
    } finally {
        pipeInNode.__jSyncingIn = false;
    }
}

function findConnectedPipeInNode(pipeOutNode) {
    const g = getGraph(pipeOutNode);
    if (!pipeOutNode || !g) return null;
    const pipeInput = pipeOutNode.inputs?.find((inp) => inp && inp.name === "pipe");
    if (!pipeInput || pipeInput.link == null) return null;

    const resolved = resolveUpstreamOrigin(g, pipeInput.link);
    if (resolved?.originNode?.comfyClass === PIPE_IN_TYPE) {
        return resolved.originNode;
    }
    return null;
}

function collectDownstreamPipeOuts(graph, linkIds, outList, visited) {
    if (!graph || !Array.isArray(linkIds)) return;
    for (const lid of linkIds) {
        if (lid == null) continue;
        const vKey = `${graph.id || "root"}:${lid}`;
        if (visited.has(vKey)) continue;
        visited.add(vKey);

        const link = getLinkFromGraph(graph, lid);
        if (!link) continue;

        const targetNode = graph.getNodeById?.(link.target_id);
        if (!targetNode) continue;

        if (targetNode.comfyClass === PIPE_OUT_TYPE) {
            if (!outList.includes(targetNode)) {
                outList.push(targetNode);
            }
            continue;
        }

        // Traverse Reroute
        if (isRerouteNode(targetNode)) {
            const rLinks = targetNode.outputs?.[0]?.links;
            if (Array.isArray(rLinks) && rLinks.length > 0) {
                collectDownstreamPipeOuts(graph, rLinks, outList, visited);
            }
            continue;
        }

        // Traverse INTO SubgraphNode!
        const sg = getNodeSubgraph(targetNode);
        if (sg) {
            const sgInput =
                sg.inputs?.[link.target_slot] ||
                sg.inputNode?.slots?.[link.target_slot];
            const innerLinks =
                (Array.isArray(sgInput?.linkIds) && sgInput.linkIds) ||
                (Array.isArray(sgInput?.links) && sgInput.links) ||
                [];
            if (innerLinks.length > 0) {
                collectDownstreamPipeOuts(sg, innerLinks, outList, visited);
            } else {
                // Fallback: scan subgraph links originating from inputNode at target_slot
                const fallbackIds = [];
                const allLinks = sg.links instanceof Map ? [...sg.links.values()] : Object.values(sg.links || {});
                for (const innerLk of allLinks) {
                    if (
                        innerLk &&
                        isSubgraphInputOrigin(sg, innerLk.origin_id) &&
                        innerLk.origin_slot === link.target_slot
                    ) {
                        fallbackIds.push(innerLk.id);
                    }
                }
                if (fallbackIds.length > 0) {
                    collectDownstreamPipeOuts(sg, fallbackIds, outList, visited);
                }
            }
        }
    }
}

function syncAllConnectedPipeOuts(pipeInNode, explicitSlots = null) {
    const g = getGraph(pipeInNode);
    if (!pipeInNode || !g) return;
    const pipeOutSlot = pipeInNode.outputs?.find((out) => out && out.type === PIPE_LINK_TYPE);
    if (!pipeOutSlot || !Array.isArray(pipeOutSlot.links) || pipeOutSlot.links.length === 0) return;

    const slots = Array.isArray(explicitSlots) ? explicitSlots : getPipeInSlots(pipeInNode);
    const downstreamOuts = [];
    collectDownstreamPipeOuts(g, [...pipeOutSlot.links], downstreamOuts, new Set());

    for (const targetNode of downstreamOuts) {
        applySlotsToPipeOut(targetNode, slots);
    }
}

function arePipeOutSlotsIdentical(pipeOutNode, desiredSlots) {
    const cur = Array.isArray(pipeOutNode.outputs) ? pipeOutNode.outputs : [];
    if (cur.length !== desiredSlots.length) return false;
    for (let i = 0; i < desiredSlots.length; i++) {
        const c = cur[i];
        const d = desiredSlots[i];
        if (!c) return false;
        if (String(c.name || "") !== d.name) return false;
        if (normalizeSlotType(c.type) !== d.type) return false;
    }
    return true;
}

function applySlotsToPipeOut(pipeOutNode, slots) {
    if (!pipeOutNode || pipeOutNode.__jSyncingOut) return;
    pipeOutNode.__jSyncingOut = true;
    try {
        ensurePipeId(pipeOutNode, "pipe_out");
        const safeSlots = Array.isArray(slots) ? slots : [];

        const desired =
            safeSlots.length === 0
                ? [{ name: "pipe", type: PIPE_LINK_TYPE }]
                : safeSlots.map((s, idx) => ({
                      name: String(s.name || `out_${idx}`),
                      type: normalizeSlotType(s.type),
                  }));

        const outSchemaWidget = getHiddenWidget(pipeOutNode, "output_schema");
        if (outSchemaWidget) {
            outSchemaWidget.value = JSON.stringify(
                safeSlots.map((s) => ({ name: s.name, type: normalizeSlotType(s.type) }))
            );
        }

        // CRITICAL: Do NOT tear down or recreate outputs when schema is already identical!
        // Rebuilding outputs on every connection change caused existing wires to be dropped.
        if (arePipeOutSlotsIdentical(pipeOutNode, desired)) {
            return;
        }

        // In-place diff update so existing output links are preserved without disconnect/reconnect churn
        if (!Array.isArray(pipeOutNode.outputs)) {
            pipeOutNode.outputs = [];
        }

        // Remove excess trailing outputs first
        while (pipeOutNode.outputs.length > desired.length) {
            const idx = pipeOutNode.outputs.length - 1;
            pipeOutNode.disconnectOutput?.(idx);
            pipeOutNode.removeOutput(idx);
        }

        // Update existing outputs in-place or append new ones
        for (let idx = 0; idx < desired.length; idx++) {
            const d = desired[idx];
            if (idx < pipeOutNode.outputs.length) {
                const out = pipeOutNode.outputs[idx];
                const prevType = normalizeSlotType(out.type);
                out.name = d.name;
                out.label = d.name;
                out.type = d.type;
                // Only disconnect if the slot changed from/to incompatible concrete types
                if (prevType !== d.type && prevType !== "*" && d.type !== "*") {
                    const g = getGraph(pipeOutNode);
                    if (g && Array.isArray(out.links) && out.links.length > 0) {
                        for (const lid of [...out.links]) {
                            const lk = getLinkFromGraph(g, lid);
                            if (!lk) continue;
                            const tgtNode = g.getNodeById?.(lk.target_id);
                            const tgtInp = tgtNode?.inputs?.[lk.target_slot];
                            const tgtType = normalizeSlotType(tgtInp?.type);
                            if (tgtType !== "*" && tgtType !== d.type) {
                                g.removeLink?.(lid);
                            }
                        }
                    }
                }
            } else {
                pipeOutNode.addOutput(d.name, d.type);
            }
        }

        pipeOutNode.setSize?.(pipeOutNode.computeSize());
        pipeOutNode.setDirtyCanvas?.(true, true);
    } finally {
        pipeOutNode.__jSyncingOut = false;
    }
}

async function refreshPipeOutFromRemote(pipeOutNode) {
    if (!pipeOutNode) return;
    const connectedIn = findConnectedPipeInNode(pipeOutNode);
    if (connectedIn) {
        // Read slots from PipeIn directly without mutating PipeIn unnecessarily
        const activeSlots = getPipeInSlots(connectedIn);
        applySlotsToPipeOut(pipeOutNode, activeSlots);
        return;
    }

    const g = getGraph(pipeOutNode);
    const pipeInput = pipeOutNode.inputs?.find((inp) => inp && inp.name === "pipe");
    if (!pipeInput || pipeInput.link == null || !g) {
        applySlotsToPipeOut(pipeOutNode, []);
        return;
    }

    const resolved = resolveUpstreamOrigin(g, pipeInput.link);
    const originPipeId = resolved?.originNode?.properties?.jvXPipeId;
    if (originPipeId) {
        try {
            const resp = await api.fetchApi(`/jvx_pipe_schema?pipe_id=${encodeURIComponent(originPipeId)}`);
            if (resp.ok) {
                const data = await resp.json();
                if (Array.isArray(data?.slots)) {
                    applySlotsToPipeOut(pipeOutNode, data.slots);
                    return;
                }
            }
        } catch {}
    }

    const outSchemaWidget = getHiddenWidget(pipeOutNode, "output_schema");
    if (outSchemaWidget?.value) {
        try {
            const parsed = JSON.parse(outSchemaWidget.value);
            if (Array.isArray(parsed)) {
                applySlotsToPipeOut(pipeOutNode, parsed);
                return;
            }
        } catch {}
    }
    applySlotsToPipeOut(pipeOutNode, []);
}

function setupPipeInNode(node) {
    ensurePipeId(node, "pipe_in");
    hideUtilityWidget(getHiddenWidget(node, "pipe_id"));
    hideUtilityWidget(getHiddenWidget(node, "pipe_schema"));

    if (!node.outputs || node.outputs.length === 0) {
        node.addOutput("pipe", PIPE_LINK_TYPE);
    }

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function (type, slotIndex, isConnected, linkInfo, ioSlot) {
        const res = prevOnConnectionsChange ? prevOnConnectionsChange.apply(this, arguments) : undefined;
        window.setTimeout(() => {
            syncPipeInSchemaAndTrailingSlot(this);
        }, 10);
        return res;
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function () {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        window.setTimeout(() => {
            syncPipeInSchemaAndTrailingSlot(this);
        }, 20);
        return res;
    };

    window.setTimeout(() => {
        syncPipeInSchemaAndTrailingSlot(node);
    }, 10);
}

function setupPipeOutNode(node) {
    ensurePipeId(node, "pipe_out");
    hideUtilityWidget(getHiddenWidget(node, "pipe_id"));
    hideUtilityWidget(getHiddenWidget(node, "output_schema"));

    if (!node.inputs || node.inputs.length === 0) {
        node.addInput("pipe", PIPE_LINK_TYPE);
    }

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function (type, slotIndex, isConnected, linkInfo, ioSlot) {
        const res = prevOnConnectionsChange ? prevOnConnectionsChange.apply(this, arguments) : undefined;
        // CRITICAL: Only refresh outputs when the `pipe` INPUT changes (LiteGraph.INPUT === 1).
        // Never rebuild outputs when connecting/disconnecting an OUTPUT wire!
        const isInputChange =
            type === 1 ||
            (typeof LiteGraph !== "undefined" && type === LiteGraph.INPUT);
        if (isInputChange) {
            window.setTimeout(() => {
                refreshPipeOutFromRemote(this);
            }, 10);
        }
        return res;
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function () {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        window.setTimeout(() => {
            refreshPipeOutFromRemote(this);
        }, 30);
        return res;
    };

    window.setTimeout(() => {
        refreshPipeOutFromRemote(node);
    }, 10);
}

app.registerExtension({
    name: EXT_NAME,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name === PIPE_IN_TYPE) {
            const origCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                const r = origCreated ? origCreated.apply(this, arguments) : undefined;
                if (!this.__jPipeInSetup) {
                    this.__jPipeInSetup = true;
                    setupPipeInNode(this);
                }
                return r;
            };
        } else if (nodeData.name === PIPE_OUT_TYPE) {
            const origCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                const r = origCreated ? origCreated.apply(this, arguments) : undefined;
                if (!this.__jPipeOutSetup) {
                    this.__jPipeOutSetup = true;
                    setupPipeOutNode(this);
                }
                return r;
            };
        }
    },
});
