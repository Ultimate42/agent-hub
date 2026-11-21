"""The rendering of a text by Phonon (ptts), shared by the voice service and the voice worker of a machine.

The two copies (the service's and the worker's) must be byte for byte the same file: its sha256 is part of the
rendering a machine announces, and the service refuses a machine whose rendering differs from its own in any way
(this code, the ptts version, quantisation, language, rewrites, the weights, the voice catalog, the voice file).
A machine renders at the model's own rate (24 kHz) in 16-bit PCM; resampling and mp3 stay on the service.
"""

import hashlib
import os

MODEL_FILES = ("config.json", "model.q8.gguf", "tokenizer.json")
CATALOG_FILE = "voices.jsonl"


def open_tts(model_dir: str, voices_dir: str, quant: str, lang: str, rewrites: str, threads: int):
    """The ptts engine. `threads` sizes a global pool built once, before the first model loads."""
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    import ptts

    ptts.set_num_threads(threads)
    return ptts.TTS(model_dir, quant=quant, lang=lang, rewrites=rewrites, voice_catalog=voices_dir)


def stream(tts, text: str, voice: str):
    """Context manager yielding float32 chunks at the model's rate as the decoder produces them."""
    return tts.stream(text, voice=voice)


def pcm16(x) -> bytes:
    """float32 samples -> 16-bit signed little-endian PCM (clipped)."""
    import numpy as np

    return (np.clip(x, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


def file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def voice_sha256(voices_dir: str, voice_id: str) -> str | None:
    path = os.path.join(voices_dir, "voices", f"{voice_id}.safetensors")
    return file_sha256(path) if os.path.isfile(path) else None


def render_sha256() -> str:
    return file_sha256(__file__)


def rendering(model_dir: str, voices_dir: str, quant: str, lang: str, rewrites: str) -> dict:
    """What defines the sound of a text, compared between a machine and the service. Voices are compared one by one."""
    try:
        from importlib.metadata import version

        ptts_version = version("ptts")
    except Exception:
        ptts_version = None
    return {"engine": "phonon", "ptts": ptts_version, "quant": quant, "lang": lang, "rewrites": rewrites,
            "model_files": {n: file_sha256(os.path.join(model_dir, n)) for n in MODEL_FILES
                            if os.path.isfile(os.path.join(model_dir, n))},
            "catalog": file_sha256(os.path.join(voices_dir, CATALOG_FILE))
            if os.path.isfile(os.path.join(voices_dir, CATALOG_FILE)) else None,
            "render": render_sha256()}
