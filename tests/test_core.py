"""Backend tests. No network, no real config, no real key, no real screen capture."""

from __future__ import annotations

import base64
import importlib.util
import io
import json
import os
import queue
import subprocess
import sys
import threading
import time
import types
import wave
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import url2pathname

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


HERMES_AGENT = Path.home() / ".hermes" / "hermes-agent"
if HERMES_AGENT.is_dir() and str(HERMES_AGENT) not in sys.path:
    sys.path.append(str(HERMES_AGENT))

core = _load("hermes_gemini_live_inline_core", ROOT / "core.py")
_REAL_READ_CONFIG, _REAL_SECRET = core._read_config, core._secret
_REAL_PREVIEW_ASSETS = core._PREVIEW_ASSETS_DIR
_REAL_ENSURE_OVERLAY = core._ensure_overlay_binary

FAKE_KEY = "AIza" + "x" * 35
FAKE_AQ = "AQ." + "Ab8_" * 10


REAL_HERMES = os.path.realpath(Path.home() / ".hermes")
# What a test may read under the real install: code and interpreters, never a profile's data.
_CODE_DIRS = ("plugins", "hermes-agent", "installs", "tools", "bin", "node")
_violations: list[str] = []
_guarding = False


def _forbidden(path, writing: bool) -> bool:
    if not isinstance(path, (str, bytes, os.PathLike)):
        return False
    full = os.path.abspath(os.fsdecode(path))
    if full.startswith("/Applications/Hermes.app"):
        return writing
    if not full.startswith(REAL_HERMES + os.sep):
        return False
    top = full[len(REAL_HERMES) + 1:].split(os.sep)[0]
    return top not in _CODE_DIRS or (writing and top == "hermes-agent")


def _audit(event: str, args: tuple) -> None:
    if not _guarding:
        return
    if event == "open":
        mode, flags = str(args[1] or ""), args[2] or 0
        writing = bool(set(mode) & set("wax+")) or bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT))
        targets = args[:1]
    elif event in ("os.rename", "os.link", "os.symlink"):
        writing, targets = True, args[:2]
    elif event in ("os.remove", "os.chmod", "os.mkdir", "os.rmdir", "os.truncate", "sqlite3.connect"):
        writing, targets = True, args[:1]
    else:
        return
    for target in targets:
        if event == "sqlite3.connect" and str(target).startswith("file:"):
            target = url2pathname(urlsplit(str(target)).path)
        if _forbidden(target, writing):
            _violations.append(f"{event} {os.fsdecode(target)}")
            raise PermissionError("test tried to touch the real Hermes home")


sys.addaudithook(_audit)


@pytest.fixture(autouse=True)
def isolated_home(monkeypatch, tmp_path):
    """Every test runs against a Hermes root under ``tmp_path`` with no credentials in the env."""
    global _guarding
    assert not os.path.realpath(tmp_path).startswith(REAL_HERMES + os.sep)
    root = tmp_path / "isolated-hermes"
    root.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path / "user-home"))
    monkeypatch.setenv("HERMES_HOME", str(root))
    for name in core.KEY_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)
    try:
        import hermes_constants
    except ImportError:
        pass
    else:
        monkeypatch.setattr(hermes_constants, "_get_platform_default_hermes_home", lambda: root)
        assert hermes_constants.get_default_hermes_root() == root
    core._voice_cache.clear()
    core._VOICE_PREVIEW_CACHE.clear()
    core._CLIP_CACHE.clear()
    # No test sees the clips that ship with the plugin unless it puts its own here.
    monkeypatch.setattr(core, "_PREVIEW_ASSETS_DIR", tmp_path / "voice-previews")
    _violations.clear()
    _guarding = True
    yield root
    _guarding = False
    assert not _violations


@pytest.fixture(autouse=True)
def config(monkeypatch):
    cfg: dict = {}
    monkeypatch.setattr(core, "_read_config", lambda: cfg)
    monkeypatch.setattr(core, "_secret", lambda name: "")
    return cfg


@pytest.fixture(autouse=True)
def no_real_overlay(monkeypatch, tmp_path):
    """No test can compile or open the real overlay: its paths lead nowhere and each gets a new manager."""
    monkeypatch.setattr(core, "_OVERLAY_SCRIPT", tmp_path / "overlay" / "screen_overlay.swift")
    monkeypatch.setattr(core, "_OVERLAY_BINARY", tmp_path / "overlay" / "bin" / "screen-overlay")
    monkeypatch.setattr(core, "_overlay_failed_build", None)
    monkeypatch.setattr(core, "_overlay", core.OverlayManager())
    yield
    core._overlay.stop()


def _settings_in(cfg: dict, **values) -> None:
    cfg["plugins"] = {"entries": {core.PLUGIN_ID: {"settings": values}}}


def _text(setup: dict) -> str:
    return setup["systemInstruction"]["parts"][0]["text"]


def test_endpoints_are_v1beta():
    assert core.TOKEN_URL.endswith("/v1beta/auth_tokens")
    assert core.MODELS_URL.endswith("/v1beta/models")
    assert ".v1beta.GenerativeService.BidiGenerateContentConstrained" in core.WS_URL


def test_default_setup():
    setup = core.build_setup()
    assert setup["model"] == "models/gemini-4-live"
    generation = setup["generationConfig"]
    assert generation["responseModalities"] == ["AUDIO"]
    assert generation["speechConfig"]["voiceConfig"]["prebuiltVoiceConfig"]["voiceName"] == "Kore"
    assert "thinkingConfig" not in generation
    assert setup["proactivity"] == {"proactiveVideo": True}
    assert setup["realtimeInputConfig"] == {
        "turnCoverage": "TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO",
        "automaticActivityDetection": {"endOfSpeechSensitivity": "END_SENSITIVITY_HIGH",
                                       "silenceDurationMs": 700},
    }
    assert setup["inputAudioTranscription"] == {} and setup["outputAudioTranscription"] == {}
    assert setup["contextWindowCompression"] == {"slidingWindow": {}}
    assert setup["sessionResumption"] == {}
    assert "proactiveAudio" not in str(setup)


def test_three_non_blocking_tools_and_search():
    tools = core.build_setup(screen_overlay=False)["tools"]
    declarations = tools[0]["functionDeclarations"]
    assert [d["name"] for d in declarations] == ["ask_hermes", "steer_hermes", "cancel_hermes"]
    assert all(d["behavior"] == "NON_BLOCKING" for d in declarations)
    assert declarations[0]["parameters"]["required"] == ["request"]
    assert declarations[1]["parameters"]["required"] == ["message"]
    assert "parameters" not in declarations[2]
    assert set(declarations[0]["parameters"]["properties"]) == {"request", "visual_context"}
    assert len(tools) == 1
    assert core.build_setup(google_search=True)["tools"][1] == {"googleSearch": {}}
    assert len(core.build_setup(google_search=True, no_search=True)["tools"]) == 1


def test_proactive_video_off():
    assert core._PROACTIVE_POLICY in _text(core.build_setup())
    setup = core.build_setup(proactive_video=False)
    assert "proactivity" not in setup
    assert "turnCoverage" not in setup["realtimeInputConfig"]
    assert core._PROACTIVE_POLICY not in _text(setup)
    assert "Proactive video" not in _text(setup)
    assert core._PROACTIVE_POLICY not in core.build_system_instruction(
        core.DEFAULT_SETTINGS, proactive_video=False)


def test_rant_lock_disables_server_vad():
    rtc = core.build_setup(rant_lock=True)["realtimeInputConfig"]
    assert rtc["automaticActivityDetection"] == {"disabled": True}
    assert rtc["turnCoverage"] == "TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO"


@pytest.mark.parametrize("given,expected", [(100, 400), (1800, 1800), (99999, 5000), ("bad", 700)])
def test_silence_is_clamped(given, expected):
    rtc = core.build_setup(silence_duration_ms=given)["realtimeInputConfig"]
    assert rtc["automaticActivityDetection"]["silenceDurationMs"] == expected


@pytest.mark.parametrize("overrides,silence,sensitivity", [
    ({}, 700, "END_SENSITIVITY_HIGH"),
    ({"silence_duration_ms": 1400}, 1400, "END_SENSITIVITY_HIGH"),
    ({"silence_duration_ms": 2000}, 2000, "END_SENSITIVITY_LOW"),
])
def test_end_of_speech_follows_pause_length(overrides, silence, sensitivity):
    vad = core.build_setup(**overrides)["realtimeInputConfig"]["automaticActivityDetection"]
    assert vad == {"silenceDurationMs": silence, "endOfSpeechSensitivity": sensitivity}


@pytest.mark.parametrize("level", ["low", "medium", "high"])
def test_thinking_level_sent_above_minimal(level):
    generation = core.build_setup(thinking_level=level)["generationConfig"]
    assert generation["thinkingConfig"] == {"thinkingLevel": level.upper()}


def test_thinking_level_minimal_or_unknown_is_omitted():
    for level in ("minimal", "xhigh"):
        assert "thinkingConfig" not in core.build_setup(thinking_level=level)["generationConfig"]


def test_saved_settings_apply_and_overrides_win(config):
    _settings_in(config, voice="Puck", thinking_level="high", silence_duration_ms=2500,
                 proactive_video=False)
    setup = core.build_setup()
    assert setup["generationConfig"]["thinkingConfig"] == {"thinkingLevel": "HIGH"}
    assert setup["realtimeInputConfig"]["automaticActivityDetection"]["silenceDurationMs"] == 2500
    assert "proactivity" not in setup
    voice = core.build_setup(voice="Zephyr")["generationConfig"]["speechConfig"]["voiceConfig"]
    assert voice["prebuiltVoiceConfig"]["voiceName"] == "Zephyr"


def test_persona_falls_back_to_gpt_live(config):
    config["voice"] = {"gpt_live": {"instructions": "You are the secondary assistant."}}
    assert _text(core.build_setup()).split("\n\n")[1] == "You are the secondary assistant."
    config["voice"]["instructions"] = "You are Primary."
    text = _text(core.build_setup())
    assert text.split("\n\n")[1] == "You are Primary." and "You are the secondary assistant." not in text


def test_policy_history_and_context(config):
    _settings_in(config, instructions="Call me boss.")
    text = _text(core.build_setup(
        history=[{"role": "user", "text": "check the lead log"}, {"role": "system", "text": "hidden"},
                 {"role": "assistant", "content": [{"text": "on it"}]}],
        context={"chat_title": "Leads", "active_task": {"request": "pull the report"}}))
    for needle in ("No backchannels", "SAME", "steer_hermes", "[Task result", "visual_context",
                   "Call me boss.", "User: check the lead log", "You: on it", "“Leads”",
                   "pull the report"):
        assert needle in text
    assert "hidden" not in text


def test_identity_defaults_to_hermes_without_profile_files(isolated_home):
    text = _text(core.build_setup())
    assert text.startswith("You are Hermes, co-working live by voice with the user. "
                           "Speak naturally in first person as Hermes.")
    assert 'Never refer to yourself as "the voice AI", "Gemini", or a separate assistant.' in text
    assert "Your role and voice:" not in text and "You are the voice of" not in text
    assert core._bot_identity(None) == ("Hermes", "")


def test_identity_uses_display_name_and_capped_soul(isolated_home):
    (isolated_home / "profile.yaml").write_text("display_name: Test Bot - Operations\n")
    (isolated_home / "SOUL.md").write_text("\n\n  " + "a" * 1500 + "PAST_THE_CAP\n")
    text = _text(core.build_setup())
    assert text.startswith("You are Test Bot (Operations), co-working live by voice")
    assert "first person as Test Bot (Operations)." in text
    assert text.split("\n\n")[1] == "Your role and voice:\n" + "a" * 1500
    assert "PAST_THE_CAP" not in text


@pytest.mark.parametrize("title,name", [("Test-Bot", "Test-Bot"), ("Test Bot — Ops", "Test Bot (Ops)")])
def test_identity_splits_only_a_spaced_role_separator(isolated_home, title, name):
    (isolated_home / "profile.yaml").write_text(f"display_name: {title}\n", encoding="utf-8")
    assert core._bot_identity(None)[0] == name


def test_configured_persona_replaces_the_soul_excerpt(config, isolated_home):
    (isolated_home / "SOUL.md").write_text("Soul text.")
    config["voice"] = {"instructions": "Persona text."}
    parts = _text(core.build_setup()).split("\n\n")
    assert parts[0].startswith("You are Hermes,") and parts[1] == "Persona text."
    assert "Soul text." not in _text(core.build_setup())


@pytest.mark.parametrize("make", [
    lambda path: path.mkdir(),
    lambda path: (path.write_text("hidden"), path.chmod(0)),
    lambda path: path.write_text("  \n\t\n"),
])
def test_unusable_soul_is_left_out(isolated_home, make):
    make(isolated_home / "SOUL.md")
    assert core._bot_identity(None) == ("Hermes", "")
    assert "Your role and voice:" not in _text(core.build_setup())


def test_soul_with_bad_bytes_is_still_read(isolated_home):
    (isolated_home / "SOUL.md").write_bytes(b"\xef\xbb\xbfKeep \xff it short.")
    assert core._bot_identity(None)[1] == "Keep \ufffd it short."


def test_policy_is_tool_first_brief_and_steerable():
    for mode in core.DELEGATION_MODES:
        text = _text(core.build_setup(delegation_mode=mode))
        for needle in ("Call the tool FIRST, before speaking a long reply.",
                       "Say 2 to 5 natural words ('On it', 'Got it, checking', 'Adjusting that now') and stop",
                       "never lecture or guess as a separate voice AI",
                       "corrects, adds context, or changes direction, call steer_hermes right away",
                       "Only use ask_hermes for a separate new request, and cancel_hermes when they ask to stop."):
            assert needle in text


def test_resume_handle_in_setup():
    assert core.build_setup(resume_handle="abcdefgh")["sessionResumption"] == {"handle": "abcdefgh"}


def test_create_session_mints_single_use_token(monkeypatch):
    sent = {}

    def fake(url, key, body=None):
        sent.update(url=url, key=key, body=body)
        return {"name": "auth_tokens/fake"}

    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY if name == "GEMINI_LIVE_API_KEY" else "")
    monkeypatch.setattr(core, "_google_request", fake)
    session = core.create_session({"proactive_video": True, "rant_lock": True, "thinking_level": "low",
                                   "resume_handle": "handle-12345"})
    assert set(session) == {"token", "ws_url", "expires_at", "resumed", "rant_lock",
                            "proactive_video_pref", "overlay_supported", "accessibility_granted",
                            *core.DEFAULT_SETTINGS}
    assert session["rant_lock"] and session["resumed"] and session["thinking_level"] == "low"
    assert sent["url"] == core.TOKEN_URL
    body = sent["body"]
    assert body["uses"] == 1 and body["expireTime"].endswith("Z")
    setup = body["bidiGenerateContentSetup"]
    assert setup["realtimeInputConfig"]["automaticActivityDetection"] == {"disabled": True}
    assert FAKE_KEY not in str(body) and FAKE_KEY not in str(session)


@pytest.mark.parametrize("mode", core.DELEGATION_MODES)
@pytest.mark.parametrize("saved", [True, False])
def test_session_returns_delegation_mode_and_saved_proactive_video(config, monkeypatch, mode, saved):
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_google_request", lambda url, key, body=None: {"name": "auth_tokens/fake"})
    _settings_in(config, delegation_mode=mode, proactive_video=saved)
    session = core.create_session({})
    assert session["delegation_mode"] == mode
    assert session["proactive_video"] is saved and session["proactive_video_pref"] is saved
    # An override changes what this call runs with, never what is reported as saved.
    session = core.create_session({"proactive_video": not saved})
    assert session["proactive_video"] is (not saved) and session["proactive_video_pref"] is saved


def test_create_session_errors(monkeypatch):
    with pytest.raises(core.GeminiApiError) as missing:
        core.create_session({})
    assert missing.value.status == 412
    with pytest.raises(core.GeminiApiError) as bad:
        core.create_session({"model": "../evil model"})
    assert bad.value.status == 400


