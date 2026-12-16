// Run with node --experimental-vm-modules --test and the host's React dependencies on NODE_PATH.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const React = require('react')
const { JSDOM } = require('jsdom')
// Exercise the current sources through the build step without writing the release bundle.
const source = execFileSync('python3', ['-B', '-c', "import runpy; print(runpy.run_path('scripts/build.py')['bundle'](), end='')"], {
  cwd: new URL('..', import.meta.url), encoding: 'utf8',
})

function atom(value) {
  const listeners = new Set()
  return {
    get: () => value,
    set(next) { value = next; for (const listener of listeners) listener() },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
}

async function until(condition) {
  const end = Date.now() + 4000
  while (!condition() && Date.now() < end) await delay(10)
  assert.ok(condition(), 'expected host or UI update')
}

function screenOverlaySwitch(document) {
  return [...document.querySelectorAll('[role="switch"]')]
    .find(button => button.getAttribute('aria-label') === 'Screen notch & drawing')
}

async function mount(t, { draft = false, screen = false, claimed = true, steerResult, settings, fullSettings = false,
  overlay = false, activeQuick = false, accessibility = null, turnOrigin } = {}) {
  const dom = new JSDOM('<main></main>')
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  globalThis.window = dom.window
  const priorDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const document = globalThis.document = dom.window.document
  const { createRoot } = require('react-dom/client')
  const root = createRoot(document.body.firstElementChild)
  const stores = []
  let socket, eventListener, dispose, contributions, settingsPage
  const composer = [], calls = [], frames = [], logs = []
  const overlayRequests = []
  let annotationCount = 0
  let approvalId = 0
  let saved = settings
  const profile = 'assistant'
  const name = process.env.TEST_AGENT_DISPLAY_NAME || 'Demo Assistant'
  const state = { activeSessionId: atom(draft ? null : 'runtime'), focusedSessionId: atom(draft ? null : 'runtime'), focusedStoredSessionId: atom(draft ? null : 'stored'),
    profile: atom(profile), focusedSessionProfile: atom(profile) }
  const rows = [{ name: profile, display_name: overlay ? `${name} — Guide` : name }]
  const host = { state, profiles: { list: () => rows }, notify() {},
    composer: { submit(address, text) { composer.push([address, text]); return claimed } },
    async request(method, params) {
      calls.push({ method, params })
      if (method === 'session.history') return { messages: [] }
      if (method === 'image.attach_bytes') return { attached: true, path: 'captured.jpg' }
      if (method === 'session.steer') return steerResult
      if (method === 'prompt.submit') return { status: 'started' }
      throw Error(method)
    },
  }
  class Socket {
    readyState = 1
    constructor() { socket = this; queueMicrotask(() => this.onopen?.()) }
    send(data) {
      const frame = JSON.parse(data)
      frames.push(frame)
      if (frame.setup) queueMicrotask(() => this.message({ setupComplete: {} }))
    }
    message(data) { this.onmessage?.({ data: JSON.stringify(data) }) }
    close() { this.readyState = 3 }
  }
  const audioNode = () => ({ connect() {}, disconnect() {} })
  class AudioContext {
    resume() {}
    close() {}
    createGain() { return { ...audioNode(), gain: {} } }
    createMediaStreamSource() { return audioNode() }
    createScriptProcessor() { return audioNode() }
  }
  const context = vm.createContext({ document, URL, URLSearchParams, WebSocket: Socket, AudioContext,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    setTimeout, clearTimeout, setInterval, clearInterval, atob, btoa, TextDecoder })
  const children = ({ children }) => children || null
  const sdk = { host, atom(value) { const store = atom(value); stores.push(store); return store },
    useValue: store => React.useSyncExternalStore(store.subscribe, store.get),
    useComposerSession: () => ({ sessionId: state.focusedSessionId.get(), storedSessionId: state.focusedStoredSessionId.get() }),
    COMPOSER_AREAS: { actions: 'actions', top: 'top' }, PALETTE_AREA: 'palette', haptic() {},
    pluginSettingsHref: () => '', Popover: () => null, Tip: children,
  }
  for (const id of ['Badge', 'Button', 'Codicon', 'Input', 'PopoverContent', 'PopoverTrigger', 'SegmentedControl',
    'Select', 'SelectContent', 'SelectItem', 'SelectTrigger', 'SelectValue', 'Switch', 'Textarea']) sdk[id] = children
  sdk.Button = ({ disabled, onClick, children }) => React.createElement('button', { disabled, onClick }, children)
  sdk.Switch = ({ checked, disabled, onCheckedChange, 'aria-label': label }) => React.createElement('button', {
    role: 'switch', 'aria-checked': checked, 'aria-label': label, disabled, onClick: () => onCheckedChange(!checked),
  })
  const saves = []
  if (settings) {
    sdk.Popover = ({ open, onOpenChange, children }) => React.createElement('div', {
      onClick: () => { if (!open) onOpenChange(true) },
    }, children)
    sdk.SegmentedControl = ({ options, value, disabled, onChange }) => options.map(({ id, label }) =>
      React.createElement('button', { key: id, disabled, 'aria-pressed': value === id, onClick: () => onChange(id) }, label))
  }
  const modules = { '@hermes/plugin-sdk': sdk, react: React, 'react/jsx-runtime': require('react/jsx-runtime') }
  const bundle = new vm.SourceTextModule(source, { context })
  await bundle.link(specifier => {
    const values = modules[specifier]
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value)
    }, { context })
  })
  await bundle.evaluate()
  bundle.namespace.default.register({
    registerMany(entries) { contributions = entries },
    registerSettingsPage(page) { settingsPage = page },
    onDispose(fn) { dispose = fn },
    onEvent(type, fn) { assert.equal(type, '*'); eventListener = fn; return () => { eventListener = null } },
    async rest(path, opts) {
      if (path.startsWith('/status')) return { key_found: true, settings: saved, accessibility_granted: accessibility }
      if (path.startsWith('/settings')) {
        const { profile, ...patch } = opts.body
        saves.push({ profile, ...patch })
        saved = { ...saved, ...patch }
      }
      if (path.startsWith('/profiles')) return rows
      if (path.startsWith('/turn-origin?')) return turnOrigin?.(path, opts)
      if (path.startsWith('/session')) return {
        token: 'fixture', settle_ms: 150, default_video_mode: screen ? 'screen' : 'off', overlay_supported: Boolean(overlay),
        desktop_control: saved?.desktop_control ?? false, accessibility_granted: accessibility,
        pause_on_mouse_move: saved?.pause_on_mouse_move,
      }
      if (path.startsWith('/overlay/')) {
        overlayRequests.push({ path, method: opts.method, body: JSON.parse(JSON.stringify(opts.body)) })
        if (overlay === 'missing') throw new Error('404')
        if (path.startsWith('/overlay/annotate')) return { ok: true, count: annotationCount = 2, drawn: 2 }
        if (path.startsWith('/overlay/action')) {
          const { approved, kind, x, y, approval_id } = opts.body
          if (approved) {
            assert.equal(approval_id, `approval-${approvalId}`)
            return { ok: true, kind }
          }
          return { ok: false, needs_confirmation: true, approval_id: `approval-${++approvalId}`,
            summary: 'Click the selected button', action: { kind, x, y } }
        }
        if (path.startsWith('/overlay/clear') || path.startsWith('/overlay/stop')) annotationCount = 0
        return { ok: true, count: annotationCount, actions: [] }
      }
      if (path.startsWith('/screen-frame')) return { ok: true, data: '/9j/2Q==' }
      if (path.startsWith('/log-turn')) logs.push(path)
      return {}
    },
  })
  t.after(async () => {
    root.unmount()
    dispose()
    await new Promise(resolve => setImmediate(resolve))
    dom.window.close()
    if (priorDocument) Object.defineProperty(globalThis, 'document', priorDocument)
    else delete globalThis.document
    if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow)
    else delete globalThis.window
  })
  const command = id => contributions.find(row => row.id === 'cmd-' + id).data.run()
  if (fullSettings) {
    root.render(settingsPage.render())
    await until(() => document.querySelector('.gli-savenote')?.textContent === 'No unsaved changes')
    return { document, saves, overlayRequests }
  }
  const trigger = () => contributions.find(row => row.id === 'trigger').render()
  const openQuick = async () => {
    await until(() => document.querySelector('.gli-trigger-chevron'))
    document.querySelector('.gli-trigger-chevron').click()
    await until(() => document.querySelector('.gli-quick-timing button:enabled'))
  }
  if (settings && !activeQuick) {
    root.render(trigger())
    await openQuick()
    return { document, saves, overlayRequests }
  }
  const strip = contributions.find(row => row.id === 'live-strip').render()
  root.render(activeQuick ? React.createElement(React.Fragment, null, trigger(), strip) : strip)
  command('toggle')
  const snapshot = () => stores.find(store => store.get()?.phase)?.get()
  await until(() => snapshot()?.phase === 'listening' && document.querySelector('.gli-strip'))
  if (activeQuick) await openQuick()
  const speak = text => socket.message({ serverContent: { inputTranscription: { text } } })
  const model = text => socket.message({ serverContent: { outputTranscription: { text } } })
  const ask = () => socket.message({ toolCall: { functionCalls: [{ id: 'ask', name: 'ask_hermes', args: { request: 'Review it' } }] } })
  return { command, composer, calls, document, state, name, logs, frames, speak, model, ask, snapshot, overlayRequests, saves,
    message: data => socket.message(data), event: evt => eventListener(evt) }
}

