"""Gemini Live Inline backend routes, mounted at ``/api/plugins/gemini-live-inline/``.

Every request runs inside the requesting profile's scope, so the key and settings resolve per
profile. ``profile`` (query or body) names another one, for the Settings profile switcher and the
transcript log. The Gemini key never leaves this process: the client gets a single-use ephemeral token.
"""

from __future__ import annotations

import asyncio
import importlib.util
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, HTTPException

_CORE_PATH = Path(__file__).resolve().parent.parent / "core.py"
_CORE_NAME = "hermes_gemini_live_inline_core"


def _load_core():
    # Bind each mounted router to its own core revision when Hermes reloads the plugin.
    spec = importlib.util.spec_from_file_location(_CORE_NAME, _CORE_PATH)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {_CORE_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


core = _load_core()
router = APIRouter()


async def _call(func, *args) -> Any:
    try:
        return await asyncio.to_thread(func, *args)
    except core.GeminiApiError as exc:
        code = exc.status if 400 <= exc.status < 600 else 502
        raise HTTPException(status_code=code, detail=str(exc)) from None


@router.get("/status")
async def get_status(profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.status, profile)


@router.get("/profiles")
async def get_profiles() -> dict[str, Any]:
    return await _call(core.list_profiles)


@router.get("/models")
async def get_models(profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.models_view, profile)


@router.get("/voices")
async def get_voices(profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.list_voices, profile)


@router.post("/voice-preview")
async def post_voice_preview(body: dict[str, Any], profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.preview_voice, body.get("voice"), body.get("profile") or profile,
                       body.get("text"))


@router.post("/copy-settings")
async def post_copy_settings(body: dict[str, Any]) -> dict[str, Any]:
    result = await _call(core.copy_settings, body.get("from_profile"), body.get("to_profile"))
    if not result["ok"]:
        raise HTTPException(status_code=400, detail=result.get("error") or "Could not copy settings.")
    return result


@router.post("/session")
async def create_session(body: dict[str, Any], profile: Optional[str] = None) -> dict[str, Any]:
    body = {**body, "profile": body.get("profile") or profile}
    return {"ok": True, **await _call(core.create_session, body)}


@router.post("/log-turn")
async def log_turn(body: dict[str, Any], profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.log_voice_turn, body.get("session_id"), body.get("user_text"),
                       body.get("assistant_text"), body.get("profile") or profile,
                       body.get("stored_session_id"))


@router.get("/turn-origin")
async def turn_origin(row_ids: str = "", profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.turn_origin, row_ids, profile)


@router.get("/screen-sources")
async def screen_sources() -> dict[str, Any]:
    return await _call(core.list_screen_sources)


@router.get("/screen-frame")
async def screen_frame(source: Optional[str] = None, max_width: Optional[int] = None,
                       quality: Optional[int] = None, profile: Optional[str] = None) -> dict[str, Any]:
    if max_width is None or quality is None:
        saved = await _call(core.read_settings, profile)
        max_width = saved["screen_max_width"] if max_width is None else max_width
        quality = saved["screen_quality"] if quality is None else quality
    max_width = max(320, min(1920, max_width))
    quality = max(30, min(95, quality))
    return await _call(core.capture_screen_frame, source, max_width, quality)


@router.post("/overlay/state")
async def overlay_state(body: dict[str, Any], profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.overlay_state, body, body.get("profile") or profile)


@router.post("/overlay/annotate")
async def overlay_annotate(body: dict[str, Any], profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.overlay_annotate, body, body.get("profile") or profile)


@router.post("/overlay/action")
async def overlay_action(body: dict[str, Any], profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.overlay_action, body, body.get("profile") or profile)


@router.post("/overlay/open-accessibility")
async def open_accessibility() -> dict[str, Any]:
    return await _call(core.open_accessibility_settings)


@router.post("/overlay/clear")
async def overlay_clear() -> dict[str, Any]:
    return await _call(core.overlay_clear)


@router.post("/overlay/stop")
async def overlay_stop() -> dict[str, Any]:
    return await _call(core.overlay_stop)


@router.get("/settings")
async def get_settings(profile: Optional[str] = None) -> dict[str, Any]:
    return await _call(core.settings_view, profile)


@router.post("/settings")
async def post_settings(body: dict[str, Any], profile: Optional[str] = None) -> dict[str, Any]:
    patch = {key: value for key, value in body.items() if key != "profile"}
    result = await _call(core.save_settings, patch, body.get("profile") or profile)
    if not result["ok"]:
        raise HTTPException(status_code=400, detail=result.get("error") or "Could not save settings.")
    return result
