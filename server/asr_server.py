"""তিলাওয়াত ASR সার্ভার — তাজবীদ চেকারের জন্য VPS-এ চলে।

ব্রাউজার মাইকের অডিও থেকে সাম্প্রতিক একটা জানালা (১৬ kHz, mono, 16-bit PCM WAV)
WebSocket-এ পাঠায়; সার্ভার faster-whisper (CTranslate2, CPU) দিয়ে ট্রান্সক্রিপ্ট
করে শুধু টেক্সট ফেরত দেয়। কুরআনের সাথে শব্দ মেলানো/রং করা ব্রাউজারেই হয়, তাই
এই সার্ভিস শুধু ASR করে — Nabr-এর মতো কোনো API বিল নেই, নিজের সার্ভারে চলে।

প্রোটোকল (`/ws`):
  সংযোগ হলে সার্ভার পাঠায়:  {"type": "ready", "model": ..., "device": ...}
  ক্লায়েন্ট পাঠায় (টেক্সট):  {"type": "ref", "text": "<প্রত্যাশিত আয়াত>"}  — ঐচ্ছিক
  ক্লায়েন্ট পাঠায় (বাইনারি):  WAV (16 kHz mono 16-bit PCM)
  সার্ভার ফেরত দেয়:          {"type": "text", "text": "...", "ms": 123, "raw": "..."}
  ত্রুটি হলে:                {"type": "error", "message": "..."}

`ref` পাওয়া গেলে ও ASR_LLM_KEY সেট থাকলে শোনা টেক্সট LLM দিয়ে ঠিক করা হয়।

`/health` — {"ok": true, "model": ..., "device": ..., "llm": {...}}
"""

from __future__ import annotations

import io
import json
import os
import time
import urllib.request
import wave

import ctranslate2
from fastapi import FastAPI, WebSocket
from fastapi.concurrency import run_in_threadpool
from faster_whisper import WhisperModel

# --- কনফিগ (পরিবেশ ভেরিয়েবল দিয়ে বদলানো যায়) ---
MODEL_NAME = os.getenv("ASR_MODEL", "OdyAsh/faster-whisper-base-ar-quran")
# ASR_DEVICE: "cpu" | "mps" (Apple GPU) | "auto" (GPU থাকলে GPU, নইলে CPU)
DEVICE = os.getenv("ASR_DEVICE", "auto")
# ASR_COMPUTE: ফাঁকা রাখলে ডিভাইস অনুযায়ী স্বয়ংক্রিয় (mps→float16, cpu→int8)
COMPUTE_TYPE = os.getenv("ASR_COMPUTE", "")
CPU_THREADS = int(os.getenv("ASR_THREADS", "1"))
LANGUAGE = os.getenv("ASR_LANGUAGE", "ar")
MIN_SAMPLES = int(os.getenv("ASR_MIN_SAMPLES", "3200"))  # 0.2 সেকেন্ডের নিচে বাদ

# --- ঐচ্ছিক LLM কারেকশন (OpenAI-সমর্থ endpoint) ---
LLM_URL = os.getenv("ASR_LLM_URL", "https://tokenharbor.ai/v1").rstrip("/")
LLM_KEY = os.getenv("ASR_LLM_KEY", "").strip()
LLM_MODEL = os.getenv("ASR_LLM_MODEL", "deepseek-v4.1-flash:free")
LLM_TIMEOUT = float(os.getenv("ASR_LLM_TIMEOUT", "20"))
LLM_ENABLED = os.getenv("ASR_LLM", "1" if LLM_KEY else "0") != "0" and bool(LLM_KEY)

_model: WhisperModel | None = None


def _mps_available() -> bool:
    """CTranslate2-এর experimental Apple Metal (MPS) ব্যাকএন্ড আছে কিনা।"""
    try:
        return bool(ctranslate2.get_supported_compute_types("mps"))
    except Exception:  # noqa: BLE001 - পুরোনো বিল্ড/নন-ম্যাক
        return False


def _resolve_device(requested: str) -> str:
    want = requested.strip().lower()
    if want in ("", "auto"):
        return "mps" if _mps_available() else "cpu"
    if want == "mps" and not _mps_available():
        print("[asr] MPS পাওয়া যাচ্ছে না — CPU-তে নামছি", flush=True)
        return "cpu"
    return want


def _resolve_compute(device: str) -> str:
    if COMPUTE_TYPE:
        return COMPUTE_TYPE
    return "float16" if device == "mps" else "int8"


# ইমপোর্টেই ডিভাইস ঠিক করে নিই (শুধু সক্ষমতা পরীক্ষা, মডেল লোড নয়) — health/ready সঠিক দেখায়
_active_device = _resolve_device(DEVICE)
_active_compute = _resolve_compute(_active_device)


