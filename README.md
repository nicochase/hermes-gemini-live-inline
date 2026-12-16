# Gemini 4 Live (Inline) for Hermes Agent

Talk to your [Hermes Agent](https://github.com/NousResearch/hermes-agent) from the Desktop composer with Gemini Live voice, share your screen or webcam, and hand real work to your agent without leaving the chat. Bring your own Gemini API key.

It installs as a standalone Hermes plugin and makes no edits to the Hermes app or core, so Hermes updates install normally.

## Features

- **Voice in the composer:** a button beside the other composer actions starts a call, and a voice strip shows only while it is live. No sidebar tab.
- **Screen and window picker:** on macOS, share any display or open window, with a live preview. Other platforms use the browser's screen share prompt.
- **Webcam:** show Gemini what is in front of you.
- **Proactive Video:** Gemini can speak up when something relevant appears on screen or camera.
- **Delegation:** tasks you say out loud go to your open Hermes chat (`ask_hermes`, `steer_hermes`, `cancel_hermes`), and the reply is spoken back.
- **Spoken summaries:** Short answers are spoken directly. For longer replies and lists, Gemini aims for one or two sentences with the outcome and any decision you need to make. The full response stays in chat. For very long replies, the plugin keeps the opening and ending and looks for a short approval or blocker in the middle. Excerpts can miss details. Check the full answer before approving anything.
- **Rant Lock:** keep your turn open through long thinking pauses, then send it all at once.
- **Voice switcher in chat:** change voice mid call. Voices with a bundled recording preview with zero tokens.
- **Quick settings:** the arrow beside the call button (`[👁 ^]`) opens voice with previews (bundled recordings use zero tokens), End-of-turn pause, Handoff buffer, Proactive video, Start in Rant Lock, default video and Delegation. Pause and buffer changes apply from the next call.
- **Settings for each profile:** model, voice, delegation style, End-of-turn pause, Handoff buffer, voice instructions, video frame rate, size and quality, and copying settings between profiles.

**End-of-turn pause** defaults to 700 ms of silence. A ready reply also waits for this pause after the last transcribed words. **Handoff buffer** defaults to 200 ms to catch trailing words before a voice tool sends your request to chat. Saved timing values take precedence over these defaults.

**Engine-first** uses your transcript for requests and corrections. A delayed Gemini summary alone cannot start a new task in this mode. Balanced mode retains the fallback to a Gemini summary if transcription is unavailable.

Gemini is asked to acknowledge a handoff immediately while Hermes works. The acknowledgment confirms receipt only. A longer task can still take time to complete.

Playback adds a little headroom after repeated short gaps. Planned socket changes wait for the current reply when possible. A server deadline or a lost connection can still interrupt playback.

Hover over the call timer to check short audio gaps, interruptions that stopped queued playback, and unexpected socket reconnects. These counters reset each call. They do not record speech or distinguish intentional interruptions from accidental ones.

## Install

```bash
hermes plugins install https://github.com/nicochase/hermes-gemini-live-inline --enable
```

Or clone it and enable it:

```bash
git clone https://github.com/nicochase/hermes-gemini-live-inline ~/.hermes/plugins/gemini-live-inline
hermes plugins enable gemini-live-inline
```

Then in Hermes Desktop press **⌘K → Reload desktop plugins**. Requires Hermes 0.22.5 or newer.

## Set up your key

Get a key from [Google AI Studio](https://aistudio.google.com/apikey), then use one of these:

- **Hermes Settings → Providers → API Keys:** add your Gemini key.
- **Terminal:** `hermes config set GEMINI_LIVE_API_KEY <key>` gives this plugin a key of its own.

The plugin looks for `GEMINI_LIVE_API_KEY`, then `GEMINI_API_KEY`, then `GOOGLE_API_KEY` in the active profile's secret scope. Each profile uses its own configured key; if none is set, configure one in Hermes Settings or via `hermes config set GEMINI_LIVE_API_KEY <key>`.

Voice, model and the other options are under **Settings → Plugins → Gemini 4 Live (Inline)**. To check the setup from a terminal:

```bash
hermes gemini-live-inline doctor
```

## Disclosure

### Network calls

All calls go to `generativelanguage.googleapis.com` and nowhere else.

| Endpoint | When |
| --- | --- |
| `v1beta/auth_tokens` | Starting or resuming a call: mints a one time, short lived token |
| `v1beta/models` | Listing Live models in Settings and in `doctor` |
| `v1beta/voices` | Listing voices |
| `v1beta/interactions` | Only for a voice preview that has no bundled recording (custom or cloned voice IDs, custom preview text) |
| `BidiGenerateContentConstrained` WebSocket | The call itself, opened by the Desktop app with the one time token |

Your API key stays in the Hermes backend. The Desktop app only receives the token.

### What is sent to Google

- Microphone audio while a call is live and unmuted.
- JPEG frames of your screen or webcam, only while you share one.
- Up to 12 recent chat messages (500 characters each) when a call starts, for context.
- Your Hermes voice instructions (`voice.instructions`) and the extra instructions from this plugin's settings.
- The profile's display name in the call's system instruction. If absent, the plugin uses the bot title, then the profile folder name, then “Hermes”.
- Up to 1,500 characters from the start of the profile's `SOUL.md` when neither `voice.instructions` nor `voice.gpt_live.instructions` is set. Extra instructions in the plugin settings do not replace this excerpt.
- The replies your agent gives to delegated tasks, so they can be spoken.
- With Google Search grounding on (off by default), Gemini may run searches.

**Free tier data policy:** under the [Gemini API terms](https://ai.google.dev/gemini-api/terms), Google uses content sent through unpaid services to improve its products, human reviewers may read it, and you are asked not to submit sensitive, confidential or personal information. Paid services are not used for product improvement. Read the current terms before sharing your screen.

A task delegated while video is shared may attach one frame to your Hermes chat, where your agent's own model provider receives it.

### Commands run on your computer

Screen share on macOS uses:

- `screencapture` and `sips` to take and resize frames, written to a temporary folder and deleted right away.
- `swift scripts/list_sources.swift` to list displays and windows through CoreGraphics, or `bin/list-sources` if you built it yourself. Window titles are shown in the picker.

Screen Recording permission is required. No compiled binary ships with the plugin.

On macOS, when **Screen notch & drawing** (`screen_overlay`, on by default) is enabled, starting a call compiles `scripts/screen_overlay.swift` into `bin/screen-overlay` if needed and launches it as a local overlay window, not a daemon (a floating call pill and a drawing canvas that lets clicks pass through). It exits automatically when the call ends, and the notch and drawing need no Accessibility permission. If compiling fails, the script runs directly with `swift`.

**Desktop Control (Skydive mode)** (`desktop_control`) is optional and off by default. With macOS Accessibility permission (System Settings, Privacy & Security, Accessibility: turn on both `osascript`, used by the Hermes gateway, and Hermes), Gemini can click, type, scroll and open apps on the shared screen through the Swift helper. This applies even in engine-first mode. Hermes still handles shell commands, code, files, data and agent tasks.

The floating pill stays visible during control, and its **Pause** button stops control at any time. Pausing when you move or click the mouse is optional (`pause_on_mouse_move`) and off by default for tandem use: you can keep working with your own mouse and keyboard, even on another display, while Gemini operates the shared screen, and when you click or scroll it puts your pointer back where it was if it sat outside the shared screen or window. With the setting on, moving the pointer after Gemini moves it, or clicking, pauses control, except while an approval is pending so you can choose **Allow** or **Deny** on the pill or in the call strip. **Press Escape twice for an emergency stop**, always on while control is enabled, including during approval. High impact actions always need your confirmation. An expired or changed action needs fresh approval. The plugin checks descriptions and keys for actions such as sending, deleting or buying. It can miss risky actions, so watch the screen while it works.

### Files read and written

- Profile names, `profile.yaml` display names, and which profiles have this plugin and a key, for the Settings profile switcher.
- The active profile's `SOUL.md` for voice identity when no custom Hermes voice instructions are set.
- Settings are saved under `plugins.entries.gemini-live-inline.settings` in a profile's `config.yaml`, including a profile you copy settings to.
- Delegated voice tasks are sent through Hermes's chat RPC and logged by Hermes normally. Direct voice-only banter is not written directly to `state.db`.
- Read-only primary-key lookups against the active profile's `state.db` (`mode=ro`) distinguish user-initiated turns from background updates when speaking replies.
- Bundled recordings in `assets/voice-previews/*.mp3` are played for previews with no key and no network call.
- `scripts/sync_profiles.py` runs only when you run it: it copies the plugin into your other profiles and enables it there.

### Credentials

Keys are read strictly through the active profile's `agent.secret_scope.get_secret` API. The plugin never reads `.env`, `auth.json`, raw process environment variables, or literal `api_key` settings from `config.yaml`, never writes a key, and never switches to another profile to borrow one.

### Not included

No telemetry, no background daemons, no self updater.

## Optional: faster window listing on macOS

```bash
cd ~/.hermes/plugins/gemini-live-inline
mkdir -p bin && swiftc -O scripts/list_sources.swift -o bin/list-sources
```

Without it the plugin runs the Swift script directly.

## Using it with several profiles

Hermes loads plugin backend routes per profile. To copy and enable this plugin across your profiles:

```bash
python3 ~/.hermes/plugins/gemini-live-inline/scripts/sync_profiles.py
```

## Development

```bash
python3 scripts/build.py          # rebuild desktop/plugin.js from src/engine.js and src/desktop.js
python3 scripts/build.py --check  # check bundle freshness, syntax and allowed SDK imports
node --test tests/engine.test.mjs # engine tests
pytest tests/test_core.py         # backend tests
```

`scripts/generate_voice_previews.py` records the bundled previews again. It calls Google with the key in your environment.

## License

MIT
