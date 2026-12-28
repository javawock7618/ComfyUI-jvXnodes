import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

const EXT_NAME = "jvXnodes.HFDownloader";
const TARGET_NODE = "jvX_HFDownloader";
const STORAGE_KEY = "jvx_hf_downloader_float_v3";
const OLD_STORAGE_KEY = "jvx_hf_downloader_float_v2";

const FLOAT_DEFAULTS = {
    mode: "hidden", // "open" | "docked" | "hidden"
    dockSide: "left", // "left" | "right"
    x: 96,
    y: 96,
    w: 420,
    h: 320,
    hasUserResized: false,
    modelsOnly: true,
    lastUrl: "",
};

function clampNum(v, lo, hi, fallback = lo) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, n));
}

function ensureHfDownloaderStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById("jvx-hf-downloader-styles")) return;
    const style = document.createElement("style");
    style.id = "jvx-hf-downloader-styles";
    style.textContent = `
        /* Floating Window */
        .jvx-hf-float-win {
            position: fixed;
            z-index: 9200;
            display: none;
            flex-direction: column;
            background: #141820;
            border: 1px solid #334155;
            border-radius: 8px;
            box-shadow: 0 16px 40px rgba(0, 0, 0, 0.68), 0 0 0 1px rgba(56, 189, 248, 0.14);
            color: #e6ecf5;
            font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
            font-size: 11px;
            user-select: none;
            overflow: hidden;
            box-sizing: border-box;
            transition: opacity 0.12s ease, box-shadow 0.2s ease;
        }
        .jvx-hf-float-win * {
            box-sizing: border-box;
        }
        .jvx-hf-float-win.jvx-hf-flash {
            box-shadow: 0 16px 40px rgba(0, 0, 0, 0.68), 0 0 0 2px #38bdf8, 0 0 24px rgba(56, 189, 248, 0.45);
        }
        .jvx-hf-float-win.jvx-hf-dragging-dock {
            opacity: 0.85;
        }
        .jvx-hf-float-header {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 6px 8px;
            background: #1a2130;
            border-bottom: 1px solid #2b3446;
            cursor: grab;
            flex-shrink: 0;
        }
        .jvx-hf-float-header:active {
            cursor: grabbing;
        }
        .jvx-hf-float-body {
            flex: 1 1 0%;
            min-height: 0;
            display: flex;
            flex-direction: column;
            gap: 7px;
            padding: 8px;
            overflow: hidden;
        }
        .jvx-hf-resize-handle {
            position: absolute;
            right: 0;
            bottom: 0;
            width: 15px;
            height: 15px;
            cursor: nwse-resize;
            z-index: 5;
            background: linear-gradient(135deg, transparent 48%, #475569 50%, transparent 56%, transparent 72%, #64748b 74%, transparent 80%);
            border-bottom-right-radius: 7px;
        }

        /* Actionbar Inline Dock Drop Zones (inserted directly into Actionbar flex row while dragging) */
        .jvx-hf-dock-zone {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            padding: 0 14px;
            min-width: 106px;
            height: 28px;
            margin: 0 4px;
            border: 1.5px dashed rgba(56, 189, 248, 0.72);
            border-radius: 6px;
            background: rgba(15, 28, 46, 0.78);
            color: #93c5fd;
            font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.02em;
            pointer-events: none;
            user-select: none;
            box-sizing: border-box;
            flex-shrink: 0;
            white-space: nowrap;
            transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease, box-shadow 0.12s ease;
        }
        .jvx-hf-dock-zone.jvx-hf-zone-fixed {
            position: fixed;
            z-index: 9250;
            margin: 0;
            height: 34px;
            backdrop-filter: blur(6px);
        }
        .jvx-hf-dock-zone.hot {
            background: rgba(37, 99, 235, 0.45);
            border-color: #7dd3fc;
            color: #f8fafc;
            box-shadow: 0 0 14px rgba(56, 189, 248, 0.45);
        }

        /* Docked Pill — Compact Face Icon + Status inside ComfyUI Actionbar */
        .jvx-hf-docked-bar {
            position: relative;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 5px;
            height: 28px;
            max-width: 220px;
            padding: 0 8px 0 6px;
            background: rgba(20, 24, 32, 0.88);
            border: 1px solid #2b3446;
            border-radius: 6px;
            color: #e6ecf5;
            font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
            font-size: 10.5px;
            line-height: 1;
            user-select: none;
            overflow: hidden;
            box-sizing: border-box;
            cursor: pointer;
            flex-shrink: 0;
            align-self: center;
            transition: border-color 0.15s ease, background 0.15s ease;
        }
        .jvx-hf-docked-bar.jvx-hf-dock-side-left {
            margin-right: 4px;
        }
        .jvx-hf-docked-bar.jvx-hf-dock-side-right {
            margin-left: 4px;
        }
        .jvx-hf-docked-bar.jvx-hf-dock-fallback {
            position: fixed;
            z-index: 9190;
            top: 52px;
            right: 12px;
            height: 32px;
            margin: 0;
            background: rgba(20, 24, 32, 0.96);
            box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
            backdrop-filter: blur(8px);
        }
        .jvx-hf-docked-bar * {
            box-sizing: border-box;
        }
        .jvx-hf-docked-bar:hover {
            background: #1d2536;
            border-color: #38bdf8;
        }
        .jvx-hf-dock-prog-track {
            width: 38px;
            height: 4px;
            background: #0a0d12;
            border: 1px solid #253042;
            border-radius: 3px;
            overflow: hidden;
            flex-shrink: 0;
            display: none;
            pointer-events: none;
        }
        .jvx-hf-dock-prog-fill {
            height: 100%;
            width: 0%;
            background: #38bdf8;
            transition: width 0.25s ease;
        }
        .jvx-hf-dock-status {
            font-size: 10.5px;
            font-weight: 600;
            color: #94a3b8;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            pointer-events: none;
        }

        /* Shared Controls */
        .jvx-hf-scroll::-webkit-scrollbar {
            width: 6px;
            height: 6px;
        }
        .jvx-hf-scroll::-webkit-scrollbar-track {
            background: #0d1118;
        }
        .jvx-hf-scroll::-webkit-scrollbar-thumb {
            background: #2f3d54;
            border-radius: 3px;
        }
        .jvx-hf-input {
            background: #0d1118;
            color: #f1f5f9;
            border: 1px solid #2a364a;
            border-radius: 4px;
            height: 24px;
            padding: 0 7px;
            font-size: 11px;
            outline: none;
            user-select: text;
        }
        .jvx-hf-input:focus {
            border-color: #38bdf8;
        }
        .jvx-hf-btn {
            height: 22px;
            padding: 0 7px;
            background: #202938;
            color: #dce4f2;
            border: 1px solid #38465e;
            border-radius: 4px;
            font-size: 10px;
            font-weight: 600;
            cursor: pointer;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 4px;
            flex-shrink: 0;
        }
        .jvx-hf-btn:hover:not(:disabled) {
            border-color: #38bdf8;
            color: #f1f5f9;
        }
        .jvx-hf-btn:disabled {
            opacity: 0.45;
            cursor: default;
        }
        .jvx-hf-btn-primary {
            background: #13314a;
            border-color: #38bdf8;
            color: #7dd3fc;
        }
        .jvx-hf-btn-green {
            background: #102c26;
            border-color: #10b981;
            color: #6ee7b7;
        }
        .jvx-hf-btn-danger {
            background: #361820;
            border-color: #f43f5e;
            color: #fda4af;
        }
        .jvx-hf-card {
            background: #171d29;
            border: 1px solid #263144;
            border-radius: 6px;
            padding: 7px;
            display: flex;
            flex-direction: column;
            gap: 6px;
        }
        .jvx-hf-sec-title {
            font-size: 9.5px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.04em;
            color: #94a3b8;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
        }
        .jvx-hf-badge {
            display: inline-flex;
            align-items: center;
            padding: 1px 5px;
            border-radius: 3px;
            font-size: 9px;
            font-weight: 700;
            background: #202938;
            border: 1px solid #334155;
            color: #9fb2cc;
            white-space: nowrap;
        }
        .jvx-hf-file-row {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 4px 6px;
            border-radius: 4px;
            border: 1px solid transparent;
            cursor: pointer;
        }
        .jvx-hf-file-row:hover {
            background: rgba(56, 189, 248, 0.08);
            border-color: rgba(56, 189, 248, 0.25);
        }
        .jvx-hf-file-row.selected {
            background: rgba(16, 185, 129, 0.12);
            border-color: rgba(52, 211, 153, 0.38);
        }
    `;
    document.head.appendChild(style);
}

function formatBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m < 60) return `${m}m${String(r).padStart(2, "0")}s`;
    const h = Math.floor(m / 60);
    return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function formatCount(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(v);
}

function stopInputPropagation(el) {
    el.addEventListener("keydown", (e) => e.stopPropagation());
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("mousedown", (e) => e.stopPropagation());
}

