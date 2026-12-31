# ComfyUI-jvXnodes

**Language:** **English** | [日本語 (Japanese)](README_JA.md)

> **Concept:** *A ComfyUI custom node pack that scratches every tiny, oddly specific UI/UX and workflow itch.*

`ComfyUI-jvXnodes` is a collection of practical custom nodes designed to smooth out everyday workflow friction in ComfyUI. It features full **Nodes 1.0 & Nodes 2.0 compatibility**, a **lazy-evaluated multi-switch** that skips unselected branches, intuitive media loaders, batch prompt list management with LLM result feedback, and resize/copy-safe custom UI panels.

---

## Common UI / UX Design

All interactive nodes in this pack are built on a shared frontend foundation (`web/core_ui.js`):

* **Nodes 1.0 & Nodes 2.0 Compatible:** Works reliably in both the classic Canvas renderer and the Vue Nodes 2.0 renderer.
* **Persistent Window Sizing (Including Shrinking):** Opens at a comfortable default size and preserves resized dimensions—even when shrunk below defaults—across reloads and copies.
* **Copy / Paste Safe (`Ctrl+C` / `Ctrl+V`):** Protects custom DOM panels and state from breaking or disappearing when nodes are duplicated.
* **Collapsible I/O Slots (`▾ I/O` / `▸ I/O`):** Collapse large slot lists with one click while showing live connection counts (`in→out`).
* **Horizontal Drag on Numeric Inputs:** Drag horizontally across compact numeric inputs to adjust values smoothly (hold `Shift` for 5× steps).

---

## Included Nodes (17 Nodes)

### Loaders (`jvX / Loaders`)

#### 1. `jvX-Multi Image Loader` (`jvX_MultiImageLoader`)
Load, reorder, bypass, and batch-resize up to **9 images** in a single node.
* **Drop Cards + External Inputs:** Drag and drop up to 9 images and reorder them by dragging cards. Works alongside external `image0`–`image8` inputs (drop cards take priority, and external inputs fill remaining slots automatically).
* **Per-Slot Bypass:** Temporarily skip images without removing them. Choose `None` (treated as unconnected) or a `1x1` dummy tensor for empty/bypassed slots via `bypass_mode`.
* **Flexible Resize Modes (`Mode`):**
  * `original` — Output at original resolution.
  * `manual` — Convert to specified `W × H` (`crop` / `pad` / `resize`).
  * `scale_shorter` / `scale_longer` — Dynamically switches `W` / `H` into a single **`Size`** field and scales each image's shorter or longer edge while preserving aspect ratio and snapping to `×Mult`.
  * `match_min_size` / `match_max_size` — Match the smallest or largest resolution among loaded images.

#### 2. `jvX-Video Loader` (`jvX_VideoLoader`)
A video loader with inline playback preview, visual crop box, trimming, and independent audio output mute.
* **Direct Preview Crop & Aspect Lock:** Drag the crop rectangle directly over the video preview, with `Free` / `1:1` / `16:9` / `9:16` / `4:3` / `3:4` aspect locks and `×Mult` snapping.
* **Model Frame-Grid Snap (`Snap`) & Range Slide:** Auto-snap trimmed frame counts (floor) to common video model grids (`MiniMax-H3 (17n+5)`, `Wan / Hunyuan (4n+1)`, `LTX (8n+1)`, `Mochi (6n+1)`) or custom `An+B` (`Step` / `+Off`) rules, and drag inside the trimmed timeline range to slide the window while preserving the snapped frame count.
* **Direct `Start` / `End` / `Duration` Inputs (`🎞 Frame` / `⏱ Time`):** Enter or step (`▲`/`▼` buttons, hold-to-repeat, `↑`/`↓` keys, horizontal drag; `Shift` for 5×) exact trim boundaries and duration in frames or time (`s` / `mm:ss`), with automatic floor-snapping when `Snap` is active and clear Total / FPS / Range / Length readouts synchronized to the selected unit.
* **Filmstrip Toggle (`🎞 ON` / `🎞 OFF`) & Playhead Guide Mark:** Toggle timeline thumbnails on/off (`🎞 OFF` skips background seek rendering and switches to a slim ruler bar), and drag the yellow triangle playhead guide mark (with live frame/time badge) to scrub playback position directly.
* **Real-Time Color Grading Side Panel (`🎨`):** Collapsible side panel beside the preview with 8 sRGB-matched parameters (**Exposure, Brightness, Contrast, Gamma, Saturation, Hue, Temperature, Tint**), live GPU SVG preview, one-click Before/After toggle (`Color: ON` / `OFF`), double-click per-item reset, and VRAM-safe GPU (CUDA/MPS) chunked backend acceleration.
* **Audio Output Mute (`Out: ON` / `Out: OFF`):** Independent from preview speaker mute (`🔊`/`🔇`). Setting `Out: OFF` skips audio decoding, outputs **`None`** on `audio`, and strips audio from `video`.
* **Chunked Upload Support:** Safely uploads large video files in chunks.
* **Outputs:** `images`, `audio`, `video`, `duration`, `frame_count`, `fps`.