test('the call looks up persisted row IDs through the profile-scoped turn-origin endpoint', async t => {
  const origin = []
  const h = await mount(t, { turnOrigin: (path, opts) => {
    origin.push({ path, opts })
    return { ok: true, background: false, rows: [] }
  } })
  const startupCalls = h.calls.length
  h.event({ type: 'turn.completed', session_id: 'runtime', payload: {
    text: 'The report is ready.', persisted_turn: { user_row_ids: [101, 102] },
  } })
  await until(() => h.frames.some(frame => frame.clientContent?.turns[0].parts[0].text.endsWith('\nThe report is ready.')))
  assert.deepEqual(origin, [{ path: '/turn-origin?row_ids=101%2C102&profile=assistant', opts: undefined }])
  assert.equal(h.calls.length, startupCalls)
})

test('quick timing shows custom values and saves numeric presets to the selected profile', async t => {
  const { document, saves } = await mount(t, { settings: { settle_ms: 350 } })
  assert.match(document.querySelector('.gli-quick-foot').textContent, /v0\.2\.5/)
  const [pause, buffer] = document.querySelectorAll('.gli-quick-timing')
  const selected = group => group.querySelector('[aria-pressed="true"]')?.textContent
  assert.equal(pause.getAttribute('aria-label'), 'End-of-turn pause')
  assert.match(selected(pause), /0\.7s/)
  assert.equal(buffer.getAttribute('aria-label'), 'Handoff buffer')
  assert.equal(selected(buffer), undefined)
  assert.match(buffer.textContent, /Currently 350 ms/)
  pause.querySelectorAll('button')[2].click()
  buffer.querySelectorAll('button')[1].click()
  await until(() => saves.length === 2 && selected(buffer) === 'Quick')
  assert.match(selected(pause), /1\.8s/)
  assert.doesNotMatch(buffer.textContent, /Currently/)
  assert.deepEqual(saves, [{ profile: 'assistant', silence_duration_ms: 1800 }, { profile: 'assistant', settle_ms: 200 }])
})