function loadFloatPrefs() {
    let raw = {};
    try {
        const cur = localStorage.getItem(STORAGE_KEY);
        if (cur) {
            raw = JSON.parse(cur) || {};
        } else {
            const old = localStorage.getItem(OLD_STORAGE_KEY);
            if (old) raw = JSON.parse(old) || {};
        }
    } catch {
        raw = {};
    }
    let mode = String(raw.mode || FLOAT_DEFAULTS.mode);
    if (mode === "minimized") mode = "docked";
    if (!["open", "docked", "hidden"].includes(mode)) mode = FLOAT_DEFAULTS.mode;
    const dockSide = raw.dockSide === "right" ? "right" : "left";
    return {
        mode,
        dockSide,
        x: Number.isFinite(Number(raw.x)) ? Number(raw.x) : FLOAT_DEFAULTS.x,
        y: Number.isFinite(Number(raw.y)) ? Number(raw.y) : FLOAT_DEFAULTS.y,
        w: Number.isFinite(Number(raw.w)) ? Number(raw.w) : FLOAT_DEFAULTS.w,
        h: Number.isFinite(Number(raw.h)) ? Number(raw.h) : FLOAT_DEFAULTS.h,
        hasUserResized: Boolean(raw.hasUserResized),
        modelsOnly: raw.modelsOnly !== undefined ? Boolean(raw.modelsOnly) : true,
        lastUrl: typeof raw.lastUrl === "string" ? raw.lastUrl : "",
    };
}

function saveFloatPrefs(prefs) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    } catch {}
}

/**
 * Find the actual inner horizontal flex container of ComfyUI's top Actionbar pill
 * (the exact same flex row that holds `[1 ^v] [Run] [x] [0 active]` and docked monitors like Memory (aimdo)).
 */