#### 3. `jvX-Audio Loader` (`jvX_AudioLoader`)
An audio loader with waveform trimming, range sliding, and pre/post audio extension.
* **Waveform Trim & Range Slide:** Drag start/end handles or drag inside the selected range to slide the window while keeping duration fixed.
* **Pre / Post Extension (`extension_mode`):** Add silence or another audio clip before/after via `none` / `before` / `after` / `both`. Drop an audio file onto an extension zone to loop/trim and concatenate it to the specified length.
* **Fade In / Fade Out & Curve Control (`FadeIn` / `FadeOut` / `Curve`):** Apply `Smooth` (cosine S-curve), `Linear`, or `Exp` fade-in and fade-out envelopes to the final trimmed + extended output audio—adjustable via horizontal-drag numeric inputs or draggable violet top-edge handles directly on the waveform, with real-time curve preview and Web Audio auditioning.
* **Inline Merged Preview & Playhead Scrubbing:** Audition the final trimmed + extended audio right inside the node, and drag the yellow playhead guide mark (with live time tooltip) to scrub the playback position directly.
* **Outputs:** `audio`, `duration`.

#### 4. `jvX-LoRA Stack` (`jvX_LoraStack`)
A searchable LoRA stack node compatible with both **Nodes 1.0 and Nodes 2.0**.
* **`None` Slot Support:** Always includes `None` (skip) at the top of the dropdown alongside per-row `ON/OFF` toggles.
* **Per-Row Search Filter (`🔍`):** Filter large LoRA libraries quickly with space-separated keywords (`Esc` to clear).
* **`0.01`-Step `Str` & Handle-Only D&D Reorder (`⋮⋮`):** Defaults to `1.00` on new rows. Horizontal drag on `Str` adjusts in `0.01` increments (`Shift` for `0.05`), and drag-reordering is restricted to the left `⋮⋮` handle to avoid accidental drags.
* **Per-Row External Input Expansion (`🔌`):** Toggle `🔌` on any row to expose `lora{N}_on` (`BOOLEAN`), `lora{N}_name` (`*`: accepts `STRING` / `COMBO` / `easy loraNames`, etc.), and `lora{N}_str` (`FLOAT`). Connected inputs take priority and follow rows automatically when reordered.
* **I/O Collapse, Refresh & Cache:** Supports `▾ I/O` collapse, `↻` list refresh, and in-memory LoRA caching. Works with `model` alone or with `clip`.

#### 5. `jvX-HF Downloader` (`jvX_HFDownloader`)
A persistent, non-blocking Hugging Face model downloader that floats above the canvas or docks cleanly into ComfyUI's top Actionbar.
* **Single-Instance Floating Panel & Top-Bar Docking:** Drag the header onto the inline **`Dock left`** / **`Dock right`** drop zones in ComfyUI's top Actionbar (or click **`—`** / press **`Alt+Shift+H`**) to dock as a compact `🤗` status pill showing live download progress and speed. Drag the pill back out to float again.
* **Auto-Removing Trigger Node:** Adding `jvX-HF Downloader` from the node menu opens the floating panel and automatically removes the trigger node so nothing clutters the canvas or blocks ComfyUI's queue (also cleanly resets Frontend 1.61+ ghost-node auto-pan state).
* **Repository Browser & Smart Folder Auto-Detection:** Paste any Hugging Face URL (`owner/repo`, `blob`/`resolve`/`tree` links) to inspect metadata, gated/license badges, collapsible Model Card (`README.md`), and file sizes—with `Models Only` toggle, keyword filter, multi-file selection, and automatic ComfyUI model folder suggestions (`diffusion_models`, `checkpoints`, `loras`, `vae`, `text_encoders`, `controlnet`, etc., including `extra_model_paths` and optional subdirs).
* **Background Queue & 2 GiB+ Stall-Proof Multi-Engine Downloader:** Downloads run asynchronously in a background worker without blocking ComfyUI generation or breaking when switching workflows. Automatically uses **`hf` CLI / `huggingface-cli`** with `HF_HUB_DISABLE_XET=1` by default (preventing Windows `hf_xet` 2 GiB hangs; opt-in via `HF_HUB_DISABLE_XET=0`), backed by a 45s stall watchdog and automatic fallback to 64 MiB segmented Range-resumable HTTP streaming with cross-origin redirect auth stripping, per-job process-tree cancel/resume, saved HF Token support (`🔑`) for gated/private repos, one-click `📁 Folder` reveal, and automatic ComfyUI model list refresh (`🔄 Models`) on completion.

