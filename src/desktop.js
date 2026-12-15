import {
  Badge,
  Button,
  COMPOSER_AREAS,
  Codicon,
  Input,
  PALETTE_AREA,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
  Tip,
  atom,
  haptic,
  host,
  pluginSettingsHref,
  useComposerSession,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const PLUGIN_ID = 'gemini-live-inline'
const PLUGIN_TITLE = 'Gemini 4 Live (Inline)'
const STYLE_ID = 'gli-plugin-style'

const IDLE_STATE = {
  active: false,
  phase: 'idle',
  muted: false,
  videoMode: 'off',
  proactiveVideo: false,
  rantLock: false,
  rantBuffer: '',
  rantWordCount: 0,
  userTranscript: '',
  modelTranscript: '',
  previewDataUrl: '',
  activeDelegation: null,
  lastError: null,
  model: '',
  voice: '',
  elapsedSec: 0,
  micLevel: 0,
  screenSource: null,
  annotationCount: 0,
  screenOverlay: true,
  desktopControl: false,
  controlPaused: false,
  accessibilityGranted: null,
  pendingApproval: null,
  screenSources: { displays: [], windows: [], loading: false, error: null },
  webcamReady: false
}

const CSS = `
.gli-trigger {
  display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center;
  width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; cursor: pointer;
  background: transparent; color: var(--ui-text-secondary, #a0a0aa);
  transition: background-color .15s ease, color .15s ease, box-shadow .15s ease;
}
.gli-trigger:hover { background: color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 8%, transparent); color: var(--ui-text-primary, #f2f2f2); }
.gli-trigger[data-live] { color: #34d399; box-shadow: 0 0 0 1.5px #34d399, 0 0 10px color-mix(in srgb, #34d399 45%, transparent); }
.gli-trigger:focus-visible, .gli-trigger-chevron:focus-visible, .gli-quick button:focus-visible, .gli-strip button:focus-visible, .gli-stage button:focus-visible, .gli-picker button:focus-visible { outline: 2px solid var(--portal-raw-accent, #0000f2); outline-offset: 2px; }

.gli-trigger-group {
  display: inline-flex; flex: 0 0 auto; align-items: center; height: 32px; padding-inline-end: 2px;
  border-radius: var(--portal-radius-floating, 10px); transition: background-color .15s ease;
}
.gli-trigger-group:hover { background: var(--portal-raw-ink-4, color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 8%, transparent)); }
.gli-trigger-group[data-open] { background: var(--portal-raw-ink-10, color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 8%, transparent)); }
.gli-trigger-group > .gli-trigger:hover { background: transparent; }
.gli-trigger-chevron {
  display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center;
  width: 20px; height: 32px; margin-inline-start: -5px; padding: 0; border: 0; cursor: pointer;
  border-radius: var(--portal-radius-floating, 10px); background: transparent; color: var(--ui-text-tertiary, #80808a);
}
.gli-trigger-chevron:hover, .gli-trigger-chevron[aria-expanded='true'] { color: var(--ui-text-primary, #f2f2f2); }
.gli-trigger-group[data-live] > .gli-trigger-chevron { margin-inline-start: 2px; }
.gli-trigger-chevron > * { transition: transform .15s ease; }
.gli-trigger-chevron[aria-expanded='true'] > * { transform: rotate(180deg); }

.gli-quick {
  --popover-surface: var(--ui-bg-elevated, #14142e);
  z-index: 60; display: flex; flex-direction: column; gap: 8px; width: 288px; max-width: calc(100vw - 16px);
  max-height: var(--radix-popover-content-available-height); overflow-y: auto;
  padding: 10px; border-radius: 12px; background: var(--ui-bg-elevated, #14142e); color: var(--ui-text-primary, #f2f2f2);
  border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 14%, transparent);
  box-shadow: 0 10px 30px rgba(0, 0, 0, .35); font-size: 0.75rem; line-height: 1.35;
}
.gli-quick > * { flex: 0 0 auto; }
.gli-select-content { width: 224px; min-width: 180px; max-width: min(248px, calc(100vw - 32px)); max-height: 220px; }
.gli-quick-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.gli-quick-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.gli-quick-row > .gli-quick-select { flex: 1; min-width: 0; }
.gli-quick-row > .gli-pill { min-width: 34px; }
.gli-quick-switch { display: flex; align-items: center; gap: 10px; cursor: pointer; }
.gli-quick-text { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.gli-quick-timing { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.gli-quick-seg { width: 100%; }
/* Leave room for the menu scrollbar without truncating the timing labels. */
.gli-quick-seg button { padding-inline: 6px; }
.gli-quick-foot { padding-top: 6px; border-top: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 10%, transparent); }

.gli-wrap { display: flex; flex-direction: column; gap: 6px; width: 100%; margin-bottom: 6px; }
.gli-anchor { display: block; width: 100%; height: 0; margin-bottom: -6px; }
.gli-strip {
  position: relative; overflow: hidden; display: flex; flex-direction: column; gap: 6px;
  width: 100%; padding: 8px 10px 10px; border-radius: 12px;
  background: var(--ui-bg-elevated, #14142e); color: var(--ui-text-primary, #f2f2f2);
  border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 10%, transparent);
  font-size: 0.75rem; line-height: 1.35;
}
.gli-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.gli-row2 { padding-top: 6px; border-top: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 10%, transparent); flex-wrap: wrap; }
.gli-spacer { flex: 1; }

.gli-orb { position: relative; flex: 0 0 auto; width: 32px; height: 32px; margin-inline-start: 4px; --gli-halo: var(--portal-raw-voice-halo, #ff6ec7); }
.gli-orb::before {
  content: ''; position: absolute; inset: -7px; border-radius: 50%; filter: blur(3px);
  background: radial-gradient(circle, var(--gli-halo), transparent 68%);
  animation: gli-halo 3.2s ease-in-out infinite;
}
.gli-orb::after {
  content: ''; position: absolute; inset: 0; border-radius: 50%;
  background: radial-gradient(circle at 32% 28%, #c9d2ff, var(--portal-raw-accent, #0000f2) 55%, #1a0b4d);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 18%, transparent);
  animation: gli-morph 6s ease-in-out infinite, gli-breathe 3.2s ease-in-out infinite;
}
.gli-strip[data-speaking] .gli-orb::before { animation-duration: 1.4s; }
.gli-strip[data-speaking] .gli-orb::after { animation-duration: 2.4s, 1.4s; }
.gli-strip[data-rant] .gli-orb { --gli-halo: #fbbf24; }
.gli-strip[data-muted] .gli-orb::before { opacity: 0; animation: none; }
.gli-strip[data-muted] .gli-orb::after { filter: grayscale(1); opacity: .55; animation: none; }

.gli-meta { flex: 1; min-width: 0; padding-inline-start: 6px; }
.gli-status { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gli-sub { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; overflow: hidden; color: var(--ui-text-secondary, #a0a0aa); font-size: 0.6875rem; font-variant-numeric: tabular-nums; }
.gli-screen-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.gli-chip { overflow: hidden; text-overflow: ellipsis; max-width: 220px; padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, #34d399 16%, transparent); color: #34d399; }

.gli-preview { position: relative; flex: 0 0 auto; width: 112px; height: 63px; padding: 0; border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 16%, transparent); border-radius: 8px; overflow: hidden; background: #000; cursor: pointer; font: inherit; color: #fff; }
.gli-media { display: block; width: 100%; height: 100%; object-fit: cover; }
.gli-media[data-mirror] { transform: scaleX(-1); }
.gli-media[data-fit='contain'] { object-fit: contain; }
.gli-waiting { display: flex; width: 100%; height: 100%; align-items: center; justify-content: center; color: #a0a0aa; font-size: 0.6875rem; }
.gli-expand { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, .45); font-size: 18px; opacity: 0; transition: opacity .15s ease; }
.gli-preview:hover .gli-expand, .gli-preview:focus-visible .gli-expand { opacity: 1; }
.gli-badge { position: absolute; right: 3px; bottom: 3px; padding: 0 4px; border-radius: 3px; background: rgba(0, 0, 0, .7); color: #fff; font-size: 9px; line-height: 13px; }

.gli-stage { position: relative; align-self: flex-end; width: 360px; max-width: 100%; aspect-ratio: 16 / 9; border-radius: 12px; overflow: hidden; background: #000; border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 14%, transparent); }
.gli-stage-media { display: block; width: 100%; height: 100%; padding: 0; border: 0; background: transparent; cursor: pointer; font: inherit; }
.gli-stage-bar { position: absolute; left: 0; right: 0; top: 0; display: flex; align-items: center; gap: 6px; padding: 6px 8px 14px; background: linear-gradient(rgba(0, 0, 0, .8), transparent); color: #fff; font-size: 0.6875rem; pointer-events: none; }
.gli-stage-label { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gli-stage-btn { pointer-events: auto; flex: 0 0 auto; height: 22px; padding: 0 8px; border: 0; border-radius: 999px; background: rgba(0, 0, 0, .65); color: #fff; cursor: pointer; font: inherit; }
.gli-stage-btn:hover { background: var(--portal-raw-accent, #0000f2); }

.gli-picker {
  --popover-surface: var(--ui-bg-elevated, #14142e);
  z-index: 60; display: flex; flex-direction: column; gap: 6px; width: 340px; max-width: calc(100vw - 16px);
  padding: 8px; border-radius: 12px; background: var(--ui-bg-elevated, #14142e); color: var(--ui-text-primary, #f2f2f2);
  border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 14%, transparent); font-size: 0.75rem; line-height: 1.35;
}
.gli-picker-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-inline-start: 6px; font-weight: 500; }
.gli-picker-group { padding: 2px 6px; color: var(--ui-text-secondary, #a0a0aa); font-size: 0.6875rem; }
.gli-windows { max-height: 200px; overflow-y: auto; }
.gli-source, .gli-picker-action {
  display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 5px 6px; border: 0; border-radius: 7px;
  background: transparent; color: inherit; cursor: pointer; font: inherit; text-align: start;
}
.gli-source:hover, .gli-picker-action:hover { background: color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 8%, transparent); }
.gli-source[aria-pressed='true'] { background: color-mix(in srgb, #34d399 14%, transparent); }
.gli-source-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gli-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: transparent; }
.gli-source[aria-pressed='true'] .gli-dot { background: #34d399; }
.gli-picker-note { padding: 4px 6px; color: var(--ui-text-secondary, #a0a0aa); }
.gli-picker-stop { border-top: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 10%, transparent); padding-top: 6px; }
.gli-picker-stop button { justify-content: center; color: #f87171; }
.gli-voice-list { display: flex; flex-direction: column; gap: 2px; max-height: 260px; overflow-y: auto; }
.gli-voice-row { display: flex; flex: 0 0 auto; align-items: center; gap: 4px; }
.gli-voice-row > .gli-source { flex: 1; width: auto; }
.gli-tone { flex: 0 0 auto; color: var(--ui-text-secondary, #a0a0aa); font-size: 0.6875rem; }
.gli-voice-row > .gli-pill { min-width: 34px; margin-inline-end: 2px; }
.gli-split { display: inline-flex; flex: 0 0 auto; gap: 1px; }
.gli-split > .gli-pill:first-child { border-start-end-radius: 0; border-end-end-radius: 0; }
.gli-split > .gli-pill:last-child { padding: 0 8px; border-start-start-radius: 0; border-end-start-radius: 0; }

.gli-btn, .gli-pill, .gli-send, .gli-end {
  display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; gap: 5px;
  border: 0; cursor: pointer; white-space: nowrap; font: inherit; color: inherit;
}
.gli-btn { width: 36px; height: 36px; padding: 0; border-radius: 10px; background: transparent; color: var(--ui-text-secondary, #a0a0aa); }
.gli-btn:hover, .gli-btn[aria-pressed='true'] { background: color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 10%, transparent); color: var(--ui-text-primary, #f2f2f2); }
.gli-send { height: 36px; padding: 0 14px; border-radius: 999px; background: var(--portal-raw-accent, #0000f2); color: #fff; font-weight: 500; }
.gli-end { height: 36px; padding: 0 14px; border-radius: 999px; background: var(--ui-text-primary, #f2f2f2); color: var(--ui-bg-elevated, #14142e); font-weight: 500; }
.gli-pill { height: 26px; padding: 0 11px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 6%, transparent); color: var(--ui-text-secondary, #a0a0aa); }
.gli-pill:hover { color: var(--ui-text-primary, #f2f2f2); }
.gli-pill[aria-pressed='true'] { background: color-mix(in srgb, var(--portal-raw-accent, #0000f2) 38%, transparent); color: var(--ui-text-primary, #f2f2f2); }
.gli-pill[data-tone='rant'][aria-pressed='true'] { background: color-mix(in srgb, #fbbf24 24%, transparent); color: #fbbf24; }
.gli-pill[data-tone='cyan'] { --gli-pill-tone: #22d3ee; }
.gli-pill[data-tone='amber'] { --gli-pill-tone: #fbbf24; }
.gli-pill[data-tone='emerald'] { --gli-pill-tone: #34d399; }
.gli-pill[data-tone='rose'] { --gli-pill-tone: #fb7185; }
.gli-pill[data-tone]:not([data-tone='rant']) { background: color-mix(in srgb, var(--gli-pill-tone) 14%, transparent); color: var(--gli-pill-tone); }
.gli-pill[data-tone]:not([data-tone='rant']):hover { background: color-mix(in srgb, var(--gli-pill-tone) 24%, transparent); }
.gli-approval { padding: 4px 6px; border-radius: 8px; background: color-mix(in srgb, #fbbf24 9%, transparent); }
.gli-approval > span { flex: 1; overflow-wrap: anywhere; }
.gli-permission { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.gli-permission > .gli-chip { flex: 0 0 auto; }
.gli-permission > .gli-chip[data-needed] { color: #fbbf24; background: color-mix(in srgb, #fbbf24 16%, transparent); }
.gli-permission-link { border: 0; padding: 0; background: transparent; color: #fbbf24; cursor: pointer; font: inherit; text-decoration: underline; }

.gli-rant { border-radius: 8px; padding: 6px 8px; background: color-mix(in srgb, #fbbf24 9%, transparent); border: 1px solid color-mix(in srgb, #fbbf24 30%, transparent); }
.gli-rant-count { color: #fbbf24; font-size: 0.6875rem; font-variant-numeric: tabular-nums; }
.gli-rant-text { max-height: 56px; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.gli-error { color: #f87171; overflow-wrap: anywhere; }

.gli-captions {
  display: flex; flex-direction: column; gap: 3px; max-height: 76px; overflow-y: auto; padding: 6px 8px; border-radius: 8px;
  background: color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 4%, transparent);
  border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 8%, transparent);
  font-size: 0.72rem; line-height: 1.35; user-select: text;
}
.gli-cap-line { white-space: pre-wrap; overflow-wrap: anywhere; }
.gli-cap-who { margin-inline-end: 6px; font-weight: 600; color: var(--ui-text-secondary, #a0a0aa); }
.gli-cap-who[data-role='agent'] { color: #34d399; }

.gli-glow {
  position: absolute; left: 0; right: 0; bottom: 0; height: 3px; pointer-events: none;
  background: linear-gradient(90deg, var(--portal-raw-accent, #0000f2), #a855f7, #ec4899, #ef4444, #f59e0b, #eab308);
  transform-origin: center; transition: transform .1s linear, opacity .1s linear;
}

.gli-settings { display: flex; flex-direction: column; gap: 12px; max-width: 600px; font-size: 0.8125rem; color: var(--ui-text-primary, #f2f2f2); }
.gli-profile-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.gli-profile-bar .gli-profile { width: 200px; }
.gli-card { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border-radius: 10px; border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 10%, transparent); }
.gli-card-title { margin: 0; font-size: 0.8125rem; font-weight: 600; }
.gli-field { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.gli-label { display: flex; flex-direction: column; min-width: 0; color: var(--ui-text-secondary, #a0a0aa); }
.gli-field > .gli-control { flex: 0 0 auto; width: 260px; max-width: 60%; }
.gli-voice { display: flex; flex: 0 0 auto; align-items: center; gap: 6px; width: 260px; max-width: 60%; }
.gli-voice > .gli-voice-select { flex: 1; min-width: 0; }
.gli-voice > .gli-voice-preview { flex: 0 0 auto; min-width: 88px; }
.gli-hint { color: var(--ui-text-secondary, #a0a0aa); font-size: 0.6875rem; opacity: .8; }
.gli-stack { display: flex; flex-direction: column; gap: 6px; }
.gli-warning { color: #fbbf24; }
.gli-unsaved { color: #fbbf24; font-weight: 500; }
.gli-savebar { position: sticky; bottom: -5rem; z-index: 5; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border-radius: 10px; background: var(--ui-bg-elevated, #14142e); border: 1px solid color-mix(in srgb, var(--ui-text-primary, #f2f2f2) 14%, transparent); }
.gli-savenote { min-width: 0; overflow-wrap: anywhere; }
.gli-shot { max-width: 100%; border-radius: 8px; }

@keyframes gli-breathe { 50% { transform: scale(1.05); } }
@keyframes gli-halo { 0%, 100% { opacity: .35; transform: scale(.94); } 50% { opacity: .9; transform: scale(1.08); } }
@keyframes gli-morph {
  0%, 100% { border-radius: 50%; }
  25% { border-radius: 53% 47% 51% 49% / 48% 54% 46% 52%; }
  50% { border-radius: 47% 53% 48% 52% / 53% 47%; }
  75% { border-radius: 51% 49% 54% 46% / 49% 51%; }
}
@media (prefers-reduced-motion: reduce) { .gli-orb::before, .gli-orb::after { animation: none !important; } .gli-trigger-chevron > * { transition: none; } }
`

const NAME_FALLBACKS = { default: 'Hermes' }

// SelectContent only has a minimum width. Inline, so it wins over the app's utility classes.
const QUICK_SELECT_STYLE = { width: 224, minWidth: 180, maxWidth: 'min(248px, calc(100vw - 32px))', maxHeight: 220 }
const SETTINGS_SELECT_STYLE = { maxWidth: 'min(320px, calc(100vw - 32px))', maxHeight: 260 }

// Google's prebuilt voices and their tones, as in core.py CURATED_VOICES.
const PRESET_VOICES = [
  ['Zephyr', 'Bright'], ['Puck', 'Upbeat'], ['Charon', 'Informative'], ['Kore', 'Firm'], ['Fenrir', 'Excitable'],
  ['Leda', 'Youthful'], ['Orus', 'Firm'], ['Aoede', 'Breezy'], ['Callirrhoe', 'Easy-going'], ['Autonoe', 'Bright'],
  ['Enceladus', 'Breathy'], ['Iapetus', 'Clear'], ['Umbriel', 'Easy-going'], ['Algieba', 'Smooth'], ['Despina', 'Smooth'],
  ['Erinome', 'Clear'], ['Algenib', 'Gravelly'], ['Rasalgethi', 'Informative'], ['Laomedeia', 'Upbeat'], ['Achernar', 'Soft'],
  ['Alnilam', 'Firm'], ['Schedar', 'Even'], ['Gacrux', 'Mature'], ['Pulcherrima', 'Forward'], ['Achird', 'Friendly'],
  ['Zubenelgenubi', 'Casual'], ['Vindemiatrix', 'Gentle'], ['Sadachbia', 'Lively'], ['Sadaltager', 'Knowledgeable'], ['Sulafat', 'Warm']
]

const $state = atom(IDLE_STATE)
const $profiles = atom([])
// The bot the current call was started with. Its key, voice and name hold for the whole call.
const $callProfile = atom('')
// The chat the call is pinned to: { sessionId, storedSessionId, onScreen }, or null on a fresh draft.
const $callSession = atom(null)
const $noConnection = atom(null)

let callConnection = null
let engine = null
let pluginCtx = null
// LiveStrip (including split views) and Settings share one preview and one audio pause.
let activePreview = null

function message(error) {
  return (error && error.message) || String(error)
}

function fail(error) {
  host.notify({ kind: 'error', title: PLUGIN_TITLE, message: message(error) })
}

function getFocusedProfile() {
  return host.state.focusedSessionProfile.get() || host.state.profile.get() || 'default'
}

function getFocusedConnection() {
  return host.state.focusedSessionOwner?.get()?.connectionId || getWindowConnection()
}

function getWindowConnection() {
  return host.state.connectionId?.get() || null
}

// False once a request would reach another machine: the window switched servers, or ctx.rest would
// follow the focused chat elsewhere. Focus on a terminal or another tile of the same host is fine.
function onCallHost(connection, windowConnection) {
  const differs = (from, to) => Boolean(from && to && from !== to)

  return !differs(windowConnection, getWindowConnection()) && !differs(connection, getFocusedConnection())
}

// Read at click time: pressing inside a tile focuses it first. The host gives composer.actions no
// composer session today, so the focused chat stands in for it.
function captureTarget(composer) {
  return {
    sessionId: composer?.sessionId || host.state.focusedSessionId.get() || null,
    storedSessionId: composer?.storedSessionId || host.state.focusedStoredSessionId?.get() || null,
    profile: getFocusedProfile(),
    connection: getFocusedConnection()
  }
}

// An explicit ?profile= wins over the focused chat's profile that ctx.rest would otherwise add.
function withProfile(path, profile) {
  if (!profile || /[?&]profile=/.test(path)) {
    return path
  }

  return `${path}${path.includes('?') ? '&' : '?'}profile=${encodeURIComponent(profile)}`
}

function postScoped(ctx, path, body, profile) {
  return ctx.rest(withProfile(path, profile), { method: 'POST', body })
}

// The plugin's list says which bots to show and their state here; the app's list adds display names
// and stands in when the route is unavailable.
async function loadProfiles() {
  const [app, own] = await Promise.allSettled([
    Promise.resolve().then(() => host.profiles.list()),
    Promise.resolve().then(() => pluginCtx.rest('/profiles'))
  ])
  const entries = ({ value }) => (Array.isArray(value) ? value : value?.profiles) || []
  const known = new Map(entries(app).map(row => [row.name, row]))
  const listed = entries(own)
  const rows = listed.length ? listed.map(row => {
    const appRow = known.get(row.name)
    const displayName = row.display_name && row.display_name !== row.name
      ? row.display_name : appRow?.display_name || row.display_name
    return { ...appRow, ...row, display_name: displayName }
  }) : [...known.values()].filter(row => !/^(?:qa-|zz-|\.)/.test(row.name))

  if (rows.length) {
    $profiles.set(rows)
  }
}

function botName(profile, rows) {
  const row = rows.find(entry => entry.name === profile)
  // A display_name equal to the id is a placeholder, not a name.
  const named = row?.display_name === profile ? '' : row?.display_name
  const title = named || row?.bot_title || NAME_FALLBACKS[profile]

  // Roster titles can include a role after the display name.
  if (title) {
    return title.split(/\s+[-–—|]\s+/)[0].trim()
  }

  return profile
    .split(/[-_]+/)
    .filter(Boolean)
    .map(word => word[0].toUpperCase() + word.slice(1))
    .join(' ')
}

function getEngine(target = captureTarget()) {
  if (engine?.getState().active) {
    return engine
  }

  // A new call gets a fresh transcript, camera selection and draft session.
  engine?.dispose()
  let voiceSessionId = ''
  const { profile: callProfile, connection, sessionId, storedSessionId } = target
  const windowConnection = getWindowConnection()
  callConnection = connection
  let pinned = sessionId && sessionId !== 'new' ? { sessionId, storedSessionId, onScreen: true } : null
  let lease
  // A user-started call takes the interactive slot instead of queuing behind background dials.
  const dial = { spawnPriority: 'foreground' }
  async function findRoute() {
    let routes
    try {
      routes = await host.profileRoutes()
    } catch (error) {
      if (connection) throw error
      return callProfile
    }
    const matches = routes.filter(row => row.profile === callProfile || row.targetProfile === callProfile)
    const exact = matches.filter(row => row.connectionId === connection)
    const found = exact.find(row => row.profile === callProfile) || exact[0]
    if (found) return found
    // A local route stands in only for a local call, never for a remote one.
    const local = !connection || connection === 'local' ? matches.filter(row => row.mode === 'local') : []
    if (local.length === 1) return local[0]
    if (!connection) return callProfile
    throw new Error('The call profile is unavailable.')
  }
  async function openRoute() {
    const route = await findRoute()
    return { route, release: await host.retainProfile?.(route, dial) }
  }
  async function rpc(method, params, timeoutMs) {
    if (!host.requestProfile) return host.request(method, params, timeoutMs)
    lease ??= openRoute().catch(error => { lease = null; throw error })
    const { route } = await lease
    return host.requestProfile(route, method, params, timeoutMs, dial)
  }
  async function postOverlay(path, body, profile) {
    if (!onCallHost(connection, windowConnection)) throw new Error('The call connection is no longer focused.')
    return postScoped(pluginCtx, path, body, profile)
  }
  $callProfile.set(callProfile)
  $callSession.set(pinned)
  void loadProfiles()
  const own = createInlineLiveEngine({
    getFocusedProfile: () => {
      if (pinned) return callProfile
      return onCallHost(connection, windowConnection) ? getFocusedProfile() : ''
    },
    rest: async (path, opts) => {
      if (path === '/session') {
        const starting = engine
        await settingsQueue
        if (starting !== engine || !starting?.getState().active) throw new Error('The call has ended.')
      }
      if (!onCallHost(connection, windowConnection)) throw new Error('The call connection is no longer focused.')
      return pluginCtx.rest(withProfile(path, callProfile), opts)
    },
    turnOrigin: async (ids, pf) => {
      if (!onCallHost(connection, windowConnection)) return null
      try {
        return await pluginCtx.rest(withProfile('/turn-origin?row_ids=' + encodeURIComponent(ids.join(',')), pf?.profile || callProfile))
      } catch {
        return null
      }
    },
    overlayState: (body, pf) => postOverlay('/overlay/state', body, pf?.profile || callProfile),
    overlayAnnotate: (body, pf) => postOverlay('/overlay/annotate', body, pf?.profile || callProfile),
    overlayAction: ({ profile: _modelProfile, ...body }, pf) => postOverlay('/overlay/action', body, pf?.profile || callProfile),
    overlayClear: () => postOverlay('/overlay/clear', {}),
    overlayStop: () => postOverlay('/overlay/stop', {}),
    getBotName: () => botName(callProfile, $profiles.get()),
    rpc,
    getPrimarySessionId: () => host.state.activeSessionId?.get(),
    isSessionBusy: id => Boolean(id && (host.state.busyBySession?.get()?.[id] ||
      (host.state.focusedSessionId.get() === id && host.state.busy?.get()))),
    onComposerSession: (id, storedId) => {
      if (engine !== own) return
      pinned = { sessionId: id, storedSessionId: storedId, onScreen: true }
      $callSession.set(pinned)
    },
    // Sends through the chat's visible composer. No session id would mean "whichever composer is
    // active", so it declines instead.
    submitToComposer: (sessionId, text) => {
      if (!sessionId || typeof host.composer?.submit !== 'function') return false
      if (!onCallHost(connection, windowConnection)) return false
      if (sessionId === 'new' && getFocusedProfile() !== callProfile) return false
      return Boolean(host.composer.submit(sessionId, text))
    },
    onStopped: () => lease?.then(({ release }) => release?.(), () => {}),
    getFocusedSessionId: () => {
      // A reconnect or backend restart re-resumes the chat under a new runtime id. LiveStrip and
      // focus both name it by the stored id; take the newest runtime id from either.
      if (engine === own && $callSession.get()) {
        pinned = $callSession.get()
      }

      const focusedStored = host.state.focusedStoredSessionId?.get()
      const focusedId = host.state.focusedSessionId.get()

      if (pinned?.storedSessionId && focusedStored === pinned.storedSessionId && focusedId && focusedId !== pinned.sessionId) {
        pinned = { ...pinned, sessionId: focusedId }

        if (engine === own) {
          $callSession.set(pinned)
        }
      }

      return pinned?.sessionId || focusedId
    },
    // Voice started on a fresh draft still needs a session for delegated work to run in.
    createSession: async () => {
      if (!voiceSessionId) {
        const created = await rpc('session.create', { profile: callProfile }, 30000)
        voiceSessionId = (created && created.session_id) || ''

        // No composer shows this new chat, so the strip stays where the draft was.
        if (voiceSessionId && engine === own) {
          pinned = { sessionId: voiceSessionId, storedSessionId: null, onScreen: false }
          $callSession.set(pinned)
        }
      }

      return voiceSessionId
    },
    onEvent: (type, listener) => pluginCtx.onEvent(type, event => {
      if (!event.connectionId || !connection || event.connectionId === connection) listener(event)
    }),
    notify: note => host.notify(typeof note === 'string' ? { kind: 'info', title: PLUGIN_TITLE, message: note } : note),
    onState: next => $state.set({ ...IDLE_STATE, ...next })
  })
  engine = own

  return engine
}

// Every control routes through here so a rejected engine call surfaces as a toast.
async function run(action, target) {
  haptic('tap')

  try {
    await action(getEngine(target))
  } catch (error) {
    fail(error)
  }
}

function toggleCall(target = captureTarget()) {
  activePreview?.stop()
  return run(async live => {
    if ($state.get().active) {
      await live.stop()
    } else {
      await live.start({ sessionId: target.sessionId, storedSessionId: target.storedSessionId })
    }
  }, target)
}

function whenLive(action) {
  if (!$state.get().active) {
    host.notify({ kind: 'info', title: PLUGIN_TITLE, message: 'Start a live call first.' })

    return
  }

  void run(action)
}

const toggleVideo = mode => whenLive(live => live.setVideoMode($state.get().videoMode === mode ? 'off' : mode))
const toggleRantLock = () => whenLive(live => live.setRantLock(!$state.get().rantLock))
const toggleProactive = () => whenLive(live => live.setProactiveVideo(!$state.get().proactiveVideo))
const toggleMute = () => whenLive(live => live.toggleMute())
const sendRant = () => whenLive(live => live.sendRant())
const refreshSources = () => whenLive(live => live.refreshScreenSources())
const shareSource = source => whenLive(live => live.setScreenSource(source))
const stopScreen = () => whenLive(live => live.setVideoMode('off'))
const shareMainScreen = () => shareSource(null)

function svg(size, children) {
  return jsx('svg', {
    'aria-hidden': true,
    fill: 'none',
    height: size,
    stroke: 'currentColor',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    strokeWidth: 1.8,
    viewBox: '0 0 24 24',
    width: size,
    children
  })
}

// Voice bars inside an eye outline: live voice plus vision.
const liveIcon = () =>
  svg(18, [
    jsx('path', { d: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z' }, 'eye'),
    jsx('path', { d: 'M8.5 11v2M12 8.5v7M15.5 10.5v3' }, 'voice')
  ])

const micIcon = muted =>
  svg(16, [
    jsx('rect', { x: 9, y: 3, width: 6, height: 11, rx: 3 }, 'body'),
    jsx('path', { d: 'M5 11a7 7 0 0 0 14 0M12 18v3' }, 'stand'),
    muted ? jsx('path', { d: 'M4 4l16 16' }, 'slash') : null
  ])

const QUICK_LABEL = 'Gemini 4 Live quick settings'

function TriggerButton() {
  const active = useValue($state).active
  const focused = useValue(host.state.focusedSessionProfile)
  const appProfile = useValue(host.state.profile)
  const profile = focused || appProfile || 'default'
  const owner = useValue(host.state.focusedSessionOwner || $noConnection)
  const windowConnection = useValue(host.state.connectionId || $noConnection)
  const connection = owner?.connectionId || windowConnection
  const composer = useComposerSession()
  const [open, setOpen] = useState(false)
  const label = active ? 'End Gemini 4 Live' : 'Start Gemini 4 Live voice and vision'
  const close = () => setOpen(false)

  return jsxs('span', {
    className: 'gli-trigger-group',
    'data-live': active ? '' : undefined,
    'data-open': open ? '' : undefined,
    children: [
      jsx(Tip, {
        label,
        children: jsx('button', {
          'aria-label': label,
          'aria-pressed': active,
          className: 'gli-trigger',
          'data-live': active ? '' : undefined,
          onClick: () => {
            close()
            void toggleCall(captureTarget(composer))
          },
          type: 'button',
          children: liveIcon()
        })
      }),
      jsxs(Popover, {
        onOpenChange: setOpen,
        open,
        children: [
          jsx(Tip, {
            disabled: open,
            label: QUICK_LABEL,
            children: jsx(PopoverTrigger, {
              asChild: true,
              children: jsx('button', {
                'aria-expanded': open,
                'aria-label': QUICK_LABEL,
                className: 'gli-trigger-chevron',
                type: 'button',
                children: jsx(Codicon, { name: 'chevron-up', size: '0.75rem' })
              })
            })
          }),
          jsx(PopoverContent, {
            align: 'end',
            'aria-label': QUICK_LABEL,
            className: 'gli-quick',
            side: 'top',
            // No arrow, like the Dictate menu beside it.
            variant: 'menu',
            // Keyed, so a focus change to another bot starts over with that bot's settings.
            children: open ? jsx(QuickSettingsMenu, { close, connection, profile }, JSON.stringify([connection, profile])) : null
          })
        ]
      })
    ]
  })
}

function statusText(state, agentName) {
  if (state.phase === 'connecting' || state.phase === 'reconnecting') {
    return 'Connecting...'
  }

  if (state.phase === 'error') {
    return 'Call failed'
  }

  if (state.rantLock) {
    return 'Rant Lock, listening silently'
  }

  if (state.phase === 'speaking') {
    return `${agentName} is talking`
  }

  if (state.activeDelegation?.status === 'running') {
    return `${agentName} is working...`
  }

  return state.muted ? `${agentName} is muted` : `${agentName} is listening`
}

function clock(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0))

  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

function delegationLabel(delegation) {
  if (!delegation) {
    return ''
  }

  if (typeof delegation === 'string') {
    return delegation
  }

  return delegation.summary || delegation.label || delegation.task || delegation.name || 'Hermes is working'
}

function RantPreview({ text, words }) {
  const box = useRef(null)

  // Follow the newest words; the whole buffer stays scrollable above them.
  useEffect(() => {
    if (box.current) {
      box.current.scrollTop = box.current.scrollHeight
    }
  }, [text])

  return jsxs('div', {
    className: 'gli-rant',
    children: [
      jsx('div', { className: 'gli-rant-count', children: `${words} ${words === 1 ? 'word' : 'words'} buffered` }),
      jsx('div', { className: 'gli-rant-text', ref: box, children: text })
    ]
  })
}

function LiveCaptions({ agentName, modelText, userText }) {
  const box = useRef(null)

  useEffect(() => {
    if (box.current) {
      box.current.scrollTop = box.current.scrollHeight
    }
  }, [userText, modelText])

  const line = (role, who, text) =>
    jsxs('div', {
      className: 'gli-cap-line',
      children: [jsx('span', { className: 'gli-cap-who', 'data-role': role, children: who }), text]
    })

  return jsxs('div', {
    className: 'gli-captions',
    ref: box,
    children: [userText ? line('user', 'You', userText) : null, modelText ? line('agent', agentName, modelText) : null]
  })
}

function Pill({ label, onClick, pressed, tone }) {
  return jsx('button', {
    'aria-pressed': pressed,
    className: 'gli-pill',
    'data-tone': tone,
    onClick,
    type: 'button',
    children: label
  })
}

function AccessibilityStatus({ granted, quick, profile }) {
  const needed = granted === false
  const hint = 'Turn on osascript and Hermes in System Settings → Privacy & Security → Accessibility.'
  const open = async () => {
    try {
      const result = await postScoped(pluginCtx, '/overlay/open-accessibility', {}, profile)
      if (result?.ok === false) throw new Error(result.error || 'Could not open Accessibility Settings.')
    } catch (error) {
      fail(error)
    }
  }

  if (quick) {
    return jsxs('div', {
      className: 'gli-permission',
      children: [
        jsx('span', { className: 'gli-warning', children: 'macOS Accessibility permission needed.' }),
        jsx('span', { className: 'gli-hint', children: hint }),
        jsx('button', { className: 'gli-permission-link', onClick: open, type: 'button', children: 'Open Accessibility Settings' })
      ]
    })
  }

  return jsxs('div', {
    className: 'gli-permission',
    children: [
      jsx('span', { className: 'gli-label', children: 'macOS Accessibility' }),
      needed || granted ? jsx('span', {
        className: 'gli-chip',
        'data-needed': needed ? '' : undefined,
        children: needed ? 'Permission needed' : 'Granted'
      }) : jsx('span', { className: 'gli-hint', children: 'Status unavailable' }),
      needed ? jsx('span', { className: 'gli-hint', children: hint }) : null,
      needed ? jsx(Pill, { label: 'Open Accessibility Settings', onClick: open }) : null
    ]
  })
}

function sourceName(source) {
  if (!source) {
    return ''
  }

  const name = source.label || [source.owner, source.title].filter(Boolean).join(' — ') || String(source.id)

  return source.width && source.height && !/\d\s*[×x]\s*\d/.test(name) ? `${name} (${source.width}×${source.height})` : name
}

function SourceList({ active, onPick, sources, title }) {
  return jsxs('div', {
    children: [
      jsx('div', { className: 'gli-picker-group', children: title }),
      ...sources.map(source => {
        const name = sourceName(source)

        return jsxs(
          'button',
          {
            'aria-pressed': Boolean(active && active.id === source.id && active.kind === source.kind),
            className: 'gli-source',
            onClick: () => onPick(source),
            title: name,
            type: 'button',
            children: [
              jsx('span', { 'aria-hidden': true, className: 'gli-dot' }),
              jsx('span', { className: 'gli-source-name', children: name })
            ]
          },
          `${source.kind}:${source.id}`
        )
      })
    ]
  })
}

function SourcePicker({ close, state }) {
  const sharing = state.videoMode === 'screen'
  const { displays = [], windows = [], loading, error } = state.screenSources || {}
  const empty = !displays.length && !windows.length
  const active = sharing ? state.screenSource : null

  const pick = source => {
    close()
    void shareSource(source)
  }

  return jsxs('div', {
    style: { display: 'contents' },
    children: [
      jsxs('div', {
        className: 'gli-picker-head',
        children: [
          jsx('span', { children: 'Share screen or window' }),
          jsx('button', {
            className: 'gli-pill',
            disabled: loading,
            onClick: refreshSources,
            type: 'button',
            children: loading ? 'Refreshing...' : '↻ Refresh'
          })
        ]
      }),
      error ? jsx('div', { className: 'gli-picker-note gli-error', role: 'alert', children: message(error) }) : null,
      loading && empty ? jsx('div', { className: 'gli-picker-note', role: 'status', children: 'Looking for screens and windows...' }) : null,
      displays.length ? jsx(SourceList, { active, onPick: pick, sources: displays, title: 'Displays' }) : null,
      !empty
        ? jsx('div', {
            className: 'gli-windows',
            children: windows.length
              ? jsx(SourceList, { active, onPick: pick, sources: windows, title: 'Windows' })
              : jsx('div', { className: 'gli-picker-note', children: 'No open windows found.' })
          })
        : null,
      // Without a source list (browser capture, or listing failed) plain screen share still works.
      empty && !loading && !sharing
        ? jsx('button', {
            className: 'gli-picker-action',
            onClick: () => {
              close()
              void shareMainScreen()
            },
            type: 'button',
            children: 'Share main screen'
          })
        : null,
      sharing
        ? jsx('div', {
            className: 'gli-picker-stop',
            children: jsx('button', {
              className: 'gli-picker-action',
              onClick: () => {
                close()
                void stopScreen()
              },
              type: 'button',
              children: 'Stop sharing'
            })
          })
        : null
    ]
  })
}

// Voice id to name and tone: the curated voices, then whatever /voices adds, then any voice in use.
function voiceOptions(listed, inUse) {
  const voices = new Map(PRESET_VOICES.map(([id, tone]) => [id, { name: id, tone }]))

  for (const entry of listed) {
    const [id] = catalogNames([entry], 'voices')

    if (id) {
      voices.set(id, { name: entry.label || id, tone: entry.description || voices.get(id)?.tone || '' })
    }
  }

  for (const id of inUse) {
    if (id && !voices.has(id)) {
      voices.set(id, { name: id, tone: '' })
    }
  }

  return voices
}

function useVoicePreview() {
  // null when idle, else { voice, status: 'loading' | 'playing' }.
  const [preview, setPreview] = useState(null)
  const previewAudio = useRef(null)
  // Bumped on every stop, so a late preview reply or audio event is dropped.
  const previewRun = useRef(0)

  const stop = () => {
    previewRun.current += 1
    previewAudio.current?.pause()
    previewAudio.current = null
    if (activePreview?.owner === previewRun) {
      activePreview.engine?.setAudioPaused(false)
      activePreview = null
    }
    setPreview(null)
  }

  const play = async (profile, voice, onError) => {
    activePreview?.stop()
    activePreview = { owner: previewRun, stop, engine }

    const run = previewRun.current
    const failed = error => {
      if (run === previewRun.current) {
        stop()
        onError(`Voice preview failed: ${message(error)}`)
      }
    }

    setPreview({ voice, status: 'loading' })
    engine?.setAudioPaused?.(true)

    try {
      const result = await pluginCtx.rest(withProfile('/voice-preview', profile), {
        method: 'POST',
        body: { profile, voice }
      })

      if (run !== previewRun.current) {
        return
      }

      if (result?.ok === false || !result?.data_url) {
        throw new Error(result?.error || result?.reason || 'No preview audio returned.')
      }

      const audio = new Audio(result.data_url)
      previewAudio.current = audio
      audio.onended = () => {
        if (run === previewRun.current) {
          stop()
        }
      }
      audio.onerror = () => failed(new Error('The audio could not be played.'))
      setPreview({ voice, status: 'playing' })
      await audio.play()
    } catch (error) {
      failed(error)
    }
  }

  useEffect(() => stop, [])

  return { preview, play, stop }
}

// One write at a time, so quick clicks reach the profile's config in the order they were made.
let settingsQueue = Promise.resolve()

function postSettings(profile, patch, connection) {
  const windowConnection = getWindowConnection()
  const sent = settingsQueue.then(async () => {
    if (!onCallHost(connection, windowConnection)) throw new Error('The settings connection is no longer focused.')
    const result = await pluginCtx.rest(withProfile('/settings', profile), {
      method: 'POST',
      body: { profile, ...patch }
    })

    if (result?.ok === false || Object.keys(patch).some(key => result?.ignored?.includes(key))) {
      throw new Error(result.error || 'The running backend did not accept the change.')
    }
  })
  settingsQueue = sent.catch(() => {})

  return sent
}

// Remembers the pick for the bot's next calls; the live switch does not wait for it.
async function saveVoice(profile, voice) {
  try {
    await postSettings(profile, { voice }, callConnection)
  } catch (error) {
    fail(new Error(`Voice not saved: ${message(error)}`))
  }
}

function VoicePicker({ agentName, current, onPick, player, profile }) {
  const [listed, setListed] = useState([])
  const [note, setNote] = useState('')

  // The curated voices show at once, and stay if the route fails.
  useEffect(() => {
    let cancelled = false

    void Promise.resolve()
      .then(() => pluginCtx.rest(withProfile('/voices', profile)))
      .then(result => {
        if (!cancelled) {
          setListed(result?.voices || [])
        }
      })
      .catch(() => {})

    return () => {
      cancelled = true
    }
  }, [profile])

  const togglePreview = id => {
    haptic('tap')
    setNote('')

    if (player.preview?.voice === id) {
      player.stop()
    } else {
      void player.play(profile, id, setNote)
    }
  }

  return jsxs('div', {
    style: { display: 'contents' },
    children: [
      jsx('div', { className: 'gli-picker-head', children: jsx('span', { children: `Voice for ${agentName}` }) }),
      note ? jsx('div', { className: 'gli-picker-note gli-error', role: 'alert', children: note }) : null,
      jsx('div', {
        className: 'gli-voice-list',
        children: [...voiceOptions(listed, [current])].map(([id, { name, tone }]) => {
          const status = player.preview?.voice === id ? player.preview.status : ''
          const previewLabel = status ? `Stop ${name} preview` : `Preview ${name}`

          return jsxs(
            'div',
            {
              className: 'gli-voice-row',
              children: [
                jsxs('button', {
                  'aria-pressed': id === current,
                  className: 'gli-source',
                  onClick: () => onPick(id),
                  type: 'button',
                  children: [
                    jsx('span', { 'aria-hidden': true, className: 'gli-dot' }),
                    jsx('span', { className: 'gli-source-name', children: name }),
                    tone ? jsx('span', { className: 'gli-tone', children: tone }) : null
                  ]
                }),
                jsx('button', {
                  'aria-label': previewLabel,
                  className: 'gli-pill',
                  onClick: () => togglePreview(id),
                  title: previewLabel,
                  type: 'button',
                  children: status === 'loading' ? '…' : status === 'playing' ? '■' : '▶'
                })
              ]
            },
            id
          )
        })
      })
    ]
  })
}

// The webcam plays its local stream at full frame rate; Gemini receives the engine's sampled frames.
function VideoFeed({ frame, mirrored, stream }) {
  const video = useRef(null)

  useEffect(() => {
    const node = video.current

    if (!node || !stream) {
      return undefined
    }

    node.srcObject = stream
    // autoPlay covers the normal case; a rejected play() leaves the last frame up.
    node.play()?.catch(() => {})

    return () => {
      node.srcObject = null
    }
  }, [stream])

  const props = {
    className: 'gli-media',
    'data-fit': mirrored ? undefined : 'contain',
    'data-mirror': mirrored ? '' : undefined
  }

  if (stream) {
    return jsx('video', { ...props, autoPlay: true, muted: true, playsInline: true, ref: video })
  }

  return frame
    ? jsx('img', { ...props, alt: 'Live video preview', src: frame })
    : jsx('span', { className: 'gli-waiting', children: 'Starting...' })
}

function LiveStrip() {
  const state = useValue($state)
  const focused = useValue(host.state.focusedSessionId)
  const { sessionId, storedSessionId } = useComposerSession()
  const callSession = useValue($callSession)
  const callProfile = useValue($callProfile)
  const agentName = botName(callProfile || 'default', useValue($profiles))
  // '', 'source' or 'voice': only one picker is ever open.
  const [openPicker, setOpenPicker] = useState('')
  const openPickerRef = useRef('')
  openPickerRef.current = openPicker
  const pickerOpen = openPicker === 'source'
  const voicePickerOpen = openPicker === 'voice'
  const player = useVoicePreview()
  const [expanded, setExpanded] = useState(false)
  const opener = useRef(null)
  const dismissedOutside = useRef(false)

  // Split view mounts one composer per tile; the strip stays on the call's chat wherever focus goes.
  // A call started on a fresh draft has no composer to stay on, so it follows focus.
  const ownsCall = callSession?.onScreen
    ? sessionId === callSession.sessionId ||
      Boolean(storedSessionId && storedSessionId === callSession.storedSessionId)
    : !(focused && sessionId !== focused)
  const visible = state.active && ownsCall
  const videoOn = state.active && state.videoMode !== 'off'

  // The call's tile was re-resumed under a new runtime id: send the next ask to that one.
  useEffect(() => {
    const call = $callSession.get()

    if (state.active && call?.storedSessionId && storedSessionId === call.storedSessionId && sessionId && sessionId !== call.sessionId) {
      $callSession.set({ ...call, sessionId })
    }
  }, [state.active, sessionId, storedSessionId, callSession])

  useEffect(() => {
    if (!visible) {
      setOpenPicker('')
    }
  }, [visible])

  // Covers every way the voice picker closes, including the call ending.
  useEffect(() => {
    if (!voicePickerOpen) {
      player.stop()
    }
  }, [voicePickerOpen])

  useEffect(() => {
    if (!videoOn) {
      setExpanded(false)
    }
  }, [videoOn])

  if (!visible) {
    return null
  }

  const toggle = (name, event) => {
    opener.current = event.currentTarget
    dismissedOutside.current = false
    setOpenPicker(openPicker === name ? '' : name)
  }

  const togglePicker = event => {
    if (!pickerOpen) {
      void refreshSources()
    }

    toggle('source', event)
  }

  const closePicker = () => setOpenPicker('')

  const pickVoice = id => {
    player.stop()
    closePicker()
    whenLive(live => live.setVoice?.(id))
    void saveVoice(callProfile, id)
  }

  const picker = (name, label, content) =>
    jsxs(Popover, {
      onOpenChange: open => setOpenPicker(current => (open ? name : current === name ? '' : current)),
      open: openPicker === name,
      children: [
        jsx(PopoverTrigger, { asChild: true, children: jsx('span', { 'aria-hidden': true, className: 'gli-anchor' }) }),
        jsx(PopoverContent, {
          align: 'start',
          'aria-label': label,
          className: 'gli-picker',
          onCloseAutoFocus: event => {
            event.preventDefault()

            // Switching pickers leaves focus to the one that just opened.
            if (!dismissedOutside.current && !openPickerRef.current) {
              opener.current?.focus()
            }
          },
          // The toggle buttons open and close pickers themselves; dismissing here would reopen one.
          onInteractOutside: event => {
            if (event.target?.closest?.('[data-gli-picker-toggle], [data-gli-voice-toggle]')) {
              event.preventDefault()
            } else {
              dismissedOutside.current = true
            }
          },
          side: 'top',
          children: content
        })
      ]
    })

  const toggleExpanded = () => setExpanded(current => !current)

  const speaking = state.phase === 'speaking'
  const sharing = state.videoMode === 'screen'
  const savedFps = state.videoFps || 1
  const videoFps = sharing && state.desktopControl && !state.controlPaused ? Math.max(savedFps, 2) : savedFps
  const fps = `${videoFps}fps`
  const fpsText = `${videoFps} fps`
  const sourceLabel = sharing ? sourceName(state.screenSource) : ''
  const stream = state.webcamReady && state.videoMode === 'webcam' ? engine?.getWebcamStream() : null
  const feed = { frame: state.previewDataUrl, mirrored: state.videoMode === 'webcam', stream }
  const stageLabel = sharing
    ? `Screen${sourceLabel ? `: ${sourceLabel}` : ''} · ${fpsText}`
    : `Webcam · ${stream ? 'Live' : fpsText}`
  const previewLabel = expanded ? 'Click to collapse video preview' : 'Click to expand video preview'
  const delegation = delegationLabel(state.activeDelegation)
  const level = state.muted ? 0 : Math.min(1, Math.max(speaking ? 0.3 : 0, state.micLevel || 0))
  const muteLabel = state.muted ? 'Unmute mic' : 'Mute mic'
  const userText = state.userTranscript?.trim() || ''
  const modelText = state.modelTranscript?.trim() || ''
  const pending = state.pendingApproval
  const decide = allow => whenLive(async live => {
    if (live.getState().pendingApproval?.id !== pending.id) return
    const result = await live.approvePendingAction(allow)
    if (result?.ok === false && !result.needs_confirmation) throw new Error(result.error || 'Desktop action failed.')
  })

  const strip = jsxs('div', {
    className: 'gli-strip',
    'data-muted': state.muted ? '' : undefined,
    'data-rant': state.rantLock ? '' : undefined,
    'data-speaking': speaking ? '' : undefined,
    'data-testid': 'gli-live-strip',
    children: [
      jsxs('div', {
        className: 'gli-row',
        children: [
          jsx('span', { 'aria-hidden': true, className: 'gli-orb' }),
          jsxs('div', {
            className: 'gli-meta',
            children: [
              jsx('div', { 'aria-live': 'polite', className: 'gli-status', children: statusText(state, agentName) }),
              jsxs('div', {
                className: 'gli-sub',
                children: [
                  jsx('span', { children: state.model || 'gemini-4-live' }),
                  sharing
                    ? jsx('span', {
                        className: 'gli-screen-name',
                        title: sourceLabel || undefined,
                        children: `· Screen${sourceLabel ? `: ${sourceLabel}` : ''}`
                      })
                    : null,
                  videoOn ? jsx('span', { children: sharing ? `· ${fpsText}` : `· Webcam ${fpsText}` }) : null,
                  jsx('span', {
                    title: `Short audio gaps ${state.shortGaps ?? 0} · Playback interruptions ${state.playbackInterruptions ?? 0} · Reconnects ${state.reconnects ?? 0}`,
                    children: `· ${clock(state.elapsedSec)}`
                  }),
                  delegation ? jsx('span', { className: 'gli-chip', title: delegation, children: delegation }) : null
                ]
              })
            ]
          }),
          videoOn
            ? jsx(Tip, {
                label: previewLabel,
                children: jsxs('button', {
                  'aria-expanded': expanded,
                  'aria-label': previewLabel,
                  className: 'gli-preview',
                  onClick: toggleExpanded,
                  type: 'button',
                  children: [
                    jsx(VideoFeed, feed),
                    jsx('span', { 'aria-hidden': true, className: 'gli-expand', children: '⤢' }),
                    jsx('span', { className: 'gli-badge', children: stream ? 'LIVE' : fps })
                  ]
                })
              })
            : null,
          jsx(Tip, {
            label: muteLabel,
            children: jsx('button', {
              'aria-label': muteLabel,
              'aria-pressed': state.muted,
              className: 'gli-btn',
              onClick: toggleMute,
              type: 'button',
              children: micIcon(state.muted)
            })
          }),
          state.rantLock && state.rantWordCount > 0
            ? jsx('button', { className: 'gli-send', onClick: sendRant, type: 'button', children: 'Send Rant ↑' })
            : null,
          jsx('button', { className: 'gli-end', onClick: () => void toggleCall(), type: 'button', children: '✕ End' })
        ]
      }),
      jsxs('div', {
        className: 'gli-row gli-row2',
        children: [
          sharing
            ? jsxs('span', {
                className: 'gli-split',
                children: [
                  jsx('button', {
                    'aria-label': 'Stop screen sharing',
                    'aria-pressed': true,
                    className: 'gli-pill',
                    onClick: () => {
                      closePicker()
                      void stopScreen()
                    },
                    title: 'Stop sharing',
                    type: 'button',
                    children: 'Screen ON'
                  }),
                  jsx('button', {
                    'aria-expanded': pickerOpen,
                    'aria-label': 'Choose screen or window',
                    'aria-pressed': true,
                    className: 'gli-pill',
                    'data-gli-picker-toggle': '',
                    onClick: togglePicker,
                    type: 'button',
                    children: '▾'
                  })
                ]
              })
            : jsx('button', {
                'aria-expanded': pickerOpen,
                'aria-pressed': false,
                className: 'gli-pill',
                'data-gli-picker-toggle': '',
                onClick: togglePicker,
                type: 'button',
                children: 'Screen'
              }),
          jsx(Pill, { label: 'Webcam', onClick: () => toggleVideo('webcam'), pressed: state.videoMode === 'webcam' }),
          jsx(Pill, { label: '✦ Proactive', onClick: toggleProactive, pressed: state.proactiveVideo }),
          state.annotationCount > 0 ? jsx(Pill, {
            label: `Clear drawings (${state.annotationCount})`,
            onClick: () => whenLive(live => live.clearAnnotations())
          }) : null,
          state.desktopControl ? jsx(Pill, {
            label: state.controlPaused ? 'Paused · Resume' : 'Controlling · Pause',
            tone: state.controlPaused ? 'amber' : 'cyan',
            onClick: () => whenLive(live => state.controlPaused ? live.resumeControl() : live.pauseControl())
          }) : null,
          jsx('button', {
            'aria-expanded': voicePickerOpen,
            className: 'gli-pill',
            'data-gli-voice-toggle': '',
            onClick: event => toggle('voice', event),
            type: 'button',
            children: `Voice: ${state.voice || 'Kore'} ▾`
          }),
          jsx('span', { className: 'gli-spacer' }),
          jsx(Pill, { label: 'Rant Lock', onClick: toggleRantLock, pressed: state.rantLock, tone: 'rant' })
        ]
      }),
      state.desktopControl && pending ? jsxs('div', {
        className: 'gli-row gli-approval',
        role: 'group',
        'aria-label': 'Confirm desktop action',
        children: [
          jsx('span', { 'aria-live': 'polite', children: pending.summary }),
          jsx(Pill, { label: 'Allow', onClick: () => decide(true), tone: 'emerald' }),
          jsx(Pill, { label: 'Deny', onClick: () => decide(false), tone: 'rose' })
        ]
      }) : null,
      state.rantLock && state.rantBuffer ? jsx(RantPreview, { text: state.rantBuffer, words: state.rantWordCount }) : null,
      // Rant Lock shows the buffered words itself.
      !state.rantLock && (userText || modelText) ? jsx(LiveCaptions, { agentName, modelText, userText }) : null,
      state.unconfirmedCorrection ? jsxs('details', {
        children: [
          jsx('summary', { children: 'Review unconfirmed correction' }),
          jsx('div', { className: 'gli-rant-text', children: state.unconfirmedCorrection })
        ]
      }) : null,
      state.lastError ? jsx('div', { className: 'gli-error', role: 'alert', children: message(state.lastError) }) : null,
      jsx('span', {
        'aria-hidden': true,
        className: 'gli-glow',
        style: { opacity: 0.2 + level * 0.8, transform: `scaleX(${0.25 + level * 0.75})` }
      })
    ]
  })

  return jsxs('div', {
    className: 'gli-wrap',
    children: [
      expanded && videoOn
        ? jsxs('div', {
            className: 'gli-stage',
            children: [
              jsx('button', {
                'aria-label': 'Collapse video preview',
                className: 'gli-stage-media',
                onClick: toggleExpanded,
                type: 'button',
                children: jsx(VideoFeed, feed)
              }),
              jsxs('div', {
                className: 'gli-stage-bar',
                children: [
                  jsx('span', { className: 'gli-stage-label', title: stageLabel, children: stageLabel }),
                  sharing
                    ? jsx('button', {
                        className: 'gli-stage-btn',
                        'data-gli-picker-toggle': '',
                        onClick: togglePicker,
                        type: 'button',
                        children: 'Change source'
                      })
                    : null,
                  jsx('button', {
                    'aria-label': 'Collapse video preview',
                    className: 'gli-stage-btn',
                    onClick: toggleExpanded,
                    type: 'button',
                    children: '✕'
                  })
                ]
              })
            ]
          })
        : null,
      // Portaled, so the strip's overflow clipping cannot cut them off. Anchored to the top edge of the bar.
      picker('source', 'Share screen or window', jsx(SourcePicker, { close: closePicker, state })),
      picker(
        'voice',
        `Voice for ${agentName}`,
        jsx(VoicePicker, { agentName, current: state.voice || 'Kore', onPick: pickVoice, player, profile: callProfile })
      ),
      strip
    ]
  })
}

// Keys are the plugin's /settings keys.
const SETTING_DEFAULTS = {
  fallback_to_default_key: true,
  model: 'gemini-4-live',
  voice: 'Kore',
  thinking_level: 'minimal',
  delegation_mode: 'engine_first',
  silence_duration_ms: 700,
  settle_ms: 200,
  default_rant_lock: false,
  log_all_turns: true,
  google_search: false,
  instructions: '',
  proactive_video: true,
  screen_overlay: true,
  desktop_control: false,
  pause_on_mouse_move: false,
  default_video_mode: 'off',
  video_fps: 1,
  screen_max_width: 1280,
  screen_quality: 82
}

const SETTING_LABELS = {
  fallback_to_default_key: 'Use default profile key if unset',
  model: 'Model',
  voice: 'Voice',
  thinking_level: 'Thinking level',
  delegation_mode: 'Delegation style',
  silence_duration_ms: 'End-of-turn pause',
  settle_ms: 'Handoff buffer',
  default_rant_lock: 'Start calls in Rant Lock',
  log_all_turns: 'Log all voice turns to chat',
  google_search: 'Google Search grounding',
  instructions: 'Voice instructions',
  proactive_video: 'Proactive video',
  screen_overlay: 'Screen notch & drawing',
  desktop_control: 'Control Mac (Skydive)',
  pause_on_mouse_move: 'Pause on mouse move',
  default_video_mode: 'Default video on call start',
  video_fps: 'Video frame rate',
  screen_max_width: 'Screen resolution',
  screen_quality: 'JPEG quality'
}

const NUMBER_RANGES = { silence_duration_ms: [400, 5000], settle_ms: [150, 1500] }

const THINKING_OPTIONS = [['minimal', 'minimal (fastest)'], ['low', 'low'], ['medium', 'medium'], ['high', 'high']]
const DELEGATION_OPTIONS = [
  ['engine_first', 'Engine-first · always run tools'],
  ['balanced', 'Balanced · answer quick chat directly']
]
const VIDEO_OPTIONS = [['off', 'Off'], ['screen', 'Screen'], ['webcam', 'Webcam']]
const FPS_OPTIONS = [[0.5, '0.5 fps · half cost'], [1, '1 fps · standard, ~$0.002/min'], [2, '2 fps · smoother, ~$0.004/min']]
const RESOLUTION_OPTIONS = [[768, '768 px'], [1024, '1024 px'], [1280, '1280 px · crisp'], [1600, '1600 px · ultra']]
const QUALITY_OPTIONS = [[65, '65'], [75, '75'], [82, '82 · default'], [90, '90']]

const CUSTOM_MODEL = '__custom__'
const CUSTOM_VOICE = '__custom__'

function savedSettings(status) {
  const source = (status && (status.settings || status.defaults || status)) || {}

  return Object.fromEntries(
    Object.entries(SETTING_DEFAULTS).map(([key, fallback]) => [key, source[key] ?? fallback])
  )
}

function settingValue(key, value, saved) {
  const range = NUMBER_RANGES[key]

  if (!range) {
    return value
  }

  const number = String(value).trim() === '' ? NaN : Number(value)

  return Number.isFinite(number) ? Math.min(range[1], Math.max(range[0], Math.round(number))) : saved
}

function catalogNames(result, key) {
  const list = Array.isArray(result) ? result : result?.[key] || []

  return list
    .map(entry => (typeof entry === 'string' ? entry : entry?.id || entry?.name || entry?.voice_id))
    .filter(Boolean)
}

function Field({ children, hint, label }) {
  return jsxs('label', {
    className: 'gli-field',
    children: [
      jsxs('span', {
        className: 'gli-label',
        children: [label, hint ? jsx('span', { className: 'gli-hint', children: hint }) : null]
      }),
      children
    ]
  })
}

function Toggle({ checked, hint, label, onChange }) {
  return jsx(Field, {
    hint,
    label,
    children: jsx(Switch, { 'aria-label': label, checked: Boolean(checked), onCheckedChange: onChange })
  })
}

function Choice({ hint, label, onChange, options, value }) {
  // A saved value outside the preset list still shows, and is not silently replaced.
  const shown = options.some(([option]) => String(option) === String(value)) ? options : [[value, String(value)], ...options]

  return jsx(Field, {
    hint,
    label,
    children: jsxs(Select, {
      onValueChange: next => onChange(typeof options[0][0] === 'number' ? Number(next) : next),
      value: String(value),
      children: [
        jsx(SelectTrigger, { 'aria-label': label, className: 'gli-control', children: jsx(SelectValue, {}) }),
        jsx(SelectContent, {
          style: SETTINGS_SELECT_STYLE,
          children: shown.map(([option, text]) =>
            jsx(SelectItem, { value: String(option), children: text }, String(option))
          )
        })
      ]
    })
  })
}

function Card({ children, title }) {
  return jsxs('section', {
    className: 'gli-card',
    children: [jsx('h3', { className: 'gli-card-title', children: title }), ...children]
  })
}

function SettingsPage() {
  const [profile, setProfile] = useState(getFocusedProfile)
  const rows = useValue($profiles)
  const [status, setStatus] = useState(null)
  // Unsaved edits per bot, so switching bots never drops or misapplies them.
  const [drafts, setDrafts] = useState({})
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [shot, setShot] = useState('')
  const [confirming, setConfirming] = useState('')
  const [customModel, setCustomModel] = useState(false)
  const [customVoice, setCustomVoice] = useState(false)
  const { preview: playback, play: playPreview, stop: stopPreview } = useVoicePreview()
  const preview = playback?.status || ''
  const [catalog, setCatalog] = useState({ models: [], voices: [] })
  const [catalogVersion, setCatalogVersion] = useState(0)
  // Bumped on every profile switch so a slow reply for the old profile is dropped.
  const generation = useRef(0)

  const saved = savedSettings(status)
  const edits = drafts[profile] || {}
  const form = { ...saved, ...edits }
  const dirty = Object.keys(edits).length
  const label = botName(profile, rows)
  const mainName = botName('default', rows)
  const isDefault = profile === 'default'
  const call = (path, opts) => pluginCtx.rest(withProfile(path, profile), opts)

  const set = (key, value) => {
    setNote('')
    setDrafts(all => {
      const next = { ...all[profile] }

      if (String(value) === String(saved[key])) {
        delete next[key]
      } else {
        next[key] = value
      }

      return { ...all, [profile]: next }
    })
  }

  const attempt = async work => {
    const started = generation.current
    const stale = () => started !== generation.current
    setBusy(true)
    setNote('')
    setConfirming('')

    try {
      await work(stale)
    } catch (error) {
      if (!stale()) {
        setNote(message(error))
      }
    } finally {
      if (!stale()) {
        setBusy(false)
      }
    }
  }

  const load = async stale => {
    await settingsQueue
    if (stale()) return
    const next = await call('/status')

    if (!stale()) {
      setStatus(next)
    }
  }

  const reload = async stale => {
    void loadProfiles()
    await load(stale)

    if (!stale()) {
      setCatalogVersion(current => current + 1)
    }
  }

  useEffect(() => {
    void loadProfiles()
  }, [])

  useEffect(() => {
    void attempt(load)
  }, [profile])

  // Model and voice lists are optional: the built-in ones stand in when a route fails.
  useEffect(() => {
    let cancelled = false

    void Promise.allSettled([
      Promise.resolve().then(() => call('/models')),
      Promise.resolve().then(() => call('/voices'))
    ]).then(([models, voices]) => {
      if (!cancelled) {
        setCatalog({ models: catalogNames(models.value, 'models'), voices: voices.value?.voices || [] })
      }
    })

    return () => {
      cancelled = true
    }
  }, [profile, catalogVersion])

  // A new voice or bot, or leaving the page, silences the preview.
  useEffect(() => stopPreview, [profile, form.voice])

  const togglePreview = () => {
    if (preview) {
      stopPreview()

      return
    }

    setNote('')
    void playPreview(profile, form.voice.trim(), setNote)
  }

  const chooseProfile = next => {
    if (next === profile) {
      return
    }

    generation.current += 1
    stopPreview()
    setProfile(next)
    setStatus(null)
    setNote('')
    setShot('')
    setConfirming('')
    setCustomModel(false)
    setCustomVoice(false)
    setCatalog({ models: [], voices: [] })
  }

  const save = () =>
    attempt(async stale => {
      const sent = edits
      const patch = Object.fromEntries(
        Object.entries(sent).map(([key, value]) => [key, settingValue(key, value, saved[key])])
      )
      const result = await call('/settings', { method: 'POST', body: { profile, ...patch } })

      if (result?.ok === false) {
        throw new Error(result.error || 'Could not save settings.')
      }

      const ignored = (result?.ignored || []).filter(key => key in patch)
      if (Object.hasOwn(patch, 'fallback_to_default_key') && !stale()) {
        await reload(stale)
      } else {
        await load(stale)
      }
      setDrafts(all => {
        const next = { ...all[profile] }

        for (const key of Object.keys(sent)) {
          if (!ignored.includes(key) && next[key] === sent[key]) {
            delete next[key]
          }
        }

        return { ...all, [profile]: next }
      })

      if (!stale()) {
        setNote(
          ignored.length
            ? `Not saved: ${ignored.map(key => SETTING_LABELS[key]).join(', ')}. The running backend does not support these yet. Restart Hermes and save again.`
            : `Saved for ${label}. Changes apply to the next call.`
        )
      }
    })

  // Destructive actions take a second click.
  const confirmed = action => {
    if (confirming === action) {
      return true
    }

    setConfirming(action)

    return false
  }

  const copyFromMain = () => {
    if (!confirmed('copy')) {
      return
    }

    void attempt(async stale => {
      const result = await call('/copy-settings', {
        method: 'POST',
        body: { from_profile: 'default', to_profile: profile }
      })

      if (result?.ok === false) {
        throw new Error(result.error || 'Could not copy settings.')
      }

      setDrafts(all => ({ ...all, [profile]: {} }))
      await reload(stale)

      if (!stale()) {
        setCustomModel(false)
        setCustomVoice(false)
        setNote(`Copied ${mainName}'s settings to ${label}.`)
      }
    })
  }

  const check = () =>
    attempt(async stale => {
      void loadProfiles()
      await load(stale)
      const result = await call('/models')

      if (stale()) {
        return
      }

      if (result?.ok === false) {
        setNote(result.reason || result.error || 'Could not reach Gemini.')

        return
      }

      const models = catalogNames(result, 'models')
      setCatalog(current => ({ ...current, models }))
      setNote(`Connection OK. ${models.length} live models available.`)
    })

  const testFrame = () =>
    attempt(async stale => {
      setShot('')
      const frame = await call(`/screen-frame?max_width=${form.screen_max_width}&quality=${form.screen_quality}`)

      if (stale()) {
        return
      }

      const data = frame && (frame.data_url || frame.dataUrl || frame.data || frame.jpeg_base64)

      if (!data) {
        setNote((frame && (frame.error || frame.diagnostic)) || 'No screen frame returned.')

        return
      }

      setShot(data.startsWith('data:') ? data : `data:image/jpeg;base64,${data}`)
      setNote('Screen capture works.')
    })

  const row = rows.find(entry => entry.name === profile)
  // Without a status reply (plugin not enabled for this bot), the profile list still knows about the key.
  const keyFound = status ? (status.key_found ?? status.has_key ?? status.api_key_present) : row?.key_found
  const keyMissing = keyFound !== undefined && !keyFound
  const keySource = (status ? status.key_source : row?.key_source) || ''
  const borrowed = !isDefault && Boolean(keyFound) && (status?.key_fallback || /fallback/i.test(keySource))
  const keyText = borrowed
    ? `Using ${mainName}'s key`
    : keyFound
      ? `Found${keySource ? ` (${keySource})` : ''}`
      : keyMissing
        ? 'Not found'
        : busy
          ? 'Checking...'
          : 'Unknown'

  const screen = status && (status.screen_capture ?? status.screen)
  const screenText =
    screen && typeof screen === 'object'
      ? screen.ok || screen.available
        ? 'Ready'
        : screen.error || screen.reason || 'Unavailable'
      : typeof screen === 'boolean'
        ? screen
          ? 'Ready'
          : 'Unavailable'
        : screen || 'Not checked'

  const disabled = row?.installed === false || row?.enabled === false
  const [pillText, pillTone] = disabled
    ? ['Disabled', 'warn']
    : keyMissing
      ? ['No key', 'destructive']
      : status
        ? ['Ready', 'success']
        : [busy ? 'Checking...' : 'Unavailable', 'muted']

  const pluginText =
    row?.installed === false
      ? 'Not installed'
      : row?.enabled === false
        ? 'Installed, not enabled'
        : status
          ? 'Installed and enabled'
          : busy
            ? 'Checking...'
            : 'Not available. Install and enable the plugin for this profile.'

  const unsupported = status?.settings
    ? Object.keys(SETTING_DEFAULTS).filter(
        key => !(key in status.settings) && !(isDefault && key === 'fallback_to_default_key')
      )
    : []

  const options = row ? rows : [{ name: profile }, ...rows]
  const models = [...new Set([form.model, SETTING_DEFAULTS.model, ...catalog.models])].filter(Boolean)
  // Voice id to the text shown in the dropdown.
  const voices = [...voiceOptions(catalog.voices, [saved.voice, form.voice])].map(
    ([id, { name, tone }]) => [id, [name, tone].filter(Boolean).join(' · ')]
  )

  const showCustomVoice = customVoice || !form.voice

  return jsxs('div', {
    className: 'gli-settings',
    children: [
      jsxs('div', {
        className: 'gli-profile-bar',
        children: [
          jsxs(Select, {
            onValueChange: chooseProfile,
            value: profile,
            children: [
              jsx(SelectTrigger, { 'aria-label': 'Profile', className: 'gli-profile', children: jsx(SelectValue, {}) }),
              jsx(SelectContent, {
                style: SETTINGS_SELECT_STYLE,
                children: options.map(entry =>
                  jsx(
                    SelectItem,
                    {
                      value: entry.name,
                      children: entry.name === 'default' ? `${botName(entry.name, rows)} (default)` : botName(entry.name, rows)
                    },
                    entry.name
                  )
                )
              })
            ]
          }),
          jsx(Badge, { variant: pillTone, children: pillText }),
          jsx('span', { className: 'gli-spacer' }),
          isDefault
            ? null
            : jsx(Button, {
                disabled: busy,
                onClick: copyFromMain,
                size: 'sm',
                title: `Replace ${label}'s settings with ${mainName}'s`,
                type: 'button',
                variant: confirming === 'copy' ? 'destructive' : 'secondary',
                children: confirming === 'copy' ? `Replace ${label}'s settings?` : `Copy from ${mainName}`
              }),
          jsx(Button, {
            disabled: busy,
            onClick: check,
            size: 'sm',
            type: 'button',
            variant: 'secondary',
            children: 'Check Connection'
          })
        ]
      }),
      unsupported.length
        ? jsx('div', {
            className: 'gli-warning',
            role: 'status',
            children: `The running backend does not support these yet: ${unsupported.map(key => SETTING_LABELS[key]).join(', ')}. Restart Hermes to load the latest plugin.`
          })
        : null,
      jsx(Card, {
        title: 'API Key & Access',
        children: [
          jsxs('div', {
            className: 'gli-field',
            children: [jsx('span', { className: 'gli-label', children: 'Plugin' }), jsx('span', { children: pluginText })]
          }, 'plugin'),
          jsxs('div', {
            className: 'gli-field',
            children: [jsx('span', { className: 'gli-label', children: 'API key' }), jsx('span', { children: keyText })]
          }, 'key-status'),
          isDefault
            ? null
            : jsx(Toggle, {
                checked: form.fallback_to_default_key,
                label: `Use ${mainName}'s key if unset`,
                onChange: value => set('fallback_to_default_key', value)
              }, 'fallback'),
          jsx('div', {
            className: keyMissing ? 'gli-error' : 'gli-hint',
            role: keyMissing ? 'alert' : undefined,
            children: `${keyMissing ? `${label} has no Gemini API key. ` : ''}Add your Gemini key in Hermes Settings → Providers → API Keys, or run "hermes config set GEMINI_LIVE_API_KEY <key>", then click Check Connection.${keyMissing && !isDefault ? ` You can also turn on "Use ${mainName}'s key if unset" and save.` : ''}`
          }, 'key-hint')
        ]
      }),
      jsx(Card, {
        title: 'Model & Voice',
        children: [
          jsx(Choice, {
            label: 'Model',
            onChange: value => {
              setCustomModel(value === CUSTOM_MODEL)

              if (value !== CUSTOM_MODEL) {
                set('model', value)
              }
            },
            options: [...models.map(id => [id, id]), [CUSTOM_MODEL, 'Custom model ID...']],
            value: customModel ? CUSTOM_MODEL : form.model
          }, 'model'),
          customModel
            ? jsx(Field, {
                label: 'Custom model ID',
                children: jsx(Input, {
                  className: 'gli-control',
                  onChange: event => set('model', event.target.value),
                  value: form.model
                })
              }, 'custom-model')
            : null,
          // Not a Field: a wrapping label would hand clicks on the row to the dropdown.
          jsxs('div', {
            className: 'gli-field',
            children: [
              jsx('span', { className: 'gli-label', children: 'Voice' }),
              jsxs('div', {
                className: 'gli-voice',
                children: [
                  jsxs(Select, {
                    onValueChange: value => {
                      stopPreview()
                      setCustomVoice(value === CUSTOM_VOICE)

                      if (value !== CUSTOM_VOICE) {
                        set('voice', value)
                      }
                    },
                    value: showCustomVoice ? CUSTOM_VOICE : form.voice,
                    children: [
                      jsx(SelectTrigger, { 'aria-label': 'Voice', className: 'gli-voice-select', children: jsx(SelectValue, {}) }),
                      jsx(SelectContent, {
                        style: SETTINGS_SELECT_STYLE,
                        children: [...voices, [CUSTOM_VOICE, 'Custom voice...']].map(([id, text]) =>
                          jsx(SelectItem, { value: id, children: text }, id)
                        )
                      })
                    ]
                  }),
                  jsx(Button, {
                    'aria-label': preview === 'playing' ? 'Stop voice preview' : 'Preview voice',
                    className: 'gli-voice-preview',
                    disabled: preview === 'loading' || !form.voice.trim(),
                    onClick: togglePreview,
                    size: 'sm',
                    type: 'button',
                    variant: 'secondary',
                    children: preview === 'loading' ? 'Loading...' : preview === 'playing' ? '■ Stop' : '▶ Preview'
                  })
                ]
              })
            ]
          }, 'voice'),
          showCustomVoice
            ? jsx(Field, {
                label: 'Custom voice ID',
                children: jsx(Input, {
                  className: 'gli-control',
                  onChange: event => {
                    stopPreview()
                    setCustomVoice(true)
                    set('voice', event.target.value)
                  },
                  value: form.voice
                })
              }, 'custom-voice')
            : null,
          jsx(Choice, {
            label: 'Thinking level',
            onChange: value => set('thinking_level', value),
            options: THINKING_OPTIONS,
            value: form.thinking_level
          }, 'thinking')
        ]
      }),
      jsx(Card, {
        title: 'Delegation & Transcript',
        children: [
          jsx(Choice, {
            label: 'Delegation style',
            onChange: value => set('delegation_mode', value),
            options: DELEGATION_OPTIONS,
            value: form.delegation_mode
          }, 'delegation'),
          ...[
            [
              'silence_duration_ms',
              'End-of-turn pause (ms)',
              100,
              'Silence that ends your turn (700 = snappy, 1200 = normal, 1800 = patient). Use Rant Lock for unlimited pauses.'
            ],
            [
              'settle_ms',
              'Handoff buffer (ms)',
              50,
              'Extra wait after you finish speaking to catch trailing words before sending to chat (150 = instant, 200 = quick, 450 = thorough).'
            ]
          ].map(([key, text, step, hint]) =>
            jsx(Field, {
              hint,
              label: text,
              children: jsx(Input, {
                className: 'gli-control',
                max: NUMBER_RANGES[key][1],
                min: NUMBER_RANGES[key][0],
                onBlur: () => set(key, settingValue(key, form[key], saved[key])),
                onChange: event => set(key, event.target.value),
                step,
                type: 'number',
                value: form[key]
              })
            }, key)
          ),
          jsx(Toggle, {
            checked: form.default_rant_lock,
            label: 'Start calls in Rant Lock',
            onChange: value => set('default_rant_lock', value)
          }, 'rant'),
          jsx(Toggle, {
            checked: form.log_all_turns,
            label: 'Log all voice turns to chat',
            onChange: value => set('log_all_turns', value)
          }, 'log'),
          jsx(Toggle, {
            checked: form.google_search,
            hint: 'May hit quota limits on free keys',
            label: 'Google Search grounding',
            onChange: value => set('google_search', value)
          }, 'search'),
          jsxs('label', {
            className: 'gli-stack',
            children: [
              jsx('span', { className: 'gli-label', children: `Extra voice instructions for ${label}` }),
              jsx('span', {
                className: 'gli-hint',
                children: 'Gemini receives the profile name and these extra instructions. Without custom Hermes voice instructions, it also receives up to 1,500 characters of SOUL.md.'
              }),
              jsx(Textarea, {
                maxLength: 4000,
                onChange: event => set('instructions', event.target.value),
                placeholder: 'Personality and rules for this bot on calls',
                rows: 4,
                value: form.instructions
              })
            ]
          }, 'instructions')
        ]
      }),
      jsx(Card, {
        title: 'Vision & Screen Capture',
        children: [
          jsx(Toggle, {
            checked: form.proactive_video,
            label: 'Proactive video',
            onChange: value => set('proactive_video', value)
          }, 'proactive'),
          jsx(Toggle, {
            checked: form.screen_overlay,
            hint: 'Show the floating call pill and let Gemini draw arrows, highlights, and labels on your shared screen (macOS).',
            label: 'Screen notch & drawing',
            onChange: value => set('screen_overlay', value)
          }, 'screen-overlay'),
          jsx(Toggle, {
            checked: form.desktop_control,
            hint: 'Let Gemini click, type, scroll, and open apps on your shared macOS screen.',
            label: 'Control Mac (Skydive mode)',
            onChange: value => set('desktop_control', value)
          }, 'desktop-control'),
          jsx(Toggle, {
            checked: form.pause_on_mouse_move,
            hint: 'Off (Tandem mode): keep using your mouse while Gemini operates the shared screen. Double-tap Esc always stops control.',
            label: SETTING_LABELS.pause_on_mouse_move,
            onChange: value => set('pause_on_mouse_move', value)
          }, 'pause-on-mouse-move'),
          jsx(AccessibilityStatus, { granted: status?.accessibility_granted, profile }, 'accessibility'),
          jsx(Choice, {
            label: 'Default video on call start',
            onChange: value => set('default_video_mode', value),
            options: VIDEO_OPTIONS,
            value: form.default_video_mode
          }, 'default-video'),
          jsx(Choice, {
            label: 'Video frame rate',
            onChange: value => set('video_fps', value),
            options: FPS_OPTIONS,
            value: form.video_fps
          }, 'fps'),
          jsx(Choice, {
            label: 'Screen resolution',
            onChange: value => set('screen_max_width', value),
            options: RESOLUTION_OPTIONS,
            value: form.screen_max_width
          }, 'resolution'),
          jsx(Choice, {
            label: 'JPEG quality',
            onChange: value => set('screen_quality', value),
            options: QUALITY_OPTIONS,
            value: form.screen_quality
          }, 'quality'),
          jsxs('div', {
            className: 'gli-field',
            children: [
              jsx('span', { className: 'gli-label', children: `Screen capture: ${screenText}` }),
              jsx(Button, {
                disabled: busy,
                onClick: testFrame,
                size: 'sm',
                type: 'button',
                variant: 'secondary',
                children: 'Test Screen Frame'
              })
            ]
          }, 'test'),
          shot ? jsx('img', { alt: 'Screen capture test frame', className: 'gli-shot', src: shot }, 'shot') : null
        ]
      }),
      jsxs('div', {
        className: 'gli-savebar',
        children: [
          jsxs('div', {
            className: 'gli-savenote',
            role: 'status',
            children: [
              jsx('div', {
                className: dirty ? 'gli-unsaved' : 'gli-hint',
                children: dirty
                  ? `${dirty} unsaved ${dirty === 1 ? 'change' : 'changes'}`
                  : status
                    ? 'No unsaved changes'
                    : busy
                      ? 'Loading...'
                      : 'Settings unavailable'
              }),
              note ? jsx('div', { children: note }) : null
            ]
          }),
          jsx(Button, { disabled: busy || !status || !dirty, onClick: save, type: 'button', children: `Save for ${label}` })
        ]
      })
    ]
  })
}

const QUICK_SWITCHES = [
  ['proactive_video', 'Proactive video', 'Speak up when screen or camera matters'],
  ['screen_overlay', 'Screen notch & drawing', 'Show the call pill and allow drawings on your shared screen'],
  ['desktop_control', SETTING_LABELS.desktop_control, 'Let Gemini operate your shared macOS screen'],
  ['default_rant_lock', 'Start in Rant Lock', 'Hold your turn until you press Send'],
  ['log_all_turns', 'Log voice turns', 'Save direct voice turns to chat']
]
const QUICK_SEGMENTS = [
  ['default_video_mode', 'Start with video', VIDEO_OPTIONS.map(([id, label]) => ({ id, label }))],
  ['delegation_mode', 'Delegation', [{ id: 'engine_first', label: 'Engine-first' }, { id: 'balanced', label: 'Balanced' }]]
]
// [key, label, hint, presets]. A saved value between presets highlights none and shows in the hint.
const QUICK_TIMING = [
  [
    'silence_duration_ms',
    'End-of-turn pause',
    'Silence before the bot replies',
    [{ id: '700', label: 'Snappy 0.7s' }, { id: '1200', label: 'Normal 1.2s' }, { id: '1800', label: 'Patient 1.8s' }]
  ],
  [
    'settle_ms',
    'Handoff buffer',
    'Catch last words before chat',
    [{ id: '150', label: 'Instant' }, { id: '200', label: 'Quick' }, { id: '450', label: 'Thorough' }]
  ]
]

// The composer's pre-call settings. Every control saves as it is clicked.
function QuickSettingsMenu({ close, connection, profile }) {
  const agentName = botName(profile, useValue($profiles))
  const liveState = useValue($state)
  const callProfile = useValue($callProfile)
  const [status, setStatus] = useState(null)
  const [listed, setListed] = useState([])
  // Clicked values still being saved, shown over the confirmed ones.
  const [pending, setPending] = useState({})
  const [note, setNote] = useState('')
  const player = useVoicePreview()
  // Bumped on close, so a late reply is dropped.
  const generation = useRef(0)
  const latest = useRef({})
  const form = { ...savedSettings(status), ...pending }
  const ready = Boolean(status)
  const onCall = liveState.active && callProfile === profile && callConnection === connection
  const accessibility = (onCall ? liveState.accessibilityGranted : null) ?? status?.accessibility_granted

  // A rejected save can change the selected voice while its sample is playing.
  useEffect(() => player.stop, [form.voice])

  useEffect(() => {
    const started = ++generation.current
    const windowConnection = getWindowConnection()
    const current = () => started === generation.current && onCallHost(connection, windowConnection)

    if (!$profiles.get().length) {
      void loadProfiles()
    }

    // After any save still in flight, so a quick reopen does not read the old value.
    void settingsQueue
      .then(() => current() ? pluginCtx.rest(withProfile('/status', profile)) : null)
      .then(result => {
        if (result?.ok === false) {
          throw new Error(result.error || result.reason || 'Status request failed.')
        }

        if (current()) {
          setStatus(result)
        }
      })
      .catch(error => {
        if (current()) {
          setNote(`Settings unavailable: ${message(error)}`)
        }
      })

    // The curated voices stay if this route fails.
    void Promise.resolve()
      .then(() => current() ? pluginCtx.rest(withProfile('/voices', profile)) : null)
      .then(result => {
        if (current()) {
          setListed(result?.voices || [])
        }
      })
      .catch(() => {})

    return () => {
      generation.current += 1
    }
  }, [])

  const change = (key, value) => {
    if (value === form[key]) {
      return
    }

    haptic('tap')
    setNote('')
    const call = $callProfile.get() === profile && callConnection === connection && $state.get().active ? engine : null
    const started = generation.current
    const turn = (latest.current[key] || 0) + 1
    latest.current[key] = turn
    setPending(all => ({ ...all, [key]: value }))

    // A newer click on the same control keeps its own value on screen.
    const settle = () => {
      if (latest.current[key] === turn) {
        setPending(({ [key]: _done, ...rest }) => rest)
      }
    }

    void postSettings(profile, { [key]: value }, connection).then(
      () => {
        if (call && engine === call && call.getState().active) {
          if (key === 'voice') void Promise.resolve(call.setVoice(value)).catch(fail)
          if (key === 'proactive_video') void Promise.resolve(call.setProactiveVideo(value)).catch(fail)
          if (key === 'desktop_control') void Promise.resolve(call.refreshDesktopControl(value)).catch(fail)
        }

        if (started === generation.current) {
          setStatus(current => ({ ...current, settings: { ...savedSettings(current), [key]: value } }))
          settle()
        }
      },
      error => {
        const text = `${SETTING_LABELS[key]} not saved: ${message(error)}`

        if (started === generation.current) {
          settle()
          setNote(text)
        } else {
          fail(new Error(text))
        }
      }
    )
  }

  const pickVoice = voice => {
    player.stop()
    change('voice', voice)
  }

  const previewing = player.preview?.voice === form.voice ? player.preview.status : ''
  const previewLabel = previewing ? `Stop ${form.voice} preview` : `Preview ${form.voice}`

  const togglePreview = () => {
    haptic('tap')
    setNote('')

    if (previewing) {
      player.stop()
    } else {
      void player.play(profile, form.voice, setNote)
    }
  }

  const openSettings = () => {
    haptic('tap')
    player.stop()
    close()
    host.navigate(pluginSettingsHref(PLUGIN_ID))
  }

  return jsxs('div', {
    style: { display: 'contents' },
    children: [
      jsx('div', { className: 'gli-quick-title', children: `Gemini 4 Live · ${agentName}` }),
      status && !status.key_found
        ? jsx('div', { className: 'gli-warning', role: 'alert', children: `No Gemini API key for ${agentName}` })
        : null,
      note ? jsx('div', { className: 'gli-error', role: 'alert', children: note }) : null,
      jsxs('div', {
        className: 'gli-quick-row',
        children: [
          jsx('span', { children: 'Voice' }),
          jsxs(Select, {
            disabled: !ready,
            onValueChange: pickVoice,
            value: form.voice,
            children: [
              jsx(SelectTrigger, { 'aria-label': 'Voice', className: 'gli-quick-select', children: jsx(SelectValue, {}) }),
              jsx(SelectContent, {
                className: 'gli-select-content',
                style: QUICK_SELECT_STYLE,
                children: [...voiceOptions(listed, [form.voice])].map(([id, { name, tone }]) =>
                  jsx(SelectItem, { value: id, children: [name, tone].filter(Boolean).join(' · ') }, id)
                )
              })
            ]
          }),
          jsx('button', {
            'aria-label': previewLabel,
            className: 'gli-pill',
            disabled: !ready,
            onClick: togglePreview,
            title: previewLabel,
            type: 'button',
            children: previewing === 'loading' ? '…' : previewing === 'playing' ? '■' : '▶'
          })
        ]
      }),
      ...QUICK_SWITCHES.flatMap(([key, label, hint]) => [
        jsxs(
          'label',
          {
            className: 'gli-quick-switch',
            children: [
              jsx(Switch, {
                'aria-label': label,
                checked: Boolean(form[key]),
                disabled: !ready,
                onCheckedChange: value => change(key, value),
                size: 'xs'
              }),
              jsxs('span', {
                className: 'gli-quick-text',
                children: [jsx('span', { children: label }), jsx('span', { className: 'gli-hint', children: hint })]
              })
            ]
          },
          key
        ),
        ...(key === 'desktop_control' && form.desktop_control && accessibility === false
          ? [jsx(AccessibilityStatus, { granted: false, quick: true, profile }, 'accessibility')]
          : [])
      ]),
      ...QUICK_SEGMENTS.map(([key, label, options]) =>
        jsxs(
          'div',
          {
            'aria-label': label,
            className: 'gli-quick-row',
            role: 'group',
            children: [
              jsx('span', { children: label }),
              jsx(SegmentedControl, {
                disabled: !ready,
                onChange: value => change(key, value),
                options,
                value: form[key]
              })
            ]
          },
          key
        )
      ),
      ...QUICK_TIMING.map(([key, label, hint, options]) => {
        const value = String(form[key])
        const custom = ready && !options.some(option => option.id === value)

        return jsxs(
          'div',
          {
            'aria-label': label,
            className: 'gli-quick-timing',
            role: 'group',
            children: [
              jsxs('span', {
                className: 'gli-quick-text',
                children: [
                  jsx('span', { children: label }),
                  jsx('span', { className: 'gli-hint', children: custom ? `${hint} · Currently ${value} ms` : hint })
                ]
              }),
              jsx(SegmentedControl, {
                className: 'gli-quick-seg',
                disabled: !ready,
                onChange: next => change(key, Number(next)),
                options,
                value
              })
            ]
          },
          key
        )
      }),
      jsx('div', {
        className: 'gli-quick-foot',
        children: jsxs('button', {
          className: 'gli-picker-action',
          onClick: openSettings,
          type: 'button',
          children: [
            jsx('span', { className: 'gli-source-name', children: 'All Gemini Live settings · v0.2.3' }),
            jsx('span', { 'aria-hidden': true, children: '›' })
          ]
        })
      })
    ]
  })
}

function command(id, label, keywords, action) {
  return {
    id: `cmd-${id}`,
    area: PALETTE_AREA,
    data: { id: `${PLUGIN_ID}.${id}`, label: `Gemini 4 Live: ${label}`, keywords: ['voice', 'gemini', ...keywords], run: action }
  }
}

export default {
  id: PLUGIN_ID,
  name: PLUGIN_TITLE,
  description: 'Live voice and vision inside the composer.',
  register(ctx) {
    pluginCtx = ctx

    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    document.getElementById(STYLE_ID)?.remove()
    document.head.appendChild(style)

    ctx.onDispose(() => {
      activePreview?.stop()
      if (engine) {
        engine.dispose()
        engine = null
      }

      $state.set(IDLE_STATE)
      $profiles.set([])
      $callProfile.set('')
      $callSession.set(null)
      style.remove()
    })

    ctx.registerMany([
      { id: 'trigger', area: COMPOSER_AREAS.actions, render: () => jsx(TriggerButton, {}) },
      { id: 'live-strip', area: COMPOSER_AREAS.top, render: () => jsx(LiveStrip, {}) },
      command('toggle', 'Start or stop voice', ['call', 'live', 'talk'], () => void toggleCall()),
      command('screen', 'Toggle screen share', ['vision', 'video'], () => toggleVideo('screen')),
      command('webcam', 'Toggle webcam', ['camera', 'video'], () => toggleVideo('webcam')),
      command('rant-lock', 'Toggle Rant Lock', ['dictate'], toggleRantLock),
      command('send-rant', 'Send buffered rant', ['dictate', 'submit'], sendRant)
    ])

    ctx.registerSettingsPage?.({ id: 'settings', title: PLUGIN_TITLE, icon: 'mic', render: () => jsx(SettingsPage, {}) })
  }
}