def test_key_resolution_order(config, monkeypatch):
    values = {"GOOGLE_API_KEY": "g", "GEMINI_API_KEY": "m"}
    monkeypatch.setattr(core, "_secret", lambda name: values.get(name, ""))
    assert core.resolve_api_key() == ("m", "GEMINI_API_KEY")
    values["GEMINI_LIVE_API_KEY"] = "l"
    assert core.resolve_api_key() == ("l", "GEMINI_LIVE_API_KEY")
    _settings_in(config, api_key="from-setting")
    assert core.resolve_api_key() == ("from-setting", "plugin setting api_key")
    assert "api_key" not in core.load_settings()


def test_no_credential_file_is_read(monkeypatch, isolated_home):
    def forbid_open(*args, **kwargs):
        pytest.fail("credential resolution tried to open a file")

    with monkeypatch.context() as patch:
        patch.setattr(Path, "open", forbid_open)
        patch.setattr("builtins.open", forbid_open)
        patch.setitem(sys.modules, "agent.secret_scope", None)  # outside Hermes
        patch.setattr(core, "_secret", _REAL_SECRET)
        assert core.resolve_api_key() == ("", "")
        patch.setenv("GEMINI_API_KEY", f"  {FAKE_AQ} ")
        assert core.resolve_api_key() == (FAKE_AQ, "GEMINI_API_KEY")
    source = (ROOT / "core.py").read_text()
    for gone in ("dotenv", "resolve_provider_secret", "save_env_value", "set_api_key"):
        assert gone not in source


def test_scrub():
    text = core.scrub(f"bad {FAKE_KEY} and {FAKE_AQ} at ?access_token=zzz auth_tokens/abcdef123456 raw",
                      "raw")
    for leaked in (FAKE_KEY, FAKE_AQ, "zzz", "abcdef123456", " raw"):
        assert leaked not in text


def test_http_error_is_scrubbed(monkeypatch):
    import io
    import urllib.error

    def boom(req, timeout):
        body = io.BytesIO(f'{{"error":{{"message":"API key {FAKE_AQ} invalid"}}}}'.encode())
        raise urllib.error.HTTPError(req.full_url, 400, "bad", {}, body)

    monkeypatch.setattr(core.urllib.request, "urlopen", boom)
    with pytest.raises(core.GeminiApiError) as err:
        core._google_request(core.TOKEN_URL, FAKE_AQ, {"a": 1})
    assert err.value.status == 400 and FAKE_AQ not in str(err.value)


def test_list_live_models_filters_and_pages(monkeypatch):
    pages = [
        {"models": [{"name": "models/b-live", "supportedGenerationMethods": ["bidiGenerateContent"]},
                    {"name": "models/text", "supportedGenerationMethods": ["generateContent"]}],
         "nextPageToken": "2"},
        {"models": [{"name": "models/a-live", "displayName": "A",
                     "supportedGenerationMethods": ["bidiGenerateContent"]}]},
    ]
    monkeypatch.setattr(core, "_google_request", lambda url, key, body=None: pages.pop(0))
    assert core.list_live_models("k") == [{"id": "a-live", "label": "A"}, {"id": "b-live", "label": "b-live"}]


def test_save_settings(config, monkeypatch):
    written = {}
    monkeypatch.setattr(core, "_write_setting", written.__setitem__)
    result = core.save_settings({"voice": "Puck", "silence_duration_ms": "2000", "api_key": FAKE_KEY})
    assert result["ok"] and written == {"voice": "Puck", "silence_duration_ms": 2000}
    assert result["ignored"] == ["api_key"] and FAKE_KEY not in str(result)
    written.clear()
    bad = core.save_settings({"voice": "Puck", "thinking_level": "max"})
    assert not bad["ok"] and written == {}


def test_save_settings_reports_writer_failure(monkeypatch):
    def refuse(key, value):
        raise PermissionError("managed install")

    monkeypatch.setattr(core, "_write_setting", refuse)
    result = core.save_settings({"voice": "Puck"})
    assert not result["ok"] and "managed install" in result["error"]


# ── screen frame ────────────────────────────────────────────────────────────────────────────────

def _fake_tools(calls, output=b"\xff\xd8jpeg"):
    def run(cmd, **kwargs):
        calls.append((cmd, kwargs))
        Path(cmd[-1]).write_bytes(output)
        return subprocess.CompletedProcess(cmd, 0)
    return run


def test_capture_screen_frame(monkeypatch):
    calls = []
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "screen_access", lambda: True)
    monkeypatch.setattr(core.subprocess, "run", _fake_tools(calls))
    result = core.capture_screen_frame()
    assert result == {"ok": True, "data": base64.b64encode(b"\xff\xd8jpeg").decode(),
                      "mimeType": "image/jpeg", "bytes": 6, "source": "display:1"}
    (shot, shot_kw), (sips, _) = calls
    assert shot[:-1] == ["/usr/sbin/screencapture", "-x", "-D", "1", "-t", "jpg"]
    assert shot_kw["timeout"] == 4
    assert sips[1:3] == ["-Z", "1280"] and sips[sips.index("formatOptions") + 1] == "82"
    assert not Path(shot[-1]).exists() and not Path(sips[-1]).exists()


@pytest.mark.parametrize("source,flags,resolved", [
    (None, ["-D", "1"], "display:1"),
    ("", ["-D", "1"], "display:1"),
    ("display:2", ["-D", "2"], "display:2"),
    ("window:78274", ["-l", "78274", "-o"], "window:78274"),
])
def test_capture_source_args(monkeypatch, source, flags, resolved):
    calls = []
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "screen_access", lambda: True)
    monkeypatch.setattr(core.subprocess, "run", _fake_tools(calls))
    result = core.capture_screen_frame(source)
    assert result["ok"] and result["source"] == resolved
    assert calls[0][0][1:-1] == ["-x", *flags, "-t", "jpg"]


@pytest.mark.parametrize("source", [
    "window:1; rm -rf /", "display:1 && id", "window:$(id)", "display:1\n", "window:-l", "display:0",
    "display:100", "window:12345678901", "window:\u0661", "screen:1", "-R0,0,1,1", "../etc", 7,
])
def test_capture_rejects_bad_source(monkeypatch, source):
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "screen_access", lambda: True)
    monkeypatch.setattr(core.subprocess, "run", lambda *a, **k: pytest.fail("must not run"))
    assert core.capture_screen_frame(source) == {"ok": False, "error": "Invalid screen source id."}


def test_capture_closed_window_says_so(monkeypatch):
    def run(cmd, **kwargs):
        raise subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "screen_access", lambda: True)
    monkeypatch.setattr(core.subprocess, "run", run)
    assert "may be closed" in core.capture_screen_frame("window:5")["error"]
    assert "may be closed" not in core.capture_screen_frame()["error"]


# ── screen sources ──────────────────────────────────────────────────────────────────────────────

def _window(window_id, owner="Google Chrome", title="Kanban", **extra):
    return {"window_id": window_id, "layer": 0, "owner": owner, "title": title, "alpha": 1.0,
            "x": window_id, "y": 0, "width": 800, "height": 600, **extra}


def _fake_lister(monkeypatch, tmp_path, payload, calls=None):
    binary = tmp_path / "list-sources"
    binary.write_text("")
    binary.chmod(0o755)
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "_LIST_BINARY", binary)

    def run(cmd, **kwargs):
        if calls is not None:
            calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload).encode())

    monkeypatch.setattr(core.subprocess, "run", run)
    return binary


def test_list_screen_sources(monkeypatch, tmp_path):
    calls = []
    payload = {
        "displays": [{"width": 2560, "height": 1440}, {"width": 1920, "height": 1080}],
        "windows": [
            _window(78274),
            _window(78274),
            _window(2, owner="Finder", title=""),
            _window(3, owner="Notes", title="Notes"),
            _window(4, owner="Dock"),
            _window(5, owner="Window Server"),
            _window(6, owner="Control Center"),
            _window(7, owner="Notification Center"),
            _window(8, owner=""),
            _window(9, layer=25),
            _window(10, width=119),
            _window(11, height=79),
            _window(12, alpha=0),
        ],
    }
    binary = _fake_lister(monkeypatch, tmp_path, payload, calls)
    result = core.list_screen_sources()
    assert calls == [[str(binary)]] and result["ok"]
    assert result["displays"][0] == {"id": "display:1", "kind": "display", "display_index": 1,
                                     "label": "Display 1 (2560×1440)", "width": 2560, "height": 1440}
    assert [d["id"] for d in result["displays"]] == ["display:1", "display:2"]
    assert result["windows"][0] == {"id": "window:78274", "kind": "window", "window_id": 78274,
                                    "owner": "Google Chrome", "title": "Kanban",
                                    "label": "Google Chrome · Kanban"}
    assert [(w["window_id"], w["label"]) for w in result["windows"][1:]] == [(2, "Finder"), (3, "Notes")]


def test_list_screen_sources_caps_windows(monkeypatch, tmp_path):
    _fake_lister(monkeypatch, tmp_path, {"displays": [{"width": 1, "height": 1}],
                                         "windows": [_window(i) for i in range(1, 50)]})
    windows = core.list_screen_sources()["windows"]
    assert len(windows) == 30 and windows[-1]["window_id"] == 30


def test_list_screen_sources_uses_script_without_binary(monkeypatch, tmp_path):
    calls = []
    _fake_lister(monkeypatch, tmp_path, {"displays": [{"width": 10, "height": 10}], "windows": []}, calls)
    monkeypatch.setattr(core, "_LIST_BINARY", tmp_path / "missing")
    monkeypatch.setattr(core, "_SWIFT_TOOLCHAINS", (str(tmp_path),))
    assert core.list_screen_sources()["ok"]
    assert calls == [["/usr/bin/swift", str(core._LIST_SCRIPT)]]


def test_list_screen_sources_falls_back_to_main_display(monkeypatch, tmp_path):
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "_LIST_BINARY", tmp_path / "missing")
    monkeypatch.setattr(core, "_SWIFT_TOOLCHAINS", ())
    monkeypatch.setattr(core.subprocess, "run", lambda *a, **k: pytest.fail("nothing to run"))
    result = core.list_screen_sources()
    assert result["ok"] and result["windows"] == []
    assert [(d["id"], d["label"]) for d in result["displays"]] == [("display:1", "Display 1")]


def test_list_screen_sources_off_macos(monkeypatch):
    monkeypatch.setattr(core.sys, "platform", "linux")
    result = core.list_screen_sources()
    assert not result["ok"] and result["displays"] == result["windows"] == []


@pytest.mark.parametrize("failure", [subprocess.TimeoutExpired("x", 4),
                                     subprocess.CalledProcessError(1, "x"), FileNotFoundError()])
def test_capture_failure_is_clean(monkeypatch, failure):
    made = []

    def run(cmd, **kwargs):
        made.append(Path(cmd[-1]))
        made[-1].write_bytes(b"partial")
        raise failure

    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "screen_access", lambda: None)
    monkeypatch.setattr(core.subprocess, "run", run)
    result = core.capture_screen_frame()
    assert not result["ok"] and "Screen Recording" in result["error"]
    assert not made[0].exists()


def test_capture_without_permission_does_not_run(monkeypatch):
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "screen_access", lambda: False)
    monkeypatch.setattr(core.subprocess, "run", lambda *a, **k: pytest.fail("must not capture"))
    result = core.capture_screen_frame()
    assert not result["ok"] and "Screen Recording" in result["error"]


def test_capture_off_macos(monkeypatch):
    monkeypatch.setattr(core.sys, "platform", "linux")
    assert not core.capture_screen_frame()["ok"]


# ── routes and registration ─────────────────────────────────────────────────────────────────────

def test_routes(monkeypatch, config):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    api = _load("glive_inline_plugin_api", ROOT / "dashboard" / "plugin_api.py")
    # The previous revision can still exist in sys.modules during a hot remount.
    assert api.core is not core
    monkeypatch.setattr(api.core, "_read_config", lambda: config)
    monkeypatch.setattr(api.core, "_secret", lambda name: "")
    paths = {(method, route.path) for route in api.router.routes for method in route.methods}
    assert paths == {("GET", "/status"), ("GET", "/models"), ("POST", "/session"),
                     ("GET", "/profiles"), ("POST", "/log-turn"), ("GET", "/turn-origin"),
                     ("GET", "/screen-sources"), ("GET", "/screen-frame"), ("GET", "/settings"),
                     ("POST", "/settings"), ("GET", "/voices"),
                     ("POST", "/copy-settings"), ("POST", "/voice-preview"),
                     ("POST", "/overlay/state"), ("POST", "/overlay/annotate"),
                     ("POST", "/overlay/clear"), ("POST", "/overlay/stop"),
                     ("POST", "/overlay/action"), ("POST", "/overlay/open-accessibility")}
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    status = client.get("/status").json()
    assert status["key_found"] is False and "ok" in status["screen_capture"]
    assert status["settings"]["silence_duration_ms"] == 700
    assert client.get("/models").json()["ok"] is False
    assert client.post("/session", json={}).status_code == 412
    assert client.get("/settings").json()["settings"]["model"] == "gemini-4-live"
    assert client.post("/settings", json={"thinking_level": "max"}).status_code == 400

    seen = []
    monkeypatch.setattr(api.core, "capture_screen_frame", lambda *args: seen.append(args) or {"ok": True})
    monkeypatch.setattr(api.core, "list_screen_sources", lambda: {"ok": True, "displays": [], "windows": []})
    assert client.get("/screen-sources").json() == {"ok": True, "displays": [], "windows": []}
    client.get("/screen-frame")
    client.get("/screen-frame", params={"source": "window:5", "max_width": 99999, "quality": 1})
    client.get("/screen-frame", params={"max_width": 1, "quality": 100})
    assert seen == [(None, 1280, 82), ("window:5", 1920, 30), (None, 320, 95)]


def test_register_adds_cli_command():
    plugin = _load("glive_inline_plugin", ROOT / "__init__.py")
    seen = {}

    class Ctx:
        def register_cli_command(self, **kwargs):
            seen.update(kwargs)

    plugin.register(Ctx())
    assert seen["name"] == "gemini-live-inline"
    import argparse
    parser = argparse.ArgumentParser()
    seen["setup_fn"](parser)
    assert parser.parse_args(["doctor"]).func is seen["handler_fn"]


# ── result policy and log_all_turns ─────────────────────────────────────────────────────────────

def test_result_policy_summarizes_long_replies_and_still_delegates():
    text = _text(core.build_setup())
    for needle in ('starting "[Task result"', 'starting "[Spoken summary"', "at most 40 words", "approval requirements",
                   "No lead-in or filler", "call ask_hermes in the SAME turn",
                   "follow-up action still goes through ask_hermes"):
        assert needle in text


@pytest.mark.parametrize("mode", core.DELEGATION_MODES)
def test_result_policy_separates_acceptance_receipts_from_replies(mode):
    text = _text(core.build_setup(delegation_mode=mode))
    assert 'A pending tool response is only a receipt.' in text
    assert 'a short completed reply. Give the answer directly.' in text
    assert 'Do not summarize it' not in text
    assert "(or a tool response)" not in text


@pytest.mark.parametrize("mode", core.DELEGATION_MODES)
def test_policy_handles_background_kanban_updates_naturally(mode):
    text = _text(core.build_setup(delegation_mode=mode))
    for needle in ('A message starting "[Background Kanban update"', 'Unlike "[Task result"',
                   "do NOT read it verbatim or derail the current topic", "1 to 2 sentences",
                   "2 to 3 when consolidating several updates", "approval or decision",
                   "switch to it now or keep going"):
        assert needle in core._POLICY and needle in text


def test_log_all_turns_defaults_on(config, monkeypatch):
    assert core.DEFAULT_SETTINGS["log_all_turns"] is True
    assert core.load_settings()["log_all_turns"] is True
    written = {}
    monkeypatch.setattr(core, "_write_setting", written.__setitem__)
    assert core.save_settings({"log_all_turns": "off"})["ok"] and written == {"log_all_turns": False}
    manifest = (ROOT / "plugin.yaml").read_text()
    assert "  log_all_turns:\n    type: bool\n    default: true\n" in manifest


# ── profiles and transcript (real Hermes, temp home) ────────────────────────────────────────────