test('the quick menu saves the screen notch switch to the selected profile', async t => {
  const { document, saves } = await mount(t, { settings: {} })
  const toggle = screenOverlaySwitch(document)
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  toggle.click()
  await until(() => saves.length === 1 && toggle.getAttribute('aria-checked') === 'false')
  assert.deepEqual(saves, [{ profile: 'assistant', screen_overlay: false }])
})

test('the quick Skydive switch saves per profile and opens macOS Accessibility Settings', async t => {
  const { document, saves, overlayRequests } = await mount(t, { settings: {}, accessibility: false })
  const toggle = document.querySelector('[role="switch"][aria-label="Control Mac (Skydive)"]')
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.equal(toggle.closest('label').previousElementSibling, screenOverlaySwitch(document).closest('label'))
  assert.equal(document.querySelector('.gli-permission'), null)
  toggle.click()
  await until(() => saves.length === 1 && document.querySelector('.gli-permission-link'))
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  assert.deepEqual(saves, [{ profile: 'assistant', desktop_control: true }])
  assert.match(document.querySelector('.gli-permission').textContent, /macOS Accessibility permission needed/)
  assert.match(document.querySelector('.gli-permission').textContent,
    /Turn on osascript and Hermes in System Settings → Privacy & Security → Accessibility\./)
  document.querySelector('.gli-permission-link').click()
  await until(() => overlayRequests.length === 1)
  assert.deepEqual(overlayRequests[0], { path: '/overlay/open-accessibility?profile=assistant', method: 'POST', body: {} })
})