function findActionbarFlexHost(excludeEls = []) {
    const vw = Math.max(360, window.innerWidth || 1280);
    const isInsideNodeOrSelf = (el) => {
        if (!el || !(el instanceof HTMLElement)) return true;
        if (excludeEls.some((ex) => ex && (ex === el || ex.contains(el)))) return true;
        try {
            if (el.closest(".lg-node, .lg-node-widgets, .dom-widget, [data-jvx-dom-root]")) return true;
        } catch {}
        return false;
    };

    const isHorizontalFlexRow = (el) => {
        if (!el || !(el instanceof HTMLElement) || isInsideNodeOrSelf(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 110 || r.width >= vw * 0.92 || r.height < 26 || r.height > 72 || r.top < 20 || r.top > 180) {
            return false;
        }
        const cs = getComputedStyle(el);
        const disp = cs.display || "";
        if (!disp.includes("flex")) return false;
        if ((cs.flexDirection || "row").startsWith("column")) return false;
        return true;
    };

    // 1. Direct selector match for ComfyUI Actionbar content flex row
    const directSelectors = [
        ".actionbar-content",
        ".actionbar .p-panel-content",
        ".comfyui-actionbar .p-panel-content",
        ".actionbar-container .p-panel-content",
        ".actionbar-container",
        ".comfyui-actionbar",
    ];
    for (const sel of directSelectors) {
        const list = document.querySelectorAll(sel);
        for (const el of list) {
            if (isHorizontalFlexRow(el)) return el;
            // If wrapper has a single horizontal flex child, prefer that inner flex row
            if (!isInsideNodeOrSelf(el) && el.children.length === 1 && isHorizontalFlexRow(el.firstElementChild)) {
                return el.firstElementChild;
            }
        }
    }

    // 2. Reliable DOM walk from the top "Run" / "Queue Prompt" button (works across all ComfyUI Frontend versions)
    const btns = Array.from(document.querySelectorAll("button"));
    let runBtn = null;
    for (const b of btns) {
        if (isInsideNodeOrSelf(b)) continue;
        const r = b.getBoundingClientRect();
        if (r.width < 28 || r.height < 20 || r.top < 20 || r.top > 180) continue;
        const txt = (b.textContent || "").replace(/\s+/g, " ").trim();
        const aria = (b.getAttribute("aria-label") || "").trim();
        const tid = (b.getAttribute("data-testid") || "").trim();
        const isQueueBtn =
            tid === "queue-button" ||
            b.classList.contains("comfyui-queue-button") ||
            /^Run\b/i.test(txt) ||
            /^Queue(\s+Prompt)?\b/i.test(txt) ||
            /^Run\b/i.test(aria);
        if (isQueueBtn) {
            runBtn = b;
            break;
        }
    }

    if (!runBtn) return null;

    // Climb from runBtn to find the outermost pill-level horizontal flex row (before any full-width topbar wrapper)
    let cur = runBtn.parentElement;
    let bestRow = null;
    for (let depth = 0; depth < 8 && cur && cur !== document.body; depth++) {
        if (isInsideNodeOrSelf(cur)) break;
        const r = cur.getBoundingClientRect();
        if (r.width >= vw * 0.92 || r.height > 80) break;
        if (isHorizontalFlexRow(cur) && cur.children.length >= 2) {
            bestRow = cur;
        }
        cur = cur.parentElement;
    }
    return bestRow;
}

class HfDownloaderFloatManager {
    constructor() {
        ensureHfDownloaderStyles();
        this.prefs = loadFloatPrefs();
        this.foldersList = [];
        this.currentRepo = null;
        this.selectedPaths = new Set();
        this.readmeExpanded = false;
        this.manualCategoryChosen = false;
        this.pollTimer = null;
        this.prevJobStatuses = new Map();
        this.latestJobs = [];
        this.latestBackend = null;
        this.dockWatchTimer = null;
        this.isDragging = false;
        this.dragStartX = 0;
        this.dragStartY = 0;
        this.dragOrigX = 0;
        this.dragOrigY = 0;
        this.dragHoverSide = null;
        this.dragPointerId = null;
        this.dragCaptureEl = null;
        this._buildDOM();
        this._bindGlobalEvents();
        this.applyGeometryAndMode();
        this.loadInitialMeta();
        this.pollStatus();
    }

    getSummary() {
        const running = this.latestJobs.find((j) => j.status === "running") || null;
        const queuedCount = this.latestJobs.filter((j) => j.status === "queued").length;
        const doneCount = this.latestJobs.filter((j) => j.status === "done").length;
        const errorCount = this.latestJobs.filter((j) => j.status === "error").length;
        return { running, queuedCount, doneCount, errorCount, totalCount: this.latestJobs.length };
    }

    setMode(newMode, opts = {}) {
        if (!["open", "docked", "hidden"].includes(newMode)) return;
        if (opts.dockSide === "left" || opts.dockSide === "right") {
            this.prefs.dockSide = opts.dockSide;
        }
        this.prefs.mode = newMode;
        saveFloatPrefs(this.prefs);
        this.applyGeometryAndMode();
        if (newMode !== "hidden") {
            if (this.foldersList.length === 0) this.loadInitialMeta();
            this.pollStatus();
        }
        if (newMode === "open" && opts.flash) {
            this.winEl.classList.remove("jvx-hf-flash");
            void this.winEl.offsetWidth;
            this.winEl.classList.add("jvx-hf-flash");
            setTimeout(() => this.winEl.classList.remove("jvx-hf-flash"), 650);
        }
    }

    open(opts = {}) {
        this.setMode("open", opts);
    }

    dock(side = null) {
        this.setMode("docked", { dockSide: side || this.prefs.dockSide || "left" });
    }

    hide() {
        this.setMode("hidden");
    }

    toggleOpenDock() {
        if (this.prefs.mode === "open") this.dock();
        else this.open({ flash: true });
    }

    _detachDockZones() {
        this.zoneLeft.classList.remove("hot", "jvx-hf-zone-fixed");
        this.zoneRight.classList.remove("hot", "jvx-hf-zone-fixed");
        this.zoneLeft.style.cssText = "";
        this.zoneRight.style.cssText = "";
        this.zoneLeft.remove();
        this.zoneRight.remove();
    }

    _showDockZones() {
        this._detachDockZones();
        const host = findActionbarFlexHost([this.winEl, this.dockEl, this.zoneLeft, this.zoneRight]);
        if (host) {
            // Insert Dock left / Dock right directly into the Actionbar flex row (just like KJ's Memory (aimdo)!)
            host.prepend(this.zoneLeft);
            host.append(this.zoneRight);
            return { inline: true, host };
        }
        // Fallback if Actionbar isn't found
        const vw = Math.max(360, window.innerWidth || 1280);
        this.zoneLeft.classList.add("jvx-hf-zone-fixed");
        this.zoneRight.classList.add("jvx-hf-zone-fixed");
        this.zoneLeft.style.left = `${Math.max(12, vw - 460)}px`;
        this.zoneLeft.style.top = "52px";
        this.zoneRight.style.left = `${Math.max(12, vw - 124)}px`;
        this.zoneRight.style.top = "52px";
        document.body.append(this.zoneLeft, this.zoneRight);
        return { inline: false, host: null };
    }

    _hitTestDockZone(clientX, clientY) {
        const padX = 16;
        const padY = 22;
        const hit = (el) => {
            if (!el.isConnected) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            return (
                clientX >= r.left - padX &&
                clientX <= r.right + padX &&
                clientY >= r.top - padY &&
                clientY <= r.bottom + padY
            );
        };
        if (hit(this.zoneLeft)) return "left";
        if (hit(this.zoneRight)) return "right";
        return null;
    }

    _mountDockedBar() {
        const side = this.prefs.dockSide === "right" ? "right" : "left";
        const host = findActionbarFlexHost([this.winEl, this.dockEl, this.zoneLeft, this.zoneRight]);
        this.dockEl.classList.remove("jvx-hf-dock-side-left", "jvx-hf-dock-side-right", "jvx-hf-dock-fallback");
        this.dockEl.classList.add(side === "right" ? "jvx-hf-dock-side-right" : "jvx-hf-dock-side-left");

        if (host) {
            if (side === "left") {
                if (this.dockEl.parentElement !== host || host.firstElementChild !== this.dockEl) {
                    host.prepend(this.dockEl);
                }
            } else {
                if (this.dockEl.parentElement !== host || host.lastElementChild !== this.dockEl) {
                    host.append(this.dockEl);
                }
            }
            this.dockEl.style.display = "inline-flex";
        } else {
            this.dockEl.classList.add("jvx-hf-dock-fallback");
            if (this.dockEl.parentElement !== document.body) {
                document.body.appendChild(this.dockEl);
            }
            this.dockEl.style.display = "inline-flex";
        }
    }

    _unmountDockedBar() {
        this.dockEl.style.display = "none";
        if (this.dockEl.parentElement && this.dockEl.parentElement !== document.body) {
            this.dockEl.remove();
        }
    }

    _syncDockWatch() {
        if (this.prefs.mode === "docked") {
            if (!this.dockWatchTimer) {
                this.dockWatchTimer = setInterval(() => {
                    if (this.prefs.mode !== "docked") {
                        clearInterval(this.dockWatchTimer);
                        this.dockWatchTimer = null;
                        return;
                    }
                    if (!this.isDragging) {
                        const needsMount = !this.dockEl.isConnected || this.dockEl.classList.contains("jvx-hf-dock-fallback");
                        if (needsMount) this._mountDockedBar();
                    }
                }, 600);
            }
        } else if (this.dockWatchTimer) {
            clearInterval(this.dockWatchTimer);
            this.dockWatchTimer = null;
        }
    }

    applyGeometryAndMode() {
        const vw = Math.max(360, window.innerWidth || 1280);
        const vh = Math.max(320, window.innerHeight || 720);

        const w = Math.round(clampNum(this.prefs.w, 340, Math.max(360, vw - 24), 420));
        const h = Math.round(clampNum(this.prefs.h, 240, Math.max(280, vh - 24), 320));
        const x = Math.round(clampNum(this.prefs.x, 8, Math.max(8, vw - w - 8), 96));
        const y = Math.round(clampNum(this.prefs.y, 44, Math.max(44, vh - h - 8), 96));
        this.prefs.w = w;
        this.prefs.h = h;
        this.prefs.x = x;
        this.prefs.y = y;

        this.winEl.style.width = `${w}px`;
        this.winEl.style.height = `${h}px`;
        this.winEl.style.left = `${x}px`;
        this.winEl.style.top = `${y}px`;

        if (this.prefs.mode === "open") {
            this._unmountDockedBar();
            this.winEl.style.display = "flex";
        } else if (this.prefs.mode === "docked") {
            this.winEl.style.display = "none";
            this._mountDockedBar();
        } else {
            this._unmountDockedBar();
            this.winEl.style.display = "none";
        }
        this._syncDockWatch();
    }

    _autoExpandFloatForRepo() {
        if (this.prefs.hasUserResized) return;
        const vh = Math.max(360, window.innerHeight || 720);
        const desiredH = Math.min(540, vh - 120);
        if (this.prefs.h < desiredH) {
            this.prefs.h = desiredH;
            saveFloatPrefs(this.prefs);
            this.applyGeometryAndMode();
        }
    }

    _attachDragListeners() {
        if (this._dragListenersActive) return;
        this._dragListenersActive = true;
        this._onDragPointerMove = (e) => {
            if (!this.isDragging) return;
            if ((e.buttons & 1) === 0 && e.pointerType === "mouse") {
                this._endWindowDrag();
                return;
            }
            e.preventDefault();
            this._moveWindowDrag(e.clientX, e.clientY);
        };
        this._onDragPointerUp = () => {
            if (!this.isDragging) return;
            // Never swallow pointerup/mouseup in capture phase: ComfyUI/LiteGraph/Vue
            // must receive the release event so edge-panning / pointer.isDown never stick.
            this._endWindowDrag();
        };
        this._onDragBlur = () => {
            if (!this.isDragging) return;
            this._endWindowDrag();
        };
        window.addEventListener("pointermove", this._onDragPointerMove);
        window.addEventListener("pointerup", this._onDragPointerUp);
        window.addEventListener("pointercancel", this._onDragPointerUp);
        window.addEventListener("blur", this._onDragBlur);
    }

    _detachDragListeners() {
        if (!this._dragListenersActive) return;
        this._dragListenersActive = false;
        window.removeEventListener("pointermove", this._onDragPointerMove);
        window.removeEventListener("pointerup", this._onDragPointerUp);
        window.removeEventListener("pointercancel", this._onDragPointerUp);
        window.removeEventListener("blur", this._onDragBlur);
    }

    _resetCanvasDragState(removedNodeId = null) {
        try {
            const c = app?.canvas;
            if (!c) return;

            // Clear ComfyUI Frontend 1.61+ ghost-node / item-dragging state
            // (prevents AutoPanController.tick from panning endlessly after auto-removing the trigger node)
            if (c.state && typeof c.state === "object") {
                const ghostMatch =
                    removedNodeId == null ||
                    c.state.ghostNodeId == null ||
                    String(c.state.ghostNodeId) === String(removedNodeId);
                if (ghostMatch && "ghostNodeId" in c.state) {
                    c.state.ghostNodeId = undefined;
                }
                if ("draggingItems" in c.state) c.state.draggingItems = false;
                if ("draggingCanvas" in c.state) c.state.draggingCanvas = false;
            }
            if ("_draggingItems" in c) c._draggingItems = false;
            if ("last_mouse_dragging" in c) c.last_mouse_dragging = false;
            if (c.dragging_canvas) c.dragging_canvas = false;
            if (c.node_dragged) c.node_dragged = null;
            if (c.dragging_rectangle) c.dragging_rectangle = null;
            if (c.selected_group_moving) c.selected_group_moving = false;
            if (c.selected_group_resizing) c.selected_group_resizing = false;
            if (c.pointer && typeof c.pointer === "object") {
                if ("isDown" in c.pointer) c.pointer.isDown = false;
            }
            if (c._autoPan && typeof c._autoPan === "object") {
                if (typeof c._autoPan.stop === "function") c._autoPan.stop();
                if (typeof c._autoPan.reset === "function") c._autoPan.reset();
                if ("active" in c._autoPan) c._autoPan.active = false;
            }
            if (typeof c.stopEdgePanning === "function") c.stopEdgePanning();
            if (typeof c.setDirty === "function") c.setDirty(true, true);
        } catch {}
    }

    _beginWindowDrag(clientX, clientY) {
        this.isDragging = true;
        this.dragStartX = clientX;
        this.dragStartY = clientY;
        this.dragOrigX = this.prefs.x;
        this.dragOrigY = this.prefs.y;
        this.dragHoverSide = null;
        this._attachDragListeners();
        this._showDockZones();
        this.winEl.classList.add("jvx-hf-dragging-dock");
    }

    _moveWindowDrag(clientX, clientY) {
        if (!this.isDragging) return;
        const vw = Math.max(360, window.innerWidth || 1280);
        const vh = Math.max(320, window.innerHeight || 720);
        this.prefs.x = Math.round(clampNum(this.dragOrigX + (clientX - this.dragStartX), 8, Math.max(8, vw - this.prefs.w - 8), 96));
        this.prefs.y = Math.round(clampNum(this.dragOrigY + (clientY - this.dragStartY), 8, Math.max(8, vh - 48), 96));
        this.winEl.style.left = `${this.prefs.x}px`;
        this.winEl.style.top = `${this.prefs.y}px`;
        this.dragHoverSide = this._hitTestDockZone(clientX, clientY);
        this.zoneLeft.classList.toggle("hot", this.dragHoverSide === "left");
        this.zoneRight.classList.toggle("hot", this.dragHoverSide === "right");
    }

    _endWindowDrag() {
        if (!this.isDragging) return;
        this.isDragging = false;
        this._detachDragListeners();
        this.winEl.classList.remove("jvx-hf-dragging-dock");
        const chosen = this.dragHoverSide;
        this.dragHoverSide = null;
        this._detachDockZones();
        this._resetCanvasDragState();
        if (chosen === "left" || chosen === "right") {
            requestAnimationFrame(() => {
                this.dock(chosen);
                this._resetCanvasDragState();
            });
        } else {
            this.prefs.mode = "open";
            saveFloatPrefs(this.prefs);
            this.applyGeometryAndMode();
        }
    }

    _bindGlobalEvents() {
        window.addEventListener("resize", () => {
            this.applyGeometryAndMode();
        });
        window.addEventListener("keydown", (e) => {
            if (e.altKey && e.shiftKey && String(e.key || "").toLowerCase() === "h") {
                const tag = String(document.activeElement?.tagName || "").toUpperCase();
                if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
                e.preventDefault();
                this.toggleOpenDock();
            }
        });
    }

    _buildDOM() {
        // 1. Inline Actionbar Dock Drop Zones
        const zoneLeft = document.createElement("div");
        zoneLeft.className = "jvx-hf-dock-zone";
        zoneLeft.textContent = "Dock left";
        this.zoneLeft = zoneLeft;

        const zoneRight = document.createElement("div");
        zoneRight.className = "jvx-hf-dock-zone";
        zoneRight.textContent = "Dock right";
        this.zoneRight = zoneRight;

        // 2. Floating Window
        const win = document.createElement("div");
        win.className = "jvx-hf-float-win";
        win.addEventListener("pointerdown", (e) => e.stopPropagation());
        win.addEventListener("mousedown", (e) => e.stopPropagation());
        win.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
        this.winEl = win;

        const header = document.createElement("div");
        header.className = "jvx-hf-float-header";
        this.headerEl = header;
        header.title = "Drag to move • Drag onto top bar Dock left / Dock right • Double-click to dock";

        const titleEl = document.createElement("span");
        titleEl.textContent = "🤗 jvX HF Downloader";
        titleEl.style.cssText = "font-size:12px;font-weight:700;color:#e6ecf5;flex:1 1 0%;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

        const backendBadge = document.createElement("span");
        backendBadge.className = "jvx-hf-badge";
        backendBadge.textContent = "hf";
        backendBadge.title = "Active download engine";
        this.backendBadge = backendBadge;

        const tokenToggleBtn = document.createElement("button");
        tokenToggleBtn.type = "button";
        tokenToggleBtn.className = "jvx-hf-btn";
        tokenToggleBtn.textContent = "🔑";
        tokenToggleBtn.title = "Configure Hugging Face access token (for gated / private models)";
        stopInputPropagation(tokenToggleBtn);
        this.tokenToggleBtn = tokenToggleBtn;

        const dockBtn = document.createElement("button");
        dockBtn.type = "button";
        dockBtn.className = "jvx-hf-btn";
        dockBtn.textContent = "—";
        dockBtn.title = "Dock into top toolbar (Alt+Shift+H)";
        dockBtn.style.padding = "0 7px";
        stopInputPropagation(dockBtn);
        dockBtn.addEventListener("click", () => this.dock());

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "jvx-hf-btn";
        closeBtn.textContent = "×";
        closeBtn.title = "Hide (downloads keep running in background; add jvX-HF Downloader node or Alt+Shift+H to reopen)";
        closeBtn.style.padding = "0 7px";
        closeBtn.style.color = "#94a3b8";
        stopInputPropagation(closeBtn);
        closeBtn.addEventListener("click", () => this.hide());

        header.append(titleEl, backendBadge, tokenToggleBtn, dockBtn, closeBtn);
        header.addEventListener("dblclick", (e) => {
            if (e.target instanceof HTMLElement && e.target.closest("button")) return;
            this.dock();
        });
        header.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            if (e.target instanceof HTMLElement && e.target.closest("button")) return;
            e.preventDefault();
            e.stopPropagation();
            this._beginWindowDrag(e.clientX, e.clientY);
        });

        // Body
        const body = document.createElement("div");
        body.className = "jvx-hf-float-body";

        // Token Card
        const tokenCard = document.createElement("div");
        tokenCard.className = "jvx-hf-card";
        tokenCard.style.display = "none";
        tokenCard.style.flexShrink = "0";
        this.tokenCard = tokenCard;

        const tokenTop = document.createElement("div");
        tokenTop.className = "jvx-hf-sec-title";
        const tokenStatusLbl = document.createElement("span");
        tokenStatusLbl.textContent = "HF Token: Not set";
        tokenStatusLbl.style.cssText = "text-transform:none;font-weight:600;color:#9fb2cc;";
        this.tokenStatusLbl = tokenStatusLbl;
        tokenTop.appendChild(tokenStatusLbl);

        const tokenRow = document.createElement("div");
        tokenRow.style.cssText = "display:flex;gap:5px;align-items:center;";
        const inpToken = document.createElement("input");
        inpToken.type = "password";
        inpToken.className = "jvx-hf-input";
        inpToken.placeholder = "hf_xxxxxxxxxxxxxxxxxxxx";
        inpToken.style.flex = "1 1 0%";
        stopInputPropagation(inpToken);
        this.inpToken = inpToken;

        const btnSaveToken = document.createElement("button");
        btnSaveToken.type = "button";
        btnSaveToken.className = "jvx-hf-btn jvx-hf-btn-green";
        btnSaveToken.textContent = "Save";

        const btnClearToken = document.createElement("button");
        btnClearToken.type = "button";
        btnClearToken.className = "jvx-hf-btn";
        btnClearToken.textContent = "Clear";

        tokenRow.append(inpToken, btnSaveToken, btnClearToken);
        tokenCard.append(tokenTop, tokenRow);

        // URL Card
        const urlCard = document.createElement("div");
        urlCard.className = "jvx-hf-card";
        urlCard.style.flexShrink = "0";

        const urlRow = document.createElement("div");
        urlRow.style.cssText = "display:flex;gap:5px;align-items:center;";

        const inpUrl = document.createElement("input");
        inpUrl.type = "text";
        inpUrl.className = "jvx-hf-input";
        inpUrl.placeholder = "https://huggingface.co/owner/repo or owner/repo";
        inpUrl.value = this.prefs.lastUrl || "";
        inpUrl.style.flex = "1 1 0%";
        inpUrl.style.minWidth = "0";
        stopInputPropagation(inpUrl);
        this.inpUrl = inpUrl;

        const inpRev = document.createElement("input");
        inpRev.type = "text";
        inpRev.className = "jvx-hf-input";
        inpRev.value = "main";
        inpRev.title = "Git revision / branch / tag";
        inpRev.style.width = "54px";
        stopInputPropagation(inpRev);
        this.inpRev = inpRev;

        const btnFetch = document.createElement("button");
        btnFetch.type = "button";
        btnFetch.className = "jvx-hf-btn jvx-hf-btn-primary";
        btnFetch.textContent = "🔍 Fetch";
        this.btnFetch = btnFetch;

        urlRow.append(inpUrl, inpRev, btnFetch);

        const msgBar = document.createElement("div");
        msgBar.style.cssText = "display:none;font-size:10px;padding:3px 6px;border-radius:4px;background:#0d1118;border:1px solid #2a364a;word-break:break-word;";
        this.msgBar = msgBar;

        urlCard.append(urlRow, msgBar);

        // Scrollable workspace
        const bodyScroll = document.createElement("div");
        bodyScroll.className = "jvx-hf-scroll";
        bodyScroll.style.cssText = "flex:1 1 0%;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:7px;padding-right:2px;";

        // Repo Card
        const repoCard = document.createElement("div");
        repoCard.className = "jvx-hf-card";
        repoCard.style.display = "none";
        this.repoCard = repoCard;

        const repoHead = document.createElement("div");
        repoHead.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
        const repoLink = document.createElement("a");
        repoLink.target = "_blank";
        repoLink.rel = "noopener noreferrer";
        repoLink.style.cssText = "color:#7dd3fc;font-weight:700;font-size:11.5px;text-decoration:none;word-break:break-all;flex:1 1 auto;";
        this.repoLink = repoLink;
        repoHead.appendChild(repoLink);

        const repoMetaRow = document.createElement("div");
        repoMetaRow.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;align-items:center;";
        this.repoMetaRow = repoMetaRow;

        const readmeToggleBtn = document.createElement("button");
        readmeToggleBtn.type = "button";
        readmeToggleBtn.className = "jvx-hf-btn";
        readmeToggleBtn.style.cssText = "height:20px;font-size:9.5px;align-self:flex-start;";
        readmeToggleBtn.textContent = "▸ Model Card / Description";
        this.readmeToggleBtn = readmeToggleBtn;

        const readmeBox = document.createElement("pre");
        readmeBox.className = "jvx-hf-scroll";
        readmeBox.style.cssText = `
            display: none;
            margin: 0;
            padding: 7px;
            max-height: 200px;
            overflow-y: auto;
            background: #0d1118;
            border: 1px solid #253042;
            border-radius: 4px;
            color: #cbd5e1;
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 10px;
            line-height: 1.45;
            white-space: pre-wrap;
            word-break: break-word;
            user-select: text;
        `;
        this.readmeBox = readmeBox;

        repoCard.append(repoHead, repoMetaRow, readmeToggleBtn, readmeBox);

        // Files Card
        const filesCard = document.createElement("div");
        filesCard.className = "jvx-hf-card";
        filesCard.style.display = "none";
        this.filesCard = filesCard;

        const filesHeader = document.createElement("div");
        filesHeader.className = "jvx-hf-sec-title";
        const filesCountLbl = document.createElement("span");
        filesCountLbl.textContent = "FILES";
        this.filesCountLbl = filesCountLbl;

        const filesToolbar = document.createElement("div");
        filesToolbar.style.cssText = "display:flex;gap:4px;align-items:center;";

        const btnModelsOnly = document.createElement("button");
        btnModelsOnly.type = "button";
        btnModelsOnly.className = "jvx-hf-btn";
        btnModelsOnly.style.cssText = "height:20px;font-size:9.5px;padding:0 6px;";
        this.btnModelsOnly = btnModelsOnly;

        const btnSelAll = document.createElement("button");
        btnSelAll.type = "button";
        btnSelAll.className = "jvx-hf-btn";
        btnSelAll.style.cssText = "height:20px;font-size:9.5px;padding:0 6px;";
        btnSelAll.textContent = "All";

        const btnSelNone = document.createElement("button");
        btnSelNone.type = "button";
        btnSelNone.className = "jvx-hf-btn";
        btnSelNone.style.cssText = "height:20px;font-size:9.5px;padding:0 6px;";
        btnSelNone.textContent = "None";

        filesToolbar.append(btnModelsOnly, btnSelAll, btnSelNone);
        filesHeader.append(filesCountLbl, filesToolbar);

        const inpFilter = document.createElement("input");
        inpFilter.type = "text";
        inpFilter.className = "jvx-hf-input";
        inpFilter.placeholder = "Filter files (e.g. fp8, gguf, q4, lora)...";
        stopInputPropagation(inpFilter);
        this.inpFilter = inpFilter;

        const fileListBox = document.createElement("div");
        fileListBox.className = "jvx-hf-scroll";
        fileListBox.style.cssText = `
            max-height: 220px;
            min-height: 60px;
            overflow-y: auto;
            background: #0d1118;
            border: 1px solid #253042;
            border-radius: 4px;
            padding: 4px;
            display: flex;
            flex-direction: column;
            gap: 2px;
        `;
        this.fileListBox = fileListBox;

        const destGrid = document.createElement("div");
        destGrid.style.cssText = "display:flex;flex-direction:column;gap:5px;padding-top:4px;border-top:1px solid #263144;";

        const destRow1 = document.createElement("div");
        destRow1.style.cssText = "display:flex;gap:5px;align-items:center;";
        const lblCat = document.createElement("span");
        lblCat.textContent = "Folder";
        lblCat.style.cssText = "font-size:10px;color:#94a3b8;font-weight:700;width:44px;flex-shrink:0;";
        const selCategory = document.createElement("select");
        selCategory.className = "jvx-hf-input";
        selCategory.style.cssText = "flex:1 1 0%;min-width:0;cursor:pointer;";
        stopInputPropagation(selCategory);
        this.selCategory = selCategory;
        destRow1.append(lblCat, selCategory);

        const destPathRow = document.createElement("div");
        destPathRow.style.cssText = "display:none;gap:5px;align-items:center;";
        this.destPathRow = destPathRow;
        const lblPath = document.createElement("span");
        lblPath.textContent = "Path";
        lblPath.style.cssText = "font-size:10px;color:#94a3b8;font-weight:700;width:44px;flex-shrink:0;";
        const selBasePath = document.createElement("select");
        selBasePath.className = "jvx-hf-input";
        selBasePath.style.cssText = "flex:1 1 0%;min-width:0;cursor:pointer;font-size:10px;";
        stopInputPropagation(selBasePath);
        this.selBasePath = selBasePath;
        destPathRow.append(lblPath, selBasePath);

        const destRow2 = document.createElement("div");
        destRow2.style.cssText = "display:flex;gap:5px;align-items:center;";
        const lblSub = document.createElement("span");
        lblSub.textContent = "Subdir";
        lblSub.style.cssText = "font-size:10px;color:#94a3b8;font-weight:700;width:44px;flex-shrink:0;";
        const inpSubdir = document.createElement("input");
        inpSubdir.type = "text";
        inpSubdir.className = "jvx-hf-input";
        inpSubdir.placeholder = "Optional (e.g. flux or wan)";
        inpSubdir.style.flex = "1 1 0%";
        stopInputPropagation(inpSubdir);
        this.inpSubdir = inpSubdir;

        const keepSubLabel = document.createElement("label");
        keepSubLabel.style.cssText = "display:inline-flex;align-items:center;gap:4px;font-size:10px;color:#9fb2cc;cursor:pointer;white-space:nowrap;";
        keepSubLabel.title = "Keep repository internal folder hierarchy";
        const chkKeepSub = document.createElement("input");
        chkKeepSub.type = "checkbox";
        chkKeepSub.checked = false;
        this.chkKeepSub = chkKeepSub;
        keepSubLabel.append(chkKeepSub, document.createTextNode("Keep path"));
        destRow2.append(lblSub, inpSubdir, keepSubLabel);

        const btnDownload = document.createElement("button");
        btnDownload.type = "button";
        btnDownload.className = "jvx-hf-btn jvx-hf-btn-green";
        btnDownload.style.cssText = "width:100%;height:26px;font-size:11px;";
        btnDownload.textContent = "⬇ Download Selected (0)";
        btnDownload.disabled = true;
        this.btnDownload = btnDownload;

        destGrid.append(destRow1, destPathRow, destRow2, btnDownload);
        filesCard.append(filesHeader, inpFilter, fileListBox, destGrid);

        // Jobs Card
        const jobsCard = document.createElement("div");
        jobsCard.className = "jvx-hf-card";

        const jobsHeader = document.createElement("div");
        jobsHeader.className = "jvx-hf-sec-title";
        const jobsTitle = document.createElement("span");
        jobsTitle.textContent = "BACKGROUND DOWNLOADS";
        const jobsActions = document.createElement("div");
        jobsActions.style.cssText = "display:flex;gap:4px;";

        const btnRefreshModels = document.createElement("button");
        btnRefreshModels.type = "button";
        btnRefreshModels.className = "jvx-hf-btn";
        btnRefreshModels.style.cssText = "height:19px;font-size:9.5px;padding:0 6px;";
        btnRefreshModels.textContent = "🔄 Models";
        btnRefreshModels.title = "Refresh ComfyUI model lists in all nodes";

        const btnClearDone = document.createElement("button");
        btnClearDone.type = "button";
        btnClearDone.className = "jvx-hf-btn";
        btnClearDone.style.cssText = "height:19px;font-size:9.5px;padding:0 6px;";
        btnClearDone.textContent = "Clear Done";

        jobsActions.append(btnRefreshModels, btnClearDone);
        jobsHeader.append(jobsTitle, jobsActions);

        const jobsListBox = document.createElement("div");
        jobsListBox.style.cssText = "display:flex;flex-direction:column;gap:5px;";
        this.jobsListBox = jobsListBox;

        jobsCard.append(jobsHeader, jobsListBox);

        const tipRow = document.createElement("div");
        tipRow.textContent = "Drag header to top bar to dock • Alt+Shift+H to toggle • Add jvX-HF Downloader node to summon";
        tipRow.style.cssText = "font-size:9.5px;color:#64748b;text-align:center;flex-shrink:0;padding-top:1px;padding-right:14px;";

        bodyScroll.append(repoCard, filesCard, jobsCard);
        body.append(tokenCard, urlCard, bodyScroll, tipRow);

        // Resize handle
        const resizeHandle = document.createElement("div");
        resizeHandle.className = "jvx-hf-resize-handle";
        let resizing = false;
        let rsStartX = 0;
        let rsStartY = 0;
        let rsOrigW = 0;
        let rsOrigH = 0;
        resizeHandle.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            resizing = true;
            rsStartX = e.clientX;
            rsStartY = e.clientY;
            rsOrigW = this.prefs.w;
            rsOrigH = this.prefs.h;
            try { resizeHandle.setPointerCapture(e.pointerId); } catch {}
        });
        resizeHandle.addEventListener("pointermove", (e) => {
            if (!resizing) return;
            this.prefs.hasUserResized = true;
            this.prefs.w = rsOrigW + (e.clientX - rsStartX);
            this.prefs.h = rsOrigH + (e.clientY - rsStartY);
            this.applyGeometryAndMode();
        });
        const endResize = (e) => {
            if (!resizing) return;
            resizing = false;
            try { resizeHandle.releasePointerCapture(e.pointerId); } catch {}
            saveFloatPrefs(this.prefs);
        };
        resizeHandle.addEventListener("pointerup", endResize);
        resizeHandle.addEventListener("pointercancel", endResize);

        win.append(header, body, resizeHandle);
        document.body.appendChild(win);

        // 3. Docked Pill (Face Icon + Status inside ComfyUI's top Actionbar)
        const dockEl = document.createElement("div");
        dockEl.className = "jvx-hf-docked-bar";
        dockEl.title = "jvX HF Downloader — Click to open • Drag out to float";
        dockEl.addEventListener("mousedown", (e) => {
            e.stopPropagation();
        });
        dockEl.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
        this.dockEl = dockEl;

        const dockIcon = document.createElement("span");
        dockIcon.textContent = "🤗";
        dockIcon.style.cssText = "font-size:14px;line-height:1;flex-shrink:0;pointer-events:none;";

        const dockProgTrack = document.createElement("div");
        dockProgTrack.className = "jvx-hf-dock-prog-track";
        const dockFill = document.createElement("div");
        dockFill.className = "jvx-hf-dock-prog-fill";
        dockProgTrack.appendChild(dockFill);
        this.dockProgTrack = dockProgTrack;
        this.dockFill = dockFill;

        const dockStatus = document.createElement("span");
        dockStatus.className = "jvx-hf-dock-status";
        dockStatus.textContent = "Idle";
        this.dockStatus = dockStatus;

        dockEl.append(dockIcon, dockProgTrack, dockStatus);

        // Seamless Click-to-Expand OR Drag-Out-to-Float / Switch Dock Side
        let pendingUndock = false;
        let pdX = 0;
        let pdY = 0;
        let pdPointerId = null;

        const cleanupPendingUndock = () => {
            if (!pendingUndock) return;
            pendingUndock = false;
            pdPointerId = null;
            window.removeEventListener("pointermove", onPendingMove);
            window.removeEventListener("pointerup", onPendingUp);
            window.removeEventListener("pointercancel", onPendingCancel);
            window.removeEventListener("blur", onPendingCancel);
        };

        const onPendingMove = (e) => {
            if (!pendingUndock) return;
            if ((e.buttons & 1) === 0 && e.pointerType === "mouse") {
                cleanupPendingUndock();
                return;
            }
            e.preventDefault();
            if (Math.abs(e.clientX - pdX) > 6 || Math.abs(e.clientY - pdY) > 6) {
                const pid = pdPointerId;
                cleanupPendingUndock();
                this._unmountDockedBar();
                this.prefs.mode = "open";
                this.prefs.x = Math.round(e.clientX - this.prefs.w * 0.5);
                this.prefs.y = Math.max(8, Math.round(e.clientY - 16));
                this.winEl.style.left = `${this.prefs.x}px`;
                this.winEl.style.top = `${this.prefs.y}px`;
                this.winEl.style.display = "flex";
                this._beginWindowDrag(e.clientX, e.clientY);
            }
        };

        const onPendingUp = () => {
            if (!pendingUndock) return;
            cleanupPendingUndock();
            requestAnimationFrame(() => this.open({ flash: true }));
        };

        const onPendingCancel = () => {
            cleanupPendingUndock();
        };

        dockEl.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            pendingUndock = true;
            pdX = e.clientX;
            pdY = e.clientY;
            pdPointerId = e.pointerId;
            window.addEventListener("pointermove", onPendingMove);
            window.addEventListener("pointerup", onPendingUp);
            window.addEventListener("pointercancel", onPendingCancel);
            window.addEventListener("blur", onPendingCancel);
        });

        // Wire panel controls
        tokenToggleBtn.addEventListener("click", () => {
            tokenCard.style.display = tokenCard.style.display === "none" ? "flex" : "none";
        });
        btnSaveToken.addEventListener("click", async () => {
            const resp = await api.fetchApi("/jvx_hf_downloader/token", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ token: inpToken.value.trim() }),
            });
            const data = await resp.json().catch(() => ({}));
            if (data?.ok) {
                inpToken.value = "";
                this.updateBackendAndToken(null, data.token);
                this.showMsg("HF Token saved.", "ok");
            }
        });
        btnClearToken.addEventListener("click", async () => {
            inpToken.value = "";
            const resp = await api.fetchApi("/jvx_hf_downloader/token", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ token: "" }),
            });
            const data = await resp.json().catch(() => ({}));
            if (data?.ok) {
                this.updateBackendAndToken(null, data.token);
                this.showMsg("Saved HF Token cleared.", "info");
            }
        });

        btnFetch.addEventListener("click", () => this.fetchRepo());
        inpUrl.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                this.fetchRepo();
            }
        });
        readmeToggleBtn.addEventListener("click", () => {
            this.readmeExpanded = !this.readmeExpanded;
            readmeBox.style.display = this.readmeExpanded ? "block" : "none";
            readmeToggleBtn.textContent = this.readmeExpanded ? "▾ Model Card / Description" : "▸ Model Card / Description";
        });
        btnModelsOnly.addEventListener("click", () => {
            this.prefs.modelsOnly = !this.prefs.modelsOnly;
            saveFloatPrefs(this.prefs);
            this.syncModelsOnlyBtn();
            this.renderFileList();
        });
        btnSelAll.addEventListener("click", () => {
            for (const f of this.getVisibleFiles()) this.selectedPaths.add(f.path);
            this.maybeAutoPickCategory();
            this.renderFileList();
        });
        btnSelNone.addEventListener("click", () => {
            for (const f of this.getVisibleFiles()) this.selectedPaths.delete(f.path);
            this.renderFileList();
        });
        inpFilter.addEventListener("input", () => this.renderFileList());
        selCategory.addEventListener("change", () => {
            this.manualCategoryChosen = true;
            this.populateBasePaths();
        });
        btnDownload.addEventListener("click", () => this.startDownload());
        btnRefreshModels.addEventListener("click", async () => {
            try {
                await app.refreshComboInNodes?.();
                this.showMsg("ComfyUI model lists refreshed.", "ok");
            } catch {}
        });
        btnClearDone.addEventListener("click", async () => {
            try {
                const resp = await api.fetchApi("/jvx_hf_downloader/clear", { method: "POST" });
                const data = await resp.json();
                if (data?.ok) this.renderJobs(data.jobs);
            } catch {}
        });

        this.syncModelsOnlyBtn();
    }

    showMsg(text, type = "info") {
        if (!text) {
            this.msgBar.style.display = "none";
            return;
        }
        this.msgBar.style.display = "block";
        this.msgBar.textContent = text;
        if (type === "error") {
            this.msgBar.style.color = "#fda4af";
            this.msgBar.style.borderColor = "#f43f5e";
        } else if (type === "ok") {
            this.msgBar.style.color = "#6ee7b7";
            this.msgBar.style.borderColor = "#10b981";
        } else {
            this.msgBar.style.color = "#7dd3fc";
            this.msgBar.style.borderColor = "#38bdf8";
        }
    }

    updateBackendAndToken(backend, tokenInfo) {
        if (backend && backend.active) {
            this.latestBackend = backend;
            const xetTag = backend.has_xet ? " + Xet" : (backend.has_transfer ? " + transfer" : "");
            this.backendBadge.textContent = `${backend.active}${xetTag}`;
            this.backendBadge.style.borderColor = backend.has_cli ? "#34d399" : "#38bdf8";
            this.backendBadge.style.color = backend.has_cli ? "#6ee7b7" : "#7dd3fc";
        }
        if (tokenInfo) {
            if (tokenInfo.has_token) {
                const srcLbl = tokenInfo.source === "env" ? "Env HF_TOKEN" : "Saved";
                this.tokenStatusLbl.textContent = `HF Token: ${srcLbl} (${tokenInfo.masked})`;
                this.tokenStatusLbl.style.color = "#6ee7b7";
                this.tokenToggleBtn.style.borderColor = "#34d399";
                this.tokenToggleBtn.style.color = "#6ee7b7";
            } else {
                this.tokenStatusLbl.textContent = "HF Token: Not set (public repos work without token)";
                this.tokenStatusLbl.style.color = "#94a3b8";
                this.tokenToggleBtn.style.borderColor = "#38465e";
                this.tokenToggleBtn.style.color = "#dce4f2";
            }
        }
    }

    populateBasePaths() {
        const cat = this.selCategory.value;
        const entry = this.foldersList.find((f) => f.category === cat);
        const paths = entry?.paths || [];
        this.selBasePath.innerHTML = "";
        for (const p of paths) {
            const opt = document.createElement("option");
            opt.value = p;
            opt.textContent = p;
            opt.style.background = "#141820";
            this.selBasePath.appendChild(opt);
        }
        this.destPathRow.style.display = paths.length > 1 ? "flex" : "none";
    }

    populateFolders(folders) {
        this.foldersList = Array.isArray(folders) ? folders : [];
        const prev = this.selCategory.value;
        this.selCategory.innerHTML = "";
        for (const item of this.foldersList) {
            const opt = document.createElement("option");
            opt.value = item.category;
            opt.textContent = item.category;
            opt.style.background = "#141820";
            this.selCategory.appendChild(opt);
        }
        if (prev && this.foldersList.some((f) => f.category === prev)) {
            this.selCategory.value = prev;
        }
        this.populateBasePaths();
    }

    syncModelsOnlyBtn() {
        const on = Boolean(this.prefs.modelsOnly);
        this.btnModelsOnly.textContent = on ? "Models Only: ON" : "All Files";
        this.btnModelsOnly.style.borderColor = on ? "#38bdf8" : "#38465e";
        this.btnModelsOnly.style.color = on ? "#7dd3fc" : "#94a3b8";
    }

    getVisibleFiles() {
        if (!this.currentRepo || !Array.isArray(this.currentRepo.files)) return [];
        const q = this.inpFilter.value.trim().toLowerCase();
        const terms = q ? q.split(/\s+/).filter(Boolean) : [];
        return this.currentRepo.files.filter((f) => {
            if (this.prefs.modelsOnly && !f.is_model && !this.selectedPaths.has(f.path)) return false;
            if (terms.length > 0) {
                const hay = f.path.toLowerCase();
                for (const t of terms) {
                    if (!hay.includes(t)) return false;
                }
            }
            return true;
        });
    }

    updateDownloadButton() {
        if (!this.currentRepo) {
            this.btnDownload.textContent = "⬇ Download Selected (0)";
            this.btnDownload.disabled = true;
            return;
        }
        let totalSz = 0;
        for (const f of this.currentRepo.files) {
            if (this.selectedPaths.has(f.path)) totalSz += Number(f.size || 0);
        }
        const n = this.selectedPaths.size;
        this.btnDownload.textContent = n > 0
            ? `⬇ Download Selected (${n} • ${formatBytes(totalSz)})`
            : "⬇ Download Selected (0)";
        this.btnDownload.disabled = n === 0;
    }

    maybeAutoPickCategory() {
        if (this.manualCategoryChosen || !this.currentRepo) return;
        const firstSel = this.currentRepo.files.find((f) => this.selectedPaths.has(f.path))
            || this.currentRepo.files.find((f) => f.is_model)
            || this.currentRepo.files[0];
        if (firstSel?.suggested_folder && this.foldersList.some((x) => x.category === firstSel.suggested_folder)) {
            this.selCategory.value = firstSel.suggested_folder;
            this.populateBasePaths();
        }
    }

    renderFileList() {
        this.fileListBox.innerHTML = "";
        const vis = this.getVisibleFiles();
        const totalModels = this.currentRepo ? this.currentRepo.files.filter((f) => f.is_model).length : 0;
        const totalAll = this.currentRepo ? this.currentRepo.files.length : 0;
        this.filesCountLbl.textContent = `FILES (${vis.length} / ${totalModels} models / ${totalAll} total)`;

        if (vis.length === 0) {
            const empty = document.createElement("div");
            empty.textContent = this.prefs.modelsOnly && totalAll > 0
                ? "No model files matched. Click 'Models Only: ON' to show all files."
                : "No files match the current filter.";
            empty.style.cssText = "padding:10px;text-align:center;color:#64748b;font-size:10px;";
            this.fileListBox.appendChild(empty);
            this.updateDownloadButton();
            return;
        }

        let scrollTarget = null;
        for (const f of vis) {
            const isSel = this.selectedPaths.has(f.path);
            const row = document.createElement("div");
            row.className = "jvx-hf-file-row" + (isSel ? " selected" : "");

            const chk = document.createElement("input");
            chk.type = "checkbox";
            chk.checked = isSel;
            chk.style.cssText = "margin:0;cursor:pointer;flex-shrink:0;";

            const nameCol = document.createElement("div");
            nameCol.style.cssText = "flex:1 1 0%;min-width:0;display:flex;flex-direction:column;gap:1px;";

            const fnEl = document.createElement("span");
            fnEl.textContent = f.name;
            fnEl.title = f.path;
            fnEl.style.cssText = "font-size:10.5px;color:#f1f5f9;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
            nameCol.appendChild(fnEl);

            if (f.path !== f.name) {
                const subEl = document.createElement("span");
                subEl.textContent = f.path;
                subEl.style.cssText = "font-size:9px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
                nameCol.appendChild(subEl);
            }

            const catBadge = document.createElement("span");
            catBadge.className = "jvx-hf-badge";
            catBadge.textContent = f.suggested_folder;
            catBadge.style.fontSize = "8.5px";

            const szEl = document.createElement("span");
            szEl.textContent = f.size > 0 ? formatBytes(f.size) : "—";
            szEl.style.cssText = "font-size:10px;color:#9fb2cc;font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;";

            const toggleRow = () => {
                if (this.selectedPaths.has(f.path)) this.selectedPaths.delete(f.path);
                else this.selectedPaths.add(f.path);
                this.maybeAutoPickCategory();
                this.renderFileList();
            };

            chk.addEventListener("click", (e) => {
                e.stopPropagation();
                toggleRow();
            });
            row.addEventListener("click", () => toggleRow());

            row.append(chk, nameCol, catBadge, szEl);
            this.fileListBox.appendChild(row);
            if (this.currentRepo?.selected_file && f.path === this.currentRepo.selected_file) {
                scrollTarget = row;
            }
        }
        if (scrollTarget) {
            requestAnimationFrame(() => scrollTarget.scrollIntoView({ block: "nearest" }));
        }
        this.updateDownloadButton();
    }

    renderRepoInfo(data) {
        this.currentRepo = data;
        this.manualCategoryChosen = false;
        this.selectedPaths = new Set();
        if (data.selected_file && data.files.some((f) => f.path === data.selected_file)) {
            this.selectedPaths.add(data.selected_file);
        }

        this.repoCard.style.display = "flex";
        this.filesCard.style.display = "flex";
        this.repoLink.textContent = `${data.repo_id} (${data.revision}) ↗`;
        this.repoLink.href = data.repo_url;

        this.repoMetaRow.innerHTML = "";
        const addBadge = (txt, color = "#9fb2cc", border = "#334155") => {
            const b = document.createElement("span");
            b.className = "jvx-hf-badge";
            b.textContent = txt;
            b.style.color = color;
            b.style.borderColor = border;
            this.repoMetaRow.appendChild(b);
        };
        if (data.gated) addBadge("🔒 Gated (Token Required)", "#fbbf24", "#f59e0b");
        if (data.private) addBadge("🔒 Private", "#fbbf24", "#f59e0b");
        if (data.pipeline_tag) addBadge(data.pipeline_tag, "#7dd3fc", "#38bdf8");
        if (data.license) addBadge(`License: ${data.license}`, "#6ee7b7", "#10b981");
        if (data.downloads > 0) addBadge(`⬇ ${formatCount(data.downloads)}`);
        if (data.likes > 0) addBadge(`♥ ${formatCount(data.likes)}`);

        if (data.readme) {
            this.readmeToggleBtn.style.display = "inline-flex";
            this.readmeBox.textContent = data.readme;
            this.readmeExpanded = false;
            this.readmeToggleBtn.textContent = "▸ Model Card / Description";
            this.readmeBox.style.display = "none";
        } else {
            this.readmeToggleBtn.style.display = "none";
            this.readmeBox.style.display = "none";
        }

        this.maybeAutoPickCategory();
        this.renderFileList();
        this._autoExpandFloatForRepo();
    }

    updateDockSummary() {
        const snap = this.getSummary();
        if (snap.running) {
            const pct = Math.max(0, Math.min(100, Math.round((Number(snap.running.progress) || 0) * 100)));
            const sp = snap.running.speed_bps > 0 ? ` ${formatBytes(snap.running.speed_bps)}/s` : "";
            const qShort = snap.queuedCount > 0 ? ` +${snap.queuedCount}` : "";
            const qTxt = snap.queuedCount > 0 ? ` (+${snap.queuedCount} queued)` : "";
            const eta = snap.running.eta_sec > 0 ? ` • ETA ${formatDuration(snap.running.eta_sec)}` : "";
            this.dockProgTrack.style.display = "block";
            this.dockFill.style.width = `${pct}%`;
            this.dockFill.style.background = "#38bdf8";
            this.dockStatus.textContent = `${pct}%${sp}${qShort}`;
            this.dockStatus.style.color = "#7dd3fc";
            this.dockEl.style.borderColor = "#38bdf8";
            this.dockEl.title = `jvX HF Downloader — ${snap.running.filename}: ${pct}%${sp}${eta}${qTxt}\nClick to open • Drag out to float`;
        } else if (snap.queuedCount > 0) {
            this.dockProgTrack.style.display = "none";
            this.dockStatus.textContent = `⏳ +${snap.queuedCount}`;
            this.dockStatus.style.color = "#fbbf24";
            this.dockEl.style.borderColor = "#fbbf24";
            this.dockEl.title = `jvX HF Downloader — ${snap.queuedCount} queued\nClick to open • Drag out to float`;
        } else if (snap.errorCount > 0 && snap.doneCount === 0) {
            this.dockProgTrack.style.display = "none";
            this.dockStatus.textContent = `⚠ Err`;
            this.dockStatus.style.color = "#f87171";
            this.dockEl.style.borderColor = "#f87171";
            this.dockEl.title = "jvX HF Downloader — Download error\nClick to open";
        } else if (snap.doneCount > 0) {
            this.dockProgTrack.style.display = "none";
            this.dockStatus.textContent = `✓ ${snap.doneCount} done`;
            this.dockStatus.style.color = "#6ee7b7";
            this.dockEl.style.borderColor = "#34d399";
            this.dockEl.title = `jvX HF Downloader — ${snap.doneCount} completed\nClick to open • Drag out to float`;
        } else {
            this.dockProgTrack.style.display = "none";
            this.dockStatus.textContent = "Idle";
            this.dockStatus.style.color = "#94a3b8";
            this.dockEl.style.borderColor = "";
            this.dockEl.title = "jvX HF Downloader — Click to open • Drag out to float";
        }
    }

    renderJobs(jobs) {
        const list = Array.isArray(jobs) ? jobs : [];
        this.latestJobs = list;
        this.jobsListBox.innerHTML = "";
        let hasActive = false;
        let newlyCompleted = false;

        for (const j of list) {
            if (j.status === "running" || j.status === "queued") hasActive = true;
            const prevSt = this.prevJobStatuses.get(j.job_id);
            if (prevSt && prevSt !== "done" && j.status === "done") {
                newlyCompleted = true;
            }
            this.prevJobStatuses.set(j.job_id, j.status);
        }

        if (newlyCompleted) {
            try {
                app.refreshComboInNodes?.();
            } catch {}
        }

        if (list.length === 0) {
            const empty = document.createElement("div");
            empty.textContent = "No downloads yet. Runs in background without blocking ComfyUI's queue.";
            empty.style.cssText = "padding:8px 4px;color:#64748b;font-size:10px;text-align:center;";
            this.jobsListBox.appendChild(empty);
        } else {
            for (const j of list) {
                const card = document.createElement("div");
                card.style.cssText = "background:#0d1118;border:1px solid #253042;border-radius:5px;padding:6px;display:flex;flex-direction:column;gap:4px;";

                const top = document.createElement("div");
                top.style.cssText = "display:flex;align-items:center;gap:5px;min-width:0;";

                const stIcon = j.status === "done" ? "✓" : (j.status === "error" ? "⚠" : (j.status === "cancelled" ? "✕" : (j.status === "running" ? "⬇" : "⏳")));
                const stColor = j.status === "done" ? "#34d399" : (j.status === "error" ? "#f87171" : (j.status === "cancelled" ? "#fbbf24" : "#38bdf8"));

                const fn = document.createElement("span");
                fn.textContent = `${stIcon} ${j.filename}`;
                fn.title = `${j.repo_id}/${j.file_path}\n→ ${j.dest_path}`;
                fn.style.cssText = `flex:1 1 0%;min-width:0;font-size:10.5px;font-weight:700;color:${stColor};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;

                const catB = document.createElement("span");
                catB.className = "jvx-hf-badge";
                catB.textContent = j.category;
                top.append(fn, catB);

                if (j.status === "running" || j.status === "queued") {
                    const cancelBtn = document.createElement("button");
                    cancelBtn.type = "button";
                    cancelBtn.className = "jvx-hf-btn jvx-hf-btn-danger";
                    cancelBtn.style.cssText = "height:19px;font-size:9px;padding:0 5px;";
                    cancelBtn.textContent = "✕ Cancel";
                    cancelBtn.addEventListener("click", async (e) => {
                        e.stopPropagation();
                        cancelBtn.disabled = true;
                        await api.fetchApi("/jvx_hf_downloader/cancel", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ job_id: j.job_id }),
                        });
                        this.pollStatus();
                    });
                    top.appendChild(cancelBtn);
                } else if (j.status === "done") {
                    const folderBtn = document.createElement("button");
                    folderBtn.type = "button";
                    folderBtn.className = "jvx-hf-btn";
                    folderBtn.style.cssText = "height:19px;font-size:9px;padding:0 5px;";
                    folderBtn.textContent = "📁 Folder";
                    folderBtn.addEventListener("click", async (e) => {
                        e.stopPropagation();
                        await api.fetchApi("/jvx_hf_downloader/open_folder", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ path: j.dest_path }),
                        });
                    });
                    top.appendChild(folderBtn);
                }

                const pct = Math.max(0, Math.min(100, Math.round((Number(j.progress) || 0) * 100)));
                const track = document.createElement("div");
                track.style.cssText = "width:100%;height:6px;background:#171d29;border-radius:3px;overflow:hidden;";
                const fill = document.createElement("div");
                fill.style.cssText = `height:100%;width:${j.status === "done" ? 100 : pct}%;background:${stColor};transition:width 0.25s ease;`;
                track.appendChild(fill);

                const sub = document.createElement("div");
                sub.style.cssText = "display:flex;justify-content:space-between;gap:6px;font-size:9.5px;color:#94a3b8;font-variant-numeric:tabular-nums;";

                let leftTxt = "";
                if (j.status === "running") {
                    const dlTxt = j.total_bytes > 0
                        ? `${formatBytes(j.downloaded_bytes)} / ${formatBytes(j.total_bytes)} (${pct}%)`
                        : `${formatBytes(j.downloaded_bytes)}`;
                    const spTxt = j.speed_bps > 0 ? ` • ${formatBytes(j.speed_bps)}/s` : "";
                    const etaTxt = j.eta_sec > 0 ? ` • ETA ${formatDuration(j.eta_sec)}` : "";
                    leftTxt = `${dlTxt}${spTxt}${etaTxt}`;
                } else if (j.status === "done") {
                    leftTxt = `Done • ${formatBytes(j.total_bytes)} • ${formatDuration(j.elapsed)}`;
                } else if (j.status === "queued") {
                    leftTxt = `Queued • ${j.total_bytes > 0 ? formatBytes(j.total_bytes) : "pending"}`;
                } else if (j.status === "cancelled") {
                    leftTxt = "Cancelled (resume supported on retry)";
                } else {
                    leftTxt = `Error: ${j.error || "Download failed"}`;
                    sub.style.color = "#fda4af";
                }

                const leftSpan = document.createElement("span");
                leftSpan.textContent = leftTxt;
                leftSpan.style.cssText = "flex:1 1 0%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
                if (j.status === "error") leftSpan.title = j.error || "";

                const rightSpan = document.createElement("span");
                rightSpan.textContent = j.backend || "";
                rightSpan.style.cssText = "color:#64748b;white-space:nowrap;flex-shrink:0;";

                sub.append(leftSpan, rightSpan);
                card.append(top, track, sub);
                this.jobsListBox.appendChild(card);
            }
        }

        this.updateDockSummary();
        this.scheduleNextPoll(hasActive ? 900 : 5000);
    }

    scheduleNextPoll(delayMs) {
        if (this.pollTimer) clearTimeout(this.pollTimer);
        this.pollTimer = setTimeout(() => this.pollStatus(), delayMs);
    }

    async pollStatus() {
        try {
            const resp = await api.fetchApi("/jvx_hf_downloader/status");
            if (!resp.ok) return;
            const data = await resp.json();
            if (data?.ok) {
                this.updateBackendAndToken(data.backend, data.token);
                this.renderJobs(data.jobs);
            }
        } catch {
            this.scheduleNextPoll(5000);
        }
    }

    async loadInitialMeta() {
        try {
            const resp = await api.fetchApi("/jvx_hf_downloader/folders");
            if (!resp.ok) return;
            const data = await resp.json();
            if (data?.ok) {
                this.populateFolders(data.folders);
                this.updateBackendAndToken(data.backend, data.token);
            }
        } catch {}
    }

    async fetchRepo() {
        const rawUrl = this.inpUrl.value.trim();
        if (!rawUrl) {
            this.showMsg("Please paste a Hugging Face repository URL or owner/repo.", "error");
            return;
        }
        this.prefs.lastUrl = rawUrl;
        saveFloatPrefs(this.prefs);
        this.btnFetch.disabled = true;
        this.btnFetch.textContent = "⏳ Fetching...";
        this.showMsg("Fetching repository metadata & file list...", "info");
        try {
            const resp = await api.fetchApi("/jvx_hf_downloader/inspect", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    url: rawUrl,
                    revision: this.inpRev.value.trim() || "main",
                    token: this.inpToken.value.trim(),
                }),
            });
            const data = await resp.json();
            if (!resp.ok || !data?.ok) {
                this.showMsg(data?.error || `HTTP ${resp.status}`, "error");
            } else {
                this.showMsg("", "info");
                this.renderRepoInfo(data);
            }
        } catch (err) {
            this.showMsg(String(err?.message || err), "error");
        } finally {
            this.btnFetch.disabled = false;
            this.btnFetch.textContent = "🔍 Fetch";
        }
    }

    async startDownload() {
        if (!this.currentRepo || this.selectedPaths.size === 0) return;
        const chosenFiles = this.currentRepo.files
            .filter((f) => this.selectedPaths.has(f.path))
            .map((f) => ({ path: f.path, size: f.size }));
        if (chosenFiles.length === 0) return;

        this.btnDownload.disabled = true;
        try {
            const resp = await api.fetchApi("/jvx_hf_downloader/download", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    repo_id: this.currentRepo.repo_id,
                    repo_type: this.currentRepo.repo_type || "model",
                    revision: this.currentRepo.revision || "main",
                    category: this.selCategory.value,
                    base_path: this.selBasePath.value || "",
                    subdir: this.inpSubdir.value.trim(),
                    keep_subdir: this.chkKeepSub.checked,
                    token: this.inpToken.value.trim(),
                    files: chosenFiles,
                }),
            });
            const data = await resp.json();
            if (!resp.ok || !data?.ok) {
                this.showMsg(data?.error || `HTTP ${resp.status}`, "error");
            } else {
                this.showMsg(`Started ${chosenFiles.length} background download(s). You can switch workflows freely.`, "ok");
                this.renderJobs(data.all_jobs);
            }
        } catch (err) {
            this.showMsg(String(err?.message || err), "error");
        } finally {
            this.updateDownloadButton();
        }
    }
}

let _floatMgr = null;
function getFloatManager() {
    if (!_floatMgr) {
        _floatMgr = new HfDownloaderFloatManager();
    }
    return _floatMgr;
}

app.registerExtension({
    name: EXT_NAME,
    setup() {
        getFloatManager();
    },
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;

        const prevConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (data) {
            this.__jvxHfFromConfigure = true;
            return prevConfigure ? prevConfigure.apply(this, arguments) : undefined;
        };

        const prevAdded = nodeType.prototype.onAdded;
        nodeType.prototype.onAdded = function (graph) {
            const ret = prevAdded ? prevAdded.apply(this, arguments) : undefined;
            const targetGraph = graph || this.graph;
            const isActiveGraph = Boolean(
                targetGraph && (targetGraph === app.graph || targetGraph === app.canvas?.graph)
            );
            if (!isActiveGraph) return ret;

            setTimeout(() => {
                if (this.graph !== targetGraph) return;
                if (!Array.isArray(targetGraph._nodes) || !targetGraph._nodes.includes(this)) return;

                const fromCfg = Boolean(this.__jvxHfFromConfigure || app.configuringGraph);
                const mgr = getFloatManager();
                if (!fromCfg) {
                    mgr.open({ flash: true });
                }

                const hasLinks =
                    (Array.isArray(this.inputs) && this.inputs.some((s) => s && s.link != null)) ||
                    (Array.isArray(this.outputs) && this.outputs.some((s) => s && Array.isArray(s.links) && s.links.length > 0));
                if (!hasLinks) {
                    try {
                        const removedId = this.id;
                        app.canvas?.deselectNode?.(this);
                        targetGraph.remove(this);
                        mgr._resetCanvasDragState(removedId);
                        requestAnimationFrame(() => mgr._resetCanvasDragState(removedId));
                        app.graph?.setDirtyCanvas?.(true, true);
                    } catch {}
                }
            }, 60);
            return ret;
        };
    },
});