@pytest.fixture
def profile_secrets(monkeypatch):
    """Supply synthetic credentials to the host's scoped loader in memory."""
    from hermes_cli import profile_env

    by_home = {}
    monkeypatch.setattr(profile_env, "load_env_file", lambda path, **kwargs: by_home.get(Path(path).parent, {}).copy())
    return by_home


@pytest.fixture
def home(monkeypatch, tmp_path):
    """A throwaway Hermes root with one named profile, real config and secret reads."""
    pytest.importorskip("hermes_state")
    root = tmp_path / "hermes"
    for folder in (root, root / "profiles" / "alpha", root / "profiles" / "zz-scratch"):
        folder.mkdir(parents=True)
        (folder / "config.yaml").write_text("{}\n")
    import hermes_constants
    # A fixture inside ~/.hermes otherwise resolves to the real installation root.
    monkeypatch.setattr(hermes_constants, "_get_platform_default_hermes_home", lambda: root)
    monkeypatch.setenv("HERMES_HOME", str(root))
    assert hermes_constants.get_default_hermes_root() == root
    assert core.profile_home("alpha") == root / "profiles" / "alpha"
    for name in core.KEY_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(core, "_read_config", _REAL_READ_CONFIG)
    monkeypatch.setattr(core, "_secret", _REAL_SECRET)
    return root


def _new_chat(folder: Path, session_id: str) -> None:
    from hermes_state import SessionDB
    with SessionDB(db_path=folder / "state.db") as db:
        db.create_session(session_id, "desktop")


def _rows(folder: Path, session_id: str) -> list[tuple[str, str]]:
    import sqlite3
    with sqlite3.connect(folder / "state.db") as db:
        return db.execute("SELECT role, content FROM messages WHERE session_id = ? ORDER BY id",
                          (session_id,)).fetchall()


def test_log_voice_turn_writes_both_sides(home):
    _new_chat(home, "chat-1")
    assert core.log_voice_turn("chat-1", " what time is it ", "Half past nine.") == {"ok": True, "logged": 2}
    assert core.log_voice_turn("chat-1", "", "Still here.") == {"ok": True, "logged": 1}
    assert core.log_voice_turn("chat-1", "thanks", None) == {"ok": True, "logged": 1}
    assert _rows(home, "chat-1") == [("user", "what time is it"), ("assistant", "Half past nine."),
                                     ("assistant", "Still here."), ("user", "thanks")]
    from hermes_state import SessionDB
    with SessionDB(db_path=home / "state.db", read_only=True) as db:
        assert db.get_session("chat-1")["message_count"] == 4


def test_log_voice_turn_uses_the_named_profile(home):
    alpha = home / "profiles" / "alpha"
    _new_chat(home, "root-chat")
    _new_chat(alpha, "alpha-chat")
    assert core.log_voice_turn("alpha-chat", "hi", "hello", "alpha") == {"ok": True, "logged": 2}
    assert _rows(alpha, "alpha-chat") == [("user", "hi"), ("assistant", "hello")]
    assert _rows(home, "alpha-chat") == []
    assert not core.log_voice_turn("root-chat", "hi", "hello", "alpha")["ok"]
    assert _rows(home, "root-chat") == []


def test_log_voice_turn_refusals(home):
    assert core.log_voice_turn("chat-1", "hi", "")["error"] == "That chat is not saved yet."
    assert not (home / "state.db").exists()
    _new_chat(home, "chat-1")
    for args in (("", "hi", "yo"), (None, "hi", "yo"), ("chat-1", "  ", ""), ("chat-1", 3, None)):
        result = core.log_voice_turn(*args)
        assert result["ok"] is False and result["logged"] == 0 and result["error"]
    assert core.log_voice_turn("ghost", "hi", "yo") == {"ok": False, "logged": 0,
                                                        "error": "That chat is not saved yet."}
    assert core.log_voice_turn("chat-1", "hi", "yo", "../x")["ok"] is False
    assert _rows(home, "chat-1") == [] == _rows(home, "ghost")


def test_log_voice_turn_honours_the_setting(home):
    _new_chat(home, "chat-1")
    (home / "config.yaml").write_text(
        "plugins:\n  entries:\n    gemini-live-inline:\n      settings:\n        log_all_turns: false\n")
    assert core.log_voice_turn("chat-1", "hi", "yo") == {"ok": True, "logged": 0,
                                                         "skipped": "log_all_turns is off"}
    assert _rows(home, "chat-1") == []


def _fake_gateway(monkeypatch, chats: dict) -> None:
    """The two things the backend's chat gateway exposes that the turn log uses."""
    def ensure(chat):
        from hermes_state import SessionDB
        folder = Path(chat.get("profile_home") or os.environ["HERMES_HOME"])
        with SessionDB(db_path=folder / "state.db") as db:
            if db.get_session(chat["session_key"]) is None:
                db.create_session(chat["session_key"], "desktop")

    gateway = types.ModuleType("tui_gateway.server")
    gateway._sessions, gateway._ensure_session_db_row = chats, ensure
    monkeypatch.setitem(sys.modules, "tui_gateway.server", gateway)


def test_log_voice_turn_resolves_an_open_chat_by_runtime_id(home, monkeypatch):
    alpha = home / "profiles" / "alpha"
    _fake_gateway(monkeypatch, {"rt-1": {"session_key": "stored-1"},
                                "rt-2": {"session_key": "stored-2", "profile_home": str(alpha)}})
    # A chat voice is the first thing to touch: no store, no row.
    assert core.log_voice_turn("rt-1", "hi", "hello") == {"ok": True, "logged": 2}
    assert core.log_voice_turn("rt-1", "bye", "") == {"ok": True, "logged": 1}
    assert _rows(home, "stored-1") == [("user", "hi"), ("assistant", "hello"), ("user", "bye")]
    assert _rows(home, "rt-1") == []
    # The chat's own profile wins over the one the call was opened under.
    assert core.log_voice_turn("rt-2", "yo", "hey", "default") == {"ok": True, "logged": 2}
    assert _rows(alpha, "stored-2") == [("user", "yo"), ("assistant", "hey")]
    assert _rows(home, "stored-2") == []
    assert core.log_voice_turn("rt-unknown", "hi", "yo")["ok"] is False


def test_log_voice_turn_falls_back_to_the_stored_id_off_the_chats_backend(home, monkeypatch):
    alpha = home / "profiles" / "alpha"
    _new_chat(alpha, "alpha-stored")
    # This backend has no tui_gateway, or holds other chats: the runtime id names nothing here.
    monkeypatch.delitem(sys.modules, "tui_gateway.server", raising=False)
    assert core.log_voice_turn("rt-elsewhere", "hi", "hello", "alpha", "alpha-stored") == {"ok": True, "logged": 2}
    _fake_gateway(monkeypatch, {"rt-other": {"session_key": "other"}})
    assert core.log_voice_turn("rt-elsewhere", "bye", "", "alpha", " alpha-stored ") == {"ok": True, "logged": 1}
    assert _rows(alpha, "alpha-stored") == [("user", "hi"), ("assistant", "hello"), ("user", "bye")]
    # An open chat in this backend still wins over the stored id the client sent.
    _fake_gateway(monkeypatch, {"rt-here": {"session_key": "here-stored"}})
    assert core.log_voice_turn("rt-here", "yo", "", None, "alpha-stored") == {"ok": True, "logged": 1}
    assert _rows(home, "here-stored") == [("user", "yo")]
    assert core.log_voice_turn("rt-elsewhere", "hi", "yo", "alpha", "ghost")["error"] == "That chat is not saved yet."


def test_profile_status_and_settings_do_not_cross(home, monkeypatch, profile_secrets):
    alpha = home / "profiles" / "alpha"
    # The launch process has a key in its environment; alpha has none of its own.
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)
    assert core.status()["key_found"] is True
    assert core.status("default")["key_found"] is True
    assert core.status("alpha")["key_source"] == core.FALLBACK_KEY_SOURCE
    assert core.save_settings({"fallback_to_default_key": False}, "alpha")["ok"]
    assert core.status("alpha")["key_found"] is False
    profile_secrets[alpha] = {"GEMINI_LIVE_API_KEY": FAKE_AQ}
    assert core.status("alpha")["key_source"] == "GEMINI_LIVE_API_KEY"

    assert core.save_settings({"voice": "Puck"}, "alpha")["settings"]["voice"] == "Puck"
    assert core.settings_view("alpha")["settings"]["voice"] == "Puck"
    assert core.settings_view()["settings"]["voice"] == core.DEFAULT_VOICE
    assert "Puck" in (alpha / "config.yaml").read_text()
    assert "Puck" not in (home / "config.yaml").read_text()


def test_create_session_uses_the_profiles_key_and_settings(home, monkeypatch, profile_secrets):
    alpha = home / "profiles" / "alpha"
    profile_secrets[alpha] = {"GEMINI_API_KEY": FAKE_AQ}
    (alpha / "config.yaml").write_text("voice:\n  instructions: You are Alpha.\n")
    sent = {}

    def fake(url, key, body=None):
        sent.update(key=key, body=body)
        return {"name": "auth_tokens/fake"}

    monkeypatch.setattr(core, "_google_request", fake)
    core.create_session({"profile": "alpha"})
    matched_fixture_key = sent["key"] == FAKE_AQ
    assert matched_fixture_key
    assert _text(sent["body"]["bidiGenerateContentSetup"]).split("\n\n")[1] == "You are Alpha."
    with pytest.raises(core.GeminiApiError) as missing:
        core.create_session({})
    assert missing.value.status == 412


@pytest.mark.parametrize("name", ["../x", "Alpha", "a/b", "alpha\n", "-x", ".deleted", "x" * 65, 7])
def test_invalid_profile_ids_are_rejected(name):
    with pytest.raises(core.GeminiApiError) as err:
        core.status(name)
    assert err.value.status == 400


def test_unknown_or_deleted_profile_is_rejected(home):
    with pytest.raises(core.GeminiApiError) as unknown:
        core.settings_view("nobody")
    assert unknown.value.status == 404
    (home / "profiles" / ".deleted").mkdir()
    (home / "profiles" / ".deleted" / "alpha").write_text("")
    with pytest.raises(core.GeminiApiError) as gone:
        core.save_settings({"voice": "Puck"}, "alpha")
    assert gone.value.status == 404


def test_list_profiles(home, profile_secrets):
    alpha = home / "profiles" / "alpha"
    (alpha / "plugins" / core.PLUGIN_ID).mkdir(parents=True)
    (alpha / "plugins" / core.PLUGIN_ID / "plugin.yaml").write_text("name: x\n")
    (alpha / "config.yaml").write_text("plugins:\n  enabled: [gemini-live-inline]\n")
    profile_secrets[alpha] = {"GOOGLE_API_KEY": FAKE_KEY}
    (alpha / "profile.yaml").write_text("display_name: Alpha Bot\n")
    result = core.list_profiles()
    assert result["ok"] and FAKE_KEY not in str(result)
    assert result["profiles"] == [
        {"name": "default", "display_name": "default", "installed": False, "enabled": False,
         "key_found": False, "key_source": ""},
        {"name": "alpha", "display_name": "Alpha Bot", "installed": True, "enabled": True,
         "key_found": True, "key_source": "GOOGLE_API_KEY"},
    ]


def test_profile_routes(home):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    api = _load("glive_inline_profile_api", ROOT / "dashboard" / "plugin_api.py")
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    assert [p["name"] for p in client.get("/profiles").json()["profiles"]] == ["default", "alpha"]
    for path in ("/status", "/settings"):
        assert client.get(path, params={"profile": "alpha"}).status_code == 200
        assert client.get(path, params={"profile": "../x"}).status_code == 400
        assert client.get(path, params={"profile": "nobody"}).status_code == 404
    saved = client.post("/settings", json={"voice": "Puck", "profile": "alpha"}).json()
    assert saved["saved"] == ["voice"] and saved["ignored"] == []
    assert client.post("/settings", params={"profile": "alpha"}, json={"voice": "Zephyr"}).status_code == 200
    assert client.get("/settings", params={"profile": "alpha"}).json()["settings"]["voice"] == "Zephyr"
    assert client.post("/session", json={"profile": "../x"}).status_code == 400
    assert client.post("/session", params={"profile": "nobody"}, json={}).status_code == 404

    _new_chat(home / "profiles" / "alpha", "chat-9")
    turn = {"session_id": "chat-9", "user_text": "hi", "assistant_text": "yo"}
    assert client.post("/log-turn", params={"profile": "alpha"}, json=turn).json() == {"ok": True, "logged": 2}
    unsaved = client.post("/log-turn", json=turn)
    assert unsaved.status_code == 200 and unsaved.json()["ok"] is False


def test_session_identity_belongs_to_the_called_profile(home, monkeypatch, profile_secrets):
    (home / "profile.yaml").write_text("display_name: Main Assistant\n")
    (home / "SOUL.md").write_text("Main soul.")
    alpha = home / "profiles" / "alpha"
    (alpha / "SOUL.md").write_text("Alpha soul.")
    profile_secrets[home] = profile_secrets[alpha] = {"GEMINI_API_KEY": FAKE_KEY}
    sent = []
    monkeypatch.setattr(core, "_google_request",
                        lambda url, key, body=None: sent.append(body) or {"name": "auth_tokens/fake"})
    core.create_session({"profile": "alpha"})
    text = _text(sent[-1]["bidiGenerateContentSetup"])
    assert text.startswith("You are alpha,") and "Alpha soul." in text  # unnamed: the folder name
    assert "Main Assistant" not in text and "Main soul." not in text
    (alpha / "profile.yaml").write_text("display_name: Alpha Bot\n")
    core.create_session({"profile": "alpha"})
    assert _text(sent[-1]["bidiGenerateContentSetup"]).startswith("You are Alpha Bot,")
    core.create_session({"profile": "default"})
    text = _text(sent[-1]["bidiGenerateContentSetup"])
    assert text.startswith("You are Main Assistant,") and "Main soul." in text and "Alpha soul." not in text


# ── full per-profile settings ───────────────────────────────────────────────────────────────────

NEW_DEFAULTS = {"delegation_mode": "engine_first", "default_video_mode": "off",
                "default_rant_lock": False, "settle_ms": 200, "video_fps": 1.0,
                "screen_max_width": 1280, "screen_quality": 82, "fallback_to_default_key": True}


def test_new_settings_defaults_reach_status_and_settings():
    for view in (core.load_settings(), core.status()["settings"], core.settings_view()["settings"]):
        assert view == core.DEFAULT_SETTINGS
        assert {key: view[key] for key in NEW_DEFAULTS} == NEW_DEFAULTS
    view = core.settings_view()
    assert view["choices"]["delegation_mode"] == ["engine_first", "balanced"]
    assert view["choices"]["default_video_mode"] == ["off", "screen", "webcam"]
    assert view["ranges"]["settle_ms"] == [150, 1500]


def test_manifest_matches_the_schema():
    try:
        from hermes_yaml import safe_load
    except ImportError:
        safe_load = pytest.importorskip("yaml").safe_load
    schema = safe_load((ROOT / "plugin.yaml").read_text())["config_schema"]
    assert {key: entry["default"] for key, entry in schema.items() if key != "api_key"} == core.DEFAULT_SETTINGS
    for key in ("delegation_mode", "default_video_mode", "thinking_level"):
        assert schema[key]["default"] in schema[key]["choices"]
        assert all(isinstance(choice, str) for choice in schema[key]["choices"])


@pytest.mark.parametrize("key,given,expected", [
    ("settle_ms", 0, 150), ("settle_ms", "700", 700), ("settle_ms", 9000, 1500), ("settle_ms", 450.9, 450),
    ("video_fps", 0.1, 0.5), ("video_fps", "1.5", 1.5), ("video_fps", 60, 2.0),
    ("screen_max_width", 1, 640), ("screen_max_width", 4000, 1920),
    ("screen_quality", 1, 40), ("screen_quality", 100, 95),
])
def test_numeric_settings_are_clamped(config, monkeypatch, key, given, expected):
    written = {}
    monkeypatch.setattr(core, "_write_setting", written.__setitem__)
    assert core.save_settings({key: given})["ok"] and written == {key: expected}
    assert type(written[key]) is type(core.DEFAULT_SETTINGS[key])
    _settings_in(config, **{key: given})
    assert core.load_settings()[key] == expected