test('enabling Skydive during a call reconnects and exposes Pause and Resume', async t => {
  const h = await mount(t, { settings: {}, activeQuick: true, overlay: true, screen: true })
  const toggle = h.document.querySelector('[role="switch"][aria-label="Control Mac (Skydive)"]')
  const control = () => h.document.querySelector('.gli-row2 [data-tone="cyan"], .gli-row2 [data-tone="amber"]')
  assert.equal(control(), null)
  toggle.click()
  await until(() => control()?.textContent === 'Controlling · Pause')
  assert.equal(h.frames.filter(frame => frame.setup).length, 2)
  control().click()
  await until(() => control()?.textContent === 'Paused · Resume')
  assert.equal(h.snapshot().controlPaused, true)
  control().click()
  await until(() => control()?.textContent === 'Controlling · Pause')
  assert.equal(h.snapshot().controlPaused, false)
  toggle.click()
  await until(() => control() === null && h.frames.filter(frame => frame.setup).length === 3)
  assert.deepEqual(h.saves, [{ profile: 'assistant', desktop_control: true }, { profile: 'assistant', desktop_control: false }])
})

test('the Vision & Screen Capture card saves the screen notch switch per profile', async t => {
  const { document, saves } = await mount(t, { fullSettings: true, settings: { screen_overlay: false } })
  const toggle = screenOverlaySwitch(document)
  const card = toggle.closest('section')
  assert.equal(card.querySelector('h3').textContent, 'Vision & Screen Capture')
  assert.match(card.textContent, /Show the floating call pill and let Gemini draw arrows, highlights, and labels on your shared screen \(macOS\)\./)
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  toggle.click()
  await until(() => document.querySelector('.gli-savebar button:enabled'))
  assert.deepEqual(saves, [])
  document.querySelector('.gli-savebar button').click()
  await until(() => saves.length === 1 && document.querySelector('.gli-savebar button:disabled'))
  assert.deepEqual(saves, [{ profile: 'assistant', screen_overlay: true }])
})

