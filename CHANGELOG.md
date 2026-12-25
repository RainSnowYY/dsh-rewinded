# Changelog · dsh-rewinded

> 草稿口径：条目列全、事实为准，文字润色归包装（小问）。版本号与日期在发布时核对。

## 0.8.0（候选，2026-11-19）

> 自 0.7.0 以来的变化 = 开源安全批（Z1）＋字幕搜索（Z2）。

### 安全（Z1 开源安全批，三条全带回归测试）

- **C1 · 本地 Range 服务加一次性 token 闸门**：旧版视频数据直接挂根路径，服务活着期间本机任意网页都能跨源把整条视频读走。现在数据只挂 `/<token>`（crypto 随机 24 字节，open 生成、close 失效），无/错 token 一律 403。CORS 头保留（canvas 跨源绘制需要），闸门在 token 上。回归：无 token 403（GET/HEAD/POST）、错 token 403、带 token 200 字节数对、Range 206、HEAD 200、POST 405、两次服务 token 不同。
- **C2 · whisper 下载默认改回官方端点**：默认 `huggingface.co`，镜像改由 `HF_ENDPOINT` 可选配置；README 隐私说明写明首次转写的下载行为（谁主此事：文档润色归包装）。
- **D2 · forget 补清 watch 分镜图**：forget 按 `<short>_` 前缀顺带清 WATCH_DIR，"不留痕迹"承诺兑现；别的视频产物与无关文件不动。回归：预置列表、真删三族产物、不误删、handle 目录删除。

### 新能力（Z2 字幕搜索）

- **按台词找秒**：`rewind_probe`/搜索结果带**上下文台词窗**（前后各一句）；无字幕时给"可转写"提示并接 ASR 现有管线（不新造 ASR）。
- **`rewind-video` skill 增 `search` 子命令**（skill 侧增补，随本仓交付 `skill/` 目录；装进 `~\.claude\skills\rewind-video\` 的动作等雨点头）：`node rewind.mjs search <subtitles.json> --q 词`——只读插件写好的字幕索引，命中带秒数＋台词原文，不解析视频、不联网、不内置转写。

### 其他

- 测试：全量 `node --test test/`（`test/ffmpeg-probe.mjs` 是要传视频路径参数的独立探针脚本，无参自退 exit 1；2026-11-20 从 `ffmpeg.test.mjs` 改名，别让 `node --test` 把它当测试挂一个）。

## 0.7.0

（基线版本，见此前核验记录；本候选树的改动起点。）
