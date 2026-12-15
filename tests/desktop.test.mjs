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

async function mount(t, { draft = false, screen = false, claimed = true, steerResult, settings, fullSettings = false, overlay = false } = {}) {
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
      if (path.startsWith('/status')) return { key_found: true, settings: saved }
      if (path.startsWith('/settings')) {
        const { profile, ...patch } = opts.body
        saves.push({ profile, ...patch })
        saved = { ...saved, ...patch }
      }
      if (path.startsWith('/profiles')) return rows
      if (path.startsWith('/session')) return {
        token: 'fixture', settle_ms: 150, default_video_mode: screen ? 'screen' : 'off', overlay_supported: Boolean(overlay),
      }
      if (path.startsWith('/overlay/')) {
        overlayRequests.push({ path, method: opts.method, body: JSON.parse(JSON.stringify(opts.body)) })
        if (overlay === 'missing') throw new Error('404')
        if (path.startsWith('/overlay/annotate')) return { ok: true, count: annotationCount = 2, drawn: 2 }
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
    return { document, saves }
  }
  if (settings) {
    root.render(contributions.find(row => row.id === 'trigger').render())
    await until(() => document.querySelector('.gli-trigger-chevron'))
    document.querySelector('.gli-trigger-chevron').click()
    await until(() => document.querySelector('.gli-quick-timing button:enabled'))
    return { document, saves }
  }
  root.render(contributions.find(row => row.id === 'live-strip').render())
  command('toggle')
  const snapshot = () => stores.find(store => store.get()?.phase)?.get()
  await until(() => snapshot()?.phase === 'listening' && document.querySelector('.gli-strip'))
  const speak = text => socket.message({ serverContent: { inputTranscription: { text } } })
  const model = text => socket.message({ serverContent: { outputTranscription: { text } } })
  const ask = () => socket.message({ toolCall: { functionCalls: [{ id: 'ask', name: 'ask_hermes', args: { request: 'Review it' } }] } })
  return { command, composer, calls, document, state, name, logs, frames, speak, model, ask, snapshot, overlayRequests,
    message: data => socket.message(data), event: evt => eventListener(evt) }
}

test('quick timing shows custom values and saves numeric presets to the selected profile', async t => {
  const { document, saves } = await mount(t, { settings: { settle_ms: 350 } })
  assert.match(document.querySelector('.gli-quick-foot').textContent, /v0\.1\.6/)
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

test('the call shows and clears a drawing count through the scoped overlay routes', async t => {
  const h = await mount(t, { screen: true, overlay: true })
  const requests = h.overlayRequests
  const clearPill = () => [...h.document.querySelectorAll('.gli-row2 button')].find(button => /^Clear drawings/.test(button.textContent))
  assert.equal(clearPill(), undefined)
  assert.deepEqual(requests.find(request => request.path === '/overlay/state?profile=assistant'), {
    path: '/overlay/state?profile=assistant', method: 'POST', body: {
      active: true, bot_name: h.name, phase: 'listening', muted: false, source: 'display:1', sharing: true, show_notch: true,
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