@pytest.mark.parametrize("patch", [
    {"delegation_mode": "always"}, {"default_video_mode": "tv"}, {"default_rant_lock": "maybe"},
    {"settle_ms": "fast"}, {"settle_ms": True}, {"video_fps": "nan"}, {"screen_quality": [80]},
    {"fallback_to_default_key": 2},
])
def test_bad_values_are_refused(monkeypatch, patch):
    monkeypatch.setattr(core, "_write_setting", lambda *a: pytest.fail("must not write"))
    assert not core.save_settings(patch)["ok"]


def test_bare_yaml_off_is_the_off_video_mode(config):
    _settings_in(config, default_video_mode=False)
    assert core.load_settings()["default_video_mode"] == "off"


def test_delegation_mode_changes_the_instruction(config):
    first = _text(core.build_setup())
    assert "Delegating (engine first)" in first and "Delegating (balanced)" not in first
    assert "however small" in first and "{delegation}" not in first
    _settings_in(config, delegation_mode="balanced")
    balanced = _text(core.build_setup())
    assert "Delegating (balanced)" in balanced and "Answer directly, without delegating" in balanced
    assert "however small" not in balanced
    for text in (first, balanced):
        assert "ask_hermes in the SAME turn" in text and "No backchannels" in text
        assert "Google Search: you may" not in text
    assert "Delegating (engine first)" in _text(core.build_setup(delegation_mode="engine_first"))
    assert "Google Search: you may" in _text(core.build_setup(google_search=True))

def test_engine_first_never_troubleshoots_on_its_own(config):
    first = _text(core.build_setup())
    for needle in ("Never give troubleshooting advice", "command line instructions", "technical guesses",
                   "next steps on your own", "Call ask_hermes, or steer_hermes if a task is running",
                   "didn't work, failed or errored", "pasted, ran or tried", "corrects what happened",
                   "reacts to ongoing work", "Answer directly ONLY for pure greetings and small talk",
                   "to repeat what was just said in this call", "currently visible on screen or camera",
                   "failed command you can see is not a plain question"):
        assert needle in first
    assert "repeat or clarify" not in first
    _settings_in(config, delegation_mode="balanced")
    assert "Never give troubleshooting advice" not in _text(core.build_setup())


def test_visual_context_is_omitted_without_shared_video():
    declarations = core.build_setup()["tools"][0]["functionDeclarations"]
    described = [d["parameters"]["properties"]["visual_context"]["description"]
                 for d in declarations if "visual_context" in d.get("parameters", {}).get("properties", {})]
    assert len(described) == 2
    for text in described:
        assert ("Only include when screen or webcam is actively shared and visually relevant; omit this "
                "field when no video is shared (never pass 'None' or 'N/A').") in text
    assert all("visual_context" not in d["parameters"].get("required", [])
               for d in declarations if "parameters" in d)
    assert "With no video shared, leave the field out." in _text(core.build_setup())


def test_session_returns_saved_settings_and_default_rant_lock(config, monkeypatch):
    sent = []
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_google_request",
                        lambda url, key, body=None: sent.append(body) or {"name": "auth_tokens/fake"})
    saved = {"delegation_mode": "balanced", "default_video_mode": "screen", "default_rant_lock": True,
             "settle_ms": 600, "video_fps": 2.0, "screen_max_width": 1600, "screen_quality": 70,
             "fallback_to_default_key": False, "silence_duration_ms": 2200, "google_search": True,
             "instructions": "Be brief.", "voice": "Puck"}
    _settings_in(config, **saved)
    session = core.create_session({})
    assert {key: session[key] for key in saved} == saved
    assert session["rant_lock"] is True
    rtc = sent[-1]["bidiGenerateContentSetup"]["realtimeInputConfig"]
    assert rtc["automaticActivityDetection"] == {"disabled": True}
    assert core.create_session({"rant_lock": False})["rant_lock"] is False
    assert FAKE_KEY not in str(session)


# ── default profile key fallback ────────────────────────────────────────────────────────────────

def test_named_bot_borrows_the_default_key(home, monkeypatch, profile_secrets):
    alpha = home / "profiles" / "alpha"
    profile_secrets[home] = {"GEMINI_API_KEY": FAKE_KEY}
    for view in (core.status("alpha"), core.settings_view("alpha")):
        assert view["key_source"] == "default profile fallback" and FAKE_KEY not in str(view)
    assert core.status("default")["key_source"] == "GEMINI_API_KEY"
    rows = {row["name"]: row["key_source"] for row in core.list_profiles()["profiles"]}
    assert rows == {"default": "GEMINI_API_KEY", "alpha": "default profile fallback"}

    used = []
    monkeypatch.setattr(core, "_google_request",
                        lambda url, key, body=None: used.append(key) or {"name": "auth_tokens/fake"})
    session = core.create_session({"profile": "alpha"})
    borrowed = used == [FAKE_KEY]
    assert borrowed and FAKE_KEY not in str(session)

    profile_secrets[alpha] = {"GEMINI_LIVE_API_KEY": FAKE_AQ}
    assert core.status("alpha")["key_source"] == "GEMINI_LIVE_API_KEY"
    profile_secrets.pop(alpha)
    (alpha / "config.yaml").write_text(
        "plugins:\n  entries:\n    gemini-live-inline:\n      settings:\n        fallback_to_default_key: false\n")
    assert core.status("alpha")["key_found"] is False
    with pytest.raises(core.GeminiApiError) as missing:
        core.create_session({"profile": "alpha"})
    assert missing.value.status == 412


def test_fallback_when_the_process_is_the_named_bot(home, monkeypatch, profile_secrets):
    profile_secrets[home] = {"GEMINI_API_KEY": FAKE_KEY}
    monkeypatch.setenv("HERMES_HOME", str(home / "profiles" / "alpha"))
    assert core.status()["key_source"] == "default profile fallback"


def test_no_key_anywhere(home):
    for name in ("default", "alpha"):
        assert core.status(name)["key_found"] is False and core.status(name)["key_source"] == ""


# ── saving the key ──────────────────────────────────────────────────────────────────────────────

def test_copy_settings_copies_everything_but_secrets(home, profile_secrets):
    alpha = home / "profiles" / "alpha"
    (home / "config.yaml").write_text(
        "plugins:\n  entries:\n    gemini-live-inline:\n      settings:\n"
        f"        api_key: {FAKE_KEY}\n        voice: Puck\n        delegation_mode: balanced\n"
        "        settle_ms: 700\n        instructions: Be brief.\n")
    profile_secrets[home] = {"GEMINI_LIVE_API_KEY": FAKE_AQ}
    (alpha / "config.yaml").write_text("voice:\n  instructions: You are Alpha.\n")
    result = core.copy_settings("default", "alpha")
    assert result["ok"] and result["from_profile"] == "default" and result["to_profile"] == "alpha"
    assert sorted(result["saved"]) == sorted(core.DEFAULT_SETTINGS)
    assert result["settings"] == core.settings_view("default")["settings"]
    written = (alpha / "config.yaml").read_text()
    assert "You are Alpha." in written and "api_key:" not in written
    assert FAKE_KEY not in written + str(result) and FAKE_AQ not in written + str(result)
    assert not (alpha / ".env").exists()
    assert core.settings_view("alpha")["settings"]["voice"] == "Puck"


@pytest.mark.parametrize("source,target,status", [
    ("default", "default", 400), ("", "alpha", 400), ("default", None, 400), ("current", "alpha", 400),
    ("nobody", "alpha", 404), ("default", "nobody", 404), ("../x", "alpha", 400),
])
def test_copy_settings_refusals(home, source, target, status):
    with pytest.raises(core.GeminiApiError) as err:
        core.copy_settings(source, target)
    assert err.value.status == status
    assert (home / "profiles" / "alpha" / "config.yaml").read_text() == "{}\n"


# ── voices and models ───────────────────────────────────────────────────────────────────────────

def test_curated_voices(monkeypatch):
    monkeypatch.setattr(core, "_google_request", lambda *a, **k: pytest.fail("no key, no call"))
    result = core.list_voices()
    assert result["ok"] and result["source"] == "curated"
    ids = [voice["id"] for voice in result["voices"]]
    assert len(ids) == len(set(ids)) == 30
    assert {"Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr", "Laomedeia"} <= set(ids)


def test_google_voices_page_and_cache_per_key(monkeypatch):
    key, clock, urls = [FAKE_KEY], [1000.0], []

    def fake(url, api_key, body=None):
        urls.append(url)
        if "page_token" not in url:
            return {"voices": [{"id": "aa-extra", "display_name": "Extra", "gender": "female"}, "junk",
                               {"id": "bad id"}], "next_page_token": "p2"}
        return {"voices": [{"id": "Kore", "description": "Firm", "language_code": "en-US"}]}

    monkeypatch.setattr(core, "_secret", lambda name: key[0])
    monkeypatch.setattr(core, "_google_request", fake)
    monkeypatch.setattr(core.time, "monotonic", lambda: clock[0])
    result = core.list_voices()
    assert result == {"ok": True, "source": "google", "voices": [
        {"id": "Kore", "label": "Kore", "description": "Firm", "language_code": "en-US"},
        {"id": "aa-extra", "label": "Extra", "gender": "female"}]}
    assert len(urls) == 2 and urls[0].startswith(core.VOICES_URL + "?type=prebuilt")
    assert "page_token=p2" in urls[1]
    clock[0] += 599
    assert core.list_voices() == result and len(urls) == 2
    key[0] = FAKE_AQ
    core.list_voices()
    assert len(urls) == 4
    clock[0] += 601
    core.list_voices()
    assert len(urls) == 6
    assert FAKE_KEY not in str(core._voice_cache) and FAKE_AQ not in str(core._voice_cache)


@pytest.mark.parametrize("reply", [core.GeminiApiError(403, "nope"), {"voices": []}, ["not", "a", "dict"]])
def test_voices_fall_back_and_are_not_cached(monkeypatch, reply):
    def fake(url, key, body=None):
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_google_request", fake)
    result = core.list_voices()
    assert result["source"] == "curated" and len(result["voices"]) == 30
    assert core._voice_cache == {}


# ── voice preview ───────────────────────────────────────────────────────────────────────────────

WAV = b"RIFF" + b"\x00" * 40 + b"sound"


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _interaction(raw: bytes = WAV, mime: str = "audio/wav") -> dict:
    """The shape raw REST returns for ``gemini-3.8-flash-tts``."""
    return {"status": "completed", "object": "interaction", "steps": [
        {"type": "model_output", "content": [{"type": "audio", "mime_type": mime, "data": _b64(raw)}]}]}


def _fake_tts(monkeypatch, reply=None, module=core) -> list:
    calls = []

    def fake(url, key, body=None):
        calls.append((url, key, body))
        if isinstance(reply, Exception):
            raise reply
        return _interaction() if reply is None else reply

    monkeypatch.setattr(module, "_google_request", fake)
    return calls


def test_voice_preview_request_and_cache(monkeypatch):
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_bot_name", lambda home: "")
    calls = _fake_tts(monkeypatch)
    first = core.preview_voice("Kore")
    assert first == {"ok": True, "voice": "Kore", "mime_type": "audio/wav",
                     "data_url": f"data:audio/wav;base64,{_b64(WAV)}", "cached": False, "prerecorded": False}
    assert calls == [(core.API_ROOT + "/v1beta/interactions", FAKE_KEY, {
        "model": "gemini-3.8-flash-tts",
        "input": [{"type": "user_input", "content": [{
            "type": "text", "text": "Hey, this is Kore. Ready whenever you want to talk.",
            "annotations": [{"type": "speech_metadata", "style": "natural and conversational"}]}]}],
        "response_format": {"type": "audio"},
        "generation_config": {"speech_config": [{"voice": "Kore"}]}})]
    assert core.preview_voice("Kore") == {**first, "cached": True} and len(calls) == 1
    # Other words are another recording, never the cached default line.
    assert core.preview_voice("Kore", text="  Testing \n one two ")["cached"] is False
    assert calls[1][2]["input"][0]["content"][0]["text"] == "Testing one two"
    core.preview_voice("Kore", text="x" * 5000)
    assert len(calls[2][2]["input"][0]["content"][0]["text"]) == 300
    core.preview_voice("voice_abc123")
    assert calls[3][2]["input"][0]["content"][0]["text"].startswith("Hey, this is how I sound.")
    monkeypatch.setattr(core, "_secret", lambda name: "")
    with pytest.raises(core.GeminiApiError) as missing:
        core.preview_voice("Kore")
    assert missing.value.status == 412


def test_preview_cache_is_per_profile_with_shared_key_and_display_name(home, monkeypatch, profile_secrets):
    profile_secrets[home] = {"GEMINI_API_KEY": FAKE_KEY}
    monkeypatch.setattr(core, "_bot_name", lambda home: "Demo")
    calls = _fake_tts(monkeypatch)
    assert not core.preview_voice("Kore", "default")["cached"]
    assert not core.preview_voice("Kore", "alpha")["cached"]
    assert core.preview_voice("Kore", "alpha")["cached"]
    assert len(calls) == 2


def test_voice_preview_cache_drops_the_least_recently_played(monkeypatch):
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_bot_name", lambda home: "")
    calls = _fake_tts(monkeypatch)
    for index in range(40):
        core.preview_voice(f"voice{index}")
    assert core.preview_voice("voice0")["cached"] is True
    core.preview_voice("voice40")
    assert len(core._VOICE_PREVIEW_CACHE) == core.PREVIEW_CACHE_MAX == 40
    assert core.preview_voice("voice0")["cached"] is True and len(calls) == 41
    assert core.preview_voice("voice1")["cached"] is False and len(calls) == 42


@pytest.mark.parametrize("mime,rate", [("audio/pcm", 24000), ("audio/L16;codec=pcm;rate=16000", 16000),
                                       ("", 24000)])
def test_voice_preview_wraps_raw_pcm_in_wav(monkeypatch, mime, rate):
    pcm = b"\x01\x02" * 100
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    _fake_tts(monkeypatch, _interaction(pcm, mime))
    result = core.preview_voice("Kore")
    assert result["mime_type"] == "audio/wav"
    raw = base64.b64decode(result["data_url"].removeprefix("data:audio/wav;base64,"))
    assert len(raw) == 44 + len(pcm) and raw[44:] == pcm
    with wave.open(io.BytesIO(raw)) as audio:
        assert (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) == (rate, 1, 2)
        assert audio.readframes(audio.getnframes()) == pcm


@pytest.mark.parametrize("mime", ["audio/mpeg", "audio/ogg"])
def test_voice_preview_keeps_compressed_audio(monkeypatch, mime):
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    _fake_tts(monkeypatch, _interaction(b"ID3compressed", mime))
    result = core.preview_voice("Kore")
    assert result["mime_type"] == mime
    assert result["data_url"] == f"data:{mime};base64,{_b64(b'ID3compressed')}"


@pytest.mark.parametrize("reply", [
    {"output_audio": {"data": _b64(WAV), "mime_type": "audio/wav"}},
    {"outputs": [{"type": "text", "text": "hi"}, {"type": "audio", "data": _b64(WAV), "mime_type": "audio/wav"}]},
    {"steps": [{"type": "model_output",
                "content": [{"inline_data": {"data": _b64(WAV), "mime_type": "audio/wav"}}]}]},
])
def test_voice_preview_reads_other_response_shapes(monkeypatch, reply):
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    _fake_tts(monkeypatch, reply)
    assert core.preview_voice("Kore")["data_url"] == f"data:audio/wav;base64,{_b64(WAV)}"


@pytest.mark.parametrize("voice,text", [(None, None), ("", None), ("bad voice", None), ("../x", None),
                                        ("Kore\n", None), ("a" * 200, None), (["Kore"], None), ("Kore", 5)])
def test_voice_preview_rejects_bad_input(monkeypatch, voice, text):
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    calls = _fake_tts(monkeypatch)
    with pytest.raises(core.GeminiApiError) as err:
        core.preview_voice(voice, text=text)
    assert err.value.status == 400 and not calls


