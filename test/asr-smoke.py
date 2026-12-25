# 回看 · ASR 冒烟验证（M0）：ffmpeg 抽音轨 → faster-whisper 转写
#
# 用法：
#   ffmpeg -i <视频> -vn -ac 1 -ar 16000 -f wav <out.wav>   # 第一步：抽音轨
#   python test/asr-smoke.py <out.wav> [--vad] [--model base|tiny|small]
#
# 依赖：pip install faster-whisper
# 模型：走 HF_ENDPOINT（国内网络可设 https://hf-mirror.com）
# 坑：faster-whisper 1.2.1 与 av 19 不兼容（av.open 不认 metadata_errors），
#     这里用标准库 wave 读 16k mono PCM 转 float32，绕过 faster_whisper 的 decode_audio。

import sys
import time
import wave

import numpy as np
from faster_whisper import WhisperModel

wav = sys.argv[1] if len(sys.argv) > 1 else None
if not wav:
    print("用法：python test/asr-smoke.py <16k-mono.wav> [--vad] [--model base]")
    sys.exit(1)

use_vad = "--vad" in sys.argv
model_name = "base"
for i, a in enumerate(sys.argv):
    if a == "--model" and i + 1 < len(sys.argv):
        model_name = sys.argv[i + 1]

with wave.open(wav, "rb") as w:
    if w.getframerate() != 16000 or w.getnchannels() != 1:
        print(f"警告：输入不是 16k 单声道（实际 {w.getframerate()}Hz/{w.getnchannels()}ch），whisper 要求 16k mono，请先 ffmpeg 重采样")
    pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
audio = pcm.astype(np.float32) / 32768.0

t0 = time.time()
model = WhisperModel(model_name, device="cpu", compute_type="int8")
print(f"[加载模型 {model_name}] {time.time() - t0:.1f}s", flush=True)

t0 = time.time()
segments, info = model.transcribe(audio, language="zh", vad_filter=use_vad)
print(f"[转写完成] {time.time() - t0:.1f}s · 语言 {info.language} (概率 {info.language_probability:.2f}) · vad={use_vad}", flush=True)

print("--- 结果（时间戳 → 文字）---", flush=True)
for s in segments:
    print(f"[{s.start:6.2f} -> {s.end:6.2f}] {s.text}", flush=True)