test('the Vision & Screen Capture card shows Accessibility status and saves Skydive', async t => {
  const { document, saves } = await mount(t, { fullSettings: true, settings: {}, accessibility: true })
  const toggle = document.querySelector('[role="switch"][aria-label="Control Mac (Skydive mode)"]')
  const card = toggle.closest('section')
  assert.equal(card.querySelector('.gli-permission .gli-chip').textContent, 'Granted')
  toggle.click()
  await until(() => document.querySelector('.gli-savebar button:enabled'))
  document.querySelector('.gli-savebar button').click()
  await until(() => saves.length === 1 && document.querySelector('.gli-savebar button:disabled'))
  assert.deepEqual(saves, [{ profile: 'assistant', desktop_control: true }])
})

test('full settings defaults to Tandem mode and saves the mouse pause switch per profile', async t => {
  const { document, saves } = await mount(t, { fullSettings: true, settings: {}, accessibility: false })
  const skydive = document.querySelector('[role="switch"][aria-label="Control Mac (Skydive mode)"]')
  const toggle = document.querySelector('[role="switch"][aria-label="Pause on mouse move"]')
  assert.equal(toggle.closest('.gli-field').previousElementSibling, skydive.closest('.gli-field'))
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.match(toggle.closest('.gli-field').textContent,
    /Off \(Tandem mode\): keep using your mouse while Gemini operates the shared screen\. Double-tap Esc always stops control\./)
  assert.match(document.querySelector('.gli-permission').textContent,
    /Turn on osascript and Hermes in System Settings → Privacy & Security → Accessibility\./)
  toggle.click()
  await until(() => document.querySelector('.gli-savebar button:enabled'))
  document.querySelector('.gli-savebar button').click()
  await until(() => saves.length === 1 && document.querySelector('.gli-savebar button:disabled'))
  assert.deepEqual(saves, [{ profile: 'assistant', pause_on_mouse_move: true }])
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
})

test('the live strip shows the pending action and wires Allow and Deny to desktop control', async t => {
  const h = await mount(t, { settings: { desktop_control: true }, activeQuick: true, overlay: true, screen: true })
  const pending = () => h.document.querySelector('[aria-label="Confirm desktop action"]')
  const tool = id => h.message({ toolCall: { functionCalls: [{ id, name: 'desktop_action',
    args: { kind: 'click', x: 200, y: 500, profile: 'other' } }] } })
  const requests = () => h.overlayRequests.filter(request => request.path === '/overlay/action?profile=assistant')
  tool('allow')
  await until(pending)
  assert.match(pending().textContent, /Click the selected button/)
  assert.deepEqual([...pending().querySelectorAll('button')].map(button => button.textContent), ['Allow', 'Deny'])
  assert.ok(h.overlayRequests.some(({ body }) => body.pending_approval?.id === 'approval-1'))
  pending().querySelector('[data-tone="emerald"]').click()
  await until(() => !pending() && requests().length === 2)
  assert.deepEqual(requests().map(({ body }) => body), [
    { kind: 'click', x: 200, y: 500, approved: false, source: 'display:1' },
    { kind: 'click', x: 200, y: 500, approved: true, approval_id: 'approval-1', source: 'display:1' },
  ])
  tool('deny')
  await until(pending)
  pending().querySelector('[data-tone="rose"]').click()
  await until(() => !pending())
  assert.equal(requests().length, 3)
  assert.equal(h.frames.findLast(frame => frame.clientContent).clientContent.turns[0].parts[0].text,
    '[Action denied by user — do not retry it.]')
  assert.deepEqual(h.composer, [])
})