---

### Logic & Routing (`jvX / Logic`)

#### 6. `jvX-Multi Switch` (`jvX_MultiSwitch`)
A **lazy-evaluated** multi-channel switch that toggles up to **32 pairs** of arbitrary inputs from a single `BOOLEAN`.
* **Lazy Evaluation:** Evaluates only `*_a` when `select_b = False` and only `*_b` when `select_b = True`, completely skipping upstream execution on the unselected branch.
* **Inline Toggle + External `BOOLEAN`:** Supports both clicking the switch on the node and wiring an external `BOOLEAN` input.
* **Auto Slot Expansion & Color Coding:** Automatically renames connected pairs by type (`image`, `latent`, `conditioning`, etc.) and appends the next free pair (Side A: blue, Side B: amber).

#### 7. `jvX-Group Controller` (`jvX_GroupController`)
A `BOOLEAN`-driven canvas group Bypass / Mute controller.
* **BOOLEAN-Driven Bypass / Mute:** Automatically creates a `BOOLEAN` input per registered group (`True` = Active, `False` = Bypass or Mute). Unconnected rows can also be toggled manually.
* **Relay Switch (`INV` Invert):** Wire the same `BOOLEAN` to two groups and enable `INV` on one to build an instant A/B relay switch.
* **Automatic Group Rename Tracking:** Tracks groups by object reference and ID so renaming a canvas group automatically updates the row label and input slot name.
* **Pre-Queue Sync:** Synchronizes group states not only on UI clicks but also right before Queue Prompt executes.

#### 8. `jvX-Boolean Gate` (`jvX_BooleanGate`)
An execution gate built on `ExecutionBlocker`.
* Passes `input` through when `boolean = True`.
* Returns `ExecutionBlocker(None)` when `boolean = False`, completely blocking downstream execution.

---

### Preview (`jvX / Preview`)

#### 9. `jvX-Preview Video` (`jvX_PreviewVideo`)
A lightweight inline video + audio preview player with on-demand MP4 download.
* Streams JPEG frames and WAV audio from an in-memory cache with parallel prefetching for smooth playback and seeking, with a one-click reload button (`↻`) to force-refresh frames & audio.
* **On-Demand Full-Resolution MP4 Download (`⬇`) & Low-RAM Stability:** Uses chunked in-place `float32 → uint8` conversion with automatic cache GC to prevent RAM spikes on long videos, and encodes full-resolution H.264 + AAC MP4 with capped CPU threads (`-threads 4`) only when clicked.


#### 10. `jvX-Audio Player` (`jvX_AudioPlayer`)
An inline audio waveform player and multi-format exporter directly inside a ComfyUI node.
* **Interactive Waveform & Inline Playback:** Displays sample rate, channel count, duration, and a high-DPI interactive waveform as soon as `AUDIO` is received. Supports click/drag scrubbing (zoom-compensated), hover time tooltip, `Space` play/pause, restart (`⏮`), loop (`🔁`), mute/volume slider, and automatic server-cache restore across browser reloads (`↻`).
* **Multi-Format Export (WAV / FLAC / MP3) with Bitrate & Compression Control:** Switch formats and encoding options without re-running the workflow:
  * **WAV:** `PCM 16-bit`, `PCM 24-bit`, or `IEEE Float 32-bit`.
  * **FLAC:** `16-bit` / `24-bit` depth with lossless compression level (`Lv 0`–`Lv 8`).
  * **MP3:** `CBR` (`128`–`320 kbps`) or `VBR` (`V0` / `V2` / `V4` / `V6`).
