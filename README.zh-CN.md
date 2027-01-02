# dsh-rewinded

[English](README.md) | 简体中文

这是一个 DeepSeek Harness（DSH）插件：让能看图的模型按任意一秒、任意一块去看本地视频，而不是只拿到一堆互不相干的截图。适合需要让智能体回看录屏、演示或其他本地视频的 DSH 用户。

npm 包名是 `dsh-rewinded`。名为 `dsh-rewind` 或 `dsh-rewind-plugin` 的包是别人做的对话回退工具，和本插件不是同一个东西。

<!-- screenshot: rewind_watch 分镜图，或模型刚读过的一块 crop -->

## 功能

- **先看分镜**（`rewind_watch`）：一张按镜头和突发变化挑出来的对照图，再细看某一段或某一块。只需要 ffmpeg，不必先 `rewind_open`。
- **铺开视频**（`rewind_open`）：全片 1 fps 扫描，给出带可裁剪区域的变化候选、内容分型，以及一张摘要拼图。`quick: true` 跳过分型和精扫。
- **取画面**（`rewind_probe`）：`frame`、`crop`、`mosaic`、`diff`、`scan`、`subtitle`、`text`、可选 `ocr`，以及 `index` JSON 导出。
- **镜头表**（`rewind_chapters`）：10 fps 扫全片，列出硬切边界并生成总览图。只有显式调用才跑。
- **听**（`rewind_listen`）：一段（最长 120 秒）或全片的带时间戳转写，以及按词查找。需要 ffmpeg 和 faster-whisper。
- **记录与清理**（`rewind_note`、`rewind_forget`）：带时间点的观察记录可跨重启保留；forget 删除该视频的缓存和记录，不改源文件。

这是离散抽样，不是连续播放。没抽到的时刻，模型看不到。拼图只用来定位区域；读画面上的字必须 `crop`（或可选 OCR）。

## 环境要求

- DeepSeek Harness，以及能读图的模型（`read_image`）。
- 默认解码路径需要 Playwright，以及 Microsoft Edge 或 Chromium。索引、拼图和章节表走本机隐藏浏览器页面；只有设置 `REWIND_DECODER=ffmpeg` 且 ffmpeg、ffprobe 都在时才改走 ffmpeg。
- **ffmpeg**（以及 **ffprobe**）：`PATH`、`REWIND_FFMPEG`，或 Windows 上的 `~/ffmpeg/bin`。`rewind_watch`、转写、内嵌字幕需要它；有 ffmpeg 时 `frame`/`crop` 也可按帧抽取。
- 可选：带 `faster-whisper` 的 Python（`pip install faster-whisper`，或 `REWIND_PYTHON`），用于转写。
- 可选：[Tesseract](https://github.com/tesseract-ocr/tesseract)（或 `REWIND_TESSERACT`），用于 `ocr`。

`rewind_open` 接受 `.mp4`、`.m4v`、`.webm`、`.mov`、`.ogv`，拒绝 `.mkv`、`.avi`、`.wmv`、`.flv`、`.ts`。带旋转元数据的文件会被 `rewind_open` 拒绝，因为 crop 坐标会和画面显示位置对不上。`rewind_watch` 可通过 ffmpeg 打开更多容器；放大仍拒绝旋转片。

## 安装

安装或升级后请重启 DSH。

### npm（推荐）

```bash
dsh plugin --profile web add dsh-rewinded
```

也可以在 DSH 界面打开 **插件 → 添加插件**，填入 `dsh-rewinded`，安装并启用。

### 本地源码

```bash
git clone https://github.com/RainSnowYY/dsh-rewinded.git
dsh plugin --profile web add /absolute/path/to/dsh-rewinded
```

路径必须是绝对路径，并指向含有 `package.json` 的目录。

### tgz 包

```bash
npm pack
dsh plugin --profile web add ./dsh-rewinded-0.8.0.tgz
```

若 profile 名不是 `web`，换成你的名称。本包声明兼容 DSH `0.2.2-rc.1`。

## 用法

插件只注册工具，不加 DSH 标签页。可以让模型去看某个文件，也可以直接调工具。

常见流程：

1. 先看整体：`rewind_watch({ source: "/absolute/path/to/video.mp4" })`，再用 `read_image` 读返回的分镜图。
2. 或先索引：`rewind_open({ source: "/absolute/path/to/video.mp4" })`，然后轮询 `rewind_open({ handle })`，直到 `state` 为 `ready`。
3. 读字：`rewind_probe({ handle, mode: "crop", at: 5, region: { x: 0.58, y: 0.12, w: 0.34, h: 0.5 } })`。区域是画面比例 0–1，不是像素。
4. 按台词找秒：若有同名 `.srt` / `.vtt` / `.ass` / `.ssa` 或内嵌文本字幕轨，用 `rewind_probe({ handle, mode: "subtitle", q: "E-4031" })`。硬字幕不是字幕轨；用 `scan` 再 `crop`，装了 Tesseract 也可以试 `ocr`。
5. 听一段：`rewind_listen({ handle, from: 38, to: 52 })`；`rewind_listen({ handle })` 会在后台转写全片。

其他常用调用：

```text
rewind_watch({ source, from, to, budget })
rewind_watch({ source, at, region: { x, y, w, h }, ocr: true })
rewind_open({ source, quick: true })
rewind_probe({ handle, mode: "scan", from: 0, to: 10 })
rewind_probe({ handle, mode: "text", q: "导出失败" })
rewind_chapters({ handle })
rewind_listen({ handle, action: "find", q: "开始|开局" })
rewind_note({ handle, at: 5, obs: "提示条：导出失败 E-4031", conf: 0.8 })
rewind_forget({ handle, confirm: true })
```

搜索是字面、大小写不敏感匹配。空格表示同一句里这些词都要有；`|` 表示任一说法即可。

### 数据与隐私

索引、缓存、记录和转写落在 `~/.dsh/dsh-rewind/`（可用 `REWIND_HOME` 改路径）。截图缓存 7 天后过期；观察记录一直保留，直到 `rewind_forget`。

第一次真正转写时，会从 `https://huggingface.co` 下载 Whisper 模型（默认 `base`，约 74 MB）到本机 Hugging Face 缓存，之后走缓存。可用 `HF_ENDPOINT` 指向其他源；本插件不对第三方镜像做完整性校验。除此之外插件不联网。给隐藏浏览器喂视频的本地 Range 服务只监听 `127.0.0.1`，并要求一次性 token。

### 限制

- `rewind_open`：最长 30 分钟、最多 1800 帧，同一时刻只跑一个索引。probe 单次窗口最长 120 秒。
- `rewind_chapters`：最多 9000 帧（10 fps 下 15 分钟）。只认硬切；淡入淡出和溶解认不出。
- `rewind_watch`：最长 3 小时；更长的片子需要 `from`/`to`。默认 12 格（4–24）。
- 超过 1.5 MB 的图会尽量缩小。
- 全片 1 fps 扫描抓不到小面积文字变化（大约 14 px）。对一小段用 `scan`，再 `crop`。
- 转写是本地 Whisper，达不到字幕精度。谐音、音乐、多人同时说话都会变差。

报错会带稳定错误码，例如 `FFMPEG_MISSING`、`WHISPER_MISSING`、`OCR_MISSING`、`NO_SUBTITLE`、`DURATION_TOO_LONG`。缺可选组件时只报告，不会自动安装。

## 开发

```bash
npm test
```

部分脚本需要视频路径或可选后端，缺了会跳过或退出。默认测试列表见 `package.json`。

## 更新记录

见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE)