test('the call shows and clears a drawing count through the scoped overlay routes', async t => {
  const h = await mount(t, { screen: true, overlay: true })
  const requests = h.overlayRequests
  const clearPill = () => [...h.document.querySelectorAll('.gli-row2 button')].find(button => /^Clear drawings/.test(button.textContent))
  assert.equal(clearPill(), undefined)
  assert.deepEqual(requests.find(request => request.path === '/overlay/state?profile=assistant'), {
    path: '/overlay/state?profile=assistant', method: 'POST', body: {
      active: true, bot_name: h.name, phase: 'listening', muted: false, source: 'display:1', sharing: true, show_notch: true,
      control_enabled: false, pause_on_mouse_move: false, control_paused: false, pending_approval: null,
    },
  })
  const items = [{ kind: 'arrow', to: [300, 400] }, { kind: 'box', box: [280, 380, 320, 420] }]
  h.speak('Which button do I click?')
  h.message({ toolCall: { functionCalls: [{ id: 'point', name: 'annotate_screen', args: { items } }] } })
  h.message({ serverContent: { turnComplete: true } })
  await until(() => clearPill()?.textContent === 'Clear drawings (2)')
  assert.deepEqual(requests.find(request => request.path.startsWith('/overlay/annotate')), {
    path: '/overlay/annotate?profile=assistant', method: 'POST', body: { items, replace: true, source: 'display:1' },
  })
  clearPill().click()
  await until(() => !clearPill())
  assert.deepEqual(requests.find(request => request.path.startsWith('/overlay/clear')), {
    path: '/overlay/clear', method: 'POST', body: {},
  })
  assert.deepEqual(h.composer, [])
  assert.deepEqual(h.logs, [])
  h.command('toggle')
  await until(() => !h.snapshot().active)
  assert.deepEqual(requests.find(request => request.path.startsWith('/overlay/stop')), {
    path: '/overlay/stop', method: 'POST', body: {},
  })
})

test('a missing overlay route leaves the call active and usable', async t => {
  const h = await mount(t, { overlay: 'missing' })
  await until(() => h.snapshot().screenOverlay === false)
  assert.equal(h.overlayRequests.length, 1)
  h.speak('Check the report.')
  h.ask()
  await until(() => h.composer.length === 1)
  assert.deepEqual(h.composer, [['stored', 'Check the report.']])
  assert.equal(h.overlayRequests.length, 1)
  assert.equal(h.snapshot().active, true)
})

test('the open composer receives speech and the call reads back its completed reply', async t => {
  const h = await mount(t)
  h.speak('Check the report.')
  h.ask()
  await until(() => h.composer.length === 1)
  assert.deepEqual(h.composer, [['stored', 'Check the report.']])
  assert.equal(h.snapshot().rantBuffer, '')
  assert.deepEqual(h.calls.map(call => call.method), ['session.history'])
  h.event({ type: 'message.complete', session_id: 'runtime', payload: { text: 'The report is ready.' } })
  await until(() => h.frames.some(frame => frame.clientContent?.turns[0].parts[0].text.endsWith('\nThe report is ready.')))
  h.model('The report is ready.')
  h.message({ serverContent: { turnComplete: true } })
  await delay(350)
  assert.equal(h.logs.length, 0)
})

test('streamed captions use the profile display name, yield to Rant Lock and clear on stop', async t => {
  const h = await mount(t)
  h.speak('Check')
  h.model('One')
  const text = selector => h.document.querySelector(selector)?.textContent
  await until(() => text('.gli-captions') === 'YouCheck' + h.name + 'One')
  h.speak(' this.')
  h.model(' moment.')
  await until(() => text('.gli-captions') === 'YouCheck this.' + h.name + 'One moment.')
  h.command('rant-lock')
  await until(() => !text('.gli-captions') && text('.gli-rant-text') === 'Check this.')
  h.command('toggle')
  await until(() => !text('.gli-strip') && !h.snapshot().active)
  assert.equal(h.snapshot().userTranscript, '')
  assert.equal(h.snapshot().modelTranscript, '')
})