* **Save to Output or Browser Download:** Save directly under `ComfyUI/output/` (`💾 Save`) with post-save `▶ Open` (OS default player) and `📁 Folder` buttons, or download immediately via browser (`⬇`).
* **Workflow & Prompt Metadata Embedding:** Embeds `workflow` and `prompt` metadata into saved and downloaded **FLAC** (Vorbis Comment), **MP3** (native ID3v2.4 UTF-8 `TXXX` with binary fallback), and **WAV** (`LIST/INFO/ICMT` + `id3 ` `TXXX`) files (supports large 100KB+ workflows; respects `--disable-metadata`). Saved **FLAC / MP3** files show `• wf` in the status bar and can be dragged & dropped back into ComfyUI to restore the workflow *(WAV is not supported by ComfyUI's drag-and-drop loader, so `• wf` is omitted for WAV)*.

---

### Pipe (`jvX / Pipe`)

#### 11. `jvX-Pipe In` (`jvX_PipeIn`) / 12. `jvX-Pipe Out` (`jvX_PipeOut`)
A dynamic universal pipe that bundles arbitrary types into a single wire.
* Automatically infers slot names and types wired into `jvX-Pipe In` and recreates matching output slots on `jvX-Pipe Out`.

---

### Prompt (`jvX / Prompt`)

#### 13. `jvX-Prompt List Hub` (`jvX_PromptListHub`)
A batch prompt manager that combines multiple prompt input boxes and editable LLM result boxes in one node, outputting `prompts` (list), `results` (list, falling back to `prompt` when empty), and `use_llm` (`BOOLEAN`).
* **Dynamic Slot Count & Editable Labels:** Adjust `Count` (`1–32`) to add/remove `Prompt #0`, `Prompt #1`, ... slots (text is preserved internally even if count is reduced). Click any slot header to rename it.
* **`⇅ Stack` / `⇆ Side` Layout & Result Toggle:** Switch between stacked (result below prompt) and side-by-side (result on the right) layouts with one click, and collapse/expand all result boxes via `▾ LLM Results: ON / OFF`.
* **Vertical Resize Handles & Window Fit (`⤢ Fit: ON / OFF`):** Resize prompt and result boxes independently in `Stack` mode, or resize both sides together at equal height via a single shared handle in `Side` mode (hold `Shift` to resize all slots at once). Toggle `⤢ Fit: ON` to auto-fit all boxes evenly to the node window height.
* **LLM Bypass Toggle (`⚡ LLM: ON / OFF`) & Editable Results:** Toggle `use_llm` directly on the node to skip re-running LLMs via a Switch (or `jvX-Boolean Gate`) and reuse saved `results`—and edit any `LLM Result` box inline. When `▸ LLM Results: OFF` (hidden) or empty, `results` falls back to `prompts` and file saving writes prompts only, while `LLM: OFF` prevents `Receiver` from overwriting `LLM Result` boxes so the node can be used cleanly as a pure prompt list.
* **Tab-Separated File I/O (`▸ File` / `▾ File`):** Collapsible `.txt` / `.tsv` file bar (`Title [TAB] Prompt #0 ... [TAB] __RESULTS__ [TAB] Result #0 ...`, stored in `ComfyUI/user/default/jvx_prompt_lists/`) that saves and restores both prompts and LLM results (omitting `__RESULTS__` when all results are empty; fully backward-compatible with prompt-only files). Supports row loading with `+R` badges (auto-adjusting `Count`), single-row deletion (`🗑 Del` on `Row`), appending (`+ Append`), overwriting the selected row (`Rewrite` with confirmation), saving new files (`Save New`), and confirmed file deletion (`🗑 Del` on `File`).
* **I/O Collapse, Copy Prev & Channel Sync:** Collapse/expand output slots via the top-left `I/O` button, set a channel name (`Ch`), copy the previous slot's prompt with one click via **`Copy Prev`** (`Shift + Click` to append, aligned above each `Prompt` box in `Side` mode alongside character count), and use `Copy Result` / `Clear All` (with confirmation, preserving slot labels) actions.

#### 14. `jvX-Prompt List Receiver` (`jvX_PromptListReceiver`)
Receives `result_prompts` (list) from an LLM or downstream processor, pushes the results back to the matching `jvX-Prompt List Hub`, and unpacks each item to individual string outputs.
* **Auto-Populated Channel Dropdown:** Automatically scans active `jvX-Prompt List Hub` nodes across the workflow (including subgraphs) to populate the `channel` selector.
* **Auto-Synced Output Slots:** Dynamically updates `prompt_0`–`prompt_{N-1}` output slots and labels to match the selected Hub's `Count` and custom slot names, feeding results back into the Hub's `LLM Result` boxes without triggering DAG cycle errors.

---

### Output (`jvX / Output`)

#### 15. `jvX-Video Saver` (`jvX_VideoSaver`)
Combines ComfyUI's native `Create Video` and `Save Video` into a single node with GPU-accelerated encoding.
* **Direct `IMAGE` + `AUDIO` Input:** Accepts `images`, optional `audio`, `fps`, and `filename_prefix` directly—no intermediate `Create Video` node required.
* **GPU Hardware-Accelerated Fast Path & Low-RAM Streaming:** Automatically detects and prioritizes GPU hardware encoders (**NVENC / AMF / QSV / VideoToolbox / Media Foundation**) with memory-bounded chunked in-place `float32 → uint8` streaming, capped CPU threads (`-threads 4`), and periodic GC across both GPU and CPU fallback paths (PyAV / ffmpeg / OpenCV) for stable, low-RAM exports on long videos while preserving workflow metadata and AAC audio.
* **Full Native Encoding Options & Fallback:** Dynamically exposes ComfyUI's native `format` (container) and `codec` options alongside `bit_depth` (`auto` / `8` / `10`), `color_space` (`sRGB` / `HDR` / `HDR PQ`), and `chroma_subsampling` (`auto` / `444` / `422` / `420`), automatically falling back to native `save_to` (for HDR / 10-bit / 4:4:4 / ProRes / VP9 / WebM / CPU) and PyAV / ffmpeg / OpenCV.
* **Inline Preview, Collapsible I/O (`▾ I/O` / `▸ I/O`) & Quick Open:** Plays saved videos directly inside the node with a collapsible I/O slot toggle (Nodes 1.0 & Nodes 2.0 compatible) and one-click buttons to open in the OS external player or reveal the file in its folder.


#### 16. `jvX-Image Saver` (`jvX_ImageSaver`)
A preview-first image and vector viewer & multi-format exporter built on ComfyUI's native `Save Image (Advanced)`—inspect results without auto-saving, then save on demand.
* **Preview First (No Auto-Save) & Passthrough:** Displays incoming `IMAGE` or `SVG` inputs inside the node from an in-memory `float32` CPU buffer without writing to `ComfyUI/output/` until you click **Save**, while passing `images` and `svg` through downstream.
* **Multi-Format Export (8 Formats):** Supports **PNG** (`8-bit` / `16-bit`, `auto`/`RGB`/`RGBA`/`grayscale`), **JPG** (`Q 1–100`), **WebP** (`Lossless` / `Q 1–100`), **AVIF** (`Bit`, `CS`, `CRF`, `still images`/`animated` with `FPS`/`Loop`), **EXR** (`16-bit`/`32-bit float`, `sRGB`/`HDR`/`HDR PQ`/`linear sRGB`/`linear ACEScg`), **ICO** (`Multi 16–256` or single square sizes with transparent padding), **GIF** (animated batch export with `FPS`/`Loop` when 2+ frames are connected), and **SVG** (vector passthrough when `svg` is connected), delegating `PNG`/`EXR`/`AVIF` to ComfyUI's native `SaveImageAdvanced` when available.
* **Workflow Metadata Embedding (`WF: ON / OFF`):** Embeds ComfyUI `workflow` and `prompt` metadata by default into PNG (`tEXt` chunks for both 8-bit & 16-bit), WebP/JPG (ComfyUI-compatible EXIF), AVIF, and SVG (`<metadata>`), respecting `--disable-metadata`.
* **Batch Selector, Stepped Wheel Zoom & Pan:** Auto-shows a batch thumbnail strip with per-image checkboxes (`All`/`None`), `💾 #N` single save, `💾 Save All / Save Sel`, browser download (`⬇`), checkerboard background (`▦`), stepped mouse-wheel zoom (`Fit`–`1600%`, capture-phase safe in both Nodes 1.0 & Nodes 2.0), drag-to-pan, double-click `Fit ⇔ 1:1`, and post-save `▶ Open` / `📁 Folder` buttons.
* **Outputs:** `images`, `svg`.

---

### Video (`jvX / Video`)

#### 17. `jvX-Video Studio` (`jvX_VideoStudio`)
An interactive multi-layer non-linear video, image, text, and audio timeline editor directly inside a ComfyUI node.
* **Multi-Track Video/Image/Text & Audio Timeline:** Freely arrange video, image, and text clips across `V1` (Base) and dynamic `V2 / V3...` overlay tracks (`+ V-Layer`), drag the `⋮⋮` track handle to reorder layer stacking (top = background, bottom = foreground), and mix original video audio (`A0 Orig`) with custom BGM / SFX / voiceover layers (`A1 / A2...`, `+ Audio`) with real-time waveform rendering.
* **Live Multi-Layer Canvas Compositor & Direct Manipulation:** Real-time preview monitor supporting **14 blend modes** (`Normal`, `Multiply`, `Screen`, `Add`, `Overlay`, `Soft Light`, `Hard Light`, `Darken`, `Lighten`, `Color Dodge`, `Color Burn`, `Difference`, `Exclusion`, `Subtract`), per-clip opacity, scale, and X/Y positioning—click clips directly on the preview canvas to select, drag to move, and drag the 4 corner handles to resize.
* **Per-Clip Real-Time Color Grading (`🎨 Color`):** Adjust Exposure, Brightness, Contrast, Gamma, Saturation, Hue, Temperature, and Tint independently per video/image clip in the inspector with live multi-layer canvas preview, Before/After toggle, `🎨` timeline badge, RGBA alpha preservation, Undo/Redo & project persistence, and GPU-accelerated backend rendering.
* **Text Clips with OS Installed Fonts (`+ Text`):** Add multi-line text overlays with searchable OS installed fonts, font size, alignment (`left` / `center` / `right`), text color, outline stroke color/width, and background box color/opacity—previewed live via Web FontFace and rendered identically on the backend.
* **Project Management & Undo/Redo:** Save and load lightweight `.jvxstudio.json` project files via `💾 Save` / `📂 Load` (or drag & drop directly onto the node), clear & reset via `📄 New` with an in-app ComfyUI confirmation dialog, and step through up to 50 history states with `↶` / `↷` buttons or `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`.
* **Precision Editing, Performance & Shortcuts:** Magnetic edge snapping with hard non-overlapping collision, intentional gap support (rendered as black frames), per-video-clip filmstrip toggle (`🎞`), gray-out trim handles, `[In` / `Out]` / `↺Trim` buttons, `Dur` Out-point trimming, wide-range top-right zoom bar (`−` / `Fit` / `+`, down to `0.25 px/s` with virtualized multi-scale `s`/`m:ss`/`h:mm:ss` ruler & high-zoom canvas protection), `Ctrl + Wheel` zoom, `Shift + Wheel` horizontal scroll, `Space` play/pause, `←` / `→` frame stepping (`Shift` for ±5 frames), and optimized backend frame decoding & compositing.
* **Direct Low-RAM MP4 Streaming Export (`🎬 Export MP4 (Stream)`):** Export long timelines (e.g., 720p/1080p 10+ min) directly to MP4 (`H.264` / `HEVC`, saved under `ComfyUI/output/`) in constant low RAM without expanding all frames into an `IMAGE` tensor. Uses pre-allocated frame decoding, in-place chunked `uint8` conversion, capped CPU threads (`-threads 4`), and periodic GC, streaming through GPU hardware encoders (**NVENC / AMF / QSV / VideoToolbox / Media Foundation**, with automatic CPU `libx264`/`libx265` & PyAV fallback), with live progress bar, `✕ Cancel`, and post-export `▶ Open` / `📁 Folder` buttons.
* **Outputs:** `images`, `audio`, `fps`.

---

## Installation

### Option 1: Comfy CLI / Comfy Registry
```bash
comfy node registry-install comfyui-jvxnodes
```

### Option 2: Git Clone (Manual)
```bash
cd ComfyUI/custom_nodes
git clone https://github.com/javawock7618/ComfyUI-jvXnodes.git
cd ComfyUI-jvXnodes
pip install -r requirements.txt
```

Restart ComfyUI and perform a hard refresh (`Ctrl + F5`) in your browser.

---

## Requirements

* ComfyUI (Nodes 1.0 or Nodes 2.0)
* Python packages: `numpy`, `Pillow`, `opencv-python`, `av` (PyAV)

## Note

This custom node pack was created with **Gemini**.

## License

MIT License — see [LICENSE](LICENSE).
