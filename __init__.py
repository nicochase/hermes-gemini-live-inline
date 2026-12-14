"""Gemini Live Inline — agent half.

The call runs in the Desktop composer (``desktop/plugin.js``), which reaches
``dashboard/plugin_api.py`` for the session token and screen frames. This half adds
``hermes gemini-live-inline doctor`` for setup checks from a terminal.
"""

from __future__ import annotations


def _core():
    # Imported on use: `hermes --help` loads every plugin.
    from . import core
    return core


def _doctor(_args) -> int:
    core = _core()
    key, source = core.resolve_api_key()
    settings = core.load_settings()
    print(f"Gemini Live Inline {core.VERSION}")
    if not key:
        print("✗ No Gemini API key. Set one with:  hermes config set GEMINI_LIVE_API_KEY <key>")
        return 1
    print(f"✓ API key found ({source})")
    try:
        ids = [m["id"] for m in core.list_live_models(key)]
        print(f"✓ {len(ids)} Live models available: {', '.join(ids)}")
        if settings["model"] not in ids:
            print(f"! Configured model {settings['model']!r} is not in that list; calls may fail.")
        session = core.create_session({})
    except core.GeminiApiError as exc:
        print(f"✗ Gemini API: {exc}")
        return 1
    print(f"✓ Session token minted for {session['model']} ({session['voice']})")
    access = core.screen_access()
    print("✓ Screen Recording allowed for this terminal" if access else
          "! Screen Recording not confirmed here; Hermes needs it for screen sharing.")
    return 0


def _setup(parser) -> None:
    subs = parser.add_subparsers(dest="gemini_live_inline_command")
    subs.add_parser("doctor", help="Check the key, list models and mint a test session token")
    parser.set_defaults(func=_doctor)


def register(ctx) -> None:
    ctx.register_cli_command(name="gemini-live-inline", help="Gemini Live Inline: setup checks",
                             setup_fn=_setup, handler_fn=_doctor)