test('a fresh draft reaches the new composer and binds its admitted chat', async t => {
  const h = await mount(t, { draft: true })
  h.speak('Start a draft.')
  h.ask()
  await until(() => h.composer.length === 1)
  assert.deepEqual(h.composer, [['new', 'Start a draft.']])
  h.state.activeSessionId.set('created')
  h.event({ type: 'session.info', session_id: 'unrelated', payload: {
    pending_submissions: [{ admission_id: 'other', user: 'Start a draft.' }] } })
  h.event({ type: 'session.info', session_id: 'created', payload: { stored_session_id: 'saved',
    pending_submissions: [{ admission_id: 'a', user: 'Start a draft.' }] } })
  h.event({ type: 'message.complete', session_id: 'created', payload: { admission_id: 'a', text: 'Draft created.' } })
  assert.equal(h.snapshot().activeDelegation.status, 'done')
  assert.equal(h.calls.length, 0)
})

test('a screen frame reaches the attachment and prompt RPCs in order', async t => {
  const h = await mount(t, { screen: true })
  await until(() => h.snapshot().previewDataUrl)
  h.speak('Describe the screen.')
  h.command('send-rant')
  h.ask()
  await until(() => h.calls.some(call => call.method === 'prompt.submit'))
  assert.deepEqual(h.composer, [])
  assert.deepEqual(h.calls.map(call => call.method), ['session.history', 'image.attach_bytes', 'prompt.submit'])
  assert.equal(h.calls[1].params.content_base64, '/9j/2Q==')
  assert.equal(h.calls[2].params.attachments[0].path, 'captured.jpg')
  assert.equal(h.calls[2].params.text, 'Describe the screen.')
})

test('a declined composer claim submits exactly once through the prompt RPC', async t => {
  const h = await mount(t, { claimed: false })
  h.speak('Check the report.')
  h.ask()
  await until(() => h.snapshot().rantBuffer === '' && h.calls.length === 2)
  assert.deepEqual(h.composer, [['stored', 'Check the report.']])
  assert.deepEqual(h.calls.map(call => call.method), ['session.history', 'prompt.submit'])
  assert.equal(h.calls[1].params.session_id, 'runtime')
  assert.equal(h.calls[1].params.text, 'Check the report.')
})

for (const delivered of [false, undefined]) {
  test(`desktop handles rejected steering with delivered=${delivered}`, async t => {
    const h = await mount(t, { claimed: false, steerResult: { status: 'rejected', delivered } })
    h.speak('Check the report.')
    h.ask()
    await until(() => h.snapshot().rantBuffer === '' && h.calls.length === 2)
    h.message({ serverContent: { turnComplete: true } })
    h.speak('Actually, check Monday instead.')
    h.message({ toolCall: { functionCalls: [{ id: 'fix', name: 'steer_hermes', args: { message: 'Friday' } }] } })
    if (delivered === false) {
      await until(() => h.calls.length === 4)
      assert.equal(h.calls[3].method, 'prompt.submit')
      assert.equal(h.calls[3].params.text, 'Actually, check Monday instead.')
      assert.equal(h.calls[3].params.queued, true)
      assert.equal(h.calls[3].params.session_id, 'runtime')
    } else {
      await until(() => h.document.querySelector('.gli-strip details'))
      assert.equal(h.calls.length, 3)
      assert.match(h.document.querySelector('.gli-strip details').textContent, /check Monday instead/)
      assert.equal(h.snapshot().rantBuffer, '')
    }
  })
}

test('quick popover reflects v0.2.5 without direct turn logging', async t => {
  const quick = await mount(t, { settings: true })
  assert.match(quick.document.body.textContent, /All Gemini Live settings · v0\.2\.5/)
  assert.doesNotMatch(quick.document.body.textContent, /Log voice turns/i)
})

test('full settings omits key fallback and direct turn logging toggles and scopes key command to the selected profile', async t => {
  const full = await mount(t, { fullSettings: true })
  assert.doesNotMatch(full.document.body.textContent, /key if unset/i)
  assert.doesNotMatch(full.document.body.textContent, /Log all voice turns/i)
  assert.match(full.document.body.textContent, /hermes -p assistant config set GEMINI_LIVE_API_KEY <key>/)
})
