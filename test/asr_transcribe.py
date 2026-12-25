# 回看 · 音频转写（供 rewind_listen 调用）
# 从 stdin 读 16k 单声道 WAV，转成带时间戳的文字，stdout 输出 JSON。
# 用法：python asr_transcribe.py [--lang zh] [--model base]
# 依赖：pip install faster-whisper
# 模型：走 HF_ENDPOINT（国内可设 https://hf-mirror.com），首次下载后缓存。
# 坑：faster-whisper 1.2.1 与 av 19 不兼容，这里用标准库 wave 读 PCM，绕过 decode_audio。

import sys
import json
import time
import io
import wave

import numpy as np
from faster_whisper import WhisperModel


def main():
    lang = "zh"
    model_name = "base"
    argv = sys.argv[1:]
    for i, a in enumerate(argv):
        if a == "--lang" and i + 1 < len(argv):
            lang = argv[i + 1]
        elif a == "--model" and i + 1 < len(argv):
            model_name = argv[i + 1]

    data = sys.stdin.buffer.read()
    if not data:
        print(json.dumps({"error": "EMPTY_INPUT"}), flush=True)
        return 1

    try:
        with wave.open(io.BytesIO(data), "rb") as w:
            rate = w.getframerate()
            ch = w.getnchannels()
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    except Exception as e:
        print(json.dumps({"error": "BAD_FORMAT", "detail": str(e)[:200]}), flush=True)
        return 1

    if ch != 1 or rate != 16000:
        print(json.dumps({"error": "BAD_FORMAT", "detail": {"rate": rate, "channels": ch}}), flush=True)
        return 1

    audio = pcm.astype(np.float32) / 32768.0

    t0 = time.time()
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    load_ms = (time.time() - t0) * 1000

    t0 = time.time()
    segments, info = model.transcribe(audio, language=lang, vad_filter=True)
    events = []
    for s in segments:
        text = s.text.strip()
        if text:
            events.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": text})
    transcribe_ms = (time.time() - t0) * 1000

    out = {
        "events": events,
        "model": model_name,
        "lang": info.language,
        "lang_prob": round(info.language_probability, 2),
        "load_ms": round(load_ms),
        "transcribe_ms": round(transcribe_ms),
        "dur": round(len(audio) / 16000.0, 2),
    }
    print(json.dumps(out, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
