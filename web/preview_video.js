import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { clampNum, installPersistentNodeSizing, isSizePair } from "./core_ui.js";

const EXT_NAME = "jvXnodes.PreviewVideo";
const TARGET_NODE = "jvX_PreviewVideo";
const PROP_KEY = "jvXPreviewVideoState";
const MIN_DOM_H = 150;
const PREFETCH_CONCURRENCY = 6;

const BOUNDS = {
    minW: 240,
    minH: 200,
    maxW: 2400,
    maxH: 2200,
    defaultW: 440,
    defaultH: 400,
};

function formatTime(sec) {
    const v = Math.max(0, Number(sec) || 0);
    const m = Math.floor(v / 60);
    const s = v - m * 60;
    return m > 0 ? `${m}:${s.toFixed(2).padStart(5, "0")}` : `${v.toFixed(2)}s`;
}

function buildAudioUrl(cacheId) {
    return api.apiURL(`/jvx_preview_audio?id=${encodeURIComponent(cacheId)}`);
}

function isLiveGraphNode(node) {
    if (!node || !node.graph || node.id == null) return false;
    try {
        return node.graph.getNodeById?.(node.id) === node;
    } catch {
        return false;
    }
}

function matchesPreviewNodeId(incomingId, nodeId) {
    if (nodeId == null || incomingId == null) return false;
    const inc = String(incomingId).trim();
    const cur = String(nodeId).trim();
    if (!inc || !cur) return false;
    return inc === cur || inc.endsWith(`:${cur}`);
}

function defaultState() {
    return {
        size: [BOUNDS.defaultW, BOUNDS.defaultH],
        volume: 1.0,
        muted: true,
        videoInfo: null,
    };
}

function normalizeState(raw) {
    const def = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};
    const rawSize = isSizePair(src.size) ? src.size : def.size;
    return {
        size: [
            Math.round(clampNum(rawSize[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW)),
            Math.round(clampNum(rawSize[1], BOUNDS.minH, BOUNDS.maxH, BOUNDS.defaultH)),
        ],
        volume: clampNum(src.volume, 0.0, 1.0, 1.0),
        muted: src.muted === undefined ? true : Boolean(src.muted),
        videoInfo: src.videoInfo && typeof src.videoInfo === "object" ? src.videoInfo : null,
    };
}

function persistState(node, state) {
    node.properties = node.properties || {};
    node.properties[PROP_KEY] = {
        ...state,
        size: [...state.size],
    };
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
                const availH = Math.max(minHeight, Math.round(nodeH - y - 10));
                this.computedHeight = availH;
                return origDraw.call(this, ctx, targetNode, widgetWidth, y, availH);
            }
            return origDraw.apply(this, arguments);
        };
    }
}

async function decodeBlobToDrawable(blob) {
    if (typeof createImageBitmap === "function") {
        return await createImageBitmap(blob);
    }
    return await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img);
        };
        img.onerror = (err) => {
            URL.revokeObjectURL(url);
            reject(err);
        };
        img.src = url;
    });
}

