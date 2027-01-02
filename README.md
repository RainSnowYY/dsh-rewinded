# dsh-rewinded

English | [简体中文](README.zh-CN.md)

A DeepSeek Harness (DSH) plugin that lets a vision-capable model inspect a local video by jumping to any second and cropping any region, instead of receiving a pile of unrelated screenshots. It is for DSH users who need an agent to review screen recordings, demos, or other local video files.

The npm package name is `dsh-rewinded`. Packages named `dsh-rewind` or `dsh-rewind-plugin` are unrelated conversation-rewind tools.

<!-- screenshot: rewind_watch storyboard contact sheet, or a crop of a UI region the model just read -->

## Features

- **Storyboard first look** (`rewind_watch`): one contact sheet of shots and sudden changes, then zoom a time window or a region. Needs ffmpeg only; no prior `rewind_open`.
- **Index a video** (`rewind_open`): 1 fps scan, change candidates with crop-ready regions, a content-type label, and a digest mosaic. `quick: true` skips typing and fine scan.
- **Inspect frames** (`rewind_probe`): `frame`, `crop`, `mosaic`, `diff`, `scan`, `subtitle`, `text`, optional `ocr`, and `index` JSON export.
- **Shot list** (`rewind_chapters`): hard-cut boundaries from a 10 fps pass, with a contact sheet. Runs only when called.
- **Speech** (`rewind_listen`): timestamped transcription of a clip (up to 120 s) or the whole file, plus keyword search. Needs ffmpeg and faster-whisper.
- **Notes and cleanup** (`rewind_note`, `rewind_forget`): timestamped observations that survive restarts; forget deletes this video’s caches and notes, not the source file.

This is discrete sampling, not continuous playback. Moments that were not sampled are invisible to the model. Mosaic tiles are for locating a region; reading on-screen text requires `crop` (or optional OCR).

## Requirements

- DeepSeek Harness with a model that can read images (`read_image`).
- For the default decoder: Playwright plus Microsoft Edge or Chromium. Indexing, mosaics, and chapters use a hidden local browser page unless `REWIND_DECODER=ffmpeg` and both ffmpeg and ffprobe are present.
- **ffmpeg** (and **ffprobe**) on `PATH`, via `REWIND_FFMPEG`, or in `~/ffmpeg/bin` on Windows. Required for `rewind_watch`, speech, embedded subtitles, and frame-accurate `frame`/`crop` when ffmpeg is available.
- Optional: Python with `faster-whisper` (`pip install faster-whisper`, or `REWIND_PYTHON`) for transcription.
- Optional: [Tesseract](https://github.com/tesseract-ocr/tesseract) (or `REWIND_TESSERACT`) for `ocr`.

`rewind_open` accepts `.mp4`, `.m4v`, `.webm`, `.mov`, and `.ogv`, and rejects `.mkv`, `.avi`, `.wmv`, `.flv`, and `.ts`. Files with rotation metadata are rejected by `rewind_open` because crop coordinates would not match the displayed frame. `rewind_watch` can open more containers through ffmpeg; zoom still refuses rotated files.

## Install

Restart DSH after installing or upgrading.

### npm (recommended)

```bash
dsh plugin --profile web add dsh-rewinded
```

In the DSH UI you can also open **Plugins → Add plugin**, enter `dsh-rewinded`, install, and enable it.

### Local checkout

```bash
git clone https://github.com/RainSnowYY/dsh-rewinded.git
dsh plugin --profile web add /absolute/path/to/dsh-rewinded
```

The path must be absolute and point at the directory that contains `package.json`.

### Tarball

```bash
npm pack
dsh plugin --profile web add ./dsh-rewinded-0.8.0.tgz
```

Replace `web` with your profile name if it differs. Compatibility declared in this package: DSH `0.2.2-rc.1`.

## Usage

The plugin adds tools only; it does not add a DSH tab. Ask the model to inspect a file, or call the tools directly.

Typical flow:

1. First look: `rewind_watch({ source: "/absolute/path/to/video.mp4" })`, then `read_image` on the returned sheet.
2. Or index: `rewind_open({ source: "/absolute/path/to/video.mp4" })` and poll `rewind_open({ handle })` until `state` is `ready`.
3. Read text: `rewind_probe({ handle, mode: "crop", at: 5, region: { x: 0.58, y: 0.12, w: 0.34, h: 0.5 } })`. Regions are fractions of the frame (0–1), not pixels.
4. Find a line: `rewind_probe({ handle, mode: "subtitle", q: "E-4031" })` if a sidecar `.srt` / `.vtt` / `.ass` / `.ssa` or an embedded text track exists. Burned-in captions are not subtitle tracks; use `scan` then `crop`, or `ocr` if Tesseract is installed.
5. Hear a span: `rewind_listen({ handle, from: 38, to: 52 })`, or `rewind_listen({ handle })` to transcribe the whole file in the background.

Other useful calls:

```text
rewind_watch({ source, from, to, budget })
rewind_watch({ source, at, region: { x, y, w, h }, ocr: true })
rewind_open({ source, quick: true })
rewind_probe({ handle, mode: "scan", from: 0, to: 10 })
rewind_probe({ handle, mode: "text", q: "export failed" })
rewind_chapters({ handle })
rewind_listen({ handle, action: "find", q: "start|begin" })
rewind_note({ handle, at: 5, obs: "toast: export failed E-4031", conf: 0.8 })
rewind_forget({ handle, confirm: true })
```

Search uses literal, case-insensitive matching. Spaces mean every term must appear in the same cue; `|` means any alternative.

### Data and privacy

Indexes, caches, notes, and transcripts live under `~/.dsh/dsh-rewind/` (override with `REWIND_HOME`). Screenshot caches expire after 7 days; notes stay until `rewind_forget`.

The first real transcription downloads a Whisper model (default `base`, about 74 MB) from `https://huggingface.co` into the local Hugging Face cache. Later runs use that cache. Set `HF_ENDPOINT` to use another host; third-party mirrors are not integrity-checked by this plugin. Aside from that download, the plugin does not use the network. The local Range server that feeds the hidden browser binds to `127.0.0.1` and requires a one-time token.

### Limits

- `rewind_open`: 30 minutes, 1800 scan frames, one index job at a time. Probe windows are at most 120 seconds.
- `rewind_chapters`: 9000 frames (15 minutes at 10 fps). Hard cuts only; fades and dissolves are not detected.
- `rewind_watch`: up to 3 hours; longer files need `from`/`to`. Default budget is 12 cells (4–24).
- Images over 1.5 MB are scaled down when possible.
- Full-frame 1 fps scanning misses small text changes (around 14 px). Use `scan` on a short window, then `crop`.
- Transcription is local Whisper, not caption-grade. Homophones, music, and overlapping speech reduce accuracy.

Errors return a stable code such as `FFMPEG_MISSING`, `WHISPER_MISSING`, `OCR_MISSING`, `NO_SUBTITLE`, or `DURATION_TOO_LONG`. Missing optional tools are reported; they are not installed automatically.

## Development

```bash
npm test
```

Some scripts need a video path or optional backends and skip or exit when those are missing. See `package.json` for the default test list.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
