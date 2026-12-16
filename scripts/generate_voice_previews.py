#!/usr/bin/env python3
"""Pre-record one MP3 preview per curated Gemini voice into assets/voice-previews/.

Developer tool: run it once, ship the clips, and previews cost no tokens at runtime.
The API key comes only from the environment (GEMINI_LIVE_API_KEY, GEMINI_API_KEY or
GOOGLE_API_KEY) and is never printed or written anywhere.

    python3 scripts/generate_voice_previews.py [--force] [--workers 3]
"""
from __future__ import annotations

import argparse
import ast
import base64
import json
import os
import random
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "assets" / "voice-previews"
URL = "https://generativelanguage.googleapis.com/v1beta/interactions"
MODEL = "gemini-3.8-flash-tts"
KEY_ENV_NAMES = ("GEMINI_LIVE_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY")
FFMPEG = "ffmpeg"
FFPROBE = "ffprobe"
MIN_BYTES = 2048
ATTEMPTS = 6
MAX_WAIT = 180  # longest Retry-After worth sleeping through, in seconds


def curated_voices() -> list[str]:
    """Voice names from CURATED_VOICES in core.py, read without importing the plugin."""
    tree = ast.parse((ROOT / "core.py").read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
                getattr(target, "id", None) == "CURATED_VOICES" for target in node.targets):
            return [name for name, _style in ast.literal_eval(node.value)]
    raise SystemExit("CURATED_VOICES not found in core.py")


def is_valid_mp3(path: Path) -> bool:
    if not path.is_file() or path.stat().st_size <= MIN_BYTES:
        return False
    probe = subprocess.run(
        [FFPROBE, "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name",
         "-of", "csv=p=0", str(path)], capture_output=True, text=True, timeout=30)
    return probe.returncode == 0 and probe.stdout.strip() == "mp3"


def audio_bytes(payload: dict) -> bytes:
    """The last audio block of an interaction reply."""
    blocks = [part for step in payload.get("steps") or [] if step.get("type") == "model_output"
              for part in step.get("content") or []]
    blocks += payload.get("outputs") or []
    blocks.append(payload.get("output_audio"))
    for block in reversed(blocks):
        if not isinstance(block, dict):
            continue
        source = block.get("inline_data") or block.get("inlineData") or block
        mime = str(source.get("mime_type") or source.get("mimeType") or "").lower()
        if source.get("data") and (block.get("type") == "audio" or mime.startswith("audio/")):
            return base64.b64decode(source["data"])
    raise ValueError("no audio in the reply")


def as_wav(audio: bytes) -> bytes:
    """Raw 24 kHz 16-bit mono PCM gains a RIFF header; a WAV reply is kept."""
    if audio.startswith(b"RIFF"):
        return audio
    return struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(audio), b"WAVE", b"fmt ", 16, 1, 1,
                       24000, 48000, 2, 16, b"data", len(audio)) + audio


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse HTTP redirects so the API key header cannot follow a redirect to another origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"Refused HTTP {code} redirect", headers, fp)

    def http_error_302(self, req, fp, code, msg, headers):
        raise urllib.error.HTTPError(req.full_url, code, f"Refused HTTP {code} redirect", headers, fp)

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def synthesize(voice: str, key: str) -> bytes:
    body = json.dumps({
        "model": MODEL,
        "input": [{"type": "user_input", "content": [{
            "type": "text",
            "text": f"Hey, this is {voice}. Ready whenever you want to talk.",
            "annotations": [{"type": "speech_metadata", "style": "natural and conversational"}],
        }]}],
        "response_format": {"type": "audio"},
        "generation_config": {"speech_config": [{"voice": voice}]},
    }).encode()
    request = urllib.request.Request(
        URL, data=body, headers={"Content-Type": "application/json", "x-goog-api-key": key})
    for attempt in range(1, ATTEMPTS + 1):
        delay = 2 ** attempt + random.random()
        try:
            with _NO_REDIRECT_OPENER.open(request, timeout=90) as response:
                return as_wav(audio_bytes(json.load(response)))
        except urllib.error.HTTPError as error:
            try:
                if 300 <= error.code < 400:
                    raise RuntimeError(f"Refused unexpected HTTP {error.code} redirect") from None
                detail = error.read().decode("utf-8", "replace").replace(key, "[redacted]")[:300]
                if attempt == ATTEMPTS or not (error.code == 429 or error.code >= 500):
                    raise RuntimeError(f"HTTP {error.code}: {detail}") from None
                retry_after = error.headers.get("Retry-After", "")
                if retry_after.isdigit():
                    if int(retry_after) > MAX_WAIT:  # a daily quota: rerun later, finished clips are skipped
                        raise RuntimeError(f"HTTP {error.code}: {detail}") from None
                    delay = max(delay, int(retry_after))
                reason = f"HTTP {error.code}"
            finally:
                try:
                    error.close()
                except Exception:
                    pass
        except (urllib.error.URLError, TimeoutError, ConnectionError, ValueError) as error:
            if attempt == ATTEMPTS:
                raise RuntimeError(type(error).__name__) from None
            reason = type(error).__name__
        print(f"  {voice}: {reason}, retry {attempt} in {delay:.0f}s", flush=True)
        time.sleep(delay)
    raise AssertionError("unreachable")


def record(voice: str, key: str) -> None:
    wav = synthesize(voice, key)
    out = OUT_DIR / f"{voice}.mp3"
    partial = OUT_DIR / f".{voice}.partial.mp3"
    try:
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-f", "wav", "-i", "pipe:0",
             "-ac", "1", "-ar", "24000", "-b:a", "48k", "-id3v2_version", "0", str(partial)],
            input=wav, check=True, capture_output=True, timeout=60)
        if not is_valid_mp3(partial):
            raise RuntimeError("encoded clip failed validation")
        os.replace(partial, out)
    finally:
        partial.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--force", action="store_true", help="re-record clips that already exist")
    parser.add_argument("--workers", type=int, default=3, help="concurrent requests (default 3)")
    args = parser.parse_args()

    voices = curated_voices()
    todo = [v for v in voices if args.force or not is_valid_mp3(OUT_DIR / f"{v}.mp3")]
    print(f"{len(voices)} voices, {len(voices) - len(todo)} already recorded, {len(todo)} to record")
    if not todo:
        return 0
    key = next((os.environ[n].strip() for n in KEY_ENV_NAMES if os.environ.get(n, "").strip()), "")
    if not key:
        print("Set one of " + ", ".join(KEY_ENV_NAMES), file=sys.stderr)
        return 2

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    failed = []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        jobs = {pool.submit(record, voice, key): voice for voice in todo}
        for job in as_completed(jobs):
            voice = jobs[job]
            try:
                job.result()
                print(f"  {voice}: ok", flush=True)
            except Exception as error:  # one bad voice must not stop the rest
                failed.append(voice)
                print(f"  {voice}: FAILED ({str(error).replace(key, '[redacted]')})", flush=True)
    print(f"done: {len(todo) - len(failed)} recorded, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
