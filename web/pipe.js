import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

const EXT_NAME = "jvXnodes.UniversalPipe";
const PIPE_IN_TYPE = "jvX_PipeIn";
const PIPE_OUT_TYPE = "jvX_PipeOut";
const PIPE_LINK_TYPE = "JVX_PIPE";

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
    widget.computeSize = () => [0, -4];
    widget.draw = () => {};
    if (widget.element) {
        widget.element.style.display = "none";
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

function getConnectedOriginSlotInfo(node, inputSlot) {
    const g = getGraph(node);
    if (!inputSlot || inputSlot.link == null || !g) return null;
    const link = getGraphLink(node, inputSlot.link);
    if (!link) return null;
    const originNode = g.getNodeById?.(link.origin_id);
    if (!originNode) return null;
    const originOut = originNode.outputs?.[link.origin_slot];
    if (!originOut) return null;

    const rawType = originOut.type;
    const typeStr = (rawType === "*" || rawType == null || String(rawType).trim() === "")
        ? "*"
        : String(rawType).trim();

    return {
        originNode,
        originSlot: originOut,
        originName: String(originOut.name || originOut.label || "data"),
        type: typeStr,
    };
}

function getPipeInSlots(pipeInNode) {
    const slots = [];
    if (!Array.isArray(pipeInNode.inputs)) return slots;
    for (const inp of pipeInNode.inputs) {
        if (!inp || inp.name === "pipe" || inp.type === PIPE_LINK_TYPE) continue;
        if (inp.link != null) {
            const info = getConnectedOriginSlotInfo(pipeInNode, inp);
            slots.push({
                name: String(inp.name),
                type: info ? info.type : (inp.type || "*"),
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

        const unconnectedInputs = [];
        for (const inp of pipeInNode.inputs) {
            if (!inp || inp.type === PIPE_LINK_TYPE) continue;
            if (inp.link == null) {
                unconnectedInputs.push(inp);
            }
        }

        for (const extraEmpty of unconnectedInputs) {
            const idx = pipeInNode.inputs.indexOf(extraEmpty);
            if (idx >= 0) {
                pipeInNode.removeInput(idx);
            }
        }

        const trailingEmpty = pipeInNode.inputs.find(
            (inp) => inp && inp.type !== PIPE_LINK_TYPE && inp.link == null
        );
        if (!trailingEmpty) {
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
    const link = getGraphLink(pipeOutNode, pipeInput.link);
    if (!link) return null;
    const originNode = g.getNodeById?.(link.origin_id);
    if (!originNode || originNode.comfyClass !== PIPE_IN_TYPE) return null;
    return originNode;
}

function syncAllConnectedPipeOuts(pipeInNode, explicitSlots = null) {
    const g = getGraph(pipeInNode);
    if (!pipeInNode || !g) return;
    const pipeOutSlot = pipeInNode.outputs?.find((out) => out && out.type === PIPE_LINK_TYPE);
    if (!pipeOutSlot || !Array.isArray(pipeOutSlot.links)) return;

    const slots = Array.isArray(explicitSlots) ? explicitSlots : getPipeInSlots(pipeInNode);

    for (const linkId of [...pipeOutSlot.links]) {
        const link = getGraphLink(pipeInNode, linkId);
        if (!link) continue;
        const targetNode = g.getNodeById?.(link.target_id);
        if (targetNode && targetNode.comfyClass === PIPE_OUT_TYPE) {
            applySlotsToPipeOut(targetNode, slots);
        }
    }
}

function applySlotsToPipeOut(pipeOutNode, slots) {
    if (!pipeOutNode || pipeOutNode.__jSyncingOut) return;
    pipeOutNode.__jSyncingOut = true;
    try {
        ensurePipeId(pipeOutNode, "pipe_out");
        const g = getGraph(pipeOutNode);
        const safeSlots = Array.isArray(slots) ? slots : [];

        // Snapshot output targets BEFORE removing links so they can actually be restored
        const oldOutputs = Array.isArray(pipeOutNode.outputs) ? [...pipeOutNode.outputs] : [];
        const targetsBySlotName = new Map();
        for (const out of oldOutputs) {
            if (!out || !Array.isArray(out.links) || out.links.length === 0) continue;
            const saved = [];
            for (const lid of out.links) {
                const lk = getGraphLink(pipeOutNode, lid);
                if (lk) {
                    saved.push({
                        targetId: lk.target_id,
                        targetSlot: lk.target_slot,
                        parentId: lk.parentId,
                    });
                }
            }
            if (saved.length > 0) {
                targetsBySlotName.set(String(out.name), saved);
            }
        }

        for (let i = oldOutputs.length - 1; i >= 0; i--) {
            pipeOutNode.disconnectOutput?.(i);
            pipeOutNode.removeOutput(i);
        }

        if (safeSlots.length === 0) {
            pipeOutNode.addOutput("pipe", PIPE_LINK_TYPE);
        } else {
            for (let idx = 0; idx < safeSlots.length; idx++) {
                const s = safeSlots[idx];
                const slotName = String(s.name || `out_${idx}`);
                const slotType = (s.type && s.type !== "*") ? String(s.type) : "*";
                pipeOutNode.addOutput(slotName, slotType);

                const prevTargets = targetsBySlotName.get(slotName);
                if (prevTargets && g) {
                    for (const t of prevTargets) {
                        const tgtNode = g.getNodeById?.(t.targetId);
                        const tgtInp = tgtNode?.inputs?.[t.targetSlot];
                        if (tgtNode && tgtInp) {
                            const tgtType = tgtInp.type;
                            if (!tgtType || tgtType === "*" || slotType === "*" || tgtType === slotType) {
                                if (t.parentId != null) {
                                    pipeOutNode.connect(idx, tgtNode, t.targetSlot, t.parentId);
                                } else {
                                    pipeOutNode.connect(idx, tgtNode, t.targetSlot);
                                }
                            }
                        }
                    }
                }
            }
        }

        const outSchemaWidget = getHiddenWidget(pipeOutNode, "output_schema");
        if (outSchemaWidget) {
            outSchemaWidget.value = JSON.stringify(
                safeSlots.map((s) => ({ name: s.name, type: s.type || "*" }))
            );
        }

        pipeOutNode.setSize?.(pipeOutNode.computeSize());
        pipeOutNode.setDirtyCanvas?.(true, true);
    } finally {
        pipeOutNode.__jSyncingOut = false;
    }
}

async function refreshPipeOutFromRemote(pipeOutNode) {
    const connectedIn = findConnectedPipeInNode(pipeOutNode);
    if (connectedIn) {
        syncPipeInSchemaAndTrailingSlot(connectedIn);
        return;
    }

    const g = getGraph(pipeOutNode);
    const pipeInput = pipeOutNode.inputs?.find((inp) => inp && inp.name === "pipe");
    if (!pipeInput || pipeInput.link == null || !g) {
        applySlotsToPipeOut(pipeOutNode, []);
        return;
    }

    const link = getGraphLink(pipeOutNode, pipeInput.link);
    const originNode = link ? g.getNodeById?.(link.origin_id) : null;
    const originPipeId = originNode?.properties?.jvXPipeId;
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
        window.setTimeout(() => {
            refreshPipeOutFromRemote(this);
        }, 10);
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