@pytest.mark.parametrize("reply", [
    core.GeminiApiError(401, f"bad key {FAKE_KEY}"),
    {"steps": []},
    ["not", "a", "dict"],
    _interaction(mime="audio/x;\"><script>") | {"steps": [{"type": "model_output", "content": [
        {"type": "audio", "mime_type": "text/html", "data": _b64(b"<p>")}]}]},
    {"output_audio": {"data": "abc", "mime_type": "audio/wav"}},
    {"output_audio": {"data": "!!!!", "mime_type": "audio/pcm"}},
])
def test_voice_preview_failures_are_clean_and_not_cached(monkeypatch, reply):
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    _fake_tts(monkeypatch, reply)
    with pytest.raises(core.GeminiApiError) as err:
        core.preview_voice("Kore")
    assert err.value.status == 502 and FAKE_KEY not in str(err.value)
    assert not core._VOICE_PREVIEW_CACHE


def test_voice_preview_needs_a_key(monkeypatch):
    calls = _fake_tts(monkeypatch)
    with pytest.raises(core.GeminiApiError) as err:
        core.preview_voice("Kore")
    assert err.value.status == 412 and not calls


def test_voice_preview_route_uses_the_profiles_name_and_key(home, monkeypatch, caplog, profile_secrets):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    caplog.set_level("DEBUG")
    # This bare app binds no scope for its own profile: its key is in the process env, as after startup.
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)
    profile_secrets[home / "profiles" / "alpha"] = {"GEMINI_API_KEY": FAKE_AQ}
    (home / "profiles" / "alpha" / "profile.yaml").write_text("display_name: Alpha\n")
    api = _load("glive_inline_preview_api", ROOT / "dashboard" / "plugin_api.py")
    monkeypatch.setattr(api.core, "_PREVIEW_ASSETS_DIR", core._PREVIEW_ASSETS_DIR)
    calls = _fake_tts(monkeypatch, module=api.core)
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)

    named = client.post("/voice-preview", json={"voice": "Puck", "profile": "alpha"})
    assert named.status_code == 200 and named.json()["cached"] is False
    again = client.post("/voice-preview", params={"profile": "alpha"}, json={"voice": "Puck"})
    assert again.json()["cached"] is True
    own = client.post("/voice-preview", json={"voice": "Puck"})
    assert own.json()["cached"] is False
    assert [(key, body["input"][0]["content"][0]["text"].split(".")[0]) for _, key, body in calls] == [
        (FAKE_AQ, "Hey, this is Alpha"), (FAKE_KEY, "Hey, this is Puck")]
    assert client.post("/voice-preview", json={"voice": "bad voice"}).status_code == 400
    assert client.post("/voice-preview", json={"voice": "Puck", "profile": "nobody"}).status_code == 404
    replies = named.text + again.text + own.text + caplog.text
    assert FAKE_KEY not in replies and FAKE_AQ not in replies


# ── bundled previews ────────────────────────────────────────────────────────────────────────────

CLIP = b"ID3bundled-sample"


def _clip(name: str, raw: bytes = CLIP) -> Path:
    core._PREVIEW_ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    path = core._PREVIEW_ASSETS_DIR / f"{name}.mp3"
    path.write_bytes(raw)
    return path


def test_all_curated_voices_ship_with_offline_previews(monkeypatch):
    folder = ROOT / "assets" / "voice-previews"
    assert _REAL_PREVIEW_ASSETS == folder
    monkeypatch.setattr(core, "_PREVIEW_ASSETS_DIR", folder)

    def unexpected(*args, **kwargs):
        pytest.fail("Bundled playback attempted credential or network access")

    monkeypatch.setattr(core, "resolve_api_key", unexpected)
    monkeypatch.setattr(core, "_secret", unexpected)
    monkeypatch.setattr(core.urllib.request, "urlopen", unexpected)
    names = {name for name, _ in core.CURATED_VOICES}
    assert len(names) == len(core.CURATED_VOICES) == 30
    assert {p.name for p in folder.glob("*.mp3")} == {f"{name}.mp3" for name in names}
    for name in sorted(names):
        audio = (folder / f"{name}.mp3").read_bytes()
        assert len(audio) > 2048, name
        preview = core.preview_voice(name)
        assert preview["prerecorded"] is True, name
        assert preview["data_url"] == f"data:audio/mpeg;base64,{_b64(audio)}", name


def test_bundled_preview_needs_no_key_and_makes_no_call(monkeypatch):
    path = _clip("Kore")
    monkeypatch.setattr(core.urllib.request, "urlopen", lambda *a, **k: pytest.fail("no HTTP"))
    calls = _fake_tts(monkeypatch)
    expected = {"ok": True, "voice": "Kore", "mime_type": "audio/mpeg",
                "data_url": f"data:audio/mpeg;base64,{_b64(CLIP)}", "cached": True, "prerecorded": True}
    assert core.resolve_api_key() == ("", "")
    assert core.preview_voice("Kore") == expected
    with monkeypatch.context() as patch:  # a repeat click comes from memory
        patch.setattr(Path, "read_bytes", lambda self: pytest.fail("read again"))
        assert core.preview_voice("Kore", text="   ") == expected
    path.write_bytes(b"ID3a-new-take")
    assert core.preview_voice("Kore")["data_url"].endswith(_b64(b"ID3a-new-take"))
    assert not calls and not core._VOICE_PREVIEW_CACHE


def test_custom_voice_or_text_still_uses_live_tts(monkeypatch):
    _clip("Kore")
    _clip("Puck", b"")  # an empty file is not a recording
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_bot_name", lambda home: "")
    calls = _fake_tts(monkeypatch)
    for voice, text in (("voice_abc123", None), ("Kore", "say this"), ("Puck", None)):
        result = core.preview_voice(voice, text=text)
        assert result["prerecorded"] is False and result["mime_type"] == "audio/wav"
    assert len(calls) == 3


@pytest.mark.parametrize("voice", ["../secret", "..", "a/../../secret", "/etc/passwd", "Kore.mp3",
                                   "..\\secret", "Kore\x00"])
def test_preview_path_traversal_is_rejected(monkeypatch, voice):
    _clip("Kore")
    (core._PREVIEW_ASSETS_DIR.parent / "secret.mp3").write_bytes(b"ID3outside")
    calls = _fake_tts(monkeypatch)
    with pytest.raises(core.GeminiApiError) as err:
        core.preview_voice(voice)
    assert err.value.status == 400 and not calls


def test_preview_link_out_of_the_assets_folder_is_not_served(monkeypatch):
    _clip("Kore")
    outside = core._PREVIEW_ASSETS_DIR.parent / "secret.mp3"
    outside.write_bytes(b"ID3outside")
    (core._PREVIEW_ASSETS_DIR / "Puck.mp3").symlink_to(outside)
    calls = _fake_tts(monkeypatch)
    with pytest.raises(core.GeminiApiError) as err:
        core.preview_voice("Puck")
    assert err.value.status == 412 and not calls


# ── profile folders ─────────────────────────────────────────────────────────────────────────────

def _profile_tree(root: Path) -> Path:
    profiles = root / "profiles"
    for name, marker in (("alpha", "config.yaml"), ("beta", "profile.yaml"), ("gamma", "SOUL.md"),
                         ("delta", "profile.yaml"), ("gone", "config.yaml"), ("Bad Name", "config.yaml"),
                         ("default", "config.yaml"), ("ghost", "notes.txt")):
        (profiles / name).mkdir(parents=True)
        (profiles / name / marker).write_text("{}\n")
    (profiles / "a-file").write_text("")
    (profiles / ".deleted").mkdir()
    (profiles / ".deleted" / "gone").write_text("deleted\n")
    (root / "profile.yaml").write_text('display_name: "  Main assistant  "\n')
    (profiles / "beta" / "profile.yaml").write_text("ui_meta:\n  hermes-bots:\n    title: Night shift\n")
    (profiles / "delta" / "profile.yaml").write_text("display_name: [unclosed\n")
    return profiles


def test_profile_listing_and_labels(monkeypatch, isolated_home):
    profiles = _profile_tree(isolated_home)
    monkeypatch.setitem(sys.modules, "hermes_cli.profiles", None)  # nothing private is needed
    assert core._profile_names(isolated_home) == ["default", "alpha", "beta", "delta", "gamma"]
    assert core._profile_label(isolated_home) == "Main assistant"
    assert core._profile_label(profiles / "beta") == "Night shift"
    assert core._profile_label(profiles / "alpha") == core._profile_label(profiles / "delta") == ""
    assert core._bot_name(profiles / "beta") == "Night shift"
    assert core._profile_names(isolated_home / "nowhere") == ["default"]


def test_profile_listing_matches_hermes(isolated_home):
    hermes = pytest.importorskip("hermes_cli.profiles")
    profiles = _profile_tree(isolated_home)
    assert core._profile_names(isolated_home) == hermes.list_profile_names()
    for folder in (isolated_home, *(profiles / name for name in ("alpha", "beta", "delta"))):
        meta = hermes.read_profile_meta(folder)
        assert core._profile_label(folder) == (meta.get("display_name") or meta.get("bot_title") or "")


# ── new routes ──────────────────────────────────────────────────────────────────────────────────

def test_new_routes(home, monkeypatch, caplog, profile_secrets):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    caplog.set_level("DEBUG")
    api = _load("glive_inline_new_api", ROOT / "dashboard" / "plugin_api.py")
    used = []
    monkeypatch.setattr(api.core, "_google_request",
                        lambda url, key, body=None: used.append(key) or {"voices": [{"id": "Puck"}]})
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    replies = []

    def post(path, **kwargs):
        replies.append(client.post(path, **kwargs))
        return replies[-1]

    assert post("/api-key", json={"profile": "alpha", "api_key": FAKE_AQ}).status_code == 404
    assert not (home / "profiles" / "alpha" / ".env").exists() and not (home / ".env").exists()
    profile_secrets[home / "profiles" / "alpha"] = {"GEMINI_LIVE_API_KEY": FAKE_AQ}
    assert client.get("/voices", params={"profile": "alpha"}).json()["source"] == "google"
    assert client.get("/voices").json()["source"] == "curated"
    assert client.get("/voices", params={"profile": "nobody"}).status_code == 404
    monkeypatch.setattr(api.core, "list_live_models", lambda key: used.append(key) or [{"id": "m", "label": "m"}])
    assert client.get("/models", params={"profile": "alpha"}).json()["ok"] is True
    assert client.get("/models").json()["ok"] is False
    routed = used == [FAKE_AQ, FAKE_AQ]
    assert routed

    assert all(FAKE_AQ not in reply.text for reply in replies) and FAKE_AQ not in caplog.text

    assert client.post("/settings", json={"screen_max_width": 800, "screen_quality": 50}).status_code == 200
    copied = post("/copy-settings", json={"from_profile": "default", "to_profile": "alpha"})
    assert copied.status_code == 200 and copied.json()["settings"]["screen_max_width"] == 800
    assert post("/copy-settings", json={"from_profile": "default"}).status_code == 400

    frames = []
    monkeypatch.setattr(api.core, "capture_screen_frame", lambda *args: frames.append(args) or {"ok": True})
    client.get("/screen-frame", params={"profile": "alpha"})
    client.get("/screen-frame", params={"profile": "alpha", "quality": 90})
    assert frames == [(None, 800, 50), (None, 800, 90)]


# ── screen overlay ──────────────────────────────────────────────────────────────────────────────

class _Lines:
    """A helper's stdout. ``emit`` returns once the reader thread has handled every line."""

    def __init__(self):
        self.queue: queue.Queue = queue.Queue()

    def __iter__(self):
        while True:
            line = self.queue.get()
            if line is None:
                self.queue.task_done()
                return
            yield line
            self.queue.task_done()

    def emit(self, *events):
        for event in events:
            self.queue.put(event if isinstance(event, str) else json.dumps(event) + "\n")
        self.queue.join()


class _Helper:
    """Stands in for the Popen of the Swift helper; no window is ever opened."""

    def __init__(self, command, hang=False, **kwargs):
        self.command, self.kwargs, self.hang = command, kwargs, hang
        self.stdout, self.stdin = _Lines(), self
        self.sent: list[dict] = []
        self.calls: list[str] = []
        self.code = None
        self.broken = self.closed = False

    def write(self, line):
        if self.broken:
            raise BrokenPipeError
        assert line.endswith("\n") and line.count("\n") == 1
        self.sent.append(json.loads(line))

    def flush(self):
        pass

    def close(self):
        self.closed = True

    def exit(self, code=0):
        self.code = code
        self.stdout.queue.put(None)

    def poll(self):
        return self.code

    def wait(self, timeout=None):
        if self.hang:
            raise subprocess.TimeoutExpired("screen-overlay", timeout)
        if self.code is None:
            self.exit()
        return self.code

    def terminate(self):
        self.calls.append("terminate")
        if not self.hang:
            self.exit(-15)

    def kill(self):
        self.calls.append("kill")
        self.hang = False
        self.exit(-9)


def _fake_helper(monkeypatch, module=core, **options) -> list:
    spawned: list[_Helper] = []

    def popen(command, **kwargs):
        spawned.append(_Helper(command, **options, **kwargs))
        return spawned[-1]

    monkeypatch.setattr(module.sys, "platform", "darwin")
    monkeypatch.setattr(module, "_ensure_overlay_binary", lambda: ["fake-overlay"])
    monkeypatch.setattr(module.subprocess, "Popen", popen)
    return spawned


def test_screen_overlay_setting_defaults_on_and_saves(config, monkeypatch):
    assert core.DEFAULT_SETTINGS["screen_overlay"] is True and core.load_settings()["screen_overlay"] is True

    def write(key, value):
        _settings_in(config, **{key: value})

    monkeypatch.setattr(core, "_write_setting", write)
    result = core.save_settings({"screen_overlay": "off"})
    assert result["ok"] and result["settings"]["screen_overlay"] is False
    assert core.load_settings()["screen_overlay"] is False
    assert core.settings_view()["settings"]["screen_overlay"] is False


@pytest.mark.parametrize("platform,supported", [("darwin", True), ("linux", False), ("win32", False)])
def test_overlay_support_reaches_status_and_session(monkeypatch, platform, supported):
    monkeypatch.setattr(core.sys, "platform", platform)
    monkeypatch.setattr(core, "screen_access", lambda: None)
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_google_request", lambda url, key, body=None: {"name": "auth_tokens/fake"})
    for view in (core.status(), core.create_session({})):
        assert view["overlay_supported"] is supported
    assert core.status()["settings"]["screen_overlay"] is True
    assert core.create_session({})["screen_overlay"] is True


@pytest.mark.parametrize("platform,enabled", [("darwin", True), ("darwin", False),
                                              ("linux", True), ("win32", True)])
def test_overlay_tools_and_policy_only_when_enabled_on_macos(config, monkeypatch, platform, enabled):
    monkeypatch.setattr(core.sys, "platform", platform)
    _settings_in(config, screen_overlay=enabled)
    setup = core.build_setup()
    names = [d["name"] for d in setup["tools"][0]["functionDeclarations"]]
    wanted = platform == "darwin" and enabled
    assert names == (["ask_hermes", "steer_hermes", "cancel_hermes"]
                     + (["annotate_screen", "clear_annotations"] if wanted else []))
    assert (core._OVERLAY_POLICY in _text(setup)) is wanted


def test_overlay_declarations_shape():
    assert [d["name"] for d in core.tool_declarations()] == ["ask_hermes", "steer_hermes", "cancel_hermes"]
    annotate, clear = core.tool_declarations(include_overlay=True)[3:]
    assert annotate["behavior"] == clear["behavior"] == "NON_BLOCKING"
    assert annotate["parameters"]["required"] == ["items"]
    items = annotate["parameters"]["properties"]["items"]["items"]
    assert items["required"] == ["kind"]
    assert set(items["properties"]) == {"kind", "box", "from", "to", "label", "color", "ttl_sec"}
    assert items["properties"]["kind"]["enum"] == ["arrow", "circle", "box", "spotlight", "label"]
    assert clear["parameters"] == {"type": "OBJECT", "properties": {}}
    assert core._OVERLAY_POLICY not in core.build_system_instruction(core.DEFAULT_SETTINGS,
                                                                    proactive_video=True)