def get_model() -> WhisperModel:
    """প্রথম দরকারে একবার মডেল লোড করে (lazy)। GPU লোড ব্যর্থ হলে CPU-তে fallback।"""
    global _model, _active_device, _active_compute
    if _model is None:
        try:
            _model = WhisperModel(
                MODEL_NAME,
                device=_active_device,
                compute_type=_active_compute,
                cpu_threads=CPU_THREADS,
            )
        except Exception as exc:  # noqa: BLE001 - GPU ব্যর্থ হলে CPU নিরাপদ
            if _active_device == "cpu":
                raise
            print(f"[asr] {_active_device}/{_active_compute} লোড ব্যর্থ ({exc}) — CPU-তে fallback", flush=True)
            _active_device = "cpu"
            _active_compute = _resolve_compute("cpu")
            _model = WhisperModel(
                MODEL_NAME,
                device=_active_device,
                compute_type=_active_compute,
                cpu_threads=CPU_THREADS,
            )
        print(
            f"[asr] মডেল প্রস্তুত — device={_active_device} compute={_active_compute} threads={CPU_THREADS}",
            flush=True,
        )
    return _model


app = FastAPI(title="Tilawah ASR", version="1.0.0")


@app.get("/health")
def health() -> dict:
    return {
        "ok": True,
        "model": MODEL_NAME,
        "device": _active_device,
        "compute": _active_compute,
        "threads": CPU_THREADS,
        "llm": {"enabled": LLM_ENABLED, "model": LLM_MODEL if LLM_ENABLED else None},
    }


def _decode_wav(data: bytes):
    import numpy as np

    with wave.open(io.BytesIO(data), "rb") as wav:
        channels = wav.getnchannels()
        sample_rate = wav.getframerate()
        frames = wav.readframes(wav.getnframes())

    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    if sample_rate != 16_000:
        raise ValueError(f"১৬ kHz অডিও প্রত্যাশিত, পাওয়া গেছে {sample_rate} Hz")
    return audio


def _transcribe(data: bytes) -> str:
    audio = _decode_wav(data)
    if audio.size < MIN_SAMPLES:
        return ""

    segments, _info = get_model().transcribe(
        audio,
        language=LANGUAGE,
        task="transcribe",
        beam_size=1,
        temperature=0.0,
        condition_on_previous_text=False,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 300},
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


_LLM_SYSTEM = (
    "You fix Quran recitation ASR. Given the correct reference passage and the raw "
    "heard ASR text, output ONLY the words that were actually heard, with their "
    "spelling/diacritics corrected to match the reference. Never add words that were "
    "not heard; omit anything not heard. Reply with the corrected Arabic text only — "
    "no explanation, no quotes."
)


def _llm_correct(heard: str, reference: str) -> str:
    """শোনা টেক্সটকে reference-এর সাথে মিলিয়ে বানান/হরকত ঠিক করে (একটি Chat Completion)।"""
    payload = {
        "model": LLM_MODEL,
        "messages": [
            {"role": "system", "content": _LLM_SYSTEM},
            {"role": "user", "content": f"reference:\n{reference}\n\nheard:\n{heard}"},
        ],
        "temperature": 0,
        "max_tokens": 400,
    }
    request = urllib.request.Request(
        f"{LLM_URL}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {LLM_KEY}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=LLM_TIMEOUT) as response:
        data = json.load(response)
    return (data["choices"][0]["message"].get("content") or "").strip()


@app.websocket("/ws")
async def transcribe_socket(ws: WebSocket) -> None:
    await ws.accept()
    await ws.send_json({"type": "ready", "model": MODEL_NAME, "device": _active_device})
    reference = ""

    while True:
        message = await ws.receive()
        if message.get("type") == "websocket.disconnect":
            break

        text_frame = message.get("text")
        if text_frame:
            try:
                control = json.loads(text_frame)
            except (ValueError, TypeError):
                continue
            if control.get("type") == "ref":
                reference = (control.get("text") or "").strip()
                print(f"[asr] রেফারেন্স সেট — {len(reference)} অক্ষর", flush=True)
            continue

        data = message.get("bytes")
        if not data:
            continue

        started = time.perf_counter()
        try:
            text = await run_in_threadpool(_transcribe, data)
            corrected = text
            if text and reference and LLM_ENABLED:
                try:
                    corrected = await run_in_threadpool(_llm_correct, text, reference) or text
                except Exception as exc:  # noqa: BLE001 - LLM ব্যর্থ হলেও কাঁচা টেক্সট দিই
                    print(f"[asr] LLM কারেকশন ব্যর্থ: {exc}", flush=True)
            elapsed_ms = round((time.perf_counter() - started) * 1000)
            print(f"[asr] {_active_device} {elapsed_ms}ms -> {corrected!r}", flush=True)
            await ws.send_json(
                {"type": "text", "text": corrected, "ms": elapsed_ms, "raw": text}
            )
        except Exception as exc:  # noqa: BLE001 - ক্লায়েন্টকে সব ত্রুটি জানাই
            await ws.send_json({"type": "error", "message": str(exc)})