function attachPreviewVideoUI(node) {
    try {
        Object.defineProperty(node, "imgs", {
            get() { return undefined; },
            set() {},
            configurable: true,
        });
    } catch {}

    let state = normalizeState(node.properties?.[PROP_KEY]);
    let isSeeking = false;

    // Runtime playback state
    let loadSessionId = 0;
    let frameDrawables = [];
    let loadedFrameCount = 0;
    let currentFrameIdx = 0;
    let lastDrawnFrameIdx = -1;
    let lastDrawnDrawable = null;
    let lastReadoutTs = 0;
    let currentTimeSec = 0;
    let isPlaying = false;
    let lastRafTs = 0;
    let rafId = null;
    let audioReady = false;
    let audioFailed = false;
    let activeLoadedCacheId = "";
    let isCacheExpired = false;
    let isRecovering = false;
    let lastQueueRemaining = 0;

    const audioEl = document.createElement("audio");
    audioEl.preload = "auto";
    audioEl.crossOrigin = "anonymous";
    audioEl.muted = state.muted;
    audioEl.volume = state.volume;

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
        padding: 8px;
        background: #141820;
        border: 1px solid #2b3446;
        border-radius: 6px;
        color: #e6ecf5;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        user-select: none;
        overflow: hidden;
    `;

    const stage = document.createElement("div");
    stage.style.cssText = `
        position: relative;
        width: 100%;
        flex: 1 1 0%;
        min-height: 110px;
        background: #090c11;
        border: 1px solid #2b3446;
        border-radius: 5px;
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
    `;

    const placeholder = document.createElement("div");
    placeholder.textContent = "Run workflow to preview video";
    placeholder.style.cssText = `
        color: #64748b;
        font-size: 11px;
        pointer-events: none;
        text-align: center;
        padding: 8px;
    `;

    const canvasEl = document.createElement("canvas");
    canvasEl.style.cssText = `
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        display: none;
    `;
    const canvasCtx = canvasEl.getContext("2d");

    stage.append(placeholder, canvasEl);

    const panel = document.createElement("div");
    panel.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px;
        background: #181e29;
        border: 1px solid #2a3344;
        border-radius: 5px;
        flex-shrink: 0;
    `;

    const infoLine = document.createElement("div");
    infoLine.style.cssText = `
        display: flex;
        justify-content: space-between;
        gap: 8px;
        font-size: 10px;
        color: #b8c7de;
        font-variant-numeric: tabular-nums;
        overflow: hidden;
    `;
    const infoLeft = document.createElement("span");
    infoLeft.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    const infoRight = document.createElement("span");
    infoRight.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex-shrink:0;";
    infoLine.append(infoLeft, infoRight);

    const controlsBar = document.createElement("div");
    controlsBar.style.cssText = "display:flex;align-items:center;gap:6px;";

    const btnCss = `
        height: 22px;
        min-width: 26px;
        padding: 0 7px;
        background: #202938;
        color: #e2e8f0;
        border: 1px solid #38465e;
        border-radius: 4px;
        font-size: 10.5px;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    `;

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.textContent = "▶";
    playBtn.title = "Play / Pause";
    playBtn.style.cssText = btnCss;

    const seekSlider = document.createElement("input");
    seekSlider.type = "range";
    seekSlider.min = "0";
    seekSlider.max = "1000";
    seekSlider.step = "1";
    seekSlider.value = "0";
    seekSlider.title = "Seek";
    seekSlider.style.cssText = "flex:1;min-width:60px;height:14px;cursor:pointer;accent-color:#38bdf8;";

    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.title = "Mute / Unmute";
    muteBtn.style.cssText = btnCss;

    const volSlider = document.createElement("input");
    volSlider.type = "range";
    volSlider.min = "0";
    volSlider.max = "100";
    volSlider.step = "1";
    volSlider.value = String(Math.round(state.volume * 100));
    volSlider.title = "Volume";
    volSlider.style.cssText = "width:64px;height:14px;cursor:pointer;accent-color:#38bdf8;flex-shrink:0;";

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.textContent = "↻";
    refreshBtn.title = "Fetch latest cached preview from server";
    refreshBtn.style.cssText = btnCss;

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.textContent = "⬇";
    downloadBtn.title = "Download full-resolution MP4";
    downloadBtn.style.cssText = btnCss;
    downloadBtn.disabled = !state.videoInfo?.cache_id;
    downloadBtn.style.opacity = downloadBtn.disabled ? "0.45" : "1";

    for (const el of [playBtn, seekSlider, muteBtn, volSlider, refreshBtn, downloadBtn]) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    let isDownloading = false;
    downloadBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const cid = state.videoInfo?.cache_id;
        if (!cid || isDownloading) return;
        isDownloading = true;
        downloadBtn.disabled = true;
        downloadBtn.textContent = "⏳";
        downloadBtn.style.opacity = "0.7";
        try {
            const url = api.apiURL(`/jvx_preview_download?id=${encodeURIComponent(cid)}`);
            const resp = await fetch(url);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            const objUrl = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = objUrl;
            a.download = `jvx_preview_${cid}.mp4`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
            downloadBtn.textContent = "⬇";
        } catch (err) {
            console.warn("[jvX-Preview Video] Download failed:", err);
            downloadBtn.textContent = "⚠";
            setTimeout(() => {
                if (!isDownloading) downloadBtn.textContent = "⬇";
            }, 1500);
        } finally {
            isDownloading = false;
            const hasId = Boolean(state.videoInfo?.cache_id);
            downloadBtn.disabled = !hasId;
            downloadBtn.style.opacity = hasId ? "1" : "0.45";
        }
    });

    controlsBar.append(playBtn, seekSlider, muteBtn, volSlider, refreshBtn, downloadBtn);
    panel.append(infoLine, controlsBar);
    root.append(stage, panel);

    function releaseBitmaps() {
        for (const bmp of frameDrawables) {
            if (bmp && typeof bmp.close === "function") {
                try { bmp.close(); } catch {}
            }
        }
        frameDrawables = [];
        loadedFrameCount = 0;
        lastDrawnFrameIdx = -1;
        lastDrawnDrawable = null;
    }

    function getVideoDuration() {
        const info = state.videoInfo;
        if (!info || !info.frame_count) return 0;
        const fps = Math.max(1, Number(info.fps) || 24);
        return info.frame_count / fps;
    }

    function getAudioDuration() {
        const info = state.videoInfo;
        if (!info?.has_audio) return 0;
        if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
            return audioEl.duration;
        }
        return Math.max(0, Number(info.audio_duration) || 0);
    }

    function syncAudioControls() {
        audioEl.muted = Boolean(state.muted);
        audioEl.volume = clampNum(state.volume, 0.0, 1.0, 1.0);
        muteBtn.textContent = state.muted || audioEl.volume === 0 ? "🔇" : "🔊";
        volSlider.value = String(Math.round(audioEl.volume * 100));
    }

    function drawFrameIndex(idx) {
        const info = state.videoInfo;
        if (!info || !info.frame_count) return;
        const clamped = Math.max(0, Math.min(info.frame_count - 1, idx));
        currentFrameIdx = clamped;

        let drawable = frameDrawables[clamped];
        if (!drawable) {
            for (let k = clamped - 1; k >= 0; k--) {
                if (frameDrawables[k]) {
                    drawable = frameDrawables[k];
                    break;
                }
            }
        }
        if (!drawable) return;
        if (clamped === lastDrawnFrameIdx && drawable === lastDrawnDrawable) return;

        const dw = drawable.width || info.width || 64;
        const dh = drawable.height || info.height || 64;
        if (canvasEl.width !== dw || canvasEl.height !== dh) {
            canvasEl.width = dw;
            canvasEl.height = dh;
        }
        if (canvasCtx) {
            canvasCtx.drawImage(drawable, 0, 0, dw, dh);
            lastDrawnFrameIdx = clamped;
            lastDrawnDrawable = drawable;
        }
    }

    function syncReadout() {
        const info = state.videoInfo;
        if (!info || !info.frame_count) {
            infoLeft.textContent = "0.00s / 0.00s";
            infoRight.textContent = "No video";
            playBtn.textContent = "▶";
            if (!isDownloading) {
                downloadBtn.disabled = true;
                downloadBtn.style.opacity = "0.45";
            }
            if (!isSeeking) seekSlider.value = "0";
            return;
        }
        if (!isDownloading) {
            downloadBtn.disabled = !info.cache_id;
            downloadBtn.style.opacity = info.cache_id ? "1" : "0.45";
        }

        const fps = Math.max(1, Number(info.fps) || 24);
        const totalFrames = info.frame_count;
        const dur = getVideoDuration();
        const cur = clampNum(currentTimeSec, 0, dur, 0);

        infoLeft.textContent = `${formatTime(cur)} / ${formatTime(dur)} (${currentFrameIdx + 1}/${totalFrames}f)`;
        if (loadedFrameCount < totalFrames) {
            infoRight.textContent = `Loading ${loadedFrameCount}/${totalFrames} • ${info.width}×${info.height}`;
        } else {
            const audioTag = info.has_audio ? "Audio" : "Silent";
            infoRight.textContent = `${info.width}×${info.height} @ ${fps.toFixed(1)}fps • ${audioTag}`;
        }

        playBtn.textContent = isPlaying ? "❚❚" : "▶";
        if (!isSeeking && dur > 0) {
            seekSlider.value = String(Math.round(clampNum(cur / dur, 0, 1, 0) * 1000));
        }
    }

    function stopPlayback() {
        isPlaying = false;
        if (rafId != null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        try { audioEl.pause(); } catch {}
        syncReadout();
    }

    function startAudioAt(sec) {
        const info = state.videoInfo;
        if (!info?.has_audio || audioFailed || !audioEl.src) return;
        const aDur = getAudioDuration();
        if (aDur > 0 && sec >= aDur) {
            try { audioEl.pause(); } catch {}
            return;
        }
        try {
            if (Math.abs((audioEl.currentTime || 0) - sec) > 0.08) {
                audioEl.currentTime = Math.max(0, sec);
            }
            audioEl.play().catch(() => {});
        } catch {}
    }

    function tick(nowTs) {
        if (!isPlaying) return;
        const info = state.videoInfo;
        if (!info || !info.frame_count) {
            stopPlayback();
            return;
        }

        const fps = Math.max(1, Number(info.fps) || 24);
        const totalFrames = info.frame_count;
        const videoDur = totalFrames / fps;
        const aDur = getAudioDuration();

        const dt = lastRafTs > 0 ? Math.min(0.25, Math.max(0, (nowTs - lastRafTs) / 1000)) : 0;
        lastRafTs = nowTs;

        const useAudioClock =
            Boolean(info.has_audio) &&
            !audioFailed &&
            audioReady &&
            !audioEl.paused &&
            !audioEl.ended &&
            Number.isFinite(audioEl.currentTime) &&
            currentTimeSec < aDur;

        if (useAudioClock) {
            currentTimeSec = audioEl.currentTime;
        } else {
            currentTimeSec += dt;
        }

        if (currentTimeSec >= videoDur) {
            currentTimeSec = currentTimeSec % Math.max(0.001, videoDur);
            if (info.has_audio && !audioFailed && audioEl.src) {
                try {
                    audioEl.currentTime = currentTimeSec;
                    audioEl.play().catch(() => {});
                } catch {}
            }
        }

        const nextIdx = Math.min(totalFrames - 1, Math.floor(currentTimeSec * fps));
        const frameChanged = nextIdx !== currentFrameIdx;
        if (frameChanged || (frameDrawables[nextIdx] && frameDrawables[nextIdx] !== lastDrawnDrawable)) {
            drawFrameIndex(nextIdx);
        }
        if (frameChanged || (nowTs - lastReadoutTs) >= 100) {
            lastReadoutTs = nowTs;
            syncReadout();
        }
        rafId = requestAnimationFrame(tick);
    }

    function startPlayback() {
        const info = state.videoInfo;
        if (!info || !info.frame_count) return;
        if (isPlaying) return;
        isPlaying = true;
        lastRafTs = performance.now();
        startAudioAt(currentTimeSec);
        syncReadout();
        rafId = requestAnimationFrame(tick);
    }

    function togglePlay() {
        if (!state.videoInfo?.cache_id) return;
        if (isPlaying) {
            stopPlayback();
        } else {
            startPlayback();
        }
    }

    async function fetchSingleFrame(cacheId, idx, sessionId) {
        if (sessionId !== loadSessionId) return null;
        if (frameDrawables[idx]) return frameDrawables[idx];
        try {
            const resp = await api.fetchApi(`/jvx_preview_frame?id=${encodeURIComponent(cacheId)}&idx=${idx}`);
            if (!resp.ok || sessionId !== loadSessionId) return null;
            const blob = await resp.blob();
            if (sessionId !== loadSessionId) return null;
            const bmp = await decodeBlobToDrawable(blob);
            if (sessionId !== loadSessionId) {
                if (bmp && typeof bmp.close === "function") {
                    try { bmp.close(); } catch {}
                }
                return null;
            }
            if (!frameDrawables[idx]) {
                frameDrawables[idx] = bmp;
                loadedFrameCount++;
            } else if (bmp && typeof bmp.close === "function") {
                try { bmp.close(); } catch {}
            }
            return frameDrawables[idx];
        } catch {
            return null;
        }
    }

    async function loadSequence(info, autoPlay = true, forceReload = false) {
        if (!info || !info.cache_id || !info.frame_count) return;
        if (!forceReload && activeLoadedCacheId === info.cache_id && !isCacheExpired && loadedFrameCount > 0) {
            return;
        }

        stopPlayback();
        loadSessionId++;
        const sessionId = loadSessionId;
        releaseBitmaps();
        activeLoadedCacheId = info.cache_id;
        isCacheExpired = false;

        state.videoInfo = info;
        persistState(node, state);

        frameDrawables = new Array(info.frame_count).fill(null);
        loadedFrameCount = 0;
        currentFrameIdx = 0;
        currentTimeSec = 0;
        audioReady = false;
        audioFailed = false;

        placeholder.style.display = "none";
        canvasEl.style.display = "block";

        if (info.has_audio) {
            audioEl.src = buildAudioUrl(info.cache_id);
            audioEl.load();
            syncAudioControls();
        } else {
            audioEl.removeAttribute("src");
            audioEl.load();
        }

        // Load frame 0 first for instant display
        const firstBmp = await fetchSingleFrame(info.cache_id, 0, sessionId);
        if (sessionId !== loadSessionId) return;
        if (firstBmp) {
            isCacheExpired = false;
            drawFrameIndex(0);
            syncReadout();
        } else {
            isCacheExpired = true;
            activeLoadedCacheId = "";
            placeholder.textContent = "Preview cache expired (click ↻ or re-run workflow)";
            placeholder.style.display = "block";
            canvasEl.style.display = "none";
            syncReadout();
            return;
        }

        if (autoPlay && (info.frame_count > 1 || info.has_audio)) {
            startPlayback();
        }

        // Prefetch remaining frames concurrently with a small worker pool
        let nextToFetch = 1;
        const worker = async () => {
            while (sessionId === loadSessionId) {
                const idx = nextToFetch++;
                if (idx >= info.frame_count) break;
                await fetchSingleFrame(info.cache_id, idx, sessionId);
                if (sessionId === loadSessionId && idx === currentFrameIdx) {
                    drawFrameIndex(idx);
                }
                if (sessionId === loadSessionId && (loadedFrameCount === info.frame_count || loadedFrameCount % 6 === 0)) {
                    syncReadout();
                }
            }
        };

        const workers = [];
        const poolSize = Math.min(PREFETCH_CONCURRENCY, Math.max(1, info.frame_count - 1));
        for (let w = 0; w < poolSize; w++) {
            workers.push(worker());
        }
        await Promise.all(workers);
        if (sessionId === loadSessionId) {
            syncReadout();
        }
    }

    async function fetchLatestInfoFromServer() {
        if (node.id == null) return null;
        const nidStr = String(node.id);
        try {
            const resp = await api.fetchApi(`/jvx_preview_latest?node_id=${encodeURIComponent(nidStr)}`);
            if (resp.ok) {
                const data = await resp.json();
                if (data?.ok && data.info?.cache_id) {
                    return data.info;
                }
            }
        } catch {}

        // Fallback: check recent /history entries for this node ID
        try {
            const resp = await api.fetchApi("/history?max_items=5");
            if (resp.ok) {
                const hist = await resp.json();
                const entries = Object.values(hist || {});
                for (let i = entries.length - 1; i >= 0; i--) {
                    const outputs = entries[i]?.outputs;
                    if (!outputs || typeof outputs !== "object") continue;
                    for (const [k, outObj] of Object.entries(outputs)) {
                        if (!matchesPreviewNodeId(k, nidStr)) continue;
                        const item = outObj?.jvx_preview_video?.[0];
                        if (item && item.cache_id) return item;
                    }
                }
            }
        } catch {}
        return null;
    }

    async function recoverLatestPreview(autoPlay = false, forceReload = false) {
        if (!isLiveGraphNode(node) || isRecovering) return false;
        isRecovering = true;
        try {
            const latest = await fetchLatestInfoFromServer();
            if (!latest || !latest.cache_id) return false;
            const curId = state.videoInfo?.cache_id || "";
            if (forceReload || isCacheExpired || latest.cache_id !== curId || loadedFrameCount === 0) {
                await loadSequence(latest, autoPlay, true);
                return !isCacheExpired;
            }
            return false;
        } finally {
            isRecovering = false;
        }
    }

    refreshBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (isRecovering) return;
        refreshBtn.disabled = true;
        refreshBtn.textContent = "⏳";
        try {
            const ok = await recoverLatestPreview(true, true);
            if (!ok) {
                refreshBtn.textContent = "–";
                setTimeout(() => { refreshBtn.textContent = "↻"; }, 900);
            } else {
                refreshBtn.textContent = "↻";
            }
        } finally {
            refreshBtn.disabled = false;
            if (refreshBtn.textContent === "⏳") refreshBtn.textContent = "↻";
        }
    });

    audioEl.addEventListener("canplay", () => {
        audioReady = true;
        if (isPlaying) {
            startAudioAt(currentTimeSec);
        }
    });
    audioEl.addEventListener("error", () => {
        audioFailed = true;
    });

    stage.addEventListener("pointerdown", (e) => e.stopPropagation());
    stage.addEventListener("mousedown", (e) => e.stopPropagation());
    stage.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePlay();
    });

    playBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePlay();
    });

    seekSlider.addEventListener("pointerdown", () => { isSeeking = true; });
    seekSlider.addEventListener("pointerup", () => { isSeeking = false; });
    seekSlider.addEventListener("change", () => { isSeeking = false; });
    seekSlider.addEventListener("input", () => {
        const info = state.videoInfo;
        if (!info || !info.frame_count) return;
        const dur = getVideoDuration();
        const fps = Math.max(1, Number(info.fps) || 24);
        const ratio = clampNum((parseFloat(seekSlider.value) || 0) / 1000, 0, 1, 0);
        currentTimeSec = ratio * dur;
        const targetIdx = Math.min(info.frame_count - 1, Math.floor(currentTimeSec * fps));
        if (frameDrawables[targetIdx]) {
            drawFrameIndex(targetIdx);
        } else {
            const sid = loadSessionId;
            fetchSingleFrame(info.cache_id, targetIdx, sid).then((bmp) => {
                if (bmp && sid === loadSessionId && currentFrameIdx === targetIdx) {
                    drawFrameIndex(targetIdx);
                }
            });
            currentFrameIdx = targetIdx;
        }
        if (info.has_audio && !audioFailed && audioEl.src) {
            const aDur = getAudioDuration();
            if (aDur > 0 && currentTimeSec < aDur) {
                try { audioEl.currentTime = currentTimeSec; } catch {}
                if (isPlaying && audioEl.paused) {
                    audioEl.play().catch(() => {});
                }
            } else {
                try { audioEl.pause(); } catch {}
            }
        }
        syncReadout();
    });

    muteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.muted = !state.muted;
        if (!state.muted && state.volume === 0) {
            state.volume = 0.5;
        }
        syncAudioControls();
        persistState(node, state);
    });

    volSlider.addEventListener("input", () => {
        const v = clampNum((parseFloat(volSlider.value) || 0) / 100, 0, 1, 1);
        state.volume = v;
        state.muted = v === 0;
        syncAudioControls();
        persistState(node, state);
    });

    const domWidget = node.addDOMWidget("jvx_preview_video_ui", "JVX_PREVIEW_VIDEO_UI", root, {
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

    const prevOnResize = node.onResize;
    node.onResize = function (size) {
        const target = isSizePair(size) ? size : this.size;
        if (isSizePair(target) && !this.__jvxApplyingSavedSize) {
            const nw = Math.round(clampNum(target[0], BOUNDS.minW, BOUNDS.maxW, BOUNDS.defaultW));
            const nh = Math.round(clampNum(target[1], BOUNDS.minH, BOUNDS.maxH, this.size?.[1] ?? BOUNDS.defaultH));
            if (isSizePair(this.size)) {
                this.size[0] = nw;
                this.size[1] = nh;
            }
            if (isSizePair(size)) {
                size[0] = nw;
                size[1] = nh;
            }
            state.size = [nw, nh];
            persistState(node, state);
        }
        const res = prevOnResize ? prevOnResize.call(this, this.size) : undefined;
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const onPreviewReady = (ev) => {
        if (!isLiveGraphNode(node)) return;
        const d = ev?.detail || {};
        if (d.node_id && !matchesPreviewNodeId(d.node_id, node.id)) return;
        const info = d.info;
        if (info && info.cache_id) {
            loadSequence(info, true, false);
        }
    };

    const onReconnected = () => {
        if (!isLiveGraphNode(node)) return;
        recoverLatestPreview(false, false);
    };

    const onStatus = (ev) => {
        if (!isLiveGraphNode(node)) return;
        const rem = Number(ev?.detail?.exec_info?.queue_remaining ?? 0);
        if (lastQueueRemaining > 0 && rem === 0) {
            // Prompt finished; recover in case 'executed' was dropped during long run
            setTimeout(() => {
                if (isLiveGraphNode(node)) recoverLatestPreview(false, false);
            }, 250);
        }
        lastQueueRemaining = Number.isFinite(rem) ? rem : 0;
    };

    const onVisibilityChange = () => {
        if (document.visibilityState === "visible" && isLiveGraphNode(node)) {
            recoverLatestPreview(false, false);
        }
    };

    api?.addEventListener?.("jvx_preview_video_ready", onPreviewReady);
    api?.addEventListener?.("reconnected", onReconnected);
    api?.addEventListener?.("status", onStatus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    const prevOnExecuted = node.onExecuted;
    node.onExecuted = function (message) {
        const res = prevOnExecuted ? prevOnExecuted.apply(this, arguments) : undefined;
        const item = message?.jvx_preview_video?.[0];
        if (item && item.cache_id) {
            loadSequence(item, true, false);
        }
        return res;
    };

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function (data) {
        const res = prevOnConfigure ? prevOnConfigure.apply(this, arguments) : undefined;
        const fallbackNodeSize = isSizePair(data?.size) ? [data.size[0], data.size[1]] : undefined;
        state = normalizeState({
            ...(fallbackNodeSize ? { size: fallbackNodeSize } : {}),
            ...(node.properties?.[PROP_KEY] || {}),
        });
        syncAudioControls();
        if (state.videoInfo?.cache_id) {
            loadSequence(state.videoInfo, false, true).then(() => {
                if (isCacheExpired && isLiveGraphNode(node)) {
                    recoverLatestPreview(false, true);
                }
            });
        } else {
            syncReadout();
        }
        sizing.syncNow(true);
        persistState(node, state);
        app.graph?.setDirtyCanvas(true, true);
        return res;
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        loadSessionId++;
        stopPlayback();
        releaseBitmaps();
        api?.removeEventListener?.("jvx_preview_video_ready", onPreviewReady);
        api?.removeEventListener?.("reconnected", onReconnected);
        api?.removeEventListener?.("status", onStatus);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        try {
            audioEl.removeAttribute("src");
            audioEl.load();
        } catch {}
        if (prevOnRemoved) return prevOnRemoved.apply(this, arguments);
    };

    syncAudioControls();
    syncReadout();
    sizing.syncNow(true);
    persistState(node, state);
}

app.registerExtension({
    name: EXT_NAME,
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;
        const prevCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const ret = prevCreated ? prevCreated.apply(this, arguments) : undefined;
            if (!this.__jPreviewVideoAttached) {
                this.__jPreviewVideoAttached = true;
                attachPreviewVideoUI(this);
            }
            return ret;
        };
    },
});