def test_normalize_annotations_clamps_and_orders():
    assert core.normalize_annotations([{
        "kind": "box", "box": [1200, 900.6, -5, 100], "color": "rose", "label": "  Save\n button  ",
        "ttl_sec": 9999, "extra": "dropped",
    }]) == [{"kind": "box", "color": "rose", "ttl_sec": 300.0, "box": [0, 100, 1000, 901],
             "label": "Save button"}]
    assert core.normalize_annotations([{"kind": "arrow", "from": [-1, 2000], "to": [10, 20],
                                        "color": "plaid", "ttl_sec": -4}]) == [
        {"kind": "arrow", "color": "cyan", "ttl_sec": 0.0, "from": [0, 1000], "to": [10, 20]}]
    long = core.normalize_annotations([{"kind": "label", "to": [1, 1], "label": "x" * 90,
                                        "ttl_sec": "soon"}])
    assert len(long[0]["label"]) == 60 and long[0]["ttl_sec"] == 0.0


@pytest.mark.parametrize("item", [
    "circle", None, {}, {"kind": "star", "box": [1, 2, 3, 4]}, {"kind": ["box"], "box": [1, 2, 3, 4]},
    {"kind": "circle"}, {"kind": "box", "box": [1, 2, 3]}, {"kind": "spotlight", "to": [1, 2]},
    {"kind": "box", "box": [1, 2, "3", 4]}, {"kind": "box", "box": [1, 2, True, 4]},
    {"kind": "box", "box": [1, 2, float("nan"), 4]}, {"kind": "arrow", "from": [1, 2]},
    {"kind": "arrow", "to": [1, 2, 3]}, {"kind": "label", "to": [1, 2]},
    {"kind": "label", "to": [1, 2], "label": "   "}, {"kind": "label", "label": "hi"},
])
def test_normalize_annotations_drops_unusable_items(item):
    assert core.normalize_annotations([item]) == []


def test_normalize_annotations_caps_at_twelve_and_accepts_box_targets():
    bad = [{"kind": "nope"}] * 3
    good = [{"kind": "arrow", "box": [i, i, i, i]} for i in range(20)]
    drawn = core.normalize_annotations(bad + good)
    assert [d["box"][0] for d in drawn] == list(range(12))
    assert core.normalize_annotations([{"kind": "label", "box": [1, 2, 3, 4], "label": "ok"}])
    assert core.normalize_annotations("nope") == core.normalize_annotations(None) == []


