# Changelog

All notable changes to dsh-rewinded are recorded here.

## 0.8.0 — 2026-11-19

Changes since 0.7.0: security hardening and subtitle-search follow-up.

### Security

- **Local Range server requires a one-time token.** Video bytes are served only under `/<token>` (24 random bytes from `crypto`, created on open and discarded on close). Missing or wrong tokens return 403. CORS headers stay enabled because the canvas path needs them; the gate is the token. Covered by tests for missing token, wrong token, GET/HEAD, Range 206, POST 405, and distinct tokens across server starts.
- **Whisper downloads default to the official Hugging Face endpoint** (`https://huggingface.co`). A mirror is used only when `HF_ENDPOINT` is set.
- **`rewind_forget` also deletes storyboard artifacts** under the watch directory whose names start with the handle prefix. Other videos’ files are left alone.

### Search

- Subtitle hits include a short cue window (one line before and after). When a file has no subtitles, the tool says transcription is available and reuses the existing ASR path.

### Tests

- Full suite: `node --test test/`. `test/ffmpeg-probe.mjs` is a standalone probe that requires a video path; it was renamed from `ffmpeg.test.mjs` on 2026-11-20 so `node --test` does not treat it as a unit test.

## 0.7.0 — 2026-11-17

- Added the seventh tool, **`rewind_watch`** (storyboard). First look at a video returns a contact sheet chosen from shot changes and local motion, then the model can zoom a window or a region. Uses ffmpeg only; no browser and no prior `rewind_open`. The previous six tools were unchanged.
- On Windows / Node 24 / ffmpeg 6.0, 19/19 storyboard tests passed. A 69-second screen recording (2432×1384 / 240 fps) produced 7 shots and 12 cells; labels and timestamps rendered; Edge was not launched. Missing Tesseract reports `OCR_MISSING`.

## 0.6.1 — 2026-11-16

- **`rewind_forget` path traversal fix.** Handles must be a 6–64 character hex fingerprint prefix. `handleDir()` checks again that the resolved directory stays inside the plugin data directory. Older builds could delete outside that directory when given `handle: "../../victim"`.
- **Moved source files no longer crash the Range server.** `serveVideo()` waits until the file stream opens before sending 206; a missing file returns 404; mid-stream errors destroy the response. When the source path changes, the decoder drops the old page and Range server and reloads on the next probe.
- Added regression tests `forget-path.test.mjs` and `http-moved-source.test.mjs`. Behavior otherwise matches 0.6.0.

## 0.6.0 — 2026-11-15

`rewind_probe` grew from 6 modes to 9:

- **Multiple subtitle tracks.** Results say which text track was read (`N` of `M`). Pass `track` to switch. Out-of-range tracks return `BAD_TRACK`. Bitmap tracks are reported as non-text.
- **`mode: "text"`.** The same `q` searches subtitle cues and the Whisper transcript. Hits are tagged `[字幕]` / `[转写]`. If transcription has not run, the tool says speech is not searchable yet.
- **`mode: "ocr"`.** Optional Tesseract backend for burned-in text and UI. Missing Tesseract returns `OCR_MISSING`; there is no silent fallback.
- **`mode: "index"`.** Writes `index.json` (`dsh-rewind.index` v1) as a snapshot for other tools.

Subtitle search from 0.5.0, scan from 0.4.0, and candidate/transcript behavior from 0.3.x remain.

## 0.5.0 — 2026-11-15

- **`rewind_probe` `mode: "subtitle"`** finds timestamps from dialogue with no model and no OCR. Embedded text tracks, or a sidecar `.srt` / `.vtt` / `.ass` / `.ssa` next to the video, become timestamped cues. `q` returns when a line was spoken; omitting `q` lists subtitle status. Spaces require every term in the same cue; `|` means any alternative (same as `listen find`).
- Sidecar files and embedded `mov_text` tracks were checked against sample cues. Replacing the subtitle file refreshes the cache. Common Chinese SRT encodings (GBK / UTF-16) are decoded.
- Subtitles are a separate track, not pixels on the frame. Burned-in captions still need `scan` then `crop`.

## 0.4.0 — 2026-11-15