def test_overlay_lifecycle(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    manager = core._overlay
    state = manager.update_state({"active": True, "bot_name": "Test Bot", "phase": "listening",
                                  "muted": False, "source": "display:1", "sharing": "true",
                                  "show_notch": True, "junk": 1})
    assert state == {"ok": True, "supported": True, "running": True, "count": 0, "actions": [],
                     "approval_events": []}
    helper = spawned[0]
    assert helper.command == ["fake-overlay"]
    assert helper.kwargs == {"stdin": subprocess.PIPE, "stdout": subprocess.PIPE,
                             "stderr": subprocess.DEVNULL, "text": True, "bufsize": 1}
    assert helper.sent[0] == {"cmd": "state", "active": True, "bot_name": "Test Bot", "phase": "listening",
                              "source": "display:1", "muted": False, "sharing": True, "show_notch": True,
                              "pause_on_mouse_move": False}

    drawn = manager.annotate([{"kind": "circle", "box": [1, 2, 3, 4]}], source="window:5")
    assert drawn == {"ok": True, "supported": True, "running": True, "count": 1, "drawn": 1}
    assert helper.sent[1] == {"cmd": "annotate", "replace": True, "source": "window:5", "items": [
        {"kind": "circle", "color": "cyan", "ttl_sec": 0.0, "box": [1, 2, 3, 4]}]}
    assert manager.annotate([{"kind": "arrow", "to": [1, 2]}] * 12, replace=False)["count"] == 13
    assert manager.annotate([{"kind": "arrow", "to": [1, 2]}] * 12, replace=False)["count"] == 20

    helper.stdout.emit("not json\n", "[1]\n", {"event": "annotated", "count": 7},
                       {"event": "action", "action": "mute"}, {"event": "action", "action": 3},
                       {"event": "action", "action": "end"})
    state = manager.update_state({"phase": "speaking"})
    assert state["actions"] == ["mute", "end"] and state["count"] == 7
    assert manager.update_state({})["actions"] == []
    helper.stdout.emit({"event": "cleared", "count": 0})
    assert manager.update_state({})["count"] == 0

    manager.annotate([{"kind": "circle", "box": [1, 2, 3, 4]}])
    assert manager.clear() == {"ok": True, "count": 0}
    assert helper.sent[-1] == {"cmd": "clear"} and len(spawned) == 1

    helper.stdout.emit({"event": "action", "action": "mute"})
    assert manager.stop() == {"ok": True, "running": False, "count": 0}
    assert helper.sent[-1] == {"cmd": "quit"} and helper.closed and helper.calls == []
    assert not manager._actions and manager.stop()["ok"]


def test_overlay_pill_clear_resets_count_without_a_cleared_event(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    manager = core._overlay
    assert manager.annotate([{"kind": "arrow", "to": [1, 2]}])["count"] == 1
    spawned[0].stdout.emit({"event": "action", "action": "clear_annotations"})
    state = manager.update_state({})
    assert state["actions"] == ["clear_annotations"] and state["count"] == 0
    spawned[0].stdout.emit({"event": "action", "action": "clear_annotations"},
                           {"event": "action", "action": "toggle_mute"},
                           {"event": "annotated", "count": 2})
    state = manager.update_state({})
    assert state["actions"] == ["toggle_mute"] and state["count"] == 2


def test_overlay_manager_disable_stops_mid_call(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    manager = core._overlay
    assert manager.update_state({"active": True})["running"]
    state = manager.update_state({"active": True, "screen_overlay": False})
    assert state["ok"] and not state["running"] and state["count"] == 0
    assert len(spawned) == 1 and spawned[0].sent[-1] == {"cmd": "quit"}


def test_overlay_inactive_state_stops_the_helper(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    core.overlay_state({"active": True})
    assert core.overlay_state({"active": False}) == {"ok": True, "supported": True, "running": False,
                                                     "count": 0, "actions": [], "approval_events": []}
    assert spawned[0].sent[-1] == {"cmd": "quit"}
    assert core.overlay_state({"active": False})["ok"] and len(spawned) == 1


@pytest.mark.parametrize("request_", [
    lambda: core.overlay_state({"active": True}),
    lambda: core.overlay_annotate({"items": [{"kind": "arrow", "to": [1, 2]}]}),
])
def test_overlay_request_overtaken_by_stop_does_not_reopen_it(config, monkeypatch, request_):
    spawned = _fake_helper(monkeypatch)

    def stop_while_reading():
        core.overlay_stop()
        return config

    monkeypatch.setattr(core, "_read_config", stop_while_reading)
    assert request_()["running"] is False and spawned == []
    monkeypatch.setattr(core, "_read_config", lambda: config)
    assert request_()["running"] is True and len(spawned) == 1


def test_overlay_queue_is_bounded_and_a_dead_helper_is_replaced(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    core._overlay.update_state({})
    spawned[0].stdout.emit(*({"event": "action", "action": str(i)} for i in range(40)))
    assert core._overlay.update_state({})["actions"] == [str(i) for i in range(8, 40)]
    core._overlay.annotate([{"kind": "circle", "box": [1, 2, 3, 4]}])
    spawned[0].exit(1)
    state = core._overlay.update_state({})
    assert len(spawned) == 2 and state["running"] and state["count"] == 0


def test_overlay_broken_pipe_is_clean(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    core._overlay.update_state({})
    spawned[0].broken = True
    assert core._overlay.update_state({})["ok"] is False
    result = core._overlay.annotate([{"kind": "circle", "box": [1, 2, 3, 4]}])
    assert result["ok"] is False and result["count"] == 0 and result["drawn"] == 0
    assert core._overlay.clear() == {"ok": True, "count": 0}
    assert core._overlay.stop()["ok"]


def test_overlay_stop_kills_a_hung_helper(monkeypatch):
    spawned = _fake_helper(monkeypatch, hang=True)
    core._overlay.update_state({})
    assert core._overlay.stop() == {"ok": True, "running": False, "count": 0}
    assert spawned[0].calls == ["terminate", "kill"]


def test_overlay_clear_and_stop_never_start_a_helper(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    assert core.overlay_clear() == {"ok": True, "count": 0}
    assert core.overlay_stop() == {"ok": True, "running": False, "count": 0}
    assert spawned == []


def test_overlay_that_cannot_start_reports_it(monkeypatch):
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core.subprocess, "Popen", lambda *a, **k: pytest.fail("nothing to run"))
    state = core.overlay_state({"active": True})
    assert not state["ok"] and state["supported"] and not state["running"] and state["error"]
    assert core.overlay_annotate({"items": [{"kind": "arrow", "to": [1, 2]}]})["ok"] is False


@pytest.mark.parametrize("platform", ["linux", "win32"])
def test_overlay_off_macos(monkeypatch, platform):
    monkeypatch.setattr(core.sys, "platform", platform)
    monkeypatch.setattr(core.subprocess, "Popen", lambda *a, **k: pytest.fail("must not spawn"))
    monkeypatch.setattr(core.subprocess, "run", lambda *a, **k: pytest.fail("must not compile"))
    assert _REAL_ENSURE_OVERLAY() is None
    state = core.overlay_state({"active": True})
    assert state["ok"] is False and state["supported"] is False and state["running"] is False
    assert state["count"] == 0 and state["actions"] == []
    assert state["error"] == "Screen overlay is only supported on macOS."
    assert core.overlay_annotate({"items": [{"kind": "arrow", "to": [1, 2]}]})["supported"] is False
    assert core.overlay_state({"active": False})["ok"] is True


def test_overlay_annotate_validates_and_reads_replace(monkeypatch):
    spawned = _fake_helper(monkeypatch)
    for body in ({}, {"items": []}, {"items": [{"kind": "nope"}]}, None):
        with pytest.raises(core.GeminiApiError) as refused:
            core.overlay_annotate(body)
        assert refused.value.status == 400
    assert spawned == []
    item = {"kind": "arrow", "to": [1, 2]}
    core.overlay_annotate({"items": [item], "replace": "false"})
    core.overlay_annotate({"items": [item]})
    assert [command["replace"] for command in spawned[0].sent] == [False, True]
    assert "source" not in spawned[0].sent[0]


def test_overlay_turned_off_never_runs(config, monkeypatch):
    spawned = _fake_helper(monkeypatch)
    core.overlay_state({"active": True})
    _settings_in(config, screen_overlay=False)
    state = core.overlay_state({"active": True})
    assert state["ok"] is False and state["running"] is False and state["actions"] == []
    assert spawned[0].sent[-1] == {"cmd": "quit"}
    assert core.overlay_annotate({"items": [{"kind": "arrow", "to": [1, 2]}]})["ok"] is False
    assert len(spawned) == 1


def test_overlay_bot_name_comes_from_the_profile(home, monkeypatch):
    spawned = _fake_helper(monkeypatch)
    (home / "profiles" / "alpha" / "profile.yaml").write_text("display_name: Alpha Bot\n")
    core.overlay_state({"active": True}, "alpha")
    assert spawned[0].sent[-1]["bot_name"] == "Alpha Bot"
    core.overlay_state({"active": True, "bot_name": "Given"}, "alpha")
    assert spawned[0].sent[-1]["bot_name"] == "Given"
    core.overlay_state({"active": True})
    assert spawned[0].sent[-1]["bot_name"] == "Hermes"


def test_overlay_is_stopped_at_exit(monkeypatch):
    registered = []
    monkeypatch.setattr("atexit.register", lambda func, *a, **k: registered.append(func) or func)
    module = _load("glive_inline_atexit_core", ROOT / "core.py")
    assert module._overlay.stop in registered


def _overlay_build(monkeypatch, tmp_path, fail=False) -> list:
    compiled = []

    def run(command, **kwargs):
        compiled.append((command, kwargs))
        Path(command[-1]).write_text("binary")
        Path(command[-1]).chmod(0o755)
        if fail:
            raise subprocess.CalledProcessError(1, command)
        return subprocess.CompletedProcess(command, 0)

    core._OVERLAY_SCRIPT.parent.mkdir(parents=True)
    core._OVERLAY_SCRIPT.write_text("// swift")
    monkeypatch.setattr(core.sys, "platform", "darwin")
    monkeypatch.setattr(core, "_SWIFT_TOOLCHAINS", (str(tmp_path),))
    monkeypatch.setattr(core.subprocess, "run", run)
    return compiled


def test_overlay_compiles_once_and_again_when_the_script_changes(monkeypatch, tmp_path):
    compiled = _overlay_build(monkeypatch, tmp_path)
    binary = core._OVERLAY_BINARY
    assert _REAL_ENSURE_OVERLAY() == _REAL_ENSURE_OVERLAY() == [str(binary)]
    assert len(compiled) == 1
    command, kwargs = compiled[0]
    assert command[:2] == ["/usr/bin/swiftc", "-O"] and str(core._OVERLAY_SCRIPT) in command
    assert {"AppKit", "CoreGraphics", "QuartzCore", "ApplicationServices"} <= set(command)
    assert kwargs["timeout"] == 30
    assert [p.name for p in binary.parent.iterdir()] == ["screen-overlay"]
    later = binary.stat().st_mtime + 10
    os.utime(core._OVERLAY_SCRIPT, (later, later))
    assert _REAL_ENSURE_OVERLAY() == [str(binary)] and len(compiled) == 2


def test_overlay_failed_compile_falls_back_to_the_script_once(monkeypatch, tmp_path):
    compiled = _overlay_build(monkeypatch, tmp_path, fail=True)
    script = ["/usr/bin/swift", str(core._OVERLAY_SCRIPT)]
    assert _REAL_ENSURE_OVERLAY() == _REAL_ENSURE_OVERLAY() == script
    assert len(compiled) == 1 and list(core._OVERLAY_BINARY.parent.iterdir()) == []


def test_overlay_without_a_toolchain_does_not_run(monkeypatch, tmp_path):
    compiled = _overlay_build(monkeypatch, tmp_path)
    monkeypatch.setattr(core, "_SWIFT_TOOLCHAINS", ())
    assert _REAL_ENSURE_OVERLAY() is None and compiled == []


def test_overlay_routes(monkeypatch, config):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    api = _load("glive_inline_overlay_api", ROOT / "dashboard" / "plugin_api.py")
    monkeypatch.setattr(api.core, "_read_config", lambda: config)
    monkeypatch.setattr(api.core, "_secret", lambda name: "")
    spawned = _fake_helper(monkeypatch, module=api.core)
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    try:
        state = client.post("/overlay/state", json={"active": True, "phase": "listening"})
        assert state.status_code == 200 and state.json()["running"] is True
        drawn = client.post("/overlay/annotate", json={"items": [{"kind": "circle", "box": [1, 2, 3, 4]}]})
        assert drawn.status_code == 200 and drawn.json()["count"] == 1
        assert client.post("/overlay/annotate", json={"items": []}).status_code == 400
        assert client.post("/overlay/clear").json() == {"ok": True, "count": 0}
        assert client.post("/overlay/stop").json() == {"ok": True, "running": False, "count": 0}
        assert [command["cmd"] for command in spawned[0].sent] == ["state", "annotate", "clear", "quit"]
        assert client.post("/overlay/state", params={"profile": "../x"},
                           json={"active": True}).status_code == 400
    finally:
        api.core._overlay.stop()


# ── desktop control ─────────────────────────────────────────────────────────────────────────────

CLICK = {"kind": "click", "x": 10, "y": 20}
CONTROL_TOOLS = ["ask_hermes", "steer_hermes", "cancel_hermes", "annotate_screen", "clear_annotations",
                 "desktop_action"]


def _control_helper(monkeypatch, module=core, reply=None, access=True) -> list:
    """A fake helper that answers every ``action`` command with *reply*; ``reply={}`` stays silent."""
    reply = {"ok": True} if reply is None else reply
    spawned = _fake_helper(monkeypatch, module=module)
    monkeypatch.setattr(module, "accessibility_access", lambda: access)
    popen = module.subprocess.Popen

    def answering(command, **kwargs):
        helper = popen(command, **kwargs)
        write = helper.write

        def answer(line):
            write(line)
            sent = helper.sent[-1]
            if sent["cmd"] == "action" and reply:
                helper.stdout.queue.put(json.dumps(
                    {"event": "action_result", "action_id": sent["action_id"], **reply}) + "\n")

        helper.write = answer
        return helper

    monkeypatch.setattr(module.subprocess, "Popen", answering)
    return spawned


def _actions_sent(spawned) -> list:
    return [command for helper in spawned for command in helper.sent if command["cmd"] == "action"]


def test_desktop_control_is_off_by_default_and_saves(config, monkeypatch):
    assert core.DEFAULT_SETTINGS["desktop_control"] is False and core.load_settings()["desktop_control"] is False
    monkeypatch.setattr(core, "_write_setting", lambda key, value: _settings_in(config, **{key: value}))
    result = core.save_settings({"desktop_control": "on"})
    assert result["ok"] and result["settings"]["desktop_control"] is True
    assert core.load_settings()["desktop_control"] is True


def test_pause_on_mouse_move_is_off_by_default_and_saves(config, monkeypatch):
    assert core.DEFAULT_SETTINGS["pause_on_mouse_move"] is False
    assert core.load_settings()["pause_on_mouse_move"] is False
    assert core.status()["settings"]["pause_on_mouse_move"] is False
    monkeypatch.setattr(core, "_write_setting", lambda key, value: _settings_in(config, **{key: value}))
    result = core.save_settings({"pause_on_mouse_move": "on"})
    assert result["ok"] and result["settings"]["pause_on_mouse_move"] is True
    assert core.load_settings()["pause_on_mouse_move"] is True
    assert core.settings_view()["settings"]["pause_on_mouse_move"] is True
    result = core.save_settings({"pause_on_mouse_move": False})
    assert result["ok"] and core.load_settings()["pause_on_mouse_move"] is False
    monkeypatch.setattr(core, "_write_setting", lambda *a: pytest.fail("must not write"))
    assert not core.save_settings({"pause_on_mouse_move": "maybe"})["ok"]


@pytest.mark.parametrize("given,expected", [
    ({}, False), ({"pause_on_mouse_move": True}, True), ({"pause_on_mouse_move": "true"}, True),
    ({"pause_on_mouse_move": False}, False), ({"pause_on_mouse_move": "false"}, False),
    ({"pause_on_mouse_move": "junk"}, False),
])
def test_update_state_always_forwards_pause_on_mouse_move(monkeypatch, given, expected):
    spawned = _fake_helper(monkeypatch)
    assert core._overlay.update_state({"active": True, "control_enabled": True, **given})["ok"]
    sent = spawned[0].sent[-1]
    assert sent["cmd"] == "state" and sent["pause_on_mouse_move"] is expected


@pytest.mark.parametrize("saved,asked,expected", [
    (False, None, False), (False, True, True), (True, None, True), (True, False, True),
])
def test_overlay_state_applies_the_saved_pause_setting(config, monkeypatch, saved, asked, expected):
    spawned = _control_helper(monkeypatch)
    _settings_in(config, desktop_control=True, pause_on_mouse_move=saved)
    body = {"active": True} if asked is None else {"active": True, "pause_on_mouse_move": asked}
    assert core.overlay_state(body)["ok"]
    assert spawned[0].sent[-1]["pause_on_mouse_move"] is expected


@pytest.mark.parametrize("saved", [False, True])
def test_a_helper_started_by_an_action_gets_the_saved_pause_setting(config, monkeypatch, saved):
    _settings_in(config, desktop_control=True, pause_on_mouse_move=saved)
    spawned = _control_helper(monkeypatch)
    assert core.overlay_action(dict(CLICK))["ok"] is True
    assert spawned[0].sent[0] == {"cmd": "state", "active": True, "show_notch": True, "control_enabled": True,
                                  "pause_on_mouse_move": saved}


LIVE_CALL_QUESTIONS = ("'Can you see my screen?'", "'Can you hear me?'", "'Are you paused?'",
                       "'What is on my screen right now?'")


@pytest.mark.parametrize("mode", ["engine_first", "balanced"])
def test_questions_about_the_live_call_are_answered_directly(config, monkeypatch, mode):
    monkeypatch.setattr(core.sys, "platform", "darwin")
    _settings_in(config, delegation_mode=mode, desktop_control=True)
    text = _text(core.build_setup())
    rule = ("Questions about this live voice/video call itself ('Can you see my screen?', 'Can you hear me?', "
            "'Are you paused?', 'What is on my screen right now?') are ALWAYS answered directly by you. "
            "NEVER delegate them to ask_hermes, because Hermes in chat cannot see your live video feed or "
            "overlay state.")
    assert rule in text and rule in core._POLICY
    assert "'Can you see my screen?'" in core._DELEGATION[mode]
    assert all(q in core._DELEGATION["engine_first"] for q in LIVE_CALL_QUESTIONS)
    for policy in (core._OVERLAY_POLICY, core._CONTROL_POLICY):
        assert "'Can you see my screen?'" in policy and "NEVER" in policy and "ask_hermes" in policy
        assert policy in text
    # Engine first still delegates work: the exception names the call, not the user's work.
    assert "however small" in text if mode == "engine_first" else "Answer directly, without delegating" in text


def test_control_policy_describes_tandem_mode():
    policy = core._CONTROL_POLICY
    assert "Tandem mode is the default" in policy
    assert "keep using their own mouse and keyboard" in policy
    assert "Double-tap Esc or the Pause button on the pill stops your control at any time" in policy
    assert "(user moved mouse)" not in policy


def test_accessibility_hint_names_osascript_and_hermes(config, monkeypatch):
    assert core._NO_ACCESSIBILITY == (
        "macOS Accessibility permission is needed: System Settings → Privacy & Security → Accessibility, "
        "turn on both osascript (used by the Hermes gateway) and Hermes.")
    _settings_in(config, desktop_control=True)
    _control_helper(monkeypatch, access=False)
    assert core.overlay_action(dict(CLICK))["error"] == core._NO_ACCESSIBILITY


def test_version_is_0_2_3():
    assert "\nversion: 0.2.3\n" in (ROOT / "plugin.yaml").read_text()
    assert json.loads((ROOT / "dashboard" / "manifest.json").read_text())["version"] == "0.2.3"


@pytest.mark.parametrize("platform,granted", [("darwin", True), ("darwin", False), ("linux", None)])
def test_accessibility_reaches_status_and_session(monkeypatch, platform, granted):
    monkeypatch.setattr(core.sys, "platform", platform)
    monkeypatch.setattr(core, "screen_access", lambda: None)
    monkeypatch.setattr(core, "accessibility_access", lambda: granted)
    monkeypatch.setattr(core, "_secret", lambda name: FAKE_KEY)
    monkeypatch.setattr(core, "_google_request", lambda url, key, body=None: {"name": "auth_tokens/fake"})
    for view in (core.status(), core.create_session({})):
        assert view["accessibility_granted"] is granted and view["desktop_control"] is False


def test_accessibility_is_unknown_off_macos(monkeypatch):
    monkeypatch.setattr(core.sys, "platform", "linux")
    assert core.accessibility_access() is None


@pytest.mark.parametrize("platform,enabled", [("darwin", True), ("darwin", False),
                                              ("linux", True), ("win32", True)])
def test_control_tool_and_policy_only_when_enabled_on_macos(config, monkeypatch, platform, enabled):
    monkeypatch.setattr(core.sys, "platform", platform)
    _settings_in(config, desktop_control=enabled, screen_overlay=False)
    setup = core.build_setup()
    names = [d["name"] for d in setup["tools"][0]["functionDeclarations"]]
    wanted = platform == "darwin" and enabled
    assert names == (CONTROL_TOOLS if wanted else CONTROL_TOOLS[:3])
    assert (core._CONTROL_POLICY in _text(setup)) is wanted
    assert (core._OVERLAY_POLICY in _text(setup)) is wanted


def test_control_overrides_engine_first_only_for_shared_screen_ui(config, monkeypatch):
    monkeypatch.setattr(core.sys, "platform", "darwin")
    _settings_in(config, desktop_control=True, delegation_mode="engine_first", google_search=True)
    text = _text(core.build_setup())
    assert text.index("Delegating (engine first)") < text.index("overrides engine_first")
    assert "direct UI interactions on the shared screen" in text
    assert "Use desktop_action in the same turn to click buttons, scroll, navigate apps or the browser, and type into forms" in text
    assert "For shell commands, code edits, file or data work, and agent tasks, always use ask_hermes" in text


def test_a_request_can_turn_control_off_but_never_on(config, monkeypatch):
    monkeypatch.setattr(core.sys, "platform", "darwin")
    assert core._CONTROL_POLICY not in _text(core.build_setup(desktop_control=True))
    _settings_in(config, desktop_control=True)
    assert core._CONTROL_POLICY in _text(core.build_setup())
    assert core._CONTROL_POLICY not in _text(core.build_setup(desktop_control=False))


def test_control_declaration_shape():
    declaration = core.tool_declarations(include_control=True)[-1]
    assert [d["name"] for d in core.tool_declarations(include_control=True)] == CONTROL_TOOLS
    assert declaration["behavior"] == "NON_BLOCKING"
    parameters = declaration["parameters"]
    assert parameters["required"] == ["kind"]
    assert parameters["properties"]["kind"]["enum"] == [
        "click", "double_click", "right_click", "move", "drag", "scroll", "type_text", "hotkey", "open_app"]
    assert set(parameters["properties"]) == {"kind", "y", "x", "to_y", "to_x", "dx", "dy", "text", "keys",
                                             "app", "label", "confirm"}


@pytest.mark.parametrize("raw,expected", [
    ({"kind": "click", "x": -5, "y": 4000.4, "text": "ignored"}, {"kind": "click", "x": 0, "y": 1000}),
    ({"kind": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 9999},
     {"kind": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 1000}),
    ({"kind": "scroll", "dy": -9999}, {"kind": "scroll", "dx": 0, "dy": -2000}),
    ({"kind": "type_text", "text": " hi "}, {"kind": "type_text", "text": " hi "}),
    ({"kind": "hotkey", "keys": ["Cmd", " L "]}, {"kind": "hotkey", "keys": ["cmd", "l"]}),
    ({"kind": "open_app", "app": " Safari ", "label": "a" * 90, "confirm": "true"},
     {"kind": "open_app", "app": "Safari", "label": "a" * 60, "confirm": True}),
])
def test_normalize_desktop_action(raw, expected):
    clean = core.normalize_desktop_action(raw)
    assert clean == {"confirm": False, **expected}
    assert core.normalize_desktop_action(clean) == clean  # an approved action is sent back unchanged


@pytest.mark.parametrize("raw", [
    None, [], {}, {"kind": "exec"}, {"kind": ["click"]},
    {"kind": "click", "x": 1}, {"kind": "move", "x": "1", "y": 2}, {"kind": "click", "x": True, "y": 2},
    {"kind": "right_click", "x": float("nan"), "y": 2}, {"kind": "drag", "x": 1, "y": 2},
    {"kind": "scroll"}, {"kind": "scroll", "dy": 0}, {"kind": "scroll", "dy": "5"},
    {"kind": "type_text"}, {"kind": "type_text", "text": ""}, {"kind": "type_text", "text": "a" * 501},
    {"kind": "type_text", "text": "a\x1b[2J"},
    {"kind": "hotkey", "keys": []}, {"kind": "hotkey", "keys": "cmd"}, {"kind": "hotkey", "keys": ["a"] * 5},
    {"kind": "hotkey", "keys": ["cmd+q"]}, {"kind": "hotkey", "keys": [""]},
    {"kind": "open_app"}, {"kind": "open_app", "app": "/Applications/X.app"},
    {"kind": "open_app", "app": "a\nb"}, {"kind": "open_app", "app": "a" * 81},
])
def test_normalize_desktop_action_refuses(raw):
    with pytest.raises(core.GeminiApiError) as error:
        core.normalize_desktop_action(raw)
    assert error.value.status == 400


@pytest.mark.parametrize("raw", [
    {"kind": "hotkey", "keys": ["cmd", "q"]},
    {"kind": "hotkey", "keys": ["command", "backspace"]},
    {"kind": "hotkey", "keys": ["cmd", "shift", "delete"]},
    {"kind": "hotkey", "keys": ["cmd", "alt", "escape"]},
    {**CLICK, "label": "Click Send"},
    {**CLICK, "kind": "double_click", "label": "Delete file"},
    {"kind": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4, "label": "Drag to Trash"},
    {"kind": "type_text", "text": "please submit"},
    {"kind": "type_text", "text": "ls\n"},
    {**CLICK, "confirm": True},
])
def test_high_impact_actions_ask_first(raw):
    assert core.is_high_impact_action(core.normalize_desktop_action(raw))


@pytest.mark.parametrize("raw", [
    CLICK, {**CLICK, "label": "Open the sender list"}, {"kind": "hotkey", "keys": ["cmd", "l"]},
    {"kind": "hotkey", "keys": ["enter"]}, {"kind": "type_text", "text": "hello"},
    {"kind": "scroll", "dy": -200}, {"kind": "open_app", "app": "Safari"},
])
def test_ordinary_actions_run_without_asking(raw):
    assert core.is_high_impact_action(core.normalize_desktop_action(raw)) is None


def test_approval_summary_says_what_will_happen():
    ask = core.is_high_impact_action
    assert ask({"kind": "hotkey", "keys": ["cmd", "q"], "label": "Close tab", "confirm": True}) == "Run hotkey cmd+q"
    assert ask({**CLICK, "confirm": True}) == "click action"
    assert ask({**CLICK, "label": "Pay now"}) == "Pay now"
    assert "rm -rf build" in ask({"kind": "type_text", "text": "rm -rf build\n", "label": "Tidy up"})


def test_action_is_refused_while_the_setting_is_off(config, monkeypatch):
    spawned = _control_helper(monkeypatch)
    with pytest.raises(core.GeminiApiError) as error:
        core.overlay_action(dict(CLICK))
    assert error.value.status == 403 and not spawned


def test_action_without_accessibility_does_not_run(config, monkeypatch):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch, access=False)
    result = core.overlay_action(dict(CLICK))
    assert result["ok"] is False and result["code"] == "no_accessibility" and not spawned
    assert core.overlay_action({"kind": "open_app", "app": "Safari"})["ok"] is True  # posts no events


def test_permission_refusal_does_not_spend_an_approval(config, monkeypatch):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch)
    asked = core.overlay_action({**CLICK, "confirm": True})
    retry = {**asked["action"], "approved": True, "approval_id": asked["approval_id"]}
    monkeypatch.setattr(core, "accessibility_access", lambda: False)
    assert core.overlay_action(retry)["code"] == "no_accessibility" and not spawned
    monkeypatch.setattr(core, "accessibility_access", lambda: True)
    assert core.overlay_action(retry)["ok"] and len(_actions_sent(spawned)) == 1


def test_action_is_sent_and_its_real_result_returned(config, monkeypatch):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch, reply={"ok": False, "code": "paused", "error": "User took over."})
    result = core.overlay_action({**CLICK, "source": "window:5", "junk": 1})
    sent = _actions_sent(spawned)
    assert result == {"ok": False, "code": "paused", "error": "User took over.",
                      "action_id": sent[0]["action_id"]}
    assert sent == [{"cmd": "action", "action_id": sent[0]["action_id"], "kind": "click", "x": 10, "y": 20,
                     "confirm": False, "source": "window:5"}]
    assert spawned[0].sent[0] == {"cmd": "state", "active": True, "show_notch": True, "control_enabled": True,
                                  "pause_on_mouse_move": False}
    assert not core._overlay._waiters


def test_high_impact_action_runs_once_and_only_as_approved(config, monkeypatch):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch)
    body = {**CLICK, "label": "Send", "source": "display:1"}
    asked = core.overlay_action({**body, "approved": True})  # nothing was put to the user yet
    assert asked["needs_confirmation"] is True and asked["ok"] is False and not _actions_sent(spawned)
    assert asked["approval_id"].startswith("apr-") and asked["summary"] == "Send"
    again = {**asked["action"], "source": "display:1", "approved": True}
    for changed in ({"x": 11}, {"source": "display:2"}, {"approval_id": "apr-00000000"}):
        assert core.overlay_action({**again, **changed})["needs_confirmation"]
    assert core.overlay_action(again)["ok"] is True  # the client resends without an approval_id
    assert len(_actions_sent(spawned)) == 1
    core._overlay._approvals.clear()
    assert core.overlay_action(again)["needs_confirmation"]
    assert len(_actions_sent(spawned)) == 1


@pytest.mark.parametrize("event", [{"action": "deny_action"}, {"action": "emergency_stop"}, None])
def test_denial_stop_and_expiry_cancel_an_approval(config, monkeypatch, event):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch)
    core.overlay_state({"active": True})
    asked = core.overlay_action({**CLICK, "confirm": True})
    if event:
        spawned[0].stdout.emit({"event": "action", "approval_id": asked["approval_id"], **event})
    else:
        now = core.time.monotonic()
        monkeypatch.setattr(core.time, "monotonic", lambda: now + core.APPROVAL_TTL_SECONDS + 1)
    retry = core.overlay_action({**asked["action"], "approved": True, "approval_id": asked["approval_id"]})
    assert retry["needs_confirmation"] and not _actions_sent(spawned)


def test_silent_helper_times_out_without_blocking_heartbeats(config, monkeypatch):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch, reply={})
    monkeypatch.setattr(core, "ACTION_TIMEOUT", 0.3)
    core.overlay_state({"active": True})
    out: list = []
    worker = threading.Thread(target=lambda: out.append(core.overlay_action(dict(CLICK))))
    worker.start()
    assert core.overlay_state({"active": True})["ok"]
    worker.join(5)
    assert out[0]["code"] == "timeout" and len(_actions_sent(spawned)) == 1


@pytest.mark.parametrize("end", ["stop", "crash"])
def test_waiting_action_is_released_when_the_helper_goes(config, monkeypatch, end):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch, reply={})
    monkeypatch.setattr(core, "ACTION_TIMEOUT", 10)
    out: list = []
    worker = threading.Thread(target=lambda: out.append(core.overlay_action(dict(CLICK))))
    worker.start()
    deadline = time.monotonic() + 5
    while not _actions_sent(spawned) and time.monotonic() < deadline:
        time.sleep(0.01)
    core.overlay_stop() if end == "stop" else spawned[0].exit(1)
    worker.join(5)
    assert not worker.is_alive() and out[0]["code"] == "helper_exited"


@pytest.mark.parametrize("id_key", ["id", "approval_id"])
def test_control_events_and_state_fields(config, monkeypatch, id_key):
    _settings_in(config, desktop_control=True)
    spawned = _control_helper(monkeypatch)
    core.overlay_state({"active": True, "control_paused": True,
                        "pending_approval": {id_key: "apr-1", "summary": "Send", "junk": 1}})
    sent = spawned[0].sent[-1]
    assert sent["control_enabled"] is True and sent["control_paused"] is True and sent["show_notch"] is True
    assert sent["pending_approval"] == {"id": "apr-1", "approval_id": "apr-1", "summary": "Send"}
    spawned[0].stdout.emit({"event": "action", "action": "user_took_control"},
                           {"event": "action", "action": "approve_action", id_key: "apr-1"},
                           {"event": "action", "action": "deny_action"})
    state = core.overlay_state({"active": True, "pending_approval": None})
    assert state["actions"] == ["user_took_control", "approve_action", "deny_action"]
    assert state["approval_events"] == [{"action": "approve_action", "approval_id": "apr-1"}]
    assert spawned[0].sent[-1]["pending_approval"] is None
    assert core.overlay_state({"active": True})["approval_events"] == []


def test_control_keeps_the_overlay_on_and_visible(config, monkeypatch):
    spawned = _control_helper(monkeypatch)
    _settings_in(config, desktop_control=True, screen_overlay=False)
    state = core.overlay_state({"active": True, "screen_overlay": False, "show_notch": False})
    assert state["ok"] and spawned[0].sent[-1]["show_notch"] is True
    assert core.overlay_annotate({"items": [{"kind": "arrow", "to": [1, 2]}]})["ok"]
    _settings_in(config, desktop_control=False, screen_overlay=True)
    core.overlay_state({"active": True, "control_enabled": True})
    assert spawned[0].sent[-1]["control_enabled"] is False


def test_open_accessibility_settings(monkeypatch):
    calls = []
    monkeypatch.setattr(core.subprocess, "Popen", lambda command, **kwargs: calls.append((command, kwargs)))
    monkeypatch.setattr(core.sys, "platform", "linux")
    assert core.open_accessibility_settings() == {
        "ok": False, "error": "Accessibility settings are only available on macOS."}
    assert not calls
    monkeypatch.setattr(core.sys, "platform", "darwin")
    assert core.open_accessibility_settings() == {"ok": True}
    assert calls == [(["/usr/bin/open",
                       "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
                      {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL})]


def test_desktop_control_routes(monkeypatch, config):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    api = _load("glive_inline_control_api", ROOT / "dashboard" / "plugin_api.py")
    monkeypatch.setattr(api.core, "_read_config", lambda: config)
    monkeypatch.setattr(api.core, "_secret", lambda name: "")
    spawned = _control_helper(monkeypatch, module=api.core)
    opened = []
    monkeypatch.setattr(api.core, "open_accessibility_settings", lambda: opened.append(1) or {"ok": True})
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    try:
        assert client.post("/overlay/action", json=CLICK).status_code == 403
        _settings_in(config, desktop_control=True)
        assert client.post("/overlay/action", json={"kind": "exec"}).status_code == 400
        done = client.post("/overlay/action", json=CLICK)
        assert done.status_code == 200 and done.json()["ok"] is True
        assert len(_actions_sent(spawned)) == 1
        assert client.post("/overlay/action", params={"profile": "../x"}, json=CLICK).status_code == 400
        assert client.post("/overlay/open-accessibility").json() == {"ok": True} and opened == [1]
    finally:
        api.core._overlay.stop()


# ── profile sync ────────────────────────────────────────────────────────────────────────────────

def test_sync_profiles_copies_real_files(tmp_path):
    sync = _load("glive_inline_sync", ROOT / "scripts" / "sync_profiles.py")
    source = tmp_path / "plugins" / sync.PLUGIN_ID
    for name in ("core.py", "desktop/plugin.js", "tests/test_core.py", "__pycache__/core.pyc",
                 ".pytest_cache/x"):
        (source / name).parent.mkdir(parents=True, exist_ok=True)
        (source / name).write_text(name)
    assert ".env" in sync._SKIP_FILES(str(source), [".env"])
    for name in ("alpha", "doc", "qa-a", "zz-b", "shell", "gone", ".deleted"):
        (tmp_path / "profiles" / name).mkdir(parents=True)
        if name != "shell":
            (tmp_path / "profiles" / name / "config.yaml").write_text("{}\n")
    (tmp_path / "profiles" / ".deleted" / "gone").write_text("")
    assert sync.discover(tmp_path) == ["alpha", "doc"]

    # doc already holds a symlink to somewhere else: replaced, and its target left alone.
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "keep.txt").write_text("keep")
    (tmp_path / "profiles" / "doc" / "plugins").mkdir()
    (tmp_path / "profiles" / "doc" / "plugins" / sync.PLUGIN_ID).symlink_to(elsewhere)

    enabled = []
    assert sync.sync([], source, enabled.append) == {}
    assert sync.sync(["alpha"], source, enabled.append) == {}  # running twice replaces cleanly
    assert enabled == ["alpha", "doc", "alpha"]
    assert (elsewhere / "keep.txt").read_text() == "keep"
    for name in ("alpha", "doc"):
        plugins = tmp_path / "profiles" / name / "plugins"
        copied = sorted(str(p.relative_to(plugins)) for p in plugins.rglob("*") if p.is_file())
        assert copied == [f"{sync.PLUGIN_ID}/core.py", f"{sync.PLUGIN_ID}/desktop/plugin.js"]
        assert not any(p.is_symlink() for p in [plugins, *plugins.rglob("*")])
        assert sorted(p.name for p in plugins.parent.iterdir()) == ["config.yaml", "plugins"]
    assert sync.sync(["nobody"], source, enabled.append) == {"nobody": "no such profile"}
    with pytest.raises(SystemExit):
        sync.sync([], tmp_path / "profiles" / "alpha" / "plugins" / sync.PLUGIN_ID, enabled.append)


def test_sync_profiles_explicit_and_linked_destinations(tmp_path, monkeypatch):
    sync = _load("glive_inline_sync_explicit", ROOT / "scripts" / "sync_profiles.py")
    source = tmp_path / "plugins" / sync.PLUGIN_ID
    source.mkdir(parents=True)
    (source / "plugin.yaml").write_text("name: fixture")
    profiles = tmp_path / "profiles"
    for name in ("qa-one", "zz-two", "gone"):
        home = profiles / name
        home.mkdir(parents=True)
        (home / "config.yaml").write_text("{}")
    (profiles / ".deleted").mkdir()
    (profiles / ".deleted" / "gone").touch()
    assert sync.discover(tmp_path) == []
    calls = []
    monkeypatch.setattr(sync.shutil, "which", lambda _: "hermes")
    monkeypatch.setattr(sync.subprocess, "run", lambda args, **kwargs: calls.append((args, kwargs)))
    assert sync.sync(["qa-one", "zz-two", "gone"], source) == {"gone": "no such profile"}
    assert [args for args, _ in calls] == [
        ["hermes", "-p", name, "plugins", "enable", sync.PLUGIN_ID] for name in ("qa-one", "zz-two")]
    assert all(opts["env"]["HERMES_HOME"] == str(tmp_path) and opts["check"] for _, opts in calls)
    elsewhere = tmp_path / "outside"
    elsewhere.mkdir()
    (profiles / "alias").symlink_to(profiles / "qa-one")
    home = profiles / "linked"
    home.mkdir()
    (home / "config.yaml").touch()
    (home / "plugins").symlink_to(elsewhere)
    assert set(sync.sync(["alias", "linked"], source)) == {"alias", "linked"}
    assert not list(elsewhere.iterdir())
    assert len(calls) == 2


# ── turn origin ─────────────────────────────────────────────────────────────────────────────────

NO_ORIGIN = {"ok": True, "background": False, "rows": []}
BACKGROUND_ROWS = [
    ("user", "internal_notification", "Card moved."),
    ("user", "process_complete", "Exit 0."),
    ("user", "async_delegation_complete", "The child finished."),
    ("user", None, "[kanban] card done"),
    ("user", None, "[IMPORTANT: Background process 7 finished]"),
    ("user", None, "  [ASYNC DELEGATION BATCH COMPLETE]"),
]
USER_ROWS = [
    ("user", None, "What is the status?"),
    ("user", None, "What is on the kanban board?"),
    ("user", None, "Check task t_0a1b2c for me"),
    ("assistant", None, "All good."),
    ("user", None, "x" * 240 + " [kanban]"),  # only the opening of a message is read
    ("user", None, None),
]


def _messages_db(folder: Path, rows, *, display_kind: bool = True) -> list[int]:
    import sqlite3
    folder.mkdir(parents=True, exist_ok=True)
    extra = ", display_kind TEXT" if display_kind else ""
    db = sqlite3.connect(folder / "state.db")
    with db:
        db.execute(f"CREATE TABLE messages (id INTEGER PRIMARY KEY, role TEXT, content TEXT{extra})")
        ids = []
        for role, kind, content in rows:
            values = {"role": role, "content": content, **({"display_kind": kind} if display_kind else {})}
            ids.append(db.execute(f"INSERT INTO messages ({', '.join(values)}) VALUES "
                                  f"({', '.join('?' * len(values))})", list(values.values())).lastrowid)
    db.close()
    return ids


@pytest.mark.parametrize("profile", [None, "", "current", "default", "alpha"])
def test_turn_origin_tells_background_turns_from_the_users(home, profile):
    folder = home / "profiles" / "alpha" if profile == "alpha" else home
    ids = _messages_db(folder, BACKGROUND_ROWS + USER_ROWS)
    for index, row_id in enumerate(ids):
        role, kind, _ = (BACKGROUND_ROWS + USER_ROWS)[index]
        background = index < len(BACKGROUND_ROWS)
        assert core.turn_origin(row_id, profile) == {
            "ok": True, "background": background,
            "rows": [{"row_id": row_id, "role": role, "display_kind": kind, "background": background}]}
    mixed = core.turn_origin([ids[-4], ids[0]], profile)
    assert mixed["background"] is True and [row["background"] for row in mixed["rows"]] == [True, False]


def test_turn_origin_reads_only_the_named_profile(home):
    ids = _messages_db(home / "profiles" / "alpha", BACKGROUND_ROWS[:1])
    assert core.turn_origin(ids, "alpha")["background"] is True
    assert core.turn_origin(ids) == NO_ORIGIN
    assert not (home / "state.db").exists()  # a lookup never creates a store


def test_turn_origin_reads_an_older_schema(isolated_home):
    ids = _messages_db(isolated_home, [("user", None, "[kanban] done"), ("user", None, "hi")], display_kind=False)
    result = core.turn_origin(ids)
    assert result["background"] is True
    assert [(row["display_kind"], row["background"]) for row in result["rows"]] == [(None, True), (None, False)]


def test_turn_origin_accepts_lists_and_strings_and_caps_the_ids(isolated_home):
    ids = _messages_db(isolated_home, [("user", None, "hi")] * 20)
    for given in ("1,2, 2 ,x,-3,0,", [1, "2", 2, True, 1.5, None], ("1", 2)):
        assert [row["row_id"] for row in core.turn_origin(given)["rows"]] == [1, 2]
    assert [row["row_id"] for row in core.turn_origin(ids)["rows"]] == ids[:16]


@pytest.mark.parametrize("given", ["", ",", "abc", "-1", "0", "²", "9" * 40, 2 ** 70, -5, True, None, [], {}])
def test_turn_origin_ignores_unusable_ids(isolated_home, given):
    _messages_db(isolated_home, BACKGROUND_ROWS)
    assert core.turn_origin(given) == NO_ORIGIN


def test_turn_origin_without_a_store(isolated_home):
    assert core.turn_origin("1") == NO_ORIGIN
    assert not (isolated_home / "state.db").exists()


def test_turn_origin_reports_an_unreadable_store(isolated_home):
    (isolated_home / "state.db").write_bytes(b"not a database" * 100)
    result = core.turn_origin("1")
    assert result["ok"] is False and result["background"] is False and result["rows"] == []


def test_turn_origin_route(home):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    api = _load("glive_inline_origin_api", ROOT / "dashboard" / "plugin_api.py")
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    ids = _messages_db(home / "profiles" / "alpha", [BACKGROUND_ROWS[0], USER_ROWS[0]])
    params = {"row_ids": ",".join(map(str, ids)), "profile": "alpha"}
    body = client.get("/turn-origin", params=params).json()
    assert body["ok"] and body["background"] and [row["row_id"] for row in body["rows"]] == ids
    assert client.get("/turn-origin", params={"row_ids": str(ids[1]), "profile": "alpha"}).json()["background"] is False
    assert client.get("/turn-origin").json() == NO_ORIGIN
    assert client.get("/turn-origin", params={"row_ids": "1"}).json() == NO_ORIGIN
    assert client.get("/turn-origin", params={**params, "profile": "../x"}).status_code == 400
    assert client.get("/turn-origin", params={**params, "profile": "nobody"}).status_code == 404


def test_policy_merges_combined_summaries():
    text = _text(core.build_setup())
    for needle in ('A message starting "[Combined spoken summary"', "at most 45 words", "LATEST outcome",
                   "Skip superseded earlier steps."):
        assert needle in core._POLICY and needle in text
    assert core._POLICY.index('starting "[Spoken summary"') < core._POLICY.index('starting "[Combined spoken summary"')


def test_guard_blocks_a_file_uri_into_the_real_home():
    import sqlite3
    with pytest.raises(PermissionError):
        sqlite3.connect((Path(REAL_HERMES) / "state.db").as_uri() + "?mode=ro", uri=True)
    _violations.clear()