- **`rewind_probe` `mode: "scan"`** inspects a short window instead of the whole file at 1 fps. Defaults: **3 fps / 640×360 / 16×12 cells**. It reports which region changed, with a timestamp and `region`; reading text still uses `crop`. Shot changes are marked `scene` and carry no region. If window × fps exceeds 480 frames, the call errors instead of silently downsampling.
- Checks included a 22 px text change at 5 s in 1080p (reported at 5.3 s, lower-right `{x:0.844, y:0.792, w:0.125, h:0.167}`) and an 8 s toast (found in the 7–9 s window). Empty windows are not padded with fake hits.

## 0.3.1 — 2026-11-15

- **Stale caches no longer masquerade as new results.** `meta.json` records `version`. Opening an older index rescans with the current version and says so.
- **Region anchors.** Local-change events now box the cell the event actually reported, not a different peak cell.
- Shot changes no longer attach a region.
- Sparse-event videos are no longer labeled as “almost no change.”
- `ffmpeg-probe` (then `ffmpeg.test.mjs`) exits with an error when no video path is given, instead of skipping silently.

## 0.3.0 — 2026-11-15

- Videos where the whole frame is always moving can still produce candidates. In addition to full-frame change, two cell-level signals were added: **local change** (a cell jumps more than its own baseline) and **standout** (a cell stands out from the others at the same moment). Each candidate includes a `region` (`x/y/w/h` in 0–1) that can be passed to `crop`.
- Transcript search: `rewind_listen({ action: "find", q: "开始|开局" })`. Spaces require every term in the same sentence; `|` means any alternative. Returns matching lines, timestamps, and hit count.
- `open` labels candidates as local / standout / full-frame, and says when a region covers most of the frame.

## 0.2.2 — 2026-11-14

- **Moved files.** After a video is relocated, `rewind_open` that reattaches the old handle by content fingerprint updates `meta.source` when the new path exists and the fingerprint matches, so `rewind_listen` no longer reports a missing source.
- Limit text follows the selected Whisper model instead of always saying `base`.
- Added `test/moved-file.test.mjs`.

## 0.2.1 — 2026-11-14

- **Garbled Chinese transcripts on Windows.** Python now writes UTF-8 (`PYTHONIOENCODING=utf-8`, `PYTHONUTF8=1`, plus `reconfigure` in the script).
- **Silent or non-speech audio.** A finished transcript with 0 sentences now counts as complete, so later calls do not re-run ASR.
- `listen-full` tests match only transcript text, not the header.

## 0.2.0 — 2026-11-14

- `rewind_listen` can transcribe a whole file when `from`/`to` are omitted. Work runs in the background, resumes after cancel or restart, writes results to disk, and can align sentences with the chapter list. Clip transcription still works and reads the cache first.

## 0.1.10 — 2026-11-14

- Added **`rewind_listen`**: timestamped speech-to-text for a span (`[{t, text}]`). ffmpeg extracts 16 kHz mono WAV; a Python helper runs faster-whisper (local `base` model). Missing backends return `WHISPER_MISSING`. Files without audio return `NO_AUDIO`. Picture tools are unaffected.

## 0.1.9 — 2026-11-14

- Frame extraction uses async child processes instead of `spawnSync`, so `frame`/`crop` no longer block the DSH event loop for up to 60 seconds.
- ffprobe is probed separately. Machines with ffmpeg but no ffprobe no longer assume frame extraction will work; missing size and missing ffprobe fall back to the browser.
- ffmpeg failure (decode error, timeout, or missing ffprobe) falls back to the browser and says so, instead of failing the whole tool call.

## 0.1.8 — 2026-11-14

- `probe` `frame`/`crop` prefer ffmpeg (frame-accurate, no browser). Without ffmpeg they fall back to the browser. Lookup order: `REWIND_FFMPEG` → `ffmpeg` on `PATH` → `~/ffmpeg/bin`. Indexing, mosaics, and chapters still used the browser.

## 0.1.7 — 2026-11-14

- `mergeClose` may only extend an event’s `to`, never shrink it.
- `VERSION` matches `package.json`.
- Short handles accept any 6–63 character prefix.

## 0.1.6

- **Quick look:** `rewind_open({ source, quick: true })` runs the 1 fps scan and digest mosaic only, skipping content typing and fine scan. A 60-second clip was ready in 3.0 s (7.1 s for the full path); a 10-minute file dropped from about 20 s to 8–10 s. Opening again without `quick` rescans.
