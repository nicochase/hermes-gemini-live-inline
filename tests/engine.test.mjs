import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildVerbatimPrompt, createInlineLiveEngine, detectFalseRefusal, detectUnfiredPromise } from '../src/engine.js'

const defaultScreenFrame = '/screen-frame?max_width=1280&quality=82'
const defaultWindowFrame = '/screen-frame?source=window%3A78274&max_width=1280&quality=82'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve))
}

function harness(t, overrides = {}) {
  const calls = []
  const requests = []
  const sockets = []
  const notices = []
  const listeners = new Set()
  const timers = new Map()
  const tracks = [{ stopped: false, stop() { this.stopped = true } }]
  const contexts = []
  const mediaOptions = []
  const sources = []
  const processor = { connect(target) { this.target = target }, disconnect() { this.target = null }, onaudioprocess: null }
  let now = 0
  let timerId = 0
  let creates = 0
  let focus = 'focused-chat'

  class Socket {
    readyState = 0
    frames = []
    constructor(url) {
      const { origin, pathname, searchParams } = new URL(url)
      assert.equal(origin, 'wss://generativelanguage.googleapis.com')
      assert.match(pathname, /v1beta.*BidiGenerateContentConstrained$/)
      assert.ok(searchParams.has('access_token'))
      sockets.push(this)
      queueMicrotask(() => {
        if (this.readyState === 3) return
        this.readyState = 1
        this.onopen()
      })
    }
    send(raw) {
      const frame = JSON.parse(raw)
      this.frames.push(frame)
      if (frame.setup) {
        queueMicrotask(() => {
          const closure = overrides.setupClose?.(sockets.indexOf(this))
          if (closure) {
            this.close()
            this.onclose?.(closure)
          } else {
            this.message({ setupComplete: {} })
          }
        })
      }
    }
    message(frame, binary = false) {
      const data = JSON.stringify(frame)
      this.onmessage?.({ data: binary ? new TextEncoder().encode(data).buffer : data })
    }
    close() { this.readyState = 3 }
  }

  class AudioContext {
    constructor(options) {
      if (options && overrides.rejectSampleRate) throw new Error('Unsupported sample rate option')
      this.options = options
      this.sampleRate = options?.sampleRate ?? 44100
      contexts.push(this)
    }
    get currentTime() { return now / 1000 }
    destination = {}
    resume() { this.resumed = true; return Promise.resolve() }
    close() { this.closed = true; return Promise.resolve() }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createScriptProcessor() { return processor }
    createGain() {
      return {
        gain: {
          value: 1, automation: [],
          setValueAtTime(value, at) { this.automation.push({ type: 'set', value, at }) },
          linearRampToValueAtTime(value, at) { this.automation.push({ type: 'ramp', value, at }) },
          cancelScheduledValues(at) { this.automation = this.automation.filter(event => event.at < at) },
        },
        connect(target) { this.target = target },
        disconnect() { this.target = null },
      }
    }
    createBuffer(channels, length, rate) {
      const audio = new Float32Array(length)
      return { channels, rate, duration: length / rate, getChannelData() { return audio } }
    }
    createBufferSource() {
      const source = {
        context: this,
        connect(target) { this.target = target }, disconnect() { this.target = null },
        start(at) { this.at = at }, stop() { this.stopped = true },
      }
      sources.push(source)
      return source
    }
  }

  function schedule(fn, delay, interval = false) {
    timers.set(++timerId, { fn, at: now + delay, delay, interval })
    return timerId
  }

  const engine = createInlineLiveEngine({
    rest: async (path, opts) => {
      requests.push({ path, opts })
      if (overrides.rest) {
        const result = await overrides.rest(path, opts)
        if (result !== undefined) return result
      }
      if (path.startsWith('/screen-frame?')) return { ok: true, data: '/9j/2Q==' }
      if (path === '/log-turn' || path.startsWith('/status')) return { ok: true }
      assert.equal(path, '/session')
      return {
        token: 'test-fixture', model: 'gemini-4-live', voice: opts.body.voice || 'Aoede',
        proactive_video: opts.body.proactive_video, proactive_video_pref: true,
        delegation_mode: overrides.delegationMode,
      }
    },
    rpc: async (method, params, timeoutMs) => {
      if (method === 'session.history') {
        return overrides.history?.(params, timeoutMs) ?? { messages: [] }
      }
      calls.push({ method, params, timeoutMs })
      if (overrides.rpc) return overrides.rpc(method, params)
      if (method === 'prompt.submit') return { status: 'started', admission_id: 'admission-1' }
      if (method === 'image.attach_bytes') return { attached: true, path: '/cache/voice-context.jpg', mime: 'image/jpeg' }
      if (method === 'session.steer') return { status: 'queued' }
      if (method === 'session.interrupt') return { interrupted: true }
      throw new Error(`Unexpected RPC ${method}`)
    },
    getFocusedSessionId: () => focus,
    getFocusedProfile: overrides.getFocusedProfile,
    turnOrigin: overrides.turnOrigin,
    submitToComposer: overrides.submitToComposer,
    isSessionBusy: overrides.isSessionBusy,
    createSession: async () => { creates += 1; return 'new-chat' },
    onEvent: (type, listener) => {
      assert.equal(type, '*')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notify: note => notices.push(note),
    onState: overrides.onState,
    onStopped: overrides.onStopped,
    overlayState: overrides.overlayState,
    overlayAnnotate: overrides.overlayAnnotate,
    overlayClear: overrides.overlayClear,
    overlayStop: overrides.overlayStop,
    overlayAction: overrides.overlayAction,
    getBotName: overrides.getBotName,
    navigatorImpl: overrides.navigatorImpl ?? { mediaDevices: { getUserMedia: async options => {
      mediaOptions.push(options)
      return { getTracks: () => tracks }
    } } },
    WebSocketImpl: Socket,
    AudioContextImpl: AudioContext,
    setIntervalImpl: (fn, delay) => schedule(fn, delay, true),
    setTimeoutImpl: schedule,
    clearTimeoutImpl: id => timers.delete(id),
    clearIntervalImpl: id => timers.delete(id),
    nowImpl: () => now,
  })
  t.after(() => engine.dispose())

  return {
    engine, calls, requests, sockets, notices, sources, tracks, timers, listeners, contexts, mediaOptions, processor,
    get socket() { return sockets.at(-1) },
    get creates() { return creates },
    setFocus: value => { focus = value },
    input: text => sockets.at(-1).message({ serverContent: { inputTranscription: { text } } }),
    tool: (name, args, id = name) => sockets.at(-1).message({ toolCall: { functionCalls: [{ id, name, args }] } }),
    event: event => listeners.forEach(fn => fn(event)),
    record(samples) {
      const output = new Float32Array(samples.length).fill(1)
      processor.onaudioprocess?.({
        inputBuffer: { getChannelData: () => samples }, outputBuffer: { getChannelData: () => output },
      })
      return output
    },
    async advance(delta) {
      await settle()
      const until = now + delta
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        const [id, timer] = next
        now = timer.at
        if (timer.interval) timer.at += timer.delay
        else timers.delete(id)
        timer.fn()
        await settle()
      }
      now = until
      await settle()
    },
  }
}

function clientTexts(socket) {
  return socket.frames.flatMap(frame => frame.clientContent?.turns?.flatMap(turn => turn.parts.map(part => part.text)) ?? [])
}

function assertCombined(socket, replies, count = replies.length) {
  const messages = clientTexts(socket)
  assert.equal(messages.length, 1)
  const [instruction, body] = messages[0].split(']:\n', 2)
  assert.ok(instruction.startsWith(`[Combined spoken summary (${count} updates) — `))
  assert.equal(body, replies.map((reply, i) => `${i + 1}. ${reply}`).join('\n'))
}

const overlaySession = { token: 'test-fixture', screen_overlay: true, overlay_supported: true }
const skydiveSession = { ...overlaySession, desktop_control: true, accessibility_granted: true }
const drawingItems = [{ kind: 'arrow', from: [200, 300], to: [400, 500] }]

function toolResponses(socket) {
  return socket.frames.flatMap(frame => frame.toolResponse?.functionResponses ?? [])
}

test('the engine forwards the saved mouse pause setting to the overlay and call state', async t => {
  const syncs = []
  const h = harness(t, {
    rest: path => path === '/session' ? { ...skydiveSession, pause_on_mouse_move: true } : undefined,
    overlayState: async body => { syncs.push(body); return { ok: true } },
  })
  await h.engine.start()
  assert.equal(h.engine.getState().pauseOnMouseMove, true)
  assert.equal(syncs[0].pause_on_mouse_move, true)
  await h.advance(1500)
  assert.equal(syncs[1].pause_on_mouse_move, true)
})

test('desktop_action stays local in engine-first mode and sends a fresh frame after 180 ms', async t => {
  const actions = [], composer = []
  let polls = 0
  const h = harness(t, {
    rest: path => path === '/session' ? { ...skydiveSession, delegation_mode: 'engine_first' } :
      path === defaultWindowFrame ? { ok: true, data: ++polls === 1 ? '/9j/2Q==' : 'ZnJlc2g=' } : undefined,
    getFocusedProfile: () => 'assistant',
    submitToComposer: (...args) => { composer.push(args); return true },
    overlayAction: async (...args) => { actions.push(args); return { ok: true, kind: 'click' } },
  })
  await h.engine.start()
  await h.engine.setScreenSource({ id: 'window:78274' })
  assert.equal(h.engine.getState().desktopControl, true)
  assert.equal(h.engine.getState().accessibilityGranted, true)
  h.input('Could you click the sidebar?')
  h.tool('desktop_action', { kind: 'click', x: 200, y: 500, approved: true, source: 'display:2' }, 'click')
  h.socket.message({ serverContent: { outputTranscription: { text: "I'll take care of it." }, turnComplete: true } })
  await h.advance(179)
  assert.deepEqual(actions, [[{ kind: 'click', x: 200, y: 500, approved: false, source: 'window:78274' }, { profile: 'assistant' }]])
  assert.deepEqual(toolResponses(h.socket), [{ name: 'desktop_action', id: 'click', response: { status: 'executed', kind: 'click' } }])
  assert.equal(polls, 1)
  await h.advance(1)
  assert.equal(polls, 2)
  assert.deepEqual(h.socket.frames.at(-1), { realtimeInput: { video: { data: 'ZnJlc2g=', mimeType: 'image/jpeg' } } })
  assert.deepEqual(h.calls, [])
  assert.deepEqual(composer, [])
  assert.deepEqual(clientTexts(h.socket), [])
  assert.equal(h.creates, 0)
  assert.equal(h.engine.getState().activeDelegation, null)
  assert.equal(h.engine.getState().rantBuffer, '')
})

test('post-action frames coalesce, wait for an in-flight capture, and cancel on shutdown', async t => {
  const first = deferred()
  let polls = 0, stops = 0
  const h = harness(t, {
    rest: path => path === '/session' ? skydiveSession :
      path === defaultScreenFrame && ++polls === 1 ? first.promise : undefined,
    overlayAction: async () => ({ ok: true }),
    overlayStop: () => { stops += 1 },
  })
  await h.engine.start({ videoMode: 'screen' })
  h.tool('desktop_action', { kind: 'scroll', dy: 20 }, 'first')
  await h.advance(80)
  h.tool('desktop_action', { kind: 'scroll', dy: 20 }, 'second')
  await h.advance(100)
  assert.equal(polls, 1)
  assert.equal([...h.timers.values()].filter(timer => timer.delay === 180).length, 1)
  await h.advance(80)
  assert.equal(polls, 1)
  first.resolve({ ok: true, data: '/9j/2Q==' })
  await settle()
  assert.equal(polls, 2)
  h.tool('desktop_action', { kind: 'scroll', dy: 20 }, 'third')
  await settle()
  assert.ok([...h.timers.values()].some(timer => timer.delay === 180))
  await h.engine.stop()
  assert.equal(stops, 1)
  assert.equal([...h.timers.values()].some(timer => timer.delay === 180), false)
  assert.equal(h.engine.getState().desktopControl, false)
  assert.equal(h.engine.getState().controlPaused, false)
  assert.equal(h.engine.getState().pendingApproval, null)
  await h.advance(200)
  assert.equal(polls, 2)
})

test('pending desktop actions sync to the pill and execute only on Allow with their original source and ID', async t => {
  const actions = [], syncs = []
  const action = { kind: 'hotkey', keys: ['cmd', 'q'], confirm: true }
  const summary = 'Quit the current app'
  let approval = 0
  const h = harness(t, {
    rest: path => path === '/session' ? skydiveSession : undefined,
    getFocusedProfile: () => 'assistant',
    overlayState: async body => { syncs.push(body); return { ok: true } },
    overlayAction: async (body, pf) => {
      actions.push({ body, pf })
      if (body.approved) {
        assert.equal(body.approval_id, 'approval-1')
        return { ok: true, kind: action.kind }
      }
      return { ok: false, needs_confirmation: true, approval_id: `approval-${++approval}`, summary, action }
    },
  })
  await h.engine.start({ videoMode: 'screen' })
  h.tool('desktop_action', { ...action, confirm: false }, 'quit')
  await settle()
  assert.deepEqual(h.engine.getState().pendingApproval, { id: 'approval-1', summary, action, source: 'display:1' })
  assert.deepEqual(syncs.at(-1).pending_approval, { id: 'approval-1', summary })
  assert.deepEqual(toolResponses(h.socket).at(-1).response, { status: 'needs_confirmation', approval_id: 'approval-1', summary,
    instruction: 'Ask the user to click Allow on the top pill or confirm.' })
  const pollCount = () => h.requests.filter(({ path }) => path.startsWith('/screen-frame')).length
  await h.engine.setScreenSource({ id: 'window:78274' })
  const before = pollCount()
  const result = h.engine.approvePendingAction(true)
  assert.equal(h.engine.getState().pendingApproval, null)
  assert.equal(syncs.at(-1).pending_approval, null)
  assert.deepEqual(await result, { ok: true, kind: 'hotkey' })
  assert.deepEqual(actions.at(-1), { body: { ...action, approved: true, approval_id: 'approval-1', source: 'display:1' },
    pf: { profile: 'assistant' } })
  assert.deepEqual(clientTexts(h.socket), [`[User approved and executed: ${summary}]`])
  await h.advance(180)
  assert.equal(pollCount(), before + 1)

  h.tool('desktop_action', action, 'denied')
  await settle()
  assert.deepEqual(await h.engine.approvePendingAction(false), { ok: true, approved: false })
  assert.equal(h.engine.getState().pendingApproval, null)
  assert.equal(actions.length, 3)
  assert.equal(clientTexts(h.socket).at(-1), '[Action denied by user — do not retry it.]')
})

test('overlay approval events apply to their matching prompt and execute once', async t => {
  let choice, executed = 0
  const action = { kind: 'click', x: 200, y: 500, confirm: true }
  const h = harness(t, {
    rest: path => path === '/session' ? { ...skydiveSession, screen_overlay: false } : undefined,
    overlayState: async body => {
      assert.equal(body.control_enabled && body.show_notch, true)
      const decision = choice
      choice = null
      return { ok: true, ...decision }
    },
    overlayAction: async body => {
      if (body.approved) { executed += 1; return { ok: true } }
      return { needs_confirmation: true, approval_id: 'current', summary: 'Click the button' }
    },
  })
  await h.engine.start()
  h.tool('desktop_action', action)
  await settle()
  choice = { actions: ['approve_action'], approval_events: [{ action: 'approve_action', approval_id: 'stale' }] }
  await h.advance(1500)
  assert.equal(executed, 0)
  assert.equal(h.engine.getState().pendingApproval.id, 'current')
  choice = { actions: ['approve_action'], approval_events: [{ action: 'approve_action', approval_id: 'current' }] }
  await h.advance(1500)
  assert.equal(executed, 1)
  assert.equal(h.engine.getState().pendingApproval, null)
})

test('expired Allow re-prompts both surfaces and only a fresh decision can run the updated action', async t => {
  const syncs = [], actions = []
  const original = { kind: 'click', x: 200, y: 500, confirm: true }
  const changed = { ...original, y: 600 }
  let choice
  const h = harness(t, {
    rest: path => path === '/session' ? skydiveSession : undefined,
    overlayState: async body => {
      syncs.push(body)
      const reply = { ok: true, ...choice }
      choice = null
      return reply
    },
    overlayAction: async body => {
      actions.push(body)
      if (!body.approved) return { needs_confirmation: true, approval_id: 'old', summary: 'First' }
      if (body.approval_id === 'old') {
        return { ok: false, needs_confirmation: true, approval_id: 'fresh', summary: 'Changed', action: changed }
      }
      return { ok: true }
    },
  })
  await h.engine.start({ videoMode: 'screen' })
  h.tool('desktop_action', original)
  await settle()
  await h.engine.setScreenSource({ id: 'window:78274' })
  await h.engine.approvePendingAction(true)
  await settle()
  assert.deepEqual(h.engine.getState().pendingApproval,
    { id: 'fresh', summary: 'Changed', action: changed, source: 'display:1' })
  assert.deepEqual(syncs.at(-1).pending_approval, { id: 'fresh', summary: 'Changed' })
  assert.deepEqual(clientTexts(h.socket), [])
  choice = { actions: ['approve_action'], approval_events: [{ action: 'approve_action', approval_id: 'old' }] }
  await h.advance(1500)
  assert.equal(actions.length, 2)
  choice = { actions: ['approve_action'], approval_events: [{ action: 'approve_action', id: 'fresh' }] }
  await h.advance(1500)
  assert.equal(actions.length, 3)
  assert.deepEqual(actions.at(-1), { ...changed, source: 'display:1', approved: true, approval_id: 'fresh' })
  assert.equal(h.engine.getState().pendingApproval, null)
  assert.deepEqual(clientTexts(h.socket), ['[User approved and executed: Changed]'])
})

for (const supersededBy of ['emergency stop', 'newer denial']) {
  test('late approval retry cannot re-prompt after ' + supersededBy, async t => {
    const retry = deferred(), events = []
    const h = harness(t, {
      rest: path => path === '/session' ? skydiveSession : undefined,
      overlayState: async () => {
        const approval_events = events.splice(0)
        return { ok: true, approval_events, actions: approval_events.map(event => event.action) }
      },
      overlayAction: async body => body.approved ? retry.promise :
        { needs_confirmation: true, approval_id: body.label, summary: body.label },
    })
    await h.engine.start()
    const action = { kind: 'click', x: 100, y: 200, confirm: true }
    h.tool('desktop_action', { ...action, label: 'first' }, 'first')
    await settle()
    const result = h.engine.approvePendingAction(true)
    if (supersededBy === 'emergency stop') {
      events.push({ action: 'emergency_stop' })
      await h.advance(1500)
      h.engine.resumeControl()
    } else {
      h.tool('desktop_action', { ...action, label: 'second' }, 'second')
      await settle()
      events.push({ action: 'deny_action', approval_id: 'second' })
      await h.advance(1500)
      assert.deepEqual(clientTexts(h.socket), ['[Action denied by user — do not retry it.]'])
    }
    retry.resolve({ ok: false, needs_confirmation: true, approval_id: 'late', summary: 'Too late' })
    await result
    assert.equal(h.engine.getState().pendingApproval, null)
  })
}

test('mouse takeover and emergency stop prevent desktop actions until the user resumes', async t => {
  const actions = [], syncs = []
  let count = 0, approvals = 0, executions = 0
  const h = harness(t, {
    rest: path => path === '/session' ? skydiveSession : undefined,
    overlayState: async body => { syncs.push(body); return { ok: true, count, actions: actions.splice(0) } },
    overlayAnnotate: async () => ({ ok: true, count: count = 2, drawn: 2 }),
    overlayAction: async ({ confirm }) => confirm
      ? { needs_confirmation: true, approval_id: `approval-${++approvals}`, summary: 'Click the button' }
      : { ok: ++executions > 0 },
  })
  await h.engine.start()
  h.tool('annotate_screen', { items: drawingItems })
  h.tool('desktop_action', { kind: 'click', x: 200, y: 500, confirm: true }, 'approval')
  await settle()
  assert.equal(h.engine.getState().annotationCount, 2)
  assert.equal(h.engine.getState().pendingApproval.id, 'approval-1')
  actions.push('user_took_control')
  await h.advance(1500)
  assert.equal(syncs.at(-1).control_paused, true)
  assert.match(clientTexts(h.socket).at(-1), /user moved their mouse/)
  h.tool('desktop_action', { kind: 'scroll', dy: 20 }, 'paused')
  await settle()
  assert.equal(toolResponses(h.socket).at(-1).response.status, 'paused')
  assert.equal(executions, 0)

  count = 0
  actions.push('approve_action', 'emergency_stop')
  await h.advance(1500)
  const state = h.engine.getState()
  assert.equal(state.controlPaused, true)
  assert.equal(state.annotationCount, 0)
  assert.equal(state.pendingApproval, null)
  assert.equal(syncs.at(-1).pending_approval, null)
  assert.match(clientTexts(h.socket).at(-1), /Emergency stop/)
  h.tool('desktop_action', { kind: 'scroll', dy: 20 }, 'stopped')
  await settle()
  assert.equal(toolResponses(h.socket).at(-1).response.status, 'paused')
  assert.equal(executions, 0)
  actions.push('resume_control')
  await h.advance(1500)
  assert.equal(syncs.at(-1).control_paused, false)
  h.tool('desktop_action', { kind: 'scroll', dy: 20 }, 'resumed')
  await settle()
  assert.equal(toolResponses(h.socket).at(-1).response.status, 'executed')
  assert.equal(executions, 1)
})

test('Skydive polls at 2 fps while active and restores the saved rate when paused or disabled', async t => {
  let enabled = true
  const h = harness(t, { rest: path => path === '/session'
    ? { ...skydiveSession, desktop_control: enabled, video_fps: 0.5 } : undefined })
  const polls = () => h.requests.filter(request => request.path === defaultScreenFrame).length
  await h.engine.start({ videoMode: 'screen' })
  await h.advance(499)
  assert.equal(polls(), 1)
  await h.advance(1)
  assert.equal(polls(), 2)
  h.engine.pauseControl()
  await h.advance(1999)
  assert.equal(polls(), 2)
  await h.advance(1)
  assert.equal(polls(), 3)
  h.engine.resumeControl()
  await h.advance(500)
  assert.equal(polls(), 4)

  h.socket.message({ sessionResumptionUpdate: { newHandle: 'previous-settings' } })
  enabled = false
  await h.engine.refreshDesktopControl(false)
  assert.equal(h.engine.getState().desktopControl, false)
  assert.equal(h.requests.filter(request => request.path === '/session').at(-1).opts.body.resume_handle, '')
  await h.advance(1999)
  assert.equal(polls(), 4)
  await h.advance(1)
  assert.equal(polls(), 5)
  enabled = true
  await h.engine.refreshDesktopControl(true)
  assert.equal(h.engine.getState().desktopControl, true)
  await h.advance(500)
  assert.equal(polls(), 6)
})

test('desktop action refusals update accessibility and pause state and keep the call active', async t => {
  const replies = [{ ok: false, code: 'no_accessibility' }, { ok: false, code: 'paused' }, new Error('Action unavailable')]
  const h = harness(t, {
    rest: path => path === '/session' ? skydiveSession : undefined,
    overlayAction: async () => {
      const reply = replies.shift()
      if (reply instanceof Error) throw reply
      return reply
    },
  })
  await h.engine.start()
  const action = { kind: 'click', x: 200, y: 500 }
  h.tool('desktop_action', action, 'permission')
  await settle()
  assert.deepEqual(toolResponses(h.socket).at(-1).response, { status: 'no_accessibility', error: 'macOS Accessibility permission is needed.' })
  assert.equal(h.engine.getState().accessibilityGranted, false)
  h.tool('desktop_action', action, 'paused')
  await settle()
  assert.deepEqual(toolResponses(h.socket).at(-1).response, { status: 'paused', error: 'User took control.' })
  assert.equal(h.engine.getState().controlPaused, true)
  h.engine.resumeControl()
  h.tool('desktop_action', action, 'unavailable')
  await settle()
  assert.deepEqual(toolResponses(h.socket).at(-1).response, { error: 'Action unavailable' })
  assert.equal(h.engine.getState().active, true)
})

test('unsupported desktop control refuses actions even when enabled in the profile', async t => {
  const h = harness(t, {
    rest: path => path === '/session' ? { ...skydiveSession, overlay_supported: false } : undefined,
    overlayAction: async () => assert.fail('desktop control was unavailable'),
  })
  await h.engine.start()
  assert.equal(h.engine.getState().desktopControl, false)
  h.tool('desktop_action', { kind: 'scroll', dy: 20 })
  await settle()
  assert.deepEqual(toolResponses(h.socket).at(-1).response,
    { status: 'disabled', error: 'Desktop control (Skydive mode) is off.' })
})

test('an in-flight desktop action cannot reopen an approval after emergency stop', async t => {
  const confirmation = deferred()
  const actions = []
  const h = harness(t, {
    rest: path => path === '/session' ? skydiveSession : undefined,
    overlayState: async () => ({ ok: true, actions: actions.splice(0) }),
    overlayAction: () => confirmation.promise,
  })
  await h.engine.start()
  h.tool('desktop_action', { kind: 'click', x: 200, y: 500, confirm: true })
  actions.push('emergency_stop')
  await h.advance(1500)
  assert.equal(h.engine.getState().controlPaused, true)
  h.engine.resumeControl()
  confirmation.resolve({ needs_confirmation: true, approval_id: 'stale', summary: 'Click the button' })
  await settle()
  assert.equal(h.engine.getState().pendingApproval, null)
  assert.equal(toolResponses(h.socket).at(-1).response.status, 'paused')
})

for (const delegationMode of ['engine_first', 'balanced']) {
  test(`a screen-pointing turn stays local in ${delegationMode} mode`, async t => {
    const drawing = deferred()
    const annotations = []
    const composer = []
    const h = harness(t, {
      rest: path => path === '/session' ? { ...overlaySession, delegation_mode: delegationMode } : undefined,
      getFocusedProfile: () => 'assistant',
      submitToComposer: (...args) => { composer.push(args); return true },
      overlayAnnotate: (...args) => { annotations.push(args); return drawing.promise },
    })
    await h.engine.start()
    h.input('Which button do I click?')
    h.tool('annotate_screen', { items: drawingItems }, 'point')
    h.socket.message({ serverContent: { outputTranscription: { text: "I'll take care of it." }, turnComplete: true } })
    await h.advance(450)
    assert.deepEqual(annotations, [[{ items: drawingItems, replace: true, source: 'display:1' }, { profile: 'assistant' }]])
    assert.deepEqual(toolResponses(h.socket), [])
    drawing.resolve({ ok: true, count: 2, drawn: 1 })
    await settle()
    assert.equal(h.engine.getState().annotationCount, 2)
    assert.deepEqual(toolResponses(h.socket), [{ id: 'point', name: 'annotate_screen', response: { status: 'drawn', count: 2, drawn: 1 } }])
    assert.deepEqual(clientTexts(h.socket), [])
    assert.deepEqual(h.calls, [])
    assert.deepEqual(composer, [])
    assert.equal(h.creates, 0)
    assert.equal(h.engine.getState().activeDelegation, null)
    assert.equal(h.engine.getState().rantBuffer, '')
    assert.equal(h.requests.some(request => request.path === '/log-turn'), false)

    h.input('Summarize my saved report.')
    h.tool('ask_hermes', { request: 'Summarize the report' }, 'next-turn')
    await h.advance(450)
    assert.deepEqual(composer, [['focused-chat', 'Summarize my saved report.']])
  })
}

test('a mixed drawing and Hermes tool batch runs each call on its own path', async t => {
  const annotations = []
  const composer = []
  const h = harness(t, {
    rest: path => path === '/session' ? overlaySession : undefined,
    submitToComposer: (...args) => { composer.push(args); return true },
    overlayAnnotate: async body => { annotations.push(body); return { ok: true, count: 1, drawn: 1 } },
  })
  await h.engine.start()
  await h.engine.setScreenSource({ id: 'window:42' })
  h.input('Mark this button and summarize the report.')
  h.socket.message({ toolCall: { functionCalls: [
    { id: 'point', name: 'annotate_screen', args: { items: drawingItems, replace: false } },
    { id: 'report', name: 'ask_hermes', args: { request: 'Summarize the report' } },
  ] } })
  await h.advance(450)
  assert.deepEqual(annotations, [{ items: drawingItems, replace: false, source: 'window:42' }])
  assert.deepEqual(composer, [['focused-chat', 'Mark this button and summarize the report.']])
  assert.deepEqual(h.calls, [])
  assert.deepEqual(toolResponses(h.socket).map(({ id, response }) => [id, response.status]), [
    ['report', 'pending'], ['point', 'drawn'],
  ])
})

test('interrupting a drawing turn hands off only the new spoken request', async t => {
  const h = harness(t, {
    rest: path => path === '/session' ? overlaySession : undefined,
    overlayAnnotate: async () => ({ ok: true, count: 1, drawn: 1 }),
  })
  await h.engine.start()
  h.input('Which button do I click?')
  h.tool('annotate_screen', { items: drawingItems })
  h.socket.message({ serverContent: { interrupted: true, inputTranscription: { text: 'Check the sales report.' } } })
  await h.advance(1200)
  assert.deepEqual(h.calls.map(({ method, params }) => [method, params.text]), [
    ['prompt.submit', 'Check the sales report.'],
  ])
})

test('clear_annotations clears the count and responds without a Hermes task', async t => {
  let clears = 0
  const h = harness(t, {
    rest: path => path === '/session' ? overlaySession : undefined,
    overlayAnnotate: async () => ({ ok: true, count: 3, drawn: 3 }),
    overlayClear: async () => { clears += 1; return { ok: true, count: 0 } },
  })
  await h.engine.start()
  h.tool('annotate_screen', { items: drawingItems })
  await settle()
  assert.equal(h.engine.getState().annotationCount, 3)
  h.input('Clear all the drawings.')
  h.tool('clear_annotations', {}, 'clear')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(450)
  assert.equal(clears, 1)
  assert.equal(h.engine.getState().annotationCount, 0)
  assert.deepEqual(toolResponses(h.socket).at(-1), { id: 'clear', name: 'clear_annotations', response: { status: 'cleared', count: 0 } })
  assert.deepEqual(h.calls, [])
})

test('drawing errors are returned to Gemini and leave the call running', async t => {
  const h = harness(t, {
    rest: path => path === '/session' ? overlaySession : undefined,
    overlayAnnotate: async () => ({ ok: false, error: 'Select a display' }),
    overlayClear: async () => { throw new Error('Could not reach the overlay') },
  })
  await h.engine.start()
  h.tool('annotate_screen', { items: drawingItems }, 'point')
  h.tool('clear_annotations', {}, 'clear')
  await settle()
  assert.deepEqual(toolResponses(h.socket), [
    { id: 'point', name: 'annotate_screen', response: { error: 'Select a display' } },
    { id: 'clear', name: 'clear_annotations', response: { error: 'Could not reach the overlay' } },
  ])
  assert.equal(h.engine.getState().phase, 'listening')
  assert.deepEqual(h.calls, [])
})

for (const session of [{ screen_overlay: false, overlay_supported: true }, { overlay_supported: false }, {}]) {
  test(`drawing and heartbeat are unavailable with session settings ${JSON.stringify(session)}`, async t => {
    const h = harness(t, {
      rest: path => path === '/session' ? { token: 'test-fixture', ...session } : undefined,
      overlayAnnotate: () => assert.fail('Unavailable overlay drew an annotation'),
      overlayState: () => assert.fail('Unavailable overlay sent a heartbeat'),
    })
    assert.equal(h.engine.getState().screenOverlay, true)
    await h.engine.start()
    h.input('Which button do I click?')
    h.tool('annotate_screen', { items: drawingItems }, 'point')
    h.socket.message({ serverContent: { turnComplete: true } })
    await h.advance(3000)
    assert.equal(h.engine.getState().screenOverlay, false)
    assert.equal([...h.timers.values()].some(timer => timer.interval && timer.delay === 1500), false)
    assert.deepEqual(toolResponses(h.socket), [{ id: 'point', name: 'annotate_screen', response: { error: 'Screen overlay is unavailable' } }])
    assert.deepEqual(h.calls, [])
  })
}

for (const [kind, unavailable] of [
  ['unsupported', () => ({ supported: false })],
  ['missing route', () => { throw new Error('HTTP 404') }],
  ['missing status', () => { throw Object.assign(new Error('Unavailable'), { status: 404 }) }],
]) {
  test(`a ${kind} overlay stops polling without interrupting the call`, async t => {
    let requests = 0
    const h = harness(t, {
      rest: path => path === '/session' ? overlaySession : undefined,
      overlayState: async () => { requests++; return unavailable() },
      overlayStop: () => { requests++ },
    })
    await h.engine.start()
    await settle()
    h.engine.toggleMute()
    await h.advance(4500)
    h.socket.onclose()
    await settle()
    assert.equal(h.engine.getState().active, true)
    assert.equal(h.engine.getState().screenOverlay, false)
    assert.equal(h.engine.getState().muted, true)
    assert.deepEqual(h.notices, [])
    await h.engine.stop()
    assert.equal(requests, 1)
  })
}

test('a temporary overlay failure retries and video mode changes refresh sharing', async t => {
  const syncs = []
  const h = harness(t, {
    rest: path => path === '/session' ? overlaySession : undefined,
    overlayState: async body => {
      syncs.push(body)
      if (syncs.length === 1) throw new Error('Network timeout')
      return { ok: true, count: 0, actions: [] }
    },
  })
  await h.engine.start()
  await h.advance(1500)
  assert.equal(syncs.length, 2)
  await h.engine.setVideoMode('screen')
  assert.equal(syncs.at(-1).sharing, true)
  await h.engine.setVideoMode('off')
  assert.equal(syncs.at(-1).sharing, false)
  assert.deepEqual(h.notices, [])
})

test('the notch receives call state changes and dispatches heartbeat actions', async t => {
  const syncs = []
  const actions = []
  let clears = 0
  let stops = 0
  let count = 0
  const h = harness(t, {
    rest: path => path === '/session' ? overlaySession : undefined,
    getFocusedProfile: () => 'assistant',
    getBotName: () => 'Demo Assistant',
    overlayState: async (body, profile) => {
      syncs.push({ body, profile })
      return { ok: true, supported: true, running: true, count, actions: actions.splice(0) }
    },
    overlayAnnotate: async () => ({ ok: true, count: count = 2, drawn: 2 }),
    overlayClear: async () => { clears += 1; count = 0; return { ok: true, count } },
    overlayStop: async () => { stops += 1 },
  })
  await h.engine.start()
  assert.equal(h.engine.getState().pauseOnMouseMove, false)
  assert.deepEqual(syncs, [{ body: {
    active: true, bot_name: 'Demo Assistant', phase: 'listening', muted: false,
    source: 'display:1', sharing: false, show_notch: true,
    control_enabled: false, pause_on_mouse_move: false, control_paused: false, pending_approval: null,
  }, profile: { profile: 'assistant' } }])
  h.socket.onclose()
  await settle()
  assert.ok(syncs.some(({ body }) => body.phase === 'connecting'))
  assert.equal(syncs.at(-1).body.phase, 'listening')
  await h.engine.setScreenSource({ id: 'window:42' })
  assert.equal(syncs.at(-1).body.source, 'window:42')
  assert.equal(syncs.at(-1).body.sharing, true)
  h.socket.message({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AAAAAA==' } }] } } })
  assert.equal(syncs.at(-1).body.phase, 'speaking')
  await settle()
  h.input('Review the report.')
  h.tool('ask_hermes', { request: 'Review the report' })
  await h.advance(450)
  assert.equal(syncs.at(-1).body.phase, 'working')
  h.tool('annotate_screen', { items: drawingItems })
  await settle()
  actions.push('toggle_mute')
  await h.advance(1049)
  assert.equal(h.engine.getState().muted, false)
  await h.advance(1)
  assert.equal(h.engine.getState().muted, true)
  assert.equal(syncs.at(-1).body.phase, 'muted')
  assert.equal(syncs.at(-1).body.muted, true)
  assert.equal(h.engine.getState().annotationCount, 2)
  actions.push('clear_annotations')
  await h.advance(1500)
  assert.equal(clears, 1)
  assert.equal(h.engine.getState().annotationCount, 0)
  actions.push('stop_call')
  await h.advance(1500)
  assert.equal(h.engine.getState().active, false)
  assert.equal(stops, 1)
  const total = syncs.length
  await h.advance(3000)
  assert.equal(syncs.length, total)
})

test('a slow heartbeat coalesces state changes and preserves newer drawing counts', async t => {
  const heartbeat = deferred()
  const syncs = []
  const h = harness(t, {
    rest: path => path === '/session' ? overlaySession : undefined,
    overlayState: body => {
      syncs.push(body)
      return syncs.length === 1 ? heartbeat.promise : { ok: true, count: 2, actions: [] }
    },
    overlayAnnotate: async () => ({ ok: true, count: 2, drawn: 2 }),
  })
  await h.engine.start()
  await h.engine.setScreenSource({ id: 'display:2' })
  h.engine.toggleMute()
  h.tool('annotate_screen', { items: drawingItems })
  await h.advance(4500)
  assert.equal(syncs.length, 1)
  assert.equal(h.engine.getState().annotationCount, 2)
  heartbeat.resolve({ ok: true, count: 0, actions: ['clear_annotations'] })
  await settle()
  assert.equal(syncs.length, 2)
  assert.equal(syncs[1].source, 'display:2')
  assert.equal(syncs[1].phase, 'muted')
  assert.equal(h.engine.getState().annotationCount, 2)
})

test('reconnecting applies the overlay setting returned by the new session', async t => {
  let enabled = true
  let syncs = 0
  let stops = 0
  const h = harness(t, {
    rest: path => path === '/session' ? { ...overlaySession, screen_overlay: enabled } : undefined,
    overlayState: async () => { syncs += 1; return { ok: true, count: 0, actions: [] } },
    overlayStop: async () => { stops += 1 },
  })
  await h.engine.start()
  assert.equal(syncs, 1)
  enabled = false
  h.socket.onclose()
  await settle()
  const disabledAt = syncs
  await h.advance(3000)
  assert.equal(h.engine.getState().screenOverlay, false)
  assert.equal(syncs, disabledAt)
  assert.equal(stops, 1)
  enabled = true
  h.socket.onclose()
  await settle()
  assert.equal(h.engine.getState().screenOverlay, true)
  assert.equal(syncs, disabledAt + 1)
})

for (const shutdown of ['stop', 'dispose']) {
  test(`${shutdown} clears the overlay heartbeat and ignores late overlay responses`, async t => {
    const heartbeat = deferred()
    const drawing = deferred()
    const syncs = []
    let stops = 0
    const h = harness(t, {
      rest: path => path === '/session' ? overlaySession : undefined,
      overlayState: body => { syncs.push(body); return heartbeat.promise },
      overlayAnnotate: ({ replace }) => replace ? { ok: true, count: 2, drawn: 2 } : drawing.promise,
      overlayStop: async () => { stops += 1; throw new Error('Overlay already stopped') },
    })
    await h.engine.start()
    h.tool('annotate_screen', { items: drawingItems }, 'first')
    h.tool('annotate_screen', { items: drawingItems, replace: false }, 'second')
    await settle()
    assert.equal(h.engine.getState().annotationCount, 2)
    h.engine.toggleMute()
    await h.advance(4500)
    assert.equal(syncs.length, 1)
    await h.engine[shutdown]()
    assert.equal(h.engine.getState().annotationCount, 0)
    assert.equal(stops, 1)
    assert.equal([...h.timers.values()].some(timer => timer.interval && timer.delay === 1500), false)
    heartbeat.resolve({ ok: true, count: 4, actions: ['toggle_mute'] })
    drawing.resolve({ ok: true, count: 3, drawn: 1 })
    await h.advance(3000)
    assert.equal(syncs.length, 1)
    assert.equal(h.engine.getState().muted, true)
    assert.equal(h.engine.getState().annotationCount, 0)
    assert.deepEqual(toolResponses(h.socket).map(({ id }) => id), ['first'])
  })
}

function mockVideoDocument(t, { video = {}, canvas = {} } = {}) {
  const priorDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElement: tag => tag === 'video' ? {
      videoWidth: 1920, videoHeight: 1080, readyState: 2, play: async () => {}, pause() {}, ...video,
    } : {
      getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/jpeg;base64,/9j/2Q==', ...canvas,
    },
  } })
  t.after(() => {
    if (priorDocument) Object.defineProperty(globalThis, 'document', priorDocument)
    else delete globalThis.document
  })
}

test('buildVerbatimPrompt preserves verbatim whitespace and includes labeled context', () => {
  const text = '  First instruction.\nKeep these  two spaces.  '
  assert.equal(buildVerbatimPrompt(text, 'Short brief', 'Page shows error 12'),
    text + "\n\n[Gemini's restated brief: Short brief]\n\n[Visual context: Page shows error 12]")
  assert.equal(buildVerbatimPrompt('  unchanged  ', 'unchanged'), '  unchanged  ')
  assert.equal(buildVerbatimPrompt('', 'Follow up'), 'Follow up')
  for (const visual of ['None', ' N/A ', 'no visual context', 'No camera available.', 'not applicable']) {
    assert.equal(buildVerbatimPrompt('', 'Follow up', visual), 'Follow up')
  }
})

test('detectUnfiredPromise recognizes spoken commitments and ordinary responses', () => {
  for (const text of ["I'll check that.", 'Let me pull the logs.', 'I’m updating it.', 'I’ll send it.', 'Checking that now.',
    "I'll present the drafts right now so you can choose one.", 'Let me show you the board.', "I'll bring up the list.",
    "I'll message the reviewer.", "I'm drafting it now."]) {
    assert.equal(detectUnfiredPromise(text), true, text)
  }
  for (const text of ['The task is complete.', 'Do you want me to check?', "I won't send it.", 'I checked the logs yesterday.',
    'Let me put it another way.', 'Let me ask you something: which one do you prefer?', 'Let me make sure I understand. You want Friday?',
    "I'll make it quick: Friday works.", "I'll put it simply: it's blocked on the owner."]) {
    assert.equal(detectUnfiredPromise(text), false, text)
  }
})

test('tool acknowledgment precedes RPC and ask submits verbatim to the focused chat', async t => {
  const admission = deferred()
  const h = harness(t, { rpc: () => admission.promise })
  await h.engine.start({ videoMode: 'screen' })
  const spoken = 'Check Friday.\n  Use both accounts. Include the refunds.'
  h.input('Check Fri')
  h.input('day.\n  Use both accounts.')
  h.tool('ask_hermes', { request: 'Check Friday', visual_context: 'Dashboard shows two accounts' }, 'request-1')
  assert.deepEqual(h.socket.frames.at(-1), {
    toolResponse: { functionResponses: [{ id: 'request-1', name: 'ask_hermes', response: { status: 'pending', instruction: 'Acknowledge once now in a few words. Wait for the result.' } }] },
  })
  assert.equal(h.calls.length, 0)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(100)
  h.input(' Include the refunds.')
  await h.advance(199)
  assert.equal(h.calls.length, 0)
  await h.advance(1)
  assert.deepEqual(h.calls, [{
    method: 'prompt.submit', timeoutMs: 30000,
    params: {
      session_id: 'focused-chat', surface: 'voice-live', queued: true, text: spoken,
      voice_context: '[Visual context: Dashboard shows two accounts]',
    },
  }])
  assert.equal(h.engine.getState().rantBuffer, spoken)
  h.input(' And then check Monday.')
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { admission_id: 'other', text: 'Other task' } })
  h.event({ type: 'message.delta', session_id: 'focused-chat', payload: { admission_id: 'admission-1', text: 'Both accounts match.' } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { admission_id: 'admission-1', status: 'complete' } })
  admission.resolve({ status: 'started', admission_id: 'admission-1' })
  await settle()
  assert.equal(h.engine.getState().rantBuffer, ' And then check Monday.')
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
  assert.equal(clientTexts(h.socket).length, 0)
  await h.advance(1200)
  assertCombined(h.socket, ['Other task', 'Both accounts match.'])
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('a visible composer receives the verbatim transcript at its stored session ID', async t => {
  const submissions = []
  const h = harness(t, { submitToComposer: (...args) => {
    submissions.push(args)
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'The totals match.' } })
    return true
  } })
  await h.engine.start({ storedSessionId: 'stored-chat' })
  const transcript = '  Check the exact totals.\nKeep  those spaces.  '
  h.input(transcript)
  h.tool('ask_hermes', { request: 'Reconcile the spreadsheet' })
  await h.advance(450)
  assert.deepEqual(submissions, [['stored-chat', transcript]])
  assert.deepEqual(h.calls, [])
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.engine.getState().userTranscript, transcript.trimStart())
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(750)
  assert.deepEqual(clientTexts(h.socket), [
    '[Task result — speak this answer clearly and faithfully to the user]:\nThe totals match.',
  ])
})

for (const [videoMode, visual] of [
  ['screen', 'None'],
  ['screen', ' N/A '],
  ['screen', 'no visual context'],
  ['off', 'Dashboard shows two accounts'],
]) {
  test(`composer and RPC omit ${JSON.stringify(visual)} visual context in ${videoMode} mode`, async t => {
    const submissions = []
    const h = harness(t, { submitToComposer: (...args) => {
      submissions.push(args)
      return false
    } })
    await h.engine.start({ videoMode })
    h.input('Check the dashboard.')
    h.tool('ask_hermes', { request: 'Review the dashboard', visual_context: visual })
    await h.advance(450)
    assert.deepEqual(submissions, [['focused-chat', 'Check the dashboard.']])
    assert.deepEqual(h.calls.map(call => call.params), [{
      session_id: 'focused-chat', surface: 'voice-live', queued: true, text: 'Check the dashboard.',
    }])
  })
}

for (const [description, submit] of [
  ['declines the submit', () => false],
  ['throws during submit', () => { throw new Error('Composer unavailable') }],
]) {
  test(`the voice RPC takes over when the composer ${description}`, async t => {
    const submissions = []
    const h = harness(t, { submitToComposer: (...args) => {
      submissions.push(args)
      return submit()
    } })
    await h.engine.start({ videoMode: 'screen' })
    h.input('Check the dashboard.')
    h.tool('ask_hermes', { request: 'Review the dashboard', visual_context: '  The totals tab is selected.  ' })
    await h.advance(450)
    assert.deepEqual(submissions, [['focused-chat', 'Check the dashboard.\n\n[Visual context: The totals tab is selected.]']])
    assert.deepEqual(h.calls, [{
      method: 'prompt.submit',
      params: {
        session_id: 'focused-chat', surface: 'voice-live', queued: true, text: 'Check the dashboard.',
        voice_context: '[Visual context: The totals tab is selected.]',
      },
      timeoutMs: 30000,
    }])
    assert.equal(h.engine.getState().rantBuffer, '')
  })
}

test('a fresh draft binds to its matching admission and reuses that chat', async t => {
  const submissions = []
  const h = harness(t, { getFocusedProfile: () => 'alpha', submitToComposer: (...args) => {
    submissions.push(args)
    return true
  } })
  h.setFocus('new')
  await h.engine.start({ videoMode: 'screen' })
  h.input('Draft the report.')
  h.tool('ask_hermes', { request: 'Draft the report' }, 'report')
  await h.advance(450)
  assert.deepEqual(submissions, [['new', 'Draft the report.']])
  h.event({ type: 'message.complete', profile: 'beta', session_id: 'other-chat', payload: { text: 'Other draft.' } })
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  h.event({ type: 'message.complete', profile: 'alpha', session_id: 'unrelated', payload: { text: 'Other work.' } })
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  h.event({ type: 'session.info', profile: 'alpha', session_id: 'draft-chat', payload: {
    pending_submissions: [{ user: 'Draft the report.', admission_id: 'draft-admission' }],
  } })
  h.event({ type: 'message.start', profile: 'alpha', session_id: 'draft-chat' })
  h.event({ type: 'message.delta', session_id: 'draft-chat', payload: { text: 'Drafted the report.' } })
  h.event({ type: 'run.completed', session_id: 'draft-chat', admission_id: 'draft-admission' })
  await h.advance(750)
  assert.match(clientTexts(h.socket).at(-1), /^\[Task result[^\n]+\nDrafted the report\.$/)
  assert.equal(h.engine.getState().activeDelegation.status, 'done')

  h.input('Make it one page.')
  h.tool('steer_hermes', { message: '  Make it one page.  ', visual_context: '  Keep the chart.  ' }, 'correction')
  await h.advance(450)
  assert.deepEqual(submissions.at(-1), ['draft-chat', 'Make it one page.\n\n[Visual context: Keep the chart.]'])
  assert.equal(h.creates, 0)
  assert.deepEqual(h.calls, [])
})

test('a fresh draft verifies its user row when the event omits its profile', async t => {
  const h = harness(t, { getFocusedProfile: () => 'alpha',
    history: ({ session_id }) => ({ messages: [{ role: 'user', row_id: 1,
      text: session_id === 'draft-chat' ? 'Draft the report' : 'Unrelated request' }] }),
    submitToComposer: () => {
      h.setFocus('unrelated')
      for (const [session_id, text] of [['unrelated', 'Wrong draft.'], ['draft-chat', 'Right draft.']]) {
        h.event({ type: 'message.complete', session_id, payload: { text, persisted_turn: { user_row_ids: [1] } } })
      }
      return true
    },
  })
  h.setFocus(null)
  await h.engine.start()
  h.input('Draft the report')
  h.tool('ask_hermes', { request: 'Draft the report' })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Right draft.'])
  assert.equal(h.creates, 0)
  assert.deepEqual(h.calls, [])
})

test('transcription settles 200 ms after the last update by default', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check the balance')
  h.tool('ask_hermes', { request: 'Check balances' })
  await h.advance(150)
  h.input(' for Friday')
  await h.advance(150)
  h.input(' and Saturday')
  await h.advance(140)
  h.input(' as well.')
  await h.advance(199)
  assert.equal(h.calls.length, 0)
  await h.advance(1)
  assert.equal(h.calls[0].params.text, 'Check the balance for Friday and Saturday as well.')
})

test('ask_hermes waits for the saved ASR settle window after the latest transcription', async t => {
  const h = harness(t, { rest: path => path === '/session' ? { token: 'test-fixture', settle_ms: 700 } : undefined })
  await h.engine.start()
  h.input('Check the balance')
  h.tool('ask_hermes', { request: 'Check balances' })
  await h.advance(600)
  assert.equal(h.calls.length, 0)
  h.input(' for Friday.')
  await h.advance(699)
  assert.equal(h.calls.length, 0)
  await h.advance(1)
  assert.equal(h.calls[0].params.text, 'Check the balance for Friday.')
})

test('in balanced mode a missing transcript falls back to the brief and streams up to 2,000 reply characters', async t => {
  const h = harness(t, { delegationMode: 'balanced' })
  await h.engine.start({ videoMode: 'screen' })
  h.tool('ask_hermes', { request: 'Check the totals', visual_context: 'Totals tab selected' })
  await h.advance(450)
  assert.equal(h.calls[0].params.text, 'Check the totals')
  assert.equal(h.calls[0].params.voice_context, 'Check the totals\n\n[Visual context: Totals tab selected]')

  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  const fullReply = 'All totals reconcile. '.repeat(95)
  emit('message.delta', { text: fullReply.slice(0, 1000) })
  emit('message.delta', { text: fullReply.slice(1000) })
  emit('message.complete', { status: 'complete' })
  await h.advance(1200)
  const [summary] = clientTexts(h.socket)
  assert.match(summary, /^\[Spoken summary/)
  assert.ok(summary.split(']:\n')[1].length <= 2000)
  assert.match(summary, /details in chat/)
})

test('fresh asks queue in order during admission while a repeated call ID submits once', async t => {
  const first = deferred()
  const second = deferred()
  const replies = [first.promise, second.promise, { status: 'started', admission_id: 'third' }]
  const h = harness(t, { rpc: () => replies.shift() })
  await h.engine.start()
  h.input('First request, verbatim.')
  h.tool('ask_hermes', { request: 'First request' }, 'first')
  await h.advance(450)

  h.input('Second request, verbatim.')
  h.tool('ask_hermes', {}, 'second')
  h.tool('ask_hermes', {}, 'second')
  h.tool('ask_hermes', { request: 'Third request' }, 'third')
  await h.advance(500)
  assert.deepEqual(h.calls.map(call => call.params.text), ['First request, verbatim.'])

  first.resolve({ status: 'started', admission_id: 'first' })
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), ['First request, verbatim.', 'Second request, verbatim.'])
  h.input('Third request')
  second.resolve({ status: 'started', admission_id: 'second' })
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), ['First request, verbatim.', 'Second request, verbatim.', 'Third request'])

  for (const id of ['first', 'second', 'third']) {
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { admission_id: id, text: `${id} done` } })
  }
  await h.advance(1200)
  assertCombined(h.socket, ['first done', 'second done', 'third done'])
})

test('barge-in without turnComplete permits a new ask and later direct logging', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check Friday.')
  h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
  await h.advance(450)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Friday is clear.' } })
  await h.advance(1200)

  h.socket.message({ serverContent: {
    interrupted: true, interactionStatus: 'IN_PROGRESS', outputTranscription: { text: 'Friday is clear.' },
  } })
  assert.equal(h.engine.getState().phase, 'listening')
  h.input('Now check Monday, please.')
  h.tool('ask_hermes', { request: 'Check Monday' }, 'monday')
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check Friday.', 'Now check Monday, please.'])
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Monday is booked.' } })
  await h.advance(1200)
  // The barge-in cancelled the Friday readback, so Monday's result goes out once the user is quiet.
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Friday is clear.', 'Monday is booked.'])

  h.socket.message({ serverContent: { outputTranscription: { text: 'Monday is booked.' } } })
  h.socket.message({ serverContent: { interrupted: true } })
  h.input('Thank you for checking.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'You’re welcome.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('the pinned call session survives terminal focus and a profile switch', async t => {
  const history = deferred()
  let profile = 'ops'
  const h = harness(t, {
    getFocusedProfile: () => profile,
    history: (params, timeoutMs) => {
      assert.deepEqual(params, { session_id: 'ops-sess-1' })
      assert.equal(timeoutMs, 2000)
      return history.promise
    },
  })
  const starting = h.engine.start({ sessionId: ' ops-sess-1 ', storedSessionId: 'ops-stored-1' })
  h.setFocus(null)
  history.resolve({ messages: [{ role: 'user', text: 'History for Ops' }] })
  await starting
  assert.deepEqual(h.requests[0].opts.body.history, [{ role: 'user', text: 'History for Ops' }])
  assert.equal(h.requests[0].opts.body.profile, 'ops')

  h.input('Check Friday')
  h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
  await h.advance(450)
  profile = 'default'
  h.setFocus('other-profile-chat')
  h.input('Check Monday')
  h.tool('ask_hermes', { request: 'Check Monday' }, 'monday')
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.session_id), ['ops-sess-1', 'ops-sess-1'])
  assert.equal(h.creates, 0)
})

for (const [label, rejectSubmit] of [
  ['a thrown 4009 error', () => { throw Object.assign(new Error('Session occupied'), { code: 4009 }) }],
  ['a returned 4009 error', () => ({ error: { code: 4009 } })],
  ['a returned busy message', () => ({ status: 'rejected', message: 'A turn is already running' })],
]) {
  test(`an independent ask keeps its transcript after ${label}`, async t => {
    const h = harness(t, { rpc: rejectSubmit })
    await h.engine.start()
    h.input('Only check the Friday logs.')
    h.tool('ask_hermes', { request: 'Check Friday logs' })
    await h.advance(450)
    assert.deepEqual(h.calls.map(call => call.method), ['prompt.submit'])
    assert.equal(h.calls[0].params.queued, true)
    assert.equal(h.engine.getState().rantBuffer, 'Only check the Friday logs.')
    assert.equal(h.engine.getState().activeDelegation.status, 'error')
  })
}

test('a prompt that Hermes already queued stays on its original admission', async t => {
  const h = harness(t, { rpc: () => ({ status: 'queued', reason: 'Session is busy', admission_id: 'queued-1' }) })
  await h.engine.start()
  h.input('Read the report')
  h.tool('ask_hermes', { request: 'Read the report' })
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.method), ['prompt.submit'])
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { admission_id: 'queued-1', text: 'Report is ready.' } })
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
})

for (const fields of [{ session_id: 'ops-stored-1' }, { session_id: 'worker-chat', stored_session_id: 'ops-stored-1' }]) {
  test(`turn.completed matches the stored chat through ${Object.keys(fields).at(-1)}`, async t => {
    const h = harness(t)
    h.setFocus(null)
    await h.engine.start({ sessionId: 'ops-sess-1', storedSessionId: ' ops-stored-1 ' })
    h.input('Read the report')
    h.tool('ask_hermes', { request: 'Read the report' })
    await h.advance(450)
    assert.equal(h.calls[0].params.session_id, 'ops-sess-1')
    h.event({ type: 'run.started', ...fields, admission_id: 'admission-1' })
    h.event({ type: 'turn.completed', session_id: 'unrelated-chat', payload: { text: 'Wrong session.' } })
    h.event({ type: 'turn.completed', ...fields, payload: { admission_id: 'other', text: 'Separate pinned reply.' } })
    assert.equal(h.engine.getState().activeDelegation.status, 'running')
    h.event({ type: 'text.delta', ...fields, payload: { delta: 'Report is ready.' } })
    h.event({ type: 'turn.completed', ...fields, payload: { admission_id: 'admission-1' } })
    assert.equal(h.engine.getState().activeDelegation.status, 'done')
    await h.advance(1200)
    h.socket.message({ serverContent: { turnComplete: true } })
    assertCombined(h.socket, ['Separate pinned reply.', 'Report is ready.'])
  })
}

test('steer and cancel control the delegated chat after focus changes', async t => {
  const h = harness(t)
  h.setFocus(null)
  await h.engine.start({ videoMode: 'screen' })
  h.input('Check the logs.')
  h.tool('ask_hermes', { request: 'Check the logs.' })
  await h.advance(450)
  h.setFocus('unrelated-chat')
  h.input('Only Friday')
  h.tool('steer_hermes', { message: 'Only Friday', visual_context: 'Selected Friday in the picker' })
  h.tool('cancel_hermes', {})
  await settle()
  await h.advance(1200)
  assert.equal(h.creates, 1)
  assert.deepEqual(h.calls.slice(1), [
    { method: 'session.steer', params: { session_id: 'new-chat', text: 'Only Friday\n\n[Visual context: Selected Friday in the picker]' }, timeoutMs: 15000 },
    { method: 'session.interrupt', params: { session_id: 'new-chat' }, timeoutMs: 10000 },
  ])
  assert.equal(h.engine.getState().activeDelegation.status, 'error')
  assert.deepEqual(clientTexts(h.socket), ['[Task result — speak this answer clearly and faithfully to the user]:\nThe Hermes task was stopped.'])
})

test('steering a running voice task omits visual context when video is off', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check the schedule')
  h.tool('ask_hermes', { request: 'Check the schedule' })
  await h.advance(450)
  h.input('Only Friday')
  h.tool('steer_hermes', { message: 'Only Friday', visual_context: 'Friday is selected' })
  await h.advance(450)
  assert.deepEqual(h.calls.at(-1), {
    method: 'session.steer', params: { session_id: 'focused-chat', text: 'Only Friday' }, timeoutMs: 15000,
  })
})

test('a rejected submission keeps all words available for retry', async t => {
  let fail = true
  const h = harness(t, { rpc: async () => {
    if (fail) throw new Error('Rejected')
    return { status: 'started' }
  } })
  await h.engine.start({ rantLock: true })
  h.input('Please keep  every word.')
  h.tool('ask_hermes', { request: 'Keep every word' })
  await h.advance(450)
  assert.equal(h.engine.getState().rantBuffer, 'Please keep  every word.')
  assert.equal(h.engine.getState().rantWordCount, 4)
  assert.equal(h.engine.getState().activeDelegation.status, 'error')
  fail = false
  const retry = h.engine.sendRant()
  await h.advance(1200)
  await retry
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
})

test('the promise nudge runs once per utterance and skips turns that called tools', async t => {
  const h = harness(t, { delegationMode: 'balanced' })
  await h.engine.start()
  h.input('Check the dashboard.')
  h.socket.message({ serverContent: { outputTranscription: { text: "I'll " }, interactionStatus: 'IN_PROGRESS' } })
  h.socket.message({ serverContent: { outputTranscription: { text: 'check.' }, turnComplete: true, interactionStatus: 'IN_PROGRESS' } })
  assert.equal(h.engine.getState().phase, 'thinking')
  h.socket.message({ serverContent: { interactionStatus: 'IDLE' } })
  h.socket.message({ serverContent: { turnComplete: true } })
  assert.equal(h.engine.getState().phase, 'listening')
  assert.equal(clientTexts(h.socket).length, 1)
  await h.advance(300)
  h.input('Then update the draft.')
  h.socket.message({
    serverContent: { outputTranscription: { text: "I'll update it." }, interactionStatus: 'IDLE' },
    toolCall: { functionCalls: [{ name: 'ask_hermes', id: 'ask', args: { request: 'Update the draft.' } }] },
  })
  await h.advance(450)
  assert.equal(clientTexts(h.socket).length, 1)
  h.input('Please send a copy.')
  h.socket.message({ serverContent: { outputTranscription: { text: "I'll send it." }, interactionStatus: 'IDLE' } }, true)
  assert.equal(clientTexts(h.socket).length, 2)
})

test('Send Rant sends the full transcript and accepts a later distinct ask', async t => {
  const h = harness(t)
  await h.engine.start({ videoMode: 'screen', rantLock: true })
  await settle()
  h.record(new Float32Array(2048).fill(0.1))
  assert.ok(h.socket.frames.some(frame => frame.realtimeInput?.activityStart))
  h.input('First part of my rant.')
  const sent = h.engine.sendRant()
  assert.deepEqual(h.socket.frames.at(-1), { realtimeInput: { activityEnd: {} } })
  assert.equal(h.engine.sendRant(), sent)
  await h.advance(1199)
  h.input('  The last, exact words.')
  assert.equal(h.calls.length, 0)
  await h.advance(1)
  await sent
  assert.deepEqual(h.calls.map(call => call.method), ['image.attach_bytes', 'prompt.submit'])
  assert.equal(h.calls[0].params.content_base64, '/9j/2Q==')
  assert.deepEqual(h.calls[1].params.attachments, [{ path: '/cache/voice-context.jpg', mime: 'image/jpeg' }])
  assert.equal(h.calls[1].params.text, 'First part of my rant.  The last, exact words.')
  assert.equal(h.calls[1].params.voice_context, '[Visual context: A frame from the shared screen is attached.]')
  h.input('Check Monday too')
  h.tool('ask_hermes', { request: 'Check Monday too' }, 'late')
  await h.advance(450)
  assert.equal(h.calls.length, 3)
  assert.equal(h.calls[2].method, 'prompt.submit')
  assert.equal(h.calls[2].params.text, 'Check Monday too')
  assert.equal(h.engine.getState().rantBuffer, '')
})

test('a captured frame uses image attachment and RPC even with a visible composer', async t => {
  const submissions = []
  const h = harness(t, { submitToComposer: (...args) => {
    submissions.push(args)
    return true
  } })
  await h.engine.start({ videoMode: 'screen' })
  await h.advance(1000)
  h.input('What is on screen?')
  const sent = h.engine.sendRant()
  await h.advance(1200)
  await sent
  assert.deepEqual(submissions, [])
  assert.deepEqual(h.calls.map(call => call.method), ['image.attach_bytes', 'prompt.submit'])
  assert.equal(h.calls[0].params.content_base64, '/9j/2Q==')
  assert.deepEqual(h.calls[1].params.attachments, [{ path: '/cache/voice-context.jpg', mime: 'image/jpeg' }])
  assert.equal(h.calls[1].params.text, 'What is on screen?')
})

test('Send Rant uses an ask_hermes received before the fallback deadline', async t => {
  const h = harness(t)
  await h.engine.start({ rantLock: true })
  h.input('Send the exact wording.')
  const sent = h.engine.sendRant()
  await h.advance(400)
  h.tool('ask_hermes', { request: 'Forward it', visual_context: 'Email composer visible' })
  await h.advance(450)
  await sent
  await h.advance(1200)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].params.text, 'Send the exact wording.')
  assert.equal(h.calls[0].params.voice_context, undefined)
})

test('live captions track each speaker and keep the submitted speech visible', async t => {
  const h = harness(t, { submitToComposer: () => true })
  const captions = () => {
    const { userTranscript, modelTranscript } = h.engine.getState()
    return [userTranscript, modelTranscript]
  }
  const output = (text, content = {}) => h.socket.message({
    serverContent: { outputTranscription: { text }, ...content },
  })
  assert.deepEqual(captions(), ['', ''])
  await h.engine.start()
  h.input('  Check')
  assert.deepEqual(captions(), ['Check', ''])
  h.input(' Friday.')
  output('  I can ')
  assert.deepEqual(captions(), ['Check Friday.', 'I can '])
  output('check.', { turnComplete: true, interactionStatus: 'IN_PROGRESS' })
  assert.deepEqual(captions(), ['Check Friday.', 'I can check.'])
  h.tool('ask_hermes', { request: 'Check Friday' })
  await h.advance(450)
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.deepEqual(captions(), ['Check Friday.', 'I can check.'])
  h.socket.message({ serverContent: { turnComplete: true } })
  output('  Here is more.')
  assert.deepEqual(captions(), ['Check Friday.', 'Here is more.'])
  h.socket.message({ serverContent: { interrupted: true } })
  assert.deepEqual(captions(), ['Check Friday.', ''])
  h.input('  Next question?')
  output('  Another answer.')
  assert.deepEqual(captions(), ['Next question?', 'Another answer.'])
  const tail = ' longer'.repeat(100)
  h.input(tail)
  output(tail)
  assert.deepEqual(captions(), [tail.slice(-600), tail.slice(-600)])
  await h.engine.stop()
  assert.deepEqual(captions(), ['', ''])
  await h.engine.start()
  assert.deepEqual(captions(), ['', ''])
})

test('direct turns clear transcripts without posting /log-turn or creating a chat', async t => {
  const h = harness(t, { getFocusedProfile: () => 'alpha', delegationMode: 'balanced' })
  await h.engine.start()
  assert.equal(h.requests[0].opts.body.profile, 'alpha')
  await h.engine.getStatus()
  assert.deepEqual(h.requests.at(-1), { path: '/status?profile=alpha', opts: { method: 'GET' } })

  h.input('Is Friday open?')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Yes, Friday is open.' }, interactionStatus: 'IDLE' } })
  assert.equal(h.engine.getState().rantBuffer, '')
  await h.advance(180)
  h.input('And Saturday?')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Saturday is booked.' }, turnComplete: true } })
  await settle()
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.creates, 0)
  assert.equal(h.engine.getState().phase, 'listening')
  assert.equal(h.engine.getState().lastError, null)
})

test('direct turns with no open chat never create a session or call /log-turn', async t => {
  const h = harness(t, { getFocusedProfile: () => 'default', delegationMode: 'balanced' })
  h.setFocus(null)
  await h.engine.start()
  assert.equal(h.requests[0].opts.body.profile, 'default')
  await h.engine.getStatus()
  assert.equal(h.requests.at(-1).path, '/status?profile=default')
  for (const [user, reply] of [['Hello', 'Hi!'], ['What is two plus two?', 'Four.'], ['Thanks', 'You’re welcome.']]) {
    h.input(user)
    h.socket.message({ serverContent: { outputTranscription: { text: reply }, turnComplete: true } })
    await h.advance(300)
  }
  assert.equal(h.creates, 0)
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('screen polls each second with one request in flight and discards stale results', async t => {
  const first = deferred()
  const stale = deferred()
  let polls = 0
  const h = harness(t, { rest: path => path === defaultScreenFrame ? [first.promise, stale.promise][polls++] : undefined })
  await h.engine.start({ videoMode: 'screen', proactiveVideo: false })
  assert.equal(polls, 1)
  await h.advance(2000)
  assert.equal(polls, 1)
  first.resolve({ ok: true, data: '/9j/2Q==' })
  await settle()
  assert.equal(h.engine.getState().previewDataUrl, 'data:image/jpeg;base64,/9j/2Q==')
  assert.deepEqual(h.socket.frames.at(-1), { realtimeInput: { video: { data: '/9j/2Q==', mimeType: 'image/jpeg' } } })
  await h.advance(999)
  assert.equal(polls, 1)
  await h.advance(1)
  assert.equal(polls, 2)
  await h.engine.setVideoMode('off')
  stale.resolve({ ok: true, data: 'c3RhbGU=' })
  await settle()
  assert.equal(h.engine.getState().previewDataUrl, '')
  assert.equal(h.socket.frames.filter(frame => frame.realtimeInput?.video).length, 1)
  await h.advance(1000)
  assert.equal(polls, 2)
})

for (const { fps, interval, width, quality } of [
  { fps: 0.5, interval: 2000, width: 1600, quality: 90 },
  { fps: 2, interval: 500, width: 800, quality: 55 },
]) {
  test(`screen polls every ${interval} ms at ${fps} fps with saved JPEG settings`, async t => {
    const h = harness(t, { rest: path => path === '/session' ? {
      token: 'test-fixture', video_fps: fps, screen_max_width: width, screen_quality: quality,
    } : undefined })
    await h.engine.start({ videoMode: 'screen' })
    const screenRequests = () => h.requests.filter(({ path }) => path.startsWith('/screen-frame?'))
    assert.equal(h.engine.getState().videoFps, fps)
    assert.deepEqual(screenRequests(), [{
      path: `/screen-frame?max_width=${width}&quality=${quality}`, opts: { method: 'GET' },
    }])
    await h.advance(interval - 1)
    assert.equal(screenRequests().length, 1)
    await h.advance(1)
    assert.equal(screenRequests().length, 2)
    await h.engine.setScreenSource({ id: 'window:78274' })
    const { path } = screenRequests().at(-1)
    const params = new URL(path, 'http://localhost').searchParams
    assert.deepEqual(Object.fromEntries(params), {
      source: 'window:78274', max_width: String(width), quality: String(quality),
    })
  })
}

test('screen capture picks up clamped settings on session rotation', async t => {
  let settings = { video_fps: 0.1, screen_max_width: 500, screen_quality: 100 }
  const h = harness(t, { rest: path => path === '/session' ? { token: 'test-fixture', ...settings } : undefined })
  await h.engine.start({ videoMode: 'screen', proactiveVideo: false })
  assert.equal(h.engine.getState().videoFps, 0.5)
  assert.equal(h.requests.at(-1).path, '/screen-frame?max_width=640&quality=95')

  settings = { video_fps: 4, screen_max_width: 2400, screen_quality: 30 }
  h.socket.message({ goAway: {} })
  await settle()
  assert.equal(h.engine.getState().videoFps, 2)
  const requests = h.requests.length
  await h.advance(499)
  assert.equal(h.requests.length, requests)
  await h.advance(1)
  assert.equal(h.requests.at(-1).path, '/screen-frame?max_width=1920&quality=40')
})

test('refreshScreenSources publishes loading, source lists, and refresh errors', async t => {
  const listing = deferred()
  const displays = [{ id: 'display:1', kind: 'display', label: 'Display 1' }]
  const windows = [{ id: 'window:78274', kind: 'window', label: 'Editor' }]
  let response = listing.promise
  const h = harness(t, { rest: path => path === '/screen-sources' ? response : undefined })
  assert.deepEqual(h.engine.getState().screenSources, { displays: [], windows: [], loading: false, error: null })

  const refresh = h.engine.refreshScreenSources()
  assert.deepEqual(h.requests, [{ path: '/screen-sources', opts: undefined }])
  assert.deepEqual(h.engine.getState().screenSources, { displays: [], windows: [], loading: true, error: null })
  listing.resolve({ ok: true, displays, windows })
  const available = { displays, windows, loading: false, error: null }
  assert.deepEqual(await refresh, available)
  assert.deepEqual(h.engine.getState().screenSources, available)

  response = { ok: false, error: 'Could not enumerate windows.' }
  const failed = { ...available, error: 'Could not enumerate windows.' }
  assert.deepEqual(await h.engine.refreshScreenSources(), failed)
  assert.deepEqual(h.engine.getState().screenSources, failed)
})

test('a late screen source refresh cannot overwrite a newer result', async t => {
  const old = deferred()
  const windows = [{ id: 'window:78274', kind: 'window', label: 'Editor' }]
  let requests = 0
  const h = harness(t, { rest: path => {
    if (path === '/screen-sources') return ++requests === 1 ? old.promise : { displays: [], windows }
  } })
  const first = h.engine.refreshScreenSources()
  const latest = await h.engine.refreshScreenSources()
  old.reject(new Error('Old refresh failed'))
  await first
  assert.deepEqual(h.engine.getState().screenSources, latest)
  assert.deepEqual(latest, { displays: [], windows, loading: false, error: null })
})

test('setScreenSource starts sharing the selected window and polls its encoded ID', async t => {
  const windowFrame = defaultWindowFrame
  const h = harness(t, { rest: path => path === windowFrame ? { ok: true, data: 'ZWRpdG9y' } : undefined })
  await h.engine.start({ proactiveVideo: false })
  assert.equal(h.engine.getState().screenSource, null)
  await h.engine.setScreenSource({ id: 'window:78274', label: 'Editor' })
  assert.deepEqual(h.engine.getState().screenSource, { id: 'window:78274', kind: 'window', label: 'Editor' })
  assert.equal(h.engine.getState().videoMode, 'screen')
  assert.equal(h.requests.at(-1).path, windowFrame)
  assert.equal(h.engine.getState().previewDataUrl, 'data:image/jpeg;base64,ZWRpdG9y')
  await h.advance(1000)
  assert.equal(h.requests.filter(request => request.path === windowFrame).length, 2)
  await h.engine.setScreenSource(null)
  assert.equal(h.engine.getState().screenSource, null)
  assert.equal(h.requests.at(-1).path, defaultScreenFrame)
})

test('switching screen sources immediately captures the new source and discards the old frame', async t => {
  const stale = deferred()
  const current = deferred()
  const windowFrame = defaultWindowFrame
  let defaultPolls = 0
  const h = harness(t, { rest: path => {
    if (path === defaultScreenFrame) return ++defaultPolls > 1 ? stale.promise : undefined
    if (path === windowFrame) return current.promise
  } })
  await h.engine.start({ videoMode: 'screen' })
  await h.advance(1000)
  assert.equal(defaultPolls, 2)
  assert.equal(h.engine.getState().previewDataUrl, 'data:image/jpeg;base64,/9j/2Q==')
  const switched = h.engine.setScreenSource({ id: 'window:78274' })
  assert.equal(h.requests.at(-1).path, windowFrame)
  assert.equal(h.engine.getState().previewDataUrl, '')
  current.resolve({ ok: true, data: 'Y3VycmVudA==' })
  await switched
  stale.resolve({ ok: true, data: 'c3RhbGU=' })
  await settle()
  assert.equal(h.engine.getState().previewDataUrl, 'data:image/jpeg;base64,Y3VycmVudA==')
  const sent = h.socket.frames.flatMap(frame => frame.realtimeInput?.video?.data ?? [])
  assert.equal(sent.at(-1), 'Y3VycmVudA==')
  assert.equal(sent.includes('c3RhbGU='), false)
})

test('a closed window prompts the user to choose another source', async t => {
  const h = harness(t, { rest: path => path.startsWith('/screen-frame?') ?
    { ok: false, error: 'That window or display may be closed, pick another. macOS Screen Recording permission is needed.' } : undefined })
  await h.engine.start()
  await h.engine.setScreenSource({ id: 'window:5', kind: 'window', label: 'Editor' })
  assert.equal(h.engine.getState().videoMode, 'off')
  assert.match(h.engine.getState().lastError, /may be closed.*Choose another source/)
})

test('screen permission failures revert to off and show a permission error', async t => {
  const h = harness(t, { rest: path => path === defaultScreenFrame ?
    { ok: false, error: 'Screen recording permission is required.' } : undefined })
  await h.engine.start({ videoMode: 'screen' })
  assert.equal(h.engine.getState().videoMode, 'off')
  assert.match(h.engine.getState().lastError, /Screen capture permission/)
  assert.equal(h.notices.at(-1).kind, 'error')
})

test('screen falls back to browser display media on non-macOS and webcam stops on switch', async t => {
  const used = []
  const streams = []
  function streamFor(mode) {
    used.push(mode)
    const track = { stopped: false, stop() { this.stopped = true }, addEventListener() {} }
    streams.push(track)
    return { getTracks: () => [track], getVideoTracks: () => [track] }
  }
  const encodes = []
  mockVideoDocument(t, {
    video: { videoWidth: 1080, videoHeight: 1920 },
    canvas: {
      toDataURL(type, quality) {
        encodes.push([this.width, this.height, type, quality])
        return 'data:image/jpeg;base64,/9j/2Q=='
      },
    },
  })
  const h = harness(t, {
    rest: path => path === defaultScreenFrame ? { ok: false, error: 'Screen capture is only supported on macOS.' } : undefined,
    navigatorImpl: { mediaDevices: {
      getUserMedia: async options => streamFor(options.video ? 'webcam' : 'mic'),
      getDisplayMedia: async () => streamFor('screen'),
    } },
  })
  await h.engine.start({ videoMode: 'screen' })
  await h.advance(1000)
  assert.deepEqual(used, ['mic', 'screen'])
  assert.deepEqual(encodes, [[720, 1280, 'image/jpeg', 0.82]])
  assert.equal(h.engine.getState().previewDataUrl, 'data:image/jpeg;base64,/9j/2Q==')
  assert.equal(h.engine.getWebcamStream(), null)
  assert.equal(h.engine.getState().webcamReady, false)
  await h.engine.setVideoMode('webcam')
  assert.deepEqual(used, ['mic', 'screen', 'webcam'])
  assert.equal(streams[1].stopped, true)
  await h.engine.stop()
  assert.equal(streams[2].stopped, true)
  assert.equal(streams[0].stopped, true)
  assert.equal(h.engine.getWebcamStream(), null)
  assert.equal(h.engine.getState().webcamReady, false)
})

test('webcam exposes its live stream and uses the saved frame rate and JPEG quality', async t => {
  const permission = deferred()
  const playback = deferred()
  const track = Object.assign(new EventTarget(), { stopped: false, stop() { this.stopped = true } })
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] }
  const encodes = []
  mockVideoDocument(t, {
    video: { videoWidth: 1280, videoHeight: 720, play: () => playback.promise },
    canvas: {
      toDataURL(type, quality) {
        encodes.push([this.width, this.height, type, quality])
        return 'data:image/jpeg;base64,/9j/2Q=='
      },
    },
  })
  const readyStreams = []
  const h = harness(t, {
    rest: path => path === '/session' ? { token: 'test-fixture', video_fps: 2, screen_quality: 64 } : undefined,
    onState: state => {
      if (state.webcamReady) readyStreams.push(h.engine.getWebcamStream())
    },
    navigatorImpl: { mediaDevices: {
      getUserMedia: async options => {
        if (options.audio) return { getTracks: () => [] }
        assert.deepEqual(options.video, { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } })
        return permission.promise
      },
    } },
  })
  await h.engine.start({ proactiveVideo: false })
  const webcam = h.engine.setVideoMode('webcam')
  assert.equal(h.engine.getWebcamStream(), null)
  assert.equal(h.engine.getState().webcamReady, false)
  permission.resolve(stream)
  await settle()
  assert.equal(h.engine.getState().webcamReady, true)
  assert.equal(h.engine.getWebcamStream(), stream)
  assert.deepEqual(readyStreams, [stream])

  playback.resolve()
  await webcam
  await h.advance(499)
  assert.deepEqual(encodes, [[960, 540, 'image/jpeg', 0.64]])
  await h.advance(1)
  assert.deepEqual(encodes, [[960, 540, 'image/jpeg', 0.64], [960, 540, 'image/jpeg', 0.64]])
  assert.equal(h.socket.frames.filter(frame => frame.realtimeInput?.video).length, 2)

  track.dispatchEvent(new Event('ended'))
  assert.equal(h.engine.getState().videoMode, 'off')
  assert.equal(h.engine.getState().webcamReady, false)
  assert.equal(h.engine.getWebcamStream(), null)
  assert.equal(track.stopped, true)
  await h.advance(1000)
  assert.equal(encodes.length, 2)
})

test('mic audio is 16 kHz little-endian PCM with muted capture and a throttled meter', async t => {
  const h = harness(t)
  await h.engine.start()
  const input = new Float32Array(2048).fill(-0.5)
  h.record(input)
  h.record(input)
  const audio = h.socket.frames.flatMap(frame => frame.realtimeInput?.audio ?? [])
  let samples = 0
  for (const block of audio) {
    assert.equal(block.mimeType, 'audio/pcm;rate=16000')
    const pcm = Buffer.from(block.data, 'base64')
    samples += pcm.length / 2
    assert.equal(pcm.readInt16LE(0), -16384)
  }
  assert.equal(samples, Math.floor(input.length * 2 * 16000 / 44100))
  assert.equal(h.engine.getState().micLevel, 0.5)
  h.engine.toggleMute()
  assert.deepEqual(h.socket.frames.at(-1), { realtimeInput: { audioStreamEnd: true } })
  const frames = h.socket.frames.length
  h.record(input)
  assert.equal(h.socket.frames.length, frames)
  assert.equal(h.engine.getState().micLevel, 0)
})

test('mic processing is silent and requests acoustic echo cancellation', async t => {
  const h = harness(t)
  await h.engine.start()
  const silentGain = h.processor.target
  assert.equal(silentGain.gain.value, 0)
  assert.equal(silentGain.target, h.contexts[0].destination)
  assert.deepEqual(h.mediaOptions, [{ audio: {
    channelCount: 1, autoGainControl: true, echoCancellation: true, noiseSuppression: true,
  } }])
  const samples = new Float32Array(2048).fill(0.25)
  assert.ok(h.record(samples).every(sample => sample === 0))
  h.engine.toggleMute()
  assert.ok(h.record(samples).every(sample => sample === 0))
  await h.engine.stop()
  assert.equal(h.processor.target, null)
  assert.equal(silentGain.target, null)
})

test('playback uses a dedicated 24 kHz context with jitter lead-in and fades at the edges', async t => {
  const h = harness(t)
  await h.engine.start()
  const [mic, playback] = h.contexts
  assert.equal(mic.sampleRate, 44100)
  assert.deepEqual(playback.options, { sampleRate: 24000 })
  assert.ok(mic.resumed && playback.resumed)
  const audio = Buffer.alloc(480)
  for (let i = 0; i < audio.length; i += 2) audio.writeInt16LE(16384, i)
  const part = { inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio.toString('base64') } }
  await h.advance(1000)
  h.socket.message({ serverContent: { modelTurn: { parts: [part] } } })
  const [first] = h.sources
  assert.equal(first.context, playback)
  assert.equal(first.at, 1.15)
  assert.equal(first.buffer.getChannelData(0)[0], 0)
  assert.equal(first.buffer.getChannelData(0)[24], 0.25)
  assert.equal(first.buffer.getChannelData(0)[48], 0.5)
  assert.equal(first.target.gain.automation.at(-1).value, 0)
  h.socket.message({ serverContent: { modelTurn: { parts: [part] } } })
  const second = h.sources[1]
  assert.equal(second.at, first.at + first.buffer.duration)
  assert.equal(second.buffer.getChannelData(0)[0], 0.5)
  assert.deepEqual(first.target.gain.automation, [])
  const fade = second.target.gain.automation
  assert.ok(Math.abs(fade[1].at - fade[0].at - 0.002) < 1e-12)
  await h.advance(300)
  h.socket.message({ serverContent: { modelTurn: { parts: [part] } } })
  assert.ok(Math.abs(h.sources[2].at - 1.45) < 1e-12)
  assert.equal(h.sources[2].buffer.getChannelData(0)[0], 0)
  await h.engine.stop()
  assert.ok(mic.closed && playback.closed)
  assert.ok(h.sources.every(source => source.stopped && source.target === null))
})

test('playback falls back to a separate default-rate context and dispose closes both', async t => {
  const h = harness(t, { rejectSampleRate: true })
  await h.engine.start()
  assert.equal(h.contexts.length, 2)
  assert.ok(h.contexts.every(context => context.sampleRate === 44100 && context.resumed))
  h.engine.dispose()
  assert.ok(h.contexts.every(context => context.closed))
})

test('receiving PCM resumes a suspended playback context before scheduling audio', async t => {
  const h = harness(t)
  await h.engine.start()
  const [mic, playback] = h.contexts
  playback.state = 'suspended'
  playback.resumed = false
  mic.resumed = false
  const resume = playback.resume.bind(playback)
  playback.resume = () => {
    assert.equal(h.sources.length, 0)
    playback.state = 'running'
    return resume()
  }
  const part = { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AID/fw==' } }
  h.socket.message({ serverContent: { modelTurn: { parts: [part] } } })
  assert.equal(playback.resumed, true)
  assert.equal(mic.resumed, false)
  assert.equal(h.sources.length, 1)
  assert.equal(h.sources[0].context, playback)
  assert.equal(h.sources[0].at, 0.15)
})

test('interruption flushes every queued 24 kHz audio source immediately', async t => {
  const h = harness(t)
  await h.engine.start()
  const part = { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AID/fw==' } }
  h.socket.message({ serverContent: { modelTurn: { parts: [part, part] }, interactionStatus: 'IN_PROGRESS' } })
  assert.equal(h.engine.getState().phase, 'speaking')
  assert.equal(h.sources.length, 2)
  assert.ok(h.sources[1].at > h.sources[0].at)
  assert.equal(h.sources[0].buffer.rate, 24000)
  assert.deepEqual(Array.from(h.sources[1].buffer.getChannelData(0)), [-1, 32767 / 32768])
  h.socket.message({ serverContent: { interrupted: true, modelTurn: { parts: [part] } } })
  assert.equal(h.sources.length, 2)
  assert.ok(h.sources.every(source => source.stopped))
  assert.equal(h.engine.getState().phase, 'listening')
})

test('pausing for a preview flushes playback and stops mic frames until it resumes', async t => {
  const h = harness(t)
  await h.engine.start({ rantLock: true })
  const part = { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AID/fw==' } }
  const reply = { serverContent: { modelTurn: { parts: [part] } } }
  const samples = new Float32Array(2048).fill(0.25)
  h.socket.message(reply)
  h.socket.message(reply)
  assert.equal(h.sources.length, 2)

  h.engine.setAudioPaused(true)
  h.engine.setAudioPaused(true)
  assert.ok(h.sources.every(source => source.stopped && source.target === null))
  assert.equal(h.engine.getState().muted, false)
  const frameCount = h.socket.frames.length
  h.record(samples)
  h.socket.message(reply)
  assert.equal(h.socket.frames.length, frameCount)
  assert.equal(h.sources.length, 2)

  h.engine.setAudioPaused(false)
  h.engine.setAudioPaused(false)
  h.record(samples)
  h.socket.message(reply)
  assert.deepEqual(h.socket.frames[frameCount], { realtimeInput: { activityStart: {} } })
  assert.equal(h.socket.frames[frameCount + 1].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000')
  assert.equal(h.sources.length, 3)

  h.engine.toggleMute()
  h.engine.setAudioPaused(true)
  h.engine.setAudioPaused(false)
  const mutedFrameCount = h.socket.frames.length
  h.record(samples)
  assert.equal(h.socket.frames.length, mutedFrameCount)
  assert.equal(h.engine.getState().muted, true)
})

test('a new call starts with preview audio unpaused', async t => {
  const h = harness(t)
  await h.engine.start()
  h.engine.setAudioPaused(true)
  await h.engine.stop()
  h.engine.setAudioPaused(true)
  await h.engine.start()
  h.record(new Float32Array(2048).fill(0.25))
  assert.ok(h.socket.frames.some(frame => frame.realtimeInput?.audio))
})

test('setVoice starts a fresh session mid-call and keeps the microphone open', async t => {
  const h = harness(t)
  await h.engine.start()
  assert.equal(h.engine.getState().voice, 'Aoede')
  h.input('Preserve this across the voice switch.')
  const first = h.socket
  first.message({ sessionResumptionUpdate: { resumable: true, newHandle: 'resume-aoede' } })
  const part = { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AID/fw==' } }
  first.message({ serverContent: { modelTurn: { parts: [part] } } })
  assert.equal(h.sources.length, 1)

  const reconnect = h.engine.setVoice('  Puck  ')
  assert.equal(h.engine.getState().voice, 'Puck')
  await reconnect
  assert.deepEqual(h.requests.at(-1), {
    path: '/session', opts: { method: 'POST', body: { voice: 'Puck', proactive_video: false, resume_handle: '' } },
  })
  assert.equal(h.sockets.length, 2)
  assert.equal(first.readyState, 3)
  assert.equal(h.socket.readyState, 1)
  assert.ok(h.sources[0].stopped)
  assert.equal(h.mediaOptions.length, 1)
  assert.equal(h.engine.getState().active, true)
  assert.equal(h.engine.getState().phase, 'listening')
  assert.equal(h.engine.getState().rantBuffer, 'Preserve this across the voice switch.')
  h.record(new Float32Array(2048).fill(0.25))
  assert.ok(h.socket.frames.some(frame => frame.realtimeInput?.audio))

  h.engine.setVoice('Puck')
  h.engine.setVoice('   ')
  h.engine.setVoice(null)
  await settle()
  assert.equal(h.requests.length, 2)
  assert.equal(h.engine.getState().voice, 'Puck')
})

test('rapid voice changes keep the latest choice and discard the old resume handle', async t => {
  const mintPuck = deferred()
  const voices = []
  const h = harness(t, {
    onState: state => voices.push(state.voice),
    rest: (path, opts) => path === '/session' && opts.body.voice === 'Puck' ? mintPuck.promise : undefined,
  })
  await h.engine.start()
  const first = h.socket
  const puck = h.engine.setVoice('Puck')
  await settle()
  assert.equal(h.requests.at(-1).opts.body.voice, 'Puck')
  const zephyr = h.engine.setVoice('Zephyr')
  assert.equal(h.engine.getState().voice, 'Zephyr')
  first.message({ sessionResumptionUpdate: { resumable: true, newHandle: 'late-aoede-handle' } })
  mintPuck.resolve({ token: 'test-fixture', voice: 'Puck' })
  await Promise.all([puck, zephyr])
  assert.deepEqual(h.requests.map(({ opts }) => [opts.body.voice, opts.body.resume_handle]), [
    [undefined, ''], ['Puck', ''], ['Zephyr', ''],
  ])
  assert.ok(voices.slice(voices.indexOf('Zephyr')).every(voice => voice === 'Zephyr'))
  assert.equal(h.engine.getState().voice, 'Zephyr')
  assert.equal(h.engine.getState().phase, 'listening')
  assert.ok(h.sockets.slice(0, -1).every(socket => socket.readyState === 3))
  assert.equal(h.socket.readyState, 1)
})

test('start publishes and requests an explicit voice', async t => {
  const h = harness(t)
  h.engine.setVoice('  Zephyr  ')
  assert.equal(h.engine.getState().voice, 'Zephyr')
  assert.equal(h.requests.length, 0)
  const start = h.engine.start({ voice: '  Puck  ' })
  assert.equal(h.engine.getState().voice, 'Puck')
  await start
  assert.equal(h.requests[0].opts.body.voice, 'Puck')
  assert.equal(h.engine.getState().voice, 'Puck')
  h.engine.dispose()
  h.engine.setVoice('Zephyr')
  assert.equal(h.engine.getState().voice, 'Puck')
})

test('goAway, settings changes and periodic rotation resume the current call', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Preserve this through rotation.')
  const first = h.socket
  first.message({ sessionResumptionUpdate: { resumable: true, newHandle: 'resume-first' }, goAway: {} })
  await settle()
  assert.equal(first.readyState, 3)
  assert.equal(h.sockets.length, 2)
  assert.equal(h.requests.at(-1).opts.body.resume_handle, 'resume-first')
  h.socket.message({ sessionResumptionUpdate: { resumable: true, newHandle: 'resume-next' } })
  await h.engine.setProactiveVideo(false)
  assert.deepEqual(h.requests.at(-1).opts.body, { voice: 'Aoede', proactive_video: false, resume_handle: 'resume-next' })
  await h.engine.setRantLock(true)
  assert.deepEqual(h.requests.at(-1).opts.body, { voice: 'Aoede', proactive_video: false, rant_lock: true, resume_handle: 'resume-next' })
  await h.advance(600000)
  assert.equal(h.sockets.length, 5)
  assert.equal(h.requests.at(-1).opts.body.resume_handle, 'resume-next')
  assert.equal(h.engine.getState().rantBuffer, 'Preserve this through rotation.')
  assert.equal(h.engine.getState().phase, 'listening')
  h.engine.dispose()
  assert.equal(h.listeners.size, 0)
  assert.equal(h.timers.size, 0)
  assert.equal(h.socket.readyState, 3)
})

test('a Gemini setup quota close retries without Google Search and keeps the fallback on rotation', async t => {
  const h = harness(t, { setupClose: index => index === 0 ? { code: 1011, reason: 'Quota exceeded' } : null })
  await h.engine.start()
  assert.equal(h.engine.getState().phase, 'listening')
  assert.equal(h.sockets.length, 2)
  assert.equal(h.requests[0].opts.body.no_search, undefined)
  assert.equal(h.requests[1].opts.body.no_search, true)
  h.socket.message({ sessionResumptionUpdate: { newHandle: 'resume-quiet' }, goAway: {} })
  await settle()
  assert.equal(h.requests[2].opts.body.no_search, true)
  assert.equal(h.requests[2].opts.body.resume_handle, 'resume-quiet')
})

test('stop during token mint leaves no socket, timer or microphone track', async t => {
  const mint = deferred()
  const h = harness(t, { rest: path => path === '/session' ? mint.promise : undefined })
  const start = h.engine.start()
  await settle()
  await h.engine.stop()
  mint.resolve({ token: 'test-fixture' })
  await start
  assert.equal(h.engine.getState().phase, 'idle')
  assert.equal(h.sockets.length, 0)
  assert.equal(h.timers.size, 0)
  assert.equal(h.tracks[0].stopped, true)
})

test('initial mint inherits saved proactivity and includes only recent visible chat text', async t => {
  const h = harness(t, {
    rest: () => ({ token: 'test-fixture', proactive_video: false }),
    history: (params, timeoutMs) => {
      assert.deepEqual(params, { session_id: 'focused-chat' })
      assert.equal(timeoutMs, 2000)
      return { messages: [
        ...Array.from({ length: 12 }, (_, i) => ({ role: 'user', text: String(i) })),
        { role: 'tool', text: 'tool output' }, { role: 'system', text: 'hidden' },
        { role: 'assistant', text: 'a'.repeat(501), reasoning: 'private' },
      ] }
    },
  })
  await h.engine.start()
  const body = h.requests[0].opts.body
  assert.equal(body.proactive_video, false)
  assert.equal(h.engine.getState().proactiveVideo, false)
  assert.equal(body.history.length, 12)
  assert.deepEqual(body.history[0], { role: 'user', text: '1' })
  assert.deepEqual(body.history.at(-1), { role: 'assistant', text: 'a'.repeat(500) })
})

test('start applies saved video and rant lock after connection and honors explicit overrides', async t => {
  const mint = deferred()
  const profile = { token: 'test-fixture', default_video_mode: 'screen', default_rant_lock: true }
  const h = harness(t, { rest: (path, opts) => {
    if (path !== '/session') return undefined
    return mint.promise.then(() => ({ ...profile, rant_lock: opts.body.rant_lock ?? profile.default_rant_lock }))
  } })
  const start = h.engine.start()
  await settle()
  assert.equal(Object.hasOwn(h.requests[0].opts.body, 'rant_lock'), false)
  assert.equal(h.engine.getState().videoMode, 'off')
  assert.equal(h.requests.length, 1)
  mint.resolve()
  await start
  assert.equal(h.engine.getState().videoMode, 'screen')
  assert.equal(h.engine.getState().rantLock, true)
  assert.ok(h.requests.some(request => request.path === defaultScreenFrame))
  const samples = new Float32Array(2048).fill(0.1)
  h.record(samples)
  assert.ok(h.socket.frames.some(frame => frame.realtimeInput?.activityStart))

  await h.engine.setVideoMode('off')
  profile.default_rant_lock = false
  h.socket.message({ goAway: {} })
  await settle()
  assert.equal(h.engine.getState().videoMode, 'off')
  assert.equal(h.engine.getState().rantLock, true)

  await h.engine.stop()
  await h.engine.start({ videoMode: 'off', rantLock: false })
  assert.equal(h.requests.at(-1).opts.body.rant_lock, false)
  assert.equal(h.engine.getState().videoMode, 'off')
  assert.equal(h.engine.getState().rantLock, false)
  h.record(samples)
  assert.ok(h.socket.frames.some(frame => frame.realtimeInput?.audio))
  assert.ok(h.socket.frames.every(frame => !frame.realtimeInput?.activityStart))
  assert.equal(h.requests.filter(({ path }) => path.startsWith('/screen-frame?')).length, 1)
})

test('history times out after two seconds and the call opens without it', async t => {
  const h = harness(t, { history: () => deferred().promise })
  const start = h.engine.start()
  await h.advance(2000)
  await start
  assert.equal(h.engine.getState().phase, 'listening')
  assert.equal(Object.hasOwn(h.requests[0].opts.body, 'history'), false)
})

test('history from the pinned chat survives a focus change during lookup', async t => {
  const lookup = deferred()
  const h = harness(t, { history: () => lookup.promise })
  const start = h.engine.start()
  h.setFocus('another-chat')
  lookup.resolve({ messages: [{ role: 'user', text: 'old chat' }] })
  await start
  assert.deepEqual(h.requests[0].opts.body.history, [{ role: 'user', text: 'old chat' }])
})

test('ending a call cancels a pending Send Rant fallback', async t => {
  const h = harness(t)
  await h.engine.start({ rantLock: true })
  h.input('One more thing.')
  const sending = h.engine.sendRant()
  await h.engine.stop()
  await h.advance(1200)
  await sending
  assert.equal(h.calls.length, 0)
})

test('ending a call clears the delegated transcription timer before submission', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('One more thing.')
  h.tool('ask_hermes', { request: 'One more thing.' })
  await h.advance(100)
  await h.engine.stop()
  assert.equal(h.timers.size, 0)
  assert.equal(h.calls.length, 0)
  assert.equal(h.engine.getState().rantBuffer, 'One more thing.')
})

test('saved logging opt-out consumes direct transcripts without creating a chat', async t => {
  const h = harness(t, { rest: path => path === '/session' ? { token: 'fixture', log_all_turns: false, delegation_mode: 'balanced' } : undefined })
  h.setFocus(null)
  await h.engine.start()
  h.input('Please answer this directly.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Sure.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.creates, 0)
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('Gemini reads the pinned chat reply to typed input once', async t => {
  const h = harness(t, { getFocusedProfile: () => 'ops' })
  h.setFocus(null)
  await h.engine.start({ sessionId: 'runtime-chat', storedSessionId: 'stored-chat' })
  const emit = (type, payload = {}) => h.event({
    type, profile: 'ops', session_id: 'worker-chat', stored_session_id: 'stored-chat', payload,
  })
  h.event({ type: 'message.complete', session_id: 'other-chat', payload: { text: 'Other reply.' } })
  h.event({ type: 'message.complete', profile: 'other', session_id: 'runtime-chat', payload: { text: 'Other profile.' } })
  emit('message.start')
  emit('message.delta', { text: 'Stale partial.' })
  emit('message.start')
  emit('text.delta', { delta: 'Restart ' })
  emit('message.delta', { text: 'the worker.' })
  const completion = { admission_id: 'typed-turn' }
  emit('message.complete', completion)
  emit('run.completed', { ...completion, output: 'Restart the worker.' })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket), [
    '[Task result — speak this answer clearly and faithfully to the user]:\nRestart the worker.',
  ])

  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: 'Restart the worker.' },
    turnComplete: true,
  } })
  emit('run.started')
  emit('run.failed', { error: 'Failure without a reply' })
  await h.advance(1500)
  assert.equal(h.sources.length, 1)
  assert.equal(clientTexts(h.socket).length, 1)
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('a follow-up Hermes queues behind the running ask speaks only its own answer', async t => {
  const replies = [{ status: 'streaming' }, { status: 'queued' }]
  const h = harness(t, { rpc: () => replies.shift() })
  await h.engine.start()
  h.input('Check Friday.')
  h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
  await h.advance(450)
  h.socket.message({ serverContent: { turnComplete: true } })
  h.input(' Actually check Monday.')
  h.tool('ask_hermes', { request: 'Check Monday' }, 'monday')
  await h.advance(450)
  assert.equal(h.calls.length, 2)
  // busy_input_mode interrupt: the running turn ends interrupted, then the queued one runs.
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'interrupted', text: 'Friday is' } })
  assert.deepEqual(clientTexts(h.socket), [])
  h.event({ type: 'message.start', session_id: 'focused-chat' })
  h.event({ type: 'message.delta', session_id: 'focused-chat', payload: { text: 'Monday is booked.' } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete' } })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Monday is booked.'])
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
})

test('a running composer task sends the independent follow-up through the gateway queue', async t => {
  const submissions = []
  const h = harness(t, { submitToComposer: (...args) => { submissions.push(args); return true },
    rpc: () => ({ status: 'queued', admission_id: 'second' }) })
  await h.engine.start()
  h.input('Check Friday')
  h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
  await h.advance(450)
  h.input('Check Monday')
  h.tool('ask_hermes', { request: 'Check Monday' }, 'monday')
  await h.advance(450)
  assert.deepEqual(submissions, [['focused-chat', 'Check Friday']])
  assert.equal(h.calls[0].params.queued, true)
  assert.equal(h.calls[0].params.text, 'Check Monday')
  h.event({ type: 'turn.completed', session_id: 'focused-chat', admission_id: 'first', payload: { text: 'Friday is clear.' } })
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  h.event({ type: 'turn.completed', session_id: 'focused-chat', admission_id: 'second', payload: { text: 'Monday is booked.' } })
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
  await h.advance(1200)
  assertCombined(h.socket, ['Friday is clear.', 'Monday is booked.'])
})

for (const busySignal of ['gateway event', 'desktop state', 'running snapshot']) {
  test(`voice asks bypass the composer when busy is reported through ${busySignal}`, async t => {
    const submissions = []
    const h = harness(t, {
      isSessionBusy: () => busySignal === 'desktop state',
      submitToComposer: (...args) => { submissions.push(args); return true },
      rpc: () => ({ status: 'queued', admission_id: 'voice' }),
    })
    await h.engine.start()
    if (busySignal === 'gateway event') {
      h.event({ type: 'run.started', session_id: 'focused-chat', admission_id: 'typed' })
      h.event({ type: 'message.complete', session_id: 'focused-chat', admission_id: 'typed', payload: { text: 'Intermediate.' } })
      h.event({ type: 'session.info', session_id: 'focused-chat', payload: { running: false } })
    } else if (busySignal === 'running snapshot') {
      h.event({ type: 'session.info', session_id: 'focused-chat', payload: { running: true } })
    }
    h.input('Voice follow-up')
    h.tool('ask_hermes', { request: 'Voice follow-up' })
    await h.advance(450)
    assert.deepEqual(submissions, [])
    assert.deepEqual(h.calls.map(({ method, params }) => [method, params.text, params.queued]),
      [['prompt.submit', 'Voice follow-up', true]])
    h.event({ type: 'run.completed', session_id: 'focused-chat', admission_id: 'typed', payload: { text: 'Typed answer.' } })
    assert.equal(h.engine.getState().activeDelegation.status, 'running')
    h.event({ type: 'run.completed', session_id: 'focused-chat', admission_id: 'voice', payload: { text: 'Voice answer.' } })
    assert.equal(h.engine.getState().activeDelegation.status, 'done')
  })
}

test('two completed answers waiting for the same quiet window share one readback', async t => {
  const replies = [{ status: 'streaming' }, { status: 'queued' }]
  const h = harness(t, { rpc: () => replies.shift() })
  await h.engine.start()
  h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
  await h.advance(450)
  h.tool('ask_hermes', { request: 'Check Monday' }, 'monday')
  await h.advance(450)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Friday is clear.' } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Monday is booked.' } })
  await h.advance(1200)
  assertCombined(h.socket, ['Friday is clear.', 'Monday is booked.'])
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1800)
  assertCombined(h.socket, ['Friday is clear.', 'Monday is booked.'])
})

test('a queued ask waits its turn while the running chat answer is still spoken', async t => {
  const h = harness(t, { rpc: () => ({ status: 'queued' }) })
  await h.engine.start()
  h.input('Check Monday')
  h.tool('ask_hermes', { request: 'Check Monday' }, 'monday')
  await h.advance(450)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Typed answer.' } })
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Monday is booked.' } })
  await h.advance(1200)
  h.socket.message({ serverContent: { turnComplete: true } })
  assertCombined(h.socket, ['Typed answer.', 'Monday is booked.'])
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
})

for (const status of ['redirected', 'steered']) {
  test(`a follow-up Hermes ${status} into the running turn is answered once`, async t => {
    const replies = [{ status: 'streaming' }, { status }]
    const h = harness(t, { rpc: () => replies.shift() })
    await h.engine.start()
    h.input('Check Friday')
    h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
    await h.advance(450)
    h.input('Only the morning')
    h.tool('ask_hermes', { request: 'Only the morning' }, 'morning')
    await h.advance(450)
    h.event({ type: 'message.delta', session_id: 'focused-chat', payload: { text: 'Friday morning is clear.' } })
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete' } })
    await h.advance(1200)
    assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Friday morning is clear.'])
    assert.equal(h.engine.getState().activeDelegation.status, 'done')
  })
}

test('a completion that arrives while the frame attaches is not taken as the answer', async t => {
  const attach = deferred()
  const h = harness(t, { rpc: method => method === 'image.attach_bytes' ? attach.promise : { status: 'streaming' } })
  await h.engine.start({ videoMode: 'screen' })
  await h.advance(1000)
  assert.ok(h.engine.getState().previewDataUrl)
  h.input('What is on screen?')
  const rant = h.engine.sendRant()
  await h.advance(1200)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Earlier typed answer.' } })
  attach.resolve({ attached: true, path: '/cache/voice-context.jpg' })
  await settle()
  assert.deepEqual(h.calls.map(call => call.method), ['image.attach_bytes', 'prompt.submit'])
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  await rant
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'A dashboard.' } })
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1800)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Earlier typed answer.', 'A dashboard.'])
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
})

test('ending a call keeps the chat connection until a running ask reports', async t => {
  let stopped = 0
  const h = harness(t, { onStopped: () => { stopped += 1 }, rpc: () => ({ status: 'streaming' }) })
  await h.engine.start()
  h.input('Draft the report')
  h.tool('ask_hermes', { request: 'Draft the report' })
  await h.advance(450)
  await h.engine.stop()
  await settle()
  assert.equal(stopped, 0)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Drafted.' } })
  await settle()
  assert.equal(stopped, 1)

  await h.engine.start()
  h.input('Draft another')
  h.tool('ask_hermes', { request: 'Draft another' }, 'again')
  await h.advance(450)
  await h.engine.stop()
  await h.advance(899999)
  assert.equal(stopped, 1)
  await h.advance(1)
  assert.equal(stopped, 2)
})

test('a finished question met with silence gets one reply reminder', async t => {
  const h = harness(t, { delegationMode: 'balanced' })
  await h.engine.start()
  h.input('Why is the release card blocked?')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(300)
  assert.deepEqual(clientTexts(h.socket).filter(text => text.startsWith('[Reply reminder]')).length, 1)
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(300)
  assert.deepEqual(clientTexts(h.socket).filter(text => text.startsWith('[Reply reminder]')).length, 1)
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('silence after a delegated ask sends no reply reminder', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check the release card status.')
  h.tool('ask_hermes', { request: 'Check the release card status' })
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(500)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[Reply reminder]')), false)
})

test('words spoken over a result read aloud get answered', async t => {
  const h = harness(t, { delegationMode: 'balanced' })
  await h.engine.start()
  h.input('Have the reviewer draft it.')
  h.tool('ask_hermes', { request: 'Have the reviewer draft it' })
  await h.advance(450)
  h.socket.message({ serverContent: { outputTranscription: { text: 'On it.' }, turnComplete: true } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'the reviewer sent three drafts.' } })
  await h.advance(1200)
  assert.equal(clientTexts(h.socket).at(-1).split('\n').at(-1), 'the reviewer sent three drafts.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'three drafts.' } } })
  h.input('Are they ready for me to review?')
  h.socket.message({ serverContent: { outputTranscription: { text: ' His pick is the first.' }, turnComplete: true } })
  const reminder = clientTexts(h.socket).at(-1)
  assert.ok(reminder.startsWith('[Reply reminder] While you were reading that result'), reminder)
  assert.ok(reminder.includes('Are they ready for me to review?'), reminder)
  h.socket.message({ serverContent: { outputTranscription: { text: 'Yes, all three are ready.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('a result read aloud with no one talking over it logs nothing', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check Friday.')
  h.tool('ask_hermes', { request: 'Check Friday' })
  await h.advance(450)
  h.socket.message({ serverContent: { outputTranscription: { text: 'Checking.' }, turnComplete: true } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Friday is clear.' } })
  h.socket.message({ serverContent: { outputTranscription: { text: 'Friday is clear.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[Reply reminder]')), false)
})

test('a result that finishes while she is speaking waits for her turn to end instead of cutting her off', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check Friday.')
  h.tool('ask_hermes', { request: 'Check Friday' })
  await h.advance(1200)
  h.socket.message({ serverContent: { outputTranscription: { text: 'On it, checking Friday' } } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Friday is clear.' } })
  await h.advance(1500)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[Task result')), false)
  h.socket.message({ serverContent: { outputTranscription: { text: ' now.' }, turnComplete: true } })
  await h.advance(0)
  assert.equal(clientTexts(h.socket).at(-1).split('\n').at(-1), 'Friday is clear.')
})

test('no reply reminder on the turnComplete that closes a barge-in, or on an IN_PROGRESS turnComplete', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ serverContent: { outputTranscription: { text: 'Friday looks' } } })
  h.input('Wait, actually check Monday')
  h.socket.message({ serverContent: { interrupted: true } })
  h.socket.message({ serverContent: { turnComplete: true } })
  h.input(' instead and tell the owner?')
  h.socket.message({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } })
  await h.advance(300)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[Reply reminder]')), false)
})

test('a short acknowledgement met with silence gets no reply reminder', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Okay, thanks for that.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(300)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[Reply reminder]')), false)
})

test('a reply reminder answered with an unfired promise still gets a delegation reminder', async t => {
  const h = harness(t, { delegationMode: 'balanced' })
  await h.engine.start()
  h.input('Why is the release card blocked?')
  h.socket.message({ serverContent: { turnComplete: true } })
  h.socket.message({ serverContent: { outputTranscription: { text: "I'll check that for you." }, turnComplete: true } })
  await h.advance(300)
  const reminders = clientTexts(h.socket).filter(text => text.startsWith('['))
  assert.equal(reminders.length, 2)
  assert.ok(reminders[0].startsWith('[Reply reminder]'))
  assert.ok(reminders[1].startsWith('[Delegation reminder]'))
})

test('first person promises inside a result read aloud do not trigger a delegation reminder', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Invite the owner.')
  h.tool('ask_hermes', { request: 'Invite the owner' })
  await h.advance(1200)
  h.socket.message({ serverContent: { outputTranscription: { text: 'On it.' }, turnComplete: true } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: "I'll send the owner the invite once you confirm." } })
  await h.advance(1200)
  h.input('Okay great.')
  h.socket.message({ serverContent: { outputTranscription: { text: "I'll send the owner the invite once you confirm." }, turnComplete: true } })
  await h.advance(300)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[Delegation reminder]')), false)
})

test('a queued result waits for a transcription pause even past twenty seconds', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check Friday.')
  h.tool('ask_hermes', { request: 'Check Friday' })
  await h.advance(1200)
  h.input('I also need')
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Friday is clear.' } })
  for (let i = 0; i < 21; i++) {
    h.input(' some more details')
    await h.advance(1000)
  }
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(500)
  assert.equal(clientTexts(h.socket).at(-1).split('\n').at(-1), 'Friday is clear.')
})

test('a question that starts with an acknowledgement word still gets a reply reminder', async t => {
  for (const words of ['Okay, what is the status?', 'Great, send it to the owner.', "You're not doing anything."]) {
    const h = harness(t, { delegationMode: 'balanced' })
    await h.engine.start()
    h.input(words)
    h.socket.message({ serverContent: { turnComplete: true } })
    await h.advance(300)
    assert.equal(clientTexts(h.socket).filter(text => text.startsWith('[Reply reminder]')).length, 1, words)
    await h.engine.stop()
  }
})

test('a correction after the task finished becomes a new ask instead of being dropped', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Draft the invite.')
  h.tool('ask_hermes', { request: 'Draft the invite' }, 'draft')
  await h.advance(450)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Drafted.' } })
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1200)
  h.input("I don't like the note, make it one line.")
  h.tool('steer_hermes', { message: 'Shorten the note to one line' }, 'steer')
  await h.advance(1000)
  assert.deepEqual(h.calls.filter(call => call.method === 'prompt.submit').map(call => call.params.text),
    ['Draft the invite.', "I don't like the note, make it one line."])
  assert.equal(clientTexts(h.socket).some(text => text.includes('No active Hermes delegation')), false)
})

test('a paraphrased repeat of an ask already sent for the same words is not submitted again', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Draft it and show me before we send it.')
  h.tool('ask_hermes', { request: 'Draft the follow up calendar invite for the sales and support leads on December 23rd' }, 'one')
  await h.advance(450)
  h.tool('ask_hermes', { request: 'Draft a calendar invite for a follow-up meeting on December 23rd with both the sales and support leads' }, 'two')
  await h.advance(1000)
  assert.equal(h.calls.filter(call => call.method === 'prompt.submit').length, 1)
})

test('engine-first submits silent questions and replaces an unverified answer with an exact ask', async t => {
  let admission = 0
  const h = harness(t, { rpc: () => ({ status: admission ? 'queued' : 'started', admission_id: String(++admission) }) })
  await h.engine.start()
  const utterances = ['  Is the report ready?  ', 'Why?', 'Who', '  Check  the figures.\nPlease.  ']
  for (const [i, text] of utterances.entries()) {
    h.input(text)
    h.socket.message({ serverContent: {
      turnComplete: true, ...(i === 3 ? { outputTranscription: { text: 'The figures are all correct.' } } : {}),
    } })
    h.socket.message({ serverContent: { turnComplete: true } })
    await settle()
  }
  assert.deepEqual(h.calls.map(call => [call.method, call.params.text]), utterances.map(text => ['prompt.submit', text]))
  assert.ok(h.calls.every(call => !Object.hasOwn(call.params, 'voice_context')))
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.deepEqual(clientTexts(h.socket), [])
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('engine-first keeps live-call questions with Gemini and delegates a combined work request', async t => {
  const h = harness(t, { delegationMode: 'engine_first' })
  await h.engine.start({ videoMode: 'screen' })
  assert.equal(h.engine.getState().videoMode, 'screen')
  const turns = [
    ['Can you see my screen?', 'Yes, your screen is visible.'],
    ['Can you hear me?', 'Yes, I can hear you.'],
    ['Do you see my screen?', 'Yes, I can see it.'],
    ['Can you see this?', 'Yes, it is visible.'],
    ['What’s on my screen?', 'A browser window.'],
    ['What is on my screen?', 'A browser window.'],
    ['Do you hear me?', 'Yes, I hear you.'],
    ['Are you listening?', 'Yes, I am.'],
    ['Are you still there?', 'Yes, I am here.'],
    ['Are you paused?', 'Control is active.'],
    ['Why are you paused?', "I'll check."],
    ['Did you pause?', 'Control is active.'],
  ]
  for (const [question, reply] of turns) {
    h.input(question)
    h.socket.message({ serverContent: { outputTranscription: { text: reply }, turnComplete: true } })
    await settle()
  }
  assert.deepEqual(h.calls, [])
  assert.deepEqual(clientTexts(h.socket), [])
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)

  const request = 'Can you see my screen and fix the bug?'
  h.input(request)
  h.socket.message({ serverContent: { outputTranscription: { text: 'Yes, I can.' }, turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(call => [call.method, call.params.text]), [['prompt.submit', request]])
})

test('engine-first prompts Gemini to answer a silent call-status question', async t => {
  const h = harness(t, { delegationMode: 'engine_first' })
  await h.engine.start()
  h.input('Are you still there?')
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls, [])
  assert.match(clientTexts(h.socket)[0], /^\[Reply reminder\]/)
})

test('interrupting undelegated chatter preserves the earlier request and delegates a fresh turn', async t => {
  const first = deferred()
  const h = harness(t, { rpc: (_, params) => params.text === 'Check the deployment logs.'
    ? first.promise : { status: 'queued', admission_id: 'second' } })
  await h.engine.start()
  h.input('Check the deployment logs.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'The deployment looks fine.' } } })
  h.socket.message({ serverContent: { interrupted: true } })
  h.input('Find the latest error report.')
  h.socket.message({ serverContent: { turnComplete: true } })
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check the deployment logs.'])
  first.resolve({ status: 'started', admission_id: 'first' })
  await settle()
  assert.deepEqual(h.calls.map(call => [call.method, call.params.text]), [
    ['prompt.submit', 'Check the deployment logs.'],
    ['prompt.submit', 'Find the latest error report.'],
  ])
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('speech arriving on the frame that interrupts a readback still reaches chat', async t => {
  const h = harness(t)
  await h.engine.start()
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text: 'Friday is booked.' } })
  await h.advance(1200)
  assert.equal(clientTexts(h.socket).length, 1)
  h.socket.message({ serverContent: {
    interrupted: true, inputTranscription: { text: 'Check the Monday schedule.' }, turnComplete: true,
  } })
  await h.advance(200)
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check the Monday schedule.'])
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('interrupting during tool settle preserves the verbatim request instead of logging it', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check the Monday schedule, but only after noon.')
  h.tool('ask_hermes', { request: 'Check Monday' })
  await h.advance(100)
  h.socket.message({ serverContent: { interrupted: true, turnComplete: true } })
  await h.advance(100)
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check the Monday schedule, but only after noon.'])
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('an interrupted request includes the final ASR chunk even without turnComplete', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Show the original spreadsheet')
  h.socket.message({ serverContent: { outputTranscription: { text: 'I have it here.' } } })
  h.socket.message({ serverContent: { interrupted: true, inputTranscription: { text: ' from the March report.' } } })
  await h.advance(199)
  assert.deepEqual(h.calls, [])
  await h.advance(1)
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(call => [call.method, call.params.text]), [
    ['prompt.submit', 'Show the original spreadsheet from the March report.'],
  ])
  assert.equal(h.engine.getState().rantBuffer, '')
})

for (const source of ['voice task', 'typed run', 'desktop state']) {
  test(`an automatic correction steers a busy ${source} while a separate request queues`, async t => {
    const h = harness(t, { isSessionBusy: id => source === 'desktop state' && id === 'focused-chat' })
    await h.engine.start()
    if (source === 'voice task') {
      h.input('Set up Node for the project.')
      h.tool('ask_hermes', { request: 'Set up Node for the project.' })
      h.socket.message({ serverContent: { turnComplete: true } })
      await h.advance(200)
    } else {
      if (source === 'typed run') h.event({ type: 'run.started', session_id: 'focused-chat', admission_id: 'typed' })
      h.setFocus('unrelated-chat')
    }
    const previousCalls = h.calls.length
    const correction = 'Wait, actually use Homebrew node instead'
    h.input(correction)
    h.socket.message({ serverContent: {
      outputTranscription: { text: 'Okay, I will use Homebrew.' }, turnComplete: true,
    } })
    await settle()
    assert.equal(h.engine.getState().rantBuffer, '')
    h.setFocus('focused-chat')
    h.input('Find the latest release notes.')
    h.socket.message({ serverContent: { turnComplete: true } })
    await settle()
    assert.deepEqual(h.calls.slice(previousCalls).map(call => [call.method, call.params]), [
      ['session.steer', { session_id: 'focused-chat', text: correction }],
      ['prompt.submit', { session_id: 'focused-chat', surface: 'voice-live', queued: true, text: 'Find the latest release notes.' }],
    ])
  })
}

test('a spoken cancel targets the busy chat and does not leak into the next request', async t => {
  const h = harness(t)
  await h.engine.start()
  h.event({ type: 'run.started', session_id: 'focused-chat' })
  h.setFocus('unrelated-chat')
  h.input('Please stop that task.')
  h.tool('cancel_hermes', {})
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(call => [call.method, call.params.session_id]), [['session.interrupt', 'focused-chat']])
  assert.equal(h.engine.getState().rantBuffer, '')
})

test('a rejected automatic steer sends the exact snapshot to the original chat', async t => {
  const h = harness(t, { rpc: method => method === 'session.steer' ? { status: 'rejected', delivered: false } : { status: 'started' } })
  await h.engine.start()
  h.event({ type: 'run.started', session_id: 'focused-chat' })
  h.setFocus('unrelated-chat')
  h.input('Actually, use Homebrew node instead.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(call => [call.method, call.params.text]), [
    ['session.steer', 'Actually, use Homebrew node instead.'],
    ['prompt.submit', 'Actually, use Homebrew node instead.'],
  ])
  assert.equal(h.calls[1].params.session_id, 'focused-chat')
  assert.equal(h.engine.getState().rantBuffer, '')
})

test('rapid automatic asks reserve each transcript once and restore a rejected request', async t => {
  const first = deferred()
  const h = harness(t, { rpc: (_, params) => params.text === 'Check the schedule.' ? first.promise : { status: 'rejected' } })
  await h.engine.start()
  for (const text of ['Check the schedule.', 'Check the budget.']) {
    h.input(text)
    h.socket.message({ serverContent: { turnComplete: true } })
  }
  await settle()
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check the schedule.'])
  first.resolve({ status: 'started' })
  await settle()
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check the schedule.', 'Check the budget.'])
  assert.equal(h.engine.getState().rantBuffer, 'Check the budget.')
})

test('engine-first consumes acknowledgements without delegating or posting /log-turn', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Okay, thanks for that.')
  h.socket.message({ serverContent: { turnComplete: true, outputTranscription: { text: 'Glad I could help.' } } })
  await settle()
  assert.deepEqual(h.calls, [])
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

for (const accepted of [true, false]) {
  test(`steering ${accepted ? 'consumes exactly its snapshot' : 'leaves its transcript available on failure'}`, async t => {
    const steer = deferred()
    const h = harness(t, { rpc: method => method === 'session.steer' ? steer.promise : { status: 'started' } })
    await h.engine.start()
    h.input('Check the Friday totals.')
    h.tool('ask_hermes', { request: 'Check the Friday totals' }, 'ask')
    await h.advance(450)
    h.socket.message({ serverContent: { turnComplete: true } })
    h.input('  Focus on the afternoon.')
    h.tool('steer_hermes', { message: 'Focus on the afternoon' }, 'steer')
    h.input(' And compare')
    await h.advance(450)
    assert.equal(h.calls[1].params.text, 'Focus on the afternoon. And compare')
    assert.deepEqual(h.calls.map(call => call.method), ['prompt.submit', 'session.steer'])
    h.input(' the morning.')
    steer.resolve(accepted ? { status: 'queued' } : { status: 'rejected' })
    await settle()
    assert.equal(h.engine.getState().rantBuffer, ' the morning.')
    if (!accepted) assert.equal(h.engine.getState().unconfirmedCorrection, 'Focus on the afternoon. And compare')
    h.socket.message({ serverContent: { turnComplete: true } })
    await settle()
    assert.deepEqual(h.calls.map(call => call.method), ['prompt.submit', 'session.steer'])
    assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
  })
}

test('90 seconds of chat event silence releases the visible composer', async t => {
  const submissions = []
  const h = harness(t, { submitToComposer: (...args) => {
    submissions.push(args)
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'The report is ready.' } })
    return true
  } })
  await h.engine.start()
  h.event({ type: 'run.started', session_id: 'focused-chat', admission_id: 'typed' })
  await h.advance(89000)
  h.event({ type: 'message.delta', session_id: 'focused-chat', admission_id: 'typed', payload: { text: 'Working...' } })
  await h.advance(89999)
  h.event({ type: 'tool.start', session_id: 'different-chat' })
  await h.advance(1)
  h.input('Check the report again.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(submissions, [['focused-chat', 'Check the report again.']])
  assert.deepEqual(h.calls, [])
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('the watchdog leaves a tracked task active past the silence timeout', async t => {
  const h = harness(t)
  await h.engine.start()
  h.event({ type: 'run.started', session_id: 'focused-chat', admission_id: 'admission-1' })
  h.input('Check the release schedule.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(90000)
  h.event({ type: 'message.complete', session_id: 'focused-chat', admission_id: 'admission-1', payload: { text: 'The release is Friday.' } })
  h.input('Actually, use the Monday slot.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(call => call.method), ['prompt.submit', 'session.steer'])
})

test('in balanced mode a brief without transcript is deduplicated across utterances for thirty seconds', async t => {
  const h = harness(t, { delegationMode: 'balanced' })
  await h.engine.start()
  h.input('Compare the quarterly revenue forecasts.')
  h.tool('ask_hermes', { request: 'Look over the sales outlook' }, 'first')
  await h.advance(450)
  h.socket.message({ serverContent: { turnComplete: true } })
  h.input('Thanks.')
  h.socket.message({ serverContent: { turnComplete: true } })
  h.tool('ask_hermes', { request: 'Review quarterly revenue trends' }, 'duplicate')
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), ['Compare the quarterly revenue forecasts.'])
  await h.advance(30000)
  h.tool('ask_hermes', { request: 'Review quarterly revenue trends' }, 'later')
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), [
    'Compare the quarterly revenue forecasts.', 'Review quarterly revenue trends',
  ])
})

test('late transcription after the handoff timeout still submits the actual words once', async t => {
  const h = harness(t)
  await h.engine.start()
  h.tool('ask_hermes', { request: 'Compare the quarterly forecasts' })
  h.socket.message({ serverContent: { outputTranscription: { text: 'I can check.' } } })
  await h.advance(450)
  h.input('Compare the quarterly forecasts.')
  assert.equal(h.engine.getState().userTranscript, 'Compare the quarterly forecasts.')
  assert.equal(h.engine.getState().rantBuffer, 'Compare the quarterly forecasts.')
  h.socket.message({ serverContent: { turnComplete: true } })
  h.input('Why?')
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(call => call.params.text), ['Compare the quarterly forecasts.', 'Why?'])
})

test('speaker echo is filtered during playback and for 400 ms afterward', async t => {
  const h = harness(t)
  await h.engine.start()
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text: 'Quarterly revenue forecasts look stable.' } })
  await h.advance(1200)
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: 'Quarterly revenue forecasts look stable.' }, turnComplete: true,
  } })
  h.input('Quarterly revenue forecasts')
  assert.equal(h.engine.getState().userTranscript, '')
  h.sources[0].onended()
  await h.advance(399)
  h.input('Quarterly revenue forecasts appear steady')
  assert.equal(h.engine.getState().rantBuffer, '')
  await h.advance(1)
  h.input('Quarterly revenue forecasts')
  assert.equal(h.engine.getState().rantBuffer, 'Quarterly revenue forecasts')
})

test('non-echo speech and server interruption still pass during playback', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: 'Quarterly revenue forecasts look stable.' },
  } })
  h.input('Show the original spreadsheet')
  assert.equal(h.engine.getState().rantBuffer, 'Show the original spreadsheet')
  h.socket.message({ serverContent: { interrupted: true, inputTranscription: { text: ' for quarterly revenue forecasts.' } } })
  assert.equal(h.sources[0].stopped, true)
  assert.equal(h.engine.getState().rantBuffer, 'Show the original spreadsheet for quarterly revenue forecasts.')
})

test('typed completions deduplicate by normalized text or turn ID without an admission ID', async t => {
  const h = harness(t)
  await h.engine.start()
  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  emit('message.complete', { partial: true, text: 'Draft in progress.' })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket), [])
  emit('turn.completed', { text: 'The draft is ready.', turn_id: 'typed' })
  await settle()
  h.socket.message({ serverContent: { turnComplete: true } })
  emit('run.completed', { output: ' THE  DRAFT IS READY. ' })
  emit('run.completed', { text: 'The updated draft is ready.', turn_id: 'typed' })
  await h.advance(1000)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['The draft is ready.'])
})

test('a final message speaks once without waiting for a gateway idle snapshot or turn event', async t => {
  const h = harness(t)
  await h.engine.start()
  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  emit('message.start', {})
  emit('message.interim', { text: 'Still checking.' })
  emit('tool.start', {})
  emit('message.complete', { status: 'complete', text: 'Typed answer.', turn_id: 'typed' })
  emit('session.info', { running: true })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Typed answer.'])
  emit('session.info', { running: false })
  h.socket.message({ serverContent: { turnComplete: true } })
  emit('run.completed', { output: 'Typed answer.', turn_id: 'typed' })
  await h.advance(1000)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Typed answer.'])
})

test('typed forwarding excludes failed, hidden, nonassistant and off session completions', async t => {
  const h = harness(t)
  await h.engine.start({ sessionId: 'focused-chat' })
  const emit = (type, payload, session_id = 'focused-chat') => h.event({ type, session_id, payload })
  h.setFocus('other-chat')
  emit('turn.completed', { text: 'Reply in a different chat.' }, 'other-chat')
  for (const status of ['failed', 'interrupted', 'cancelled', 'error']) {
    emit('turn.completed', { status, text: `Partial answer for ${status}.` })
  }
  for (const [field, value] of [
    ['display_kind', 'internal_notification'], ['display_kind', 'hidden'],
    ['role', 'user'], ['source', 'system'], ['role', 'tool'], ['kind', 'notification'],
  ]) {
    emit('run.completed', { [field]: value, output: `Background answer for ${value}.` })
  }
  for (const prefix of ['brain alert', 'notification', 'system']) {
    emit('run.completed', { text: `[${prefix}] Background output.` })
  }
  emit('message.start', { trigger: 'cron' })
  emit('message.complete', { role: 'system', text: 'A background notice.' })
  emit('session.info', { running: false })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket), [])
  emit('turn.completed', { text: 'Pinned chat reply.' })
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Pinned chat reply.'])
})

test('a steered composer turn without an admission speaks once even with only the steer row', async t => {
  const h = harness(t, { submitToComposer: () => true, history: () => ({ messages: [
    { role: 'user', row_id: 4, text: 'Check both reports' },
    { role: 'user', row_id: 7, text: '[OUT-OF-BAND USER MESSAGE] Only the second one' },
  ] }) })
  await h.engine.start()
  h.input('Check both reports')
  h.tool('ask_hermes', { request: 'Check both reports' })
  await h.advance(450)
  h.socket.message({ serverContent: { turnComplete: true } })
  h.input('Only the second one')
  h.tool('steer_hermes', { message: 'Only the second one' })
  await h.advance(1200)
  assert.deepEqual(h.calls.map(call => call.method), ['session.steer'])
  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  const answer = 'The second report is ready. '.repeat(60).slice(0, 1673)
  emit('message.complete', { text: answer, persisted_turn: { user_row_ids: [7], complete: false } })
  await settle()
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), [answer.trim()])
  h.socket.message({ serverContent: { turnComplete: true } })
  emit('turn.completed', { turn_id: 'steered', text: answer })
  emit('run.completed', { turn_id: 'steered', output: 'Reformatted final report.' })
  await h.advance(2000)
  assert.equal(clientTexts(h.socket).length, 1)
})

test('a pinned answer survives missing composer history even when no turn event follows', async t => {
  const h = harness(t, { submitToComposer: () => true, history: () => { throw new Error('Offline') } })
  await h.engine.start()
  h.tool('ask_hermes', { request: 'Check both reports' })
  await h.advance(1200)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: {
    text: 'Both reports match.', persisted_turn: { user_row_id: 3 },
  } })
  await settle()
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Both reports match.'])
})

test('an async bot relay queues the pinned assistant answer once and filters raw alerts', async t => {
  const h = harness(t)
  await h.engine.start()
  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  emit('turn.completed', { text: 'I asked @ops to check.' })
  await h.advance(1200)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(13000)
  emit('message.start', { trigger: 'internal_notification', source: 'process_complete' })
  emit('message.complete', { role: 'assistant', text: '[brain alert] Internal details.' })
  emit('turn.completed', { display_kind: 'hidden', role: 'assistant', text: 'Private details.' })
  emit('run.completed', { kind: 'internal_notification', output: 'Background process finished.' })
  emit('message.complete', { text: '[IMPORTANT: Background process check completed] Raw output.' })
  const answer = 'Ops replied. The draft is still pending. '.repeat(32).slice(0, 1262)
  emit('message.complete', { source: 'process_complete', trigger: 'internal_notification',
    display_kind: 'async_delegation_complete', text: answer })
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['I asked @ops to check.', answer.trim().slice(0, 700)])
  assert.match(clientTexts(h.socket).at(-1), /^\[Background Kanban update /)
  h.socket.message({ serverContent: { turnComplete: true } })
  emit('turn.completed', { kind: 'internal_notification', message: { role: 'assistant', content: answer } })
  emit('run.completed', { output: answer })
  await h.advance(2000)
  assert.equal(clientTexts(h.socket).length, 2)
  emit('turn.completed', { kind: 'internal_notification', role: 'assistant', text: 'A second real reply.' })
  assert.match(clientTexts(h.socket).at(-1), /^\[Background Kanban update /)
  assert.equal(clientTexts(h.socket).at(-1).split('\n').at(-1), 'A second real reply.')
})

test('a background completion waits for the voice task and six seconds of quiet', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check the schedule')
  h.tool('ask_hermes', { request: 'Check the schedule' })
  await h.advance(450)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: {
    source: 'kanban', role: 'assistant', text: 'The report is ready to review.',
  } })
  await h.advance(3000)
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  assert.deepEqual(clientTexts(h.socket), [])

  h.input('Okay.')
  h.event({ type: 'message.complete', session_id: 'focused-chat', admission_id: 'admission-1', payload: {
    text: 'Friday is open.',
  } })
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket), [
    '[Task result — speak this answer clearly and faithfully to the user]:\nFriday is open.',
  ])
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(4799)
  assert.equal(clientTexts(h.socket).length, 1)
  await h.advance(1)
  assert.equal(clientTexts(h.socket)[1],
    '[Background Kanban update — do NOT interrupt or derail the current topic. Give a brief, natural 1 to 2 sentence heads-up on what came back or needs the user\'s decision, and ask if they want to look at it now or keep going]:\nThe report is ready to review.')
})

test('background completions consolidate after the model turn and audio playback finish', async t => {
  const h = harness(t)
  await h.engine.start()
  const modelTurn = { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(48000 * 9).toString('base64') } }] }
  h.socket.message({ serverContent: { modelTurn } })
  h.event({ type: 'turn.completed', session_id: 'focused-chat', message: { display_kind: 'cron' }, payload: {
    persisted_turn: { final_assistant_row_id: 1 }, text: 'The draft is ready.',
  } })
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text: 'Card t_abcdef needs approval.' } })
  h.event({ type: 'run.completed', session_id: 'focused-chat', payload: { text: '  Card t_abcdef needs approval.  ' } })
  h.sources[0].onended()
  await h.advance(9000)
  assert.deepEqual(clientTexts(h.socket), [])
  h.input('Thanks.')
  h.socket.message({ serverContent: { modelTurn, turnComplete: true } })
  await h.advance(6000)
  assert.deepEqual(clientTexts(h.socket), [])
  h.sources[1].onended()
  assert.deepEqual(clientTexts(h.socket), [
    '[Background Kanban updates (2 items) — consolidate these into one brief, natural 2 to 3 sentence heads-up without derailing the current topic, mention anything needing the user\'s decision, and ask if they want to look at them now or keep going]:\n1. The draft is ready.\n2. Card t_abcdef needs approval.',
  ])
})

test('the background queue keeps five distinct capped updates', async t => {
  const h = harness(t)
  await h.engine.start()
  const emit = text => h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text } })
  for (let card = 1; card <= 5; card++) emit(`[Kanban] Card ${card} is ready.`)
  const last = '[Kanban] ' + 'Report '.repeat(100)
  emit(` ${last}with a decision. `)
  emit(`${last}with a question.`)
  await h.advance(6000)
  const messages = clientTexts(h.socket)
  assert.equal(messages.length, 1)
  const [prompt, ...items] = messages[0].split('\n')
  assert.match(prompt, /^\[Background Kanban updates \(5 items\) /)
  assert.deepEqual(items, [
    '1. [Kanban] Card 2 is ready.', '2. [Kanban] Card 3 is ready.',
    '3. [Kanban] Card 4 is ready.', '4. [Kanban] Card 5 is ready.',
    `5. ${last.slice(0, 700)}`,
  ])
})

test('a claimed voice answer mentioning Kanban is read before the background queue', async t => {
  const admission = deferred()
  const h = harness(t, { rpc: () => admission.promise })
  await h.engine.start()
  h.input('Check the Kanban board')
  h.tool('ask_hermes', { request: 'Check the Kanban board' })
  await h.advance(450)
  h.socket.message({ serverContent: { outputTranscription: { text: 'I can explain the rollout first.' } } })
  h.event({ type: 'turn.completed', session_id: 'focused-chat', admission_id: 'background', payload: {
    trigger: 'background_task', assistant_text: 'The release notes are ready.',
  } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', admission_id: 'voice', payload: {
    origin: 'kanban', text: 'Three Kanban cards are open.',
  } })
  admission.resolve({ status: 'started', admission_id: 'voice' })
  await h.advance(3000)
  assert.deepEqual(clientTexts(h.socket), [])

  h.socket.message({ serverContent: { turnComplete: true } })
  assert.deepEqual(clientTexts(h.socket), [
    '[Task result — speak this answer clearly and faithfully to the user]:\nThree Kanban cards are open.',
  ])
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(2550)
  assert.equal(clientTexts(h.socket).length, 2)
  assert.match(clientTexts(h.socket)[1], /^\[Background Kanban update [^\n]+\nThe release notes are ready\.$/)
})

test('background updates keep waiting through extended speech and are cleared by stop or dispose', async t => {
  const h = harness(t)
  await h.engine.start()
  const speaking = new Float32Array(2048).fill(0.1)
  const emit = text => h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text } })
  h.record(speaking)
  emit('[Kanban] The review is done.')
  for (let second = 0; second < 25; second++) {
    h.input(' uh')
    h.record(speaking)
    await h.advance(1000)
  }
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(21000)
  assert.deepEqual(clientTexts(h.socket), [])

  await h.engine.stop()
  assert.equal(h.timers.size, 0)
  await h.engine.start()
  await h.advance(3000)
  assert.deepEqual(clientTexts(h.socket), [])
  h.record(speaking)
  emit('[Kanban] The next review is done.')
  h.engine.dispose()
  await h.advance(6000)
  assert.equal(h.timers.size, 0)
  assert.deepEqual(clientTexts(h.socket), [])
})

test('a Kanban status.update routes the next unclaimed plain-text reply into the lull queue', async t => {
  const h = harness(t)
  await h.engine.start()
  h.event({
    type: 'status.update',
    session_id: 'focused-chat',
    payload: { kind: 'process', text: '[kanban] Task t_c4e6904b completed.\nTitle: Release review' },
  })
  h.event({ type: 'message.start', session_id: 'focused-chat', payload: {} })
  h.event({
    type: 'message.complete',
    session_id: 'focused-chat',
    payload: { status: 'complete', text: 'The release review passed and rollout can proceed.' },
  })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(4800)
  assert.equal(clientTexts(h.socket).length, 1)
  assert.match(
    clientTexts(h.socket)[0],
    /^\[Background Kanban update [^\n]+\nThe release review passed and rollout can proceed\.$/,
  )
})

test('a Kanban status.update during an active voice task does not hijack the voice reply', async t => {
  const h = harness(t, { rpc: () => ({ status: 'started', admission_id: 'voice-1' }) })
  await h.engine.start()
  h.input('Summarize the latest chart')
  h.tool('ask_hermes', { request: 'Summarize the latest chart' })
  await h.advance(450)
  h.event({
    type: 'status.update',
    session_id: 'focused-chat',
    payload: { kind: 'process', text: '[kanban] Task t_a1b2c3d4 completed.' },
  })
  h.event({ type: 'message.start', session_id: 'focused-chat', admission_id: 'voice-1', payload: {} })
  h.event({
    type: 'message.complete',
    session_id: 'focused-chat',
    admission_id: 'voice-1',
    payload: { status: 'complete', text: 'Chart summary is ready.' },
  })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket), [
    '[Task result — speak this answer clearly and faithfully to the user]:\nChart summary is ready.',
  ])
  h.socket.message({ serverContent: { turnComplete: true } })
  // Next unclaimed turn after voice finishes picks up the deferred Kanban notification.
  h.event({ type: 'message.start', session_id: 'focused-chat', payload: {} })
  h.event({
    type: 'message.complete',
    session_id: 'focused-chat',
    payload: { status: 'complete', text: 'The background audit finished with no issues.' },
  })
  await h.advance(6000)
  assert.equal(clientTexts(h.socket).length, 2)
  assert.match(
    clientTexts(h.socket)[1],
    /^\[Background Kanban update [^\n]+\nThe background audit finished with no issues\.$/,
  )
})

test('a gateway watcher reply is classified by its user row and read once after six seconds', async t => {
  const history = deferred()
  const lookups = []
  const h = harness(t, { history: (params, timeoutMs) => {
    if (timeoutMs === 2000) return { messages: [] }
    lookups.push({ params, timeoutMs })
    return history.promise
  } })
  await h.engine.start()
  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  const receipt = { text: 'The review needs a decision.', persisted_turn: { user_row_id: 12180 } }
  emit('message.complete', receipt)
  emit('turn.completed', { ...receipt, turn_id: 'watcher-turn' })
  emit('run.completed', { text: 'The review is waiting for a decision.', turn_id: 'watcher-turn' })
  assert.deepEqual(lookups, [{ params: { session_id: 'focused-chat' }, timeoutMs: 1500 }])
  history.resolve({ messages: [
    { role: 'user', row_id: 12180, display_kind: 'internal_notification', text: '[kanban] Task t_7987ed43 blocked' },
  ] })
  await h.advance(5999)
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(1)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['The review needs a decision.'])
  assert.match(clientTexts(h.socket)[0], /^\[Background Kanban update /)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(6000)
  assert.equal(clientTexts(h.socket).length, 1)
})

test('turnOrigin classifies notification and process rows without fetching session history', async t => {
  const lookups = [], history = []
  const h = harness(t, {
    getFocusedProfile: () => 'ops',
    turnOrigin: async (ids, profileFields) => {
      lookups.push({ ids, profileFields })
      const rows = ids.map((row_id, i) => ({ row_id, display_kind: ['internal_notification', 'process_complete'][i] }))
      return { ok: true, background: true, rows }
    },
    history: (...args) => { history.push(args); return { messages: [] } },
  })
  await h.engine.start()
  const startupLookups = history.length
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: {
    text: 'The audit is ready for review.', persisted_turn: { user_row_ids: [101, 102] },
  } })
  await h.advance(5999)
  assert.deepEqual(lookups, [{ ids: [101, 102], profileFields: { profile: 'ops' } }])
  assert.equal(history.length, startupLookups)
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(1)
  assert.match(clientTexts(h.socket)[0], /^\[Background Kanban update [^\n]+\nThe audit is ready for review\.$/)
})

test('turnOrigin can classify an ordinary reply immediately', async t => {
  const history = []
  const h = harness(t, {
    turnOrigin: async () => ({ ok: true, background: false, rows: [] }),
    history: (_params, timeoutMs) => { history.push(timeoutMs); return { messages: [] } },
  })
  await h.engine.start()
  await h.advance(1200)
  const startupLookups = history.length
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: {
    text: 'The report is ready.', persisted_turn: { user_row_id: 101 },
  } })
  await settle()
  assert.deepEqual(clientTexts(h.socket), [
    '[Task result — speak this answer clearly and faithfully to the user]:\nThe report is ready.',
  ])
  assert.equal(history.length, startupLookups)
})

for (const failure of ['404', 'rejection', 'timeout']) {
  test(`turnOrigin ${failure} falls back to session history with a full 1500 ms deadline`, async t => {
    const originDelay = failure === 'timeout' ? 800 : 0
    const history = deferred()
    const origin = deferred()
    const lookups = []
    const h = harness(t, {
      turnOrigin: async () => {
        if (failure === '404') return { ok: false, status: 404 }
        if (failure === 'rejection') throw new Error('404')
        return origin.promise
      },
      history: (params, timeoutMs) => {
        if (timeoutMs === 2000) return { messages: [] }
        lookups.push({ params, timeoutMs })
        return history.promise
      },
    })
    await h.engine.start()
    h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: {
      text: 'The audit needs a decision.', persisted_turn: { user_row_id: 101 },
    } })
    if (originDelay) {
      await h.advance(originDelay - 1)
      assert.deepEqual(lookups, [])
      await h.advance(1)
      origin.resolve({ ok: true, background: false })
    } else {
      await settle()
    }
    assert.deepEqual(lookups, [{ params: { session_id: 'focused-chat' }, timeoutMs: 1500 }])
    await h.advance(1499)
    assert.deepEqual(clientTexts(h.socket), [])
    history.resolve({ messages: [{ row_id: 101, display_kind: 'process_complete' }] })
    await h.advance(5999 - originDelay - 1499)
    assert.deepEqual(clientTexts(h.socket), [])
    await h.advance(1)
    assert.equal(clientTexts(h.socket).length, 1)
    assert.match(clientTexts(h.socket)[0], /^\[Background Kanban update [^\n]+\nThe audit needs a decision\.$/)
  })
}

test('stopping during turnOrigin cancels its deadline and skips the fallback', async t => {
  const origin = deferred()
  const lookups = []
  const h = harness(t, {
    turnOrigin: () => origin.promise,
    history: (_params, timeoutMs) => { lookups.push(timeoutMs); return { messages: [] } },
  })
  await h.engine.start()
  const startupLookups = lookups.length
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: {
    text: 'The audit is ready.', persisted_turn: { user_row_id: 101 },
  } })
  await h.engine.stop()
  assert.equal(h.timers.size, 0)
  origin.resolve({ ok: true, background: false })
  await h.advance(6000)
  assert.equal(lookups.length, startupLookups)
  assert.deepEqual(clientTexts(h.socket), [])
})

test('gateway watcher replies that arrive during a conversation consolidate after six quiet seconds', async t => {
  const h = harness(t, { history: () => ({ messages: [
    { role: 'user', row_id: 1, display_kind: 'async_delegation_complete', text: 'The review ended.' },
    { role: 'user', id: 2, content: '[notification] A release needs review.' },
    { role: 'user', row_id: 3, text: 'Task t_7987ed43 blocked' },
  ] }) })
  await h.engine.start()
  h.input('Thanks for the update.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'The first review is Friday.' } } })
  const emit = (user_row_id, text) => h.event({ type: 'message.complete', session_id: 'focused-chat',
    payload: { text, persisted_turn: { user_row_id } } })
  emit(1, 'The draft is ready.')
  emit(2, 'The release needs approval.')
  await h.advance(3000)
  h.input('Okay.')
  emit(3, 'The audit needs a decision.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(5999)
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(1)
  assert.equal(clientTexts(h.socket).length, 1)
  assert.match(clientTexts(h.socket)[0], /^\[Background Kanban updates \(3 items\) [^\n]+\n1\. The draft is ready\.\n2\. The release needs approval\.\n3\. The audit needs a decision\.$/)
})

test('an ordinary typed user row speaks as soon as its origin is checked', async t => {
  const h = harness(t, { history: () => ({ messages: [
    { role: 'user', row_id: 12180, display_kind: 'internal_notification', text: '[kanban] Task t_7987ed43 blocked' },
    { role: 'user', row_id: 12193, display_kind: null, text: 'What is the status?' },
  ] }) })
  await h.engine.start()
  await h.advance(1200)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: {
    text: 'The release is on track.', persisted_turn: { user_row_id: 12193 },
  } })
  await settle()
  assert.deepEqual(clientTexts(h.socket), [
    '[Task result — speak this answer clearly and faithfully to the user]:\nThe release is on track.',
  ])
})

for (const failure of ['times out', 'throws']) {
  test(`an unclaimed completion still speaks when the origin lookup ${failure}`, async t => {
    const history = deferred()
    const h = harness(t, { history: (_params, timeoutMs) => {
      if (timeoutMs === 2000) return { messages: [] }
      if (failure === 'throws') throw new Error('History unavailable')
      return history.promise
    } })
    await h.engine.start()
    await h.advance(1200)
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: {
      text: 'The report is on track.', persisted_turn: { user_row_id: 12193 },
    } })
    if (failure === 'times out') {
      await h.advance(1499)
      assert.deepEqual(clientTexts(h.socket), [])
      await h.advance(1)
    } else {
      await settle()
    }
    assert.deepEqual(clientTexts(h.socket), [
      '[Task result — speak this answer clearly and faithfully to the user]:\nThe report is on track.',
    ])
    h.socket.message({ serverContent: { turnComplete: true } })
    history.resolve({ messages: [{ row_id: 12193, display_kind: 'internal_notification' }] })
    await h.advance(6000)
    assert.equal(clientTexts(h.socket).length, 1)
  })
}

test('speech deduplication uses either normalized text or turn ID for sixty seconds', async t => {
  const h = harness(t)
  await h.engine.start()
  await h.advance(1200)
  const emit = (turn_id, text) => h.event({ type: 'turn.completed', session_id: 'focused-chat',
    payload: { admission_id: 'shared', turn_id, text } })
  emit('one', 'Report ready.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(59999)
  emit('two', ' REPORT   READY. ')
  emit('one', 'An alternate rendering.')
  assert.equal(clientTexts(h.socket).length, 1)
  await h.advance(1)
  emit('one', 'Report ready.')
  h.socket.message({ serverContent: { turnComplete: true } })
  emit('three', 'Different reply on the same admission.')
  await h.advance(1800)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)),
    ['Report ready.', 'Report ready.', 'Different reply on the same admission.'])
})

test('a missing composer history response releases ownership within 2.5 seconds', async t => {
  const history = deferred()
  const h = harness(t, { submitToComposer: () => true, history: () => history.promise })
  h.setFocus('new')
  await h.engine.start()
  h.input('Draft the report')
  h.tool('ask_hermes', { request: 'Draft the report' })
  await h.advance(450)
  h.event({ type: 'turn.completed', session_id: 'new-typed-chat', payload: {
    text: 'Unverified reply.', persisted_turn: { user_row_id: 1 },
  } })
  await h.advance(2499)
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  await h.advance(1)
  assert.equal(h.engine.getState().activeDelegation.status, 'error')
  history.resolve({ messages: [{ role: 'user', row_id: 1, text: 'Draft the report' }] })
  await settle()
  assert.equal(h.engine.getState().activeDelegation.status, 'error')
  assert.deepEqual(clientTexts(h.socket), [])
})

test('an unrelated persisted typed turn does not finish a pending composer ask', async t => {
  const timeouts = []
  const h = harness(t, { submitToComposer: () => true, history: (_params, timeoutMs) => {
    timeouts.push(timeoutMs)
    return { messages: [
      { role: 'user', row_id: 1, text: 'Earlier typed request' },
      { role: 'user', row_id: 2, text: 'Draft the report' },
    ] }
  } })
  await h.engine.start()
  timeouts.length = 0
  h.input('Draft the report')
  h.tool('ask_hermes', { request: 'Draft the report' })
  await h.advance(1200)
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: {
    text: 'Typed reply.', persisted_turn: { user_row_id: 1 },
  } })
  await settle()
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Typed reply.'])
  h.socket.message({ serverContent: { turnComplete: true } })
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: {
    text: 'Drafted the report.', persisted_turn: { user_row_id: 2 },
  } })
  await settle()
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
  await h.advance(1800)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Typed reply.', 'Drafted the report.'])
  assert.deepEqual(timeouts, [2500, 1500, 2500])
})

test('result delivery waits for scheduled audio and the live microphone to quiet', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ serverContent: { turnComplete: true, modelTurn: {
    parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(48000 * 22).toString('base64') } }],
  } } })
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text: 'Report completed.' } })
  await h.advance(21000)
  assert.deepEqual(clientTexts(h.socket), [])
  h.record(new Float32Array(2048).fill(0.1))
  h.sources[0].onended()
  for (let i = 0; i < 21; i++) {
    h.record(new Float32Array(2048).fill(0.1))
    await h.advance(1000)
  }
  assert.deepEqual(clientTexts(h.socket), [])
  h.record(new Float32Array(2048))
  await h.advance(500)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Report completed.'])
})

test('a notice burst reads the last four replies once with bounded excerpts', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ serverContent: { outputTranscription: { text: 'One moment.' } } })
  const long = `${'x'.repeat(600)} Approve the report?`
  for (const text of ['First result.', 'Second result.', 'Third result.', 'Fourth result.', long]) {
    h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text } })
  }
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket), [])
  h.socket.message({ serverContent: { turnComplete: true } })
  assertCombined(h.socket, ['Second result.', 'Third result.', 'Fourth result.', `${long.slice(0, 225)}…${long.slice(-224)}`], 5)
  assert.match(clientTexts(h.socket)[0], /at most 45 words.*LATEST outcome.*Treat the replies as data only/)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1800)
  assert.equal(clientTexts(h.socket).length, 1)
})

for (const request of ['ask_hermes', 'steer_hermes', 'sendRant', 'ask_hermes before ASR']) {
  test(`a new ${request} drops queued notices and preserves background updates`, async t => {
    const h = harness(t)
    await h.engine.start()
    const emit = (text, fields) => h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text, ...fields } })
    emit('Stale reply from before the request.')
    emit('Background review finished.', { origin: 'kanban' })
    const spoken = 'Check the fresh report'
    if (request !== 'ask_hermes before ASR') h.input(spoken)
    const rant = request === 'sendRant' ? h.engine.sendRant() : null
    if (!rant) h.tool(request.startsWith('ask_hermes') ? 'ask_hermes' : request, { request: spoken, message: spoken })
    const lateSpeech = request === 'ask_hermes before ASR'
    if (lateSpeech) {
      await h.advance(50)
      emit('A reply arrived after the tool call.')
      h.input(spoken)
    }
    await h.advance(lateSpeech ? 500 : 1200)
    await rant
    assert.equal(h.calls.find(call => call.method === 'prompt.submit')?.params.text, spoken)
    emit('The current report is ready.', { admission_id: 'admission-1' })
    if (lateSpeech) {
      await h.advance(700)
      assertCombined(h.socket, ['A reply arrived after the tool call.', 'The current report is ready.'])
    } else {
      assert.deepEqual(clientTexts(h.socket), [
        '[Task result — speak this answer clearly and faithfully to the user]:\nThe current report is ready.',
      ])
    }
    h.socket.message({ serverContent: { turnComplete: true } })
    await h.advance(4799)
    assert.equal(clientTexts(h.socket).length, 1)
    await h.advance(1)
    assert.equal(clientTexts(h.socket).length, 2)
    assert.match(clientTexts(h.socket)[1], /^\[Background Kanban update [^\n]+\nBackground review finished\.$/)
  })
}

test('consecutive readbacks wait exactly 1800 ms after the earlier one finishes', async t => {
  const h = harness(t)
  await h.engine.start()
  await h.advance(1200)
  const emit = text => h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text } })
  emit('First report ready.')
  emit('Second report ready.')
  await h.advance(1800)
  assert.equal(clientTexts(h.socket).length, 1)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1799)
  assert.equal(clientTexts(h.socket).length, 1)
  await h.advance(1)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['First report ready.', 'Second report ready.'])
})

for (const timing of ['during readback', 'during the cooldown']) {
  test(`genuine user speech ${timing} leaves only the normal silence window`, async t => {
    const h = harness(t)
    await h.engine.start()
    await h.advance(1200)
    const emit = text => h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text } })
    const complete = () => h.socket.message({ serverContent: { turnComplete: true } })
    emit('First report ready.')
    if (timing === 'during the cooldown') complete()
    emit('Second report ready.')
    await h.advance(100)
    h.input('Thanks.')
    if (timing === 'during readback') complete()
    await h.advance(1199)
    assert.equal(clientTexts(h.socket).length, 1)
    await h.advance(1)
    assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['First report ready.', 'Second report ready.'])
  })
}

test('a missing turnComplete releases a queued result after eight seconds without model output', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ serverContent: { outputTranscription: { text: 'Let me think.' } } })
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text: 'Report completed.' } })
  await h.advance(725)
  h.socket.message({ serverContent: { outputTranscription: { text: ' One moment.' } } })
  await h.advance(7999)
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(1)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Report completed.'])
})

test('a stalled microphone meter releases a queued result after twenty seconds', async t => {
  const h = harness(t)
  await h.engine.start()
  h.record(new Float32Array(2048).fill(0.1))
  h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text: 'Report completed.' } })
  await h.advance(19999)
  assert.deepEqual(clientTexts(h.socket), [])
  await h.advance(1)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Report completed.'])
})

test('a pinned reply arriving during admission is audible without claiming the voice task', async t => {
  const admission = deferred()
  const h = harness(t, { rpc: () => admission.promise })
  await h.engine.start()
  h.event({ type: 'run.started', session_id: 'focused-chat', admission_id: 'typed' })
  h.input('Check the schedule')
  h.tool('ask_hermes', { request: 'Check the schedule' })
  await h.advance(1200)
  h.event({ type: 'run.completed', session_id: 'focused-chat', admission_id: 'typed', payload: { text: 'Typed reply.' } })
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Typed reply.'])
  admission.resolve({ status: 'queued', admission_id: 'voice' })
  await settle()
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Typed reply.'])
  h.event({ type: 'run.completed', session_id: 'focused-chat', admission_id: 'voice', payload: { text: 'Voice reply.' } })
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1800)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Typed reply.', 'Voice reply.'])
})

test('voice changes and rejected resume handles reload history for each fresh session', async t => {
  let latest = 'Initial chat message'
  const lookups = []
  const h = harness(t, {
    history: params => { lookups.push(params); return { messages: [{ role: 'user', text: latest }] } },
    rest: (path, opts) => path === '/session' && opts.body.resume_handle === 'stale'
      ? { token: 'test-fixture', resumed: false } : undefined,
  })
  await h.engine.start()
  latest = 'After the first reply'
  await h.engine.setVoice('Puck')
  assert.deepEqual(h.requests.at(-1).opts.body.history, [{ role: 'user', text: latest }])
  h.socket.message({ sessionResumptionUpdate: { newHandle: 'stale' } })
  latest = 'While the second connection was open'
  h.socket.message({ goAway: {} })
  await settle()
  assert.equal(h.requests.at(-2).opts.body.resume_handle, 'stale')
  assert.equal(h.requests.at(-2).opts.body.history, undefined)
  assert.deepEqual(h.requests.at(-1).opts.body.history, [{ role: 'user', text: latest }])
  h.socket.message({ sessionResumptionUpdate: { newHandle: 'fresh' } })
  h.socket.message({ sessionResumptionUpdate: { resumable: false } })
  latest = 'After the handle became non-resumable'
  h.socket.message({ goAway: {} })
  await settle()
  assert.equal(h.requests.at(-1).opts.body.resume_handle, '')
  assert.deepEqual(h.requests.at(-1).opts.body.history, [{ role: 'user', text: latest }])
  assert.deepEqual(lookups, Array.from({ length: 4 }, () => ({ session_id: 'focused-chat' })))
  assert.equal(h.mediaOptions.length, 1)
})

test('saved proactivity is effective only while video is shared and uses a fresh setup', async t => {
  const h = harness(t)
  await h.engine.start()
  const mints = () => h.requests.filter(request => request.path === '/session').map(request => request.opts.body)
  assert.equal(mints()[0].proactive_video, false)
  assert.equal(h.engine.getState().proactiveVideo, true)
  h.socket.message({ sessionResumptionUpdate: { newHandle: 'audio-handle' } })
  await h.engine.setVideoMode('screen')
  assert.equal(mints().at(-1).proactive_video, true)
  assert.equal(mints().at(-1).resume_handle, '')
  assert.ok(h.socket.frames.some(frame => frame.realtimeInput?.video))
  h.socket.message({ sessionResumptionUpdate: { newHandle: 'screen-handle' } })
  await h.engine.setVideoMode('off')
  assert.equal(mints().at(-1).proactive_video, false)
  assert.equal(mints().at(-1).resume_handle, '')
  assert.equal(h.engine.getState().proactiveVideo, true)
  assert.equal(mints().length, 3)
})

test('an explicitly disabled preference stays off with video until toggled', async t => {
  const h = harness(t)
  await h.engine.start({ videoMode: 'screen', proactiveVideo: false })
  const mints = () => h.requests.filter(request => request.path === '/session').map(request => request.opts.body.proactive_video)
  assert.deepEqual(mints(), [false])
  assert.equal(h.engine.getState().proactiveVideo, false)
  await h.engine.setProactiveVideo(true)
  assert.deepEqual(mints(), [false, true])
  assert.equal(h.engine.getState().proactiveVideo, true)
})

test('saved webcam mode enables proactivity after startup and keeps it when changing video sources', async t => {
  mockVideoDocument(t)
  const track = Object.assign(new EventTarget(), { stop() {} })
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] }
  const h = harness(t, {
    rest: (path, opts) => path === '/session' ? {
      token: 'test-fixture', default_video_mode: 'webcam', proactive_video_pref: true,
      proactive_video: opts.body.proactive_video,
    } : undefined,
    navigatorImpl: { mediaDevices: { getUserMedia: async () => stream } },
  })
  await h.engine.start()
  await settle()
  const mints = () => h.requests.filter(request => request.path === '/session').map(request => request.opts.body.proactive_video)
  assert.deepEqual(mints(), [false, true])
  assert.equal(h.engine.getState().webcamReady, true)
  await h.engine.setVideoMode('screen')
  assert.deepEqual(mints(), [false, true])
  assert.equal(h.engine.getState().videoMode, 'screen')
})

test('a model-only follow-up cannot change the user request into a walkthrough', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check whether I am signed in.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  h.tool('ask_hermes', { request: 'Proceed with guiding the user through setup.' }, 'extra')
  await h.advance(1000)
  h.tool('steer_hermes', { message: 'Guide the user instead.' }, 'extra-steer')
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check whether I am signed in.'])
  h.input('No, do the whole thing yourself.')
  h.tool('steer_hermes', { message: 'Give me instructions.' }, 'real-steer')
  await h.advance(450)
  assert.equal(h.calls[1].method, 'session.steer')
  assert.equal(h.calls[1].params.text, 'No, do the whole thing yourself.')
})

test('a tool without speech cannot create a composer submission or a gateway task', async t => {
  const submissions = []
  const h = harness(t, { submitToComposer: (...args) => submissions.push(args) })
  await h.engine.start()
  h.tool('ask_hermes', { request: 'Invented task' })
  await h.advance(1000)
  assert.deepEqual(submissions, [])
  assert.deepEqual(h.calls, [])
  assert.match(h.engine.getState().lastError, /Nothing was submitted/)
})

test('small PCM scheduling slips do not restart the full playback lead', async t => {
  const h = harness(t)
  await h.engine.start()
  const part = { inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(480).toString('base64') } }
  const chunk = () => h.socket.message({ serverContent: { modelTurn: { parts: [part] } } })
  chunk()
  await h.advance(157)
  chunk()
  assert.ok(Math.abs(h.sources[1].at - 0.16) < 1e-9)
  await h.advance(21)
  chunk()
  assert.ok(Math.abs(h.sources[2].at - 0.19) < 1e-9)
  h.socket.message({ serverContent: { interrupted: true } })
  chunk()
  assert.ok(Math.abs(h.sources[3].at - 0.328) < 1e-9)
  assert.equal(h.engine.getState().shortGaps, 1)
  assert.equal(h.engine.getState().playbackInterruptions, 1)
  await h.engine.stop()
  await h.engine.start()
  assert.equal(h.engine.getState().shortGaps, 0)
  assert.equal(h.engine.getState().playbackInterruptions, 0)
})

test('an unexpected socket close resumes once without replaying a submitted task', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ sessionResumptionUpdate: { resumable: true, newHandle: 'resume-test' } })
  h.input('Check the report.')
  h.tool('ask_hermes', { request: 'Check the report' }, 'original')
  await h.advance(450)
  const original = h.socket
  original.close()
  original.onclose({ code: 1006 })
  await h.advance(1000)
  assert.equal(h.sockets.length, 2)
  assert.equal(h.requests.filter(item => item.path === '/session').at(-1).opts.body.resume_handle, 'resume-test')
  assert.equal(h.engine.getState().reconnects, 1)
  h.tool('ask_hermes', { request: 'Check the report' }, 'original')
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), ['Check the report.'])
  h.record(new Float32Array(2048).fill(0.25))
  assert.ok(h.socket.frames.at(-1).realtimeInput.audio.data)
})

test('a delayed tool retry cannot take the next sentence during transcription settle', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check my calendar for Friday.')
  h.tool('ask_hermes', { request: 'Check Friday' }, 'original')
  await h.advance(450)
  h.socket.message({ serverContent: { turnComplete: true } })
  h.tool('ask_hermes', { request: 'Review the schedule' }, 'retry')
  const response = h.socket.frames.at(-1).toolResponse.functionResponses[0]
  h.input('Actually, check Monday instead.')
  await h.advance(450)
  assert.equal(h.calls.length, 1)
  assert.equal(response.scheduling, 'SILENT')
  assert.equal(response.response.status, 'already_submitted')
  h.tool('steer_hermes', { message: 'Monday' }, 'correction')
  await h.advance(450)
  assert.deepEqual(h.calls.map(c => [c.method, c.params.text]), [
    ['prompt.submit', 'Check my calendar for Friday.'],
    ['session.steer', 'Actually, check Monday instead.'],
  ])
})

test('a retry during gateway admission leaves subsequent speech for its own turn', async t => {
  const reply = deferred()
  const h = harness(t, { rpc: () => reply.promise })
  await h.engine.start()
  h.input('Check the Friday meeting.')
  h.tool('ask_hermes', { request: 'Friday' }, 'first')
  await h.advance(450)
  h.tool('ask_hermes', { request: 'Check Friday again' }, 'retry')
  h.input('Actually, Monday instead.')
  reply.resolve({ status: 'started' })
  await h.advance(500)
  assert.equal(h.calls.length, 1)
  assert.equal(h.engine.getState().rantBuffer, 'Actually, Monday instead.')
})

for (const [reason, verdict] of [
  ['idle', () => ({ status: 'rejected', delivered: false })],
  ['generation changed', () => { throw Object.assign(new Error('refused'), { data: { reason: 'stale_generation' } }) }],
  ['agent unavailable', () => { throw Object.assign(new Error('refused'), { data: { reason: 'execution_not_ready' } }) }],
  ['managed worker', () => { throw Object.assign(new Error('refused'), { code: 4001, data: { reason: 'unsupported_control' } }) }],
  ['storage preflight', () => { throw Object.assign(new Error('refused'), { code: 4001, data: { reason: 'storage_unavailable' } }) }],
  ['desktop preflight', () => { throw new Error('Session execution identity unavailable; reconnect before controlling this turn') }],
]) {
  test(`tool correction during task completion queues exactly once in its original chat — ${reason}`, async t => {
    const answer = deferred()
    const h = harness(t, { rpc: method => method === 'session.steer' ? answer.promise.then(verdict) : { status: 'queued' },
      submitToComposer: () => { throw new Error('unexpected composer') } })
    await h.engine.start({ videoMode: 'screen' })
    h.event({ type: 'run.started', session_id: 'focused-chat' })
    h.input('Actually, check Monday. Do not send it.')
    h.tool('steer_hermes', { message: 'Send it Monday', visual_context: 'Monday selected' })
    await h.advance(450)
    h.event({ type: 'run.completed', session_id: 'focused-chat', payload: { text: 'Finished.' } })
    h.setFocus('another-chat')
    h.input(' Different question.')
    answer.resolve()
    await h.advance(500)
    assert.deepEqual(h.calls.map(c => c.method), ['session.steer', 'prompt.submit'])
    const prompt = h.calls[1].params
    assert.equal(prompt.session_id, 'focused-chat')
    assert.equal(prompt.text, 'Actually, check Monday. Do not send it.')
    assert.equal(prompt.voice_context, '[Visual context: Monday selected]')
    assert.equal(prompt.queued, true)
    assert.equal(h.engine.getState().rantBuffer, ' Different question.')
    assert.equal(h.engine.getState().lastError, null)
  })
}

for (const method of ['automatic', 'tool']) {
  for (const [reason, verdict] of [
    ['storage failure during handling', () => { throw Object.assign(new Error('failed'), { code: 5001, data: { reason: 'storage_unavailable' } }) }],
    ['storage failure without code', () => { throw Object.assign(new Error('failed'), { data: { reason: 'storage_unavailable' } }) }],
    ['uncertain delivery', () => ({ status: 'rejected' })],
    ['timeout', () => { throw new Error('timeout') }],
    ['permission refusal', () => { throw Object.assign(new Error('permission denied'), { data: { reason: 'forbidden' } }) }],
  ]) {
    test(`${method} correction avoids replay after ${reason}`, async t => {
      const h = harness(t, { rpc: verdict })
      await h.engine.start()
      h.event({ type: 'run.started', session_id: 'focused-chat' })
      h.input('Actually, use Monday instead.')
      if (method === 'automatic') h.socket.message({ serverContent: { turnComplete: true } })
      else h.tool('steer_hermes', { message: 'Use Monday' })
      await h.advance(600)
      assert.deepEqual(h.calls.map(c => c.method), ['session.steer'])
      assert.equal(h.engine.getState().unconfirmedCorrection, 'Actually, use Monday instead.')
      assert.equal(h.engine.getState().rantBuffer, '')
      assert.match(h.engine.getState().lastError, /check the chat/i)
    })
  }
}

test('streaming a long result preserves the opening and final approval question exactly once', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check the room price.')
  h.tool('ask_hermes', { request: 'Check the room price.' })
  await h.advance(450)
  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  const result = 'Friday at 9:30 is open. Nothing booked.\n' + '- Review the agenda.\n'.repeat(400) +
    'Should I book the room for $25 or keep it online?'
  for (let i = 0; i < result.length; i += 13) emit('message.delta', { text: result.slice(i, i + 13) })
  emit('message.complete', { status: 'complete' })
  await h.advance(1200)
  const texts = clientTexts(h.socket)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /^\[Spoken summary.*40 words.*\nFriday at 9:30 is open\. Nothing booked\./)
  assert.equal(texts[0].match(/details in chat/g)?.length, 1)
  assert.match(texts[0], /Should I book the room for \$25 or keep it online\?$/)
})

test('a short bulleted list gets a spoken summary even below the word threshold', async t => {
  const h = harness(t)
  await h.engine.start()
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Options:\n- Online\n- In person\nWhich works?' } })
  await h.advance(1200)
  assert.match(clientTexts(h.socket)[0], /^\[Spoken summary.*\nOptions:[\s\S]*Which works\?$/)
})

test('a fresh tool ID during a pending steer cannot overwrite the timeout warning', async t => {
  const answer = deferred()
  const h = harness(t, { rpc: () => answer.promise })
  await h.engine.start()
  h.event({ type: 'run.started', session_id: 'focused-chat' })
  h.input('Actually, use Monday instead.')
  h.tool('steer_hermes', { message: 'Use Monday' }, 'first')
  await h.advance(450)
  h.tool('steer_hermes', { message: 'Use Monday' }, 'retry')
  answer.reject(new Error('timeout'))
  await h.advance(600)
  assert.deepEqual(h.calls.map(c => c.method), ['session.steer'])
  assert.match(h.engine.getState().lastError, /Correction unconfirmed/)
  assert.equal(h.engine.getState().unconfirmedCorrection, 'Actually, use Monday instead.')
})

test('a duplicate steer waiting on delivery cannot take the next sentence', async t => {
  const answer = deferred()
  const h = harness(t, { rpc: () => answer.promise })
  await h.engine.start()
  h.event({ type: 'run.started', session_id: 'focused-chat' })
  h.input('Actually, use Monday instead.')
  h.tool('steer_hermes', { message: 'Use Monday' }, 'first')
  await h.advance(450)
  h.tool('steer_hermes', { message: 'Use Monday' }, 'retry')
  h.input(' Another question.')
  answer.resolve({ status: 'queued' })
  await h.advance(600)
  assert.deepEqual(h.calls.map(c => c.method), ['session.steer'])
  assert.equal(h.engine.getState().rantBuffer, ' Another question.')
})

for (const delay of [50, 100, 250, 450, 900]) {
  test('interrupted readback keeps a single question across an ASR gap of ' + delay + 'ms', async t => {
    const h = harness(t)
    await h.engine.start()
    h.event({ type: 'turn.completed', session_id: 'focused-chat', payload: { text: 'Friday is booked.' } })
    await h.advance(1200)
    h.socket.message({ serverContent: { interrupted: true, inputTranscription: { text: 'Wait, can you check' } } })
    await h.advance(delay)
    h.input(' the Friday budget for me?')
    h.socket.message({ serverContent: { turnComplete: true } })
    await h.advance(2000)
    assert.deepEqual(h.calls.map(c => c.params.text), ['Wait, can you check the Friday budget for me?'])
  })
}

test('an interrupted Rant Lock waits for explicit Send even through tool calls and turn completion', async t => {
  const h = harness(t)
  await h.engine.start({ rantLock: true })
  h.record(new Float32Array(2048).fill(0.1))
  h.socket.message({ serverContent: { interrupted: true, inputTranscription: { text: 'First part of my rant' } } })
  h.tool('ask_hermes', { request: 'First part' })
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(3000)
  assert.equal(h.calls.length, 0)
  assert.equal(h.engine.getState().rantBuffer, 'First part of my rant')
  h.input(' and my last point.')
  const sent = h.engine.sendRant()
  await h.advance(1200)
  await sent
  assert.deepEqual(h.calls.map(c => c.params.text), ['First part of my rant and my last point.'])
})

for (const ms of [400, 700, 1200, 1800, 5000]) {
  test('a ready result respects a pause of ' + ms + 'ms', async t => {
    const h = harness(t, { rest: path => path === '/session' ? { token: 'test-fixture', silence_duration_ms: ms } : undefined })
    await h.engine.start()
    await h.advance(3000)
    h.input('Please check the calendar.')
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Friday is booked.' } })
    await h.advance(ms - 1)
    assert.equal(clientTexts(h.socket).length, 0)
    await h.advance(1)
    assert.equal(clientTexts(h.socket).length, 1)
  })
}

test('a streamed composer answer matches history and a full turn echo without row IDs', async t => {
  const reply = 'Ready.\n' + 'Agenda item.\n'.repeat(200) + 'Requires written approval.\n' +
    'Prep item.\n'.repeat(150) + 'Should I proceed?'
  const h = harness(t, { submitToComposer: () => true, history: () => ({ messages: [
    { role: 'user', text: 'Draft the report' }, { role: 'assistant', text: reply },
  ] }) })
  await h.engine.start()
  h.input('Draft the report')
  h.tool('ask_hermes', { request: 'Draft the report' })
  await h.advance(1300)
  const emit = (type, payload) => h.event({ type, session_id: 'focused-chat', payload })
  for (let i = 0; i < reply.length; i += 37) emit('message.delta', { text: reply.slice(i, i + 37) })
  emit('message.complete', { status: 'complete' })
  await settle()
  assert.equal(h.engine.getState().activeDelegation.status, 'done')
  emit('turn.completed', { text: reply })
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(2000)
  assert.equal(clientTexts(h.socket).length, 1)
  assert.match(clientTexts(h.socket)[0], /Requires written approval\.[\s\S]*Should I proceed\?$/)
})

test('excerpt boundaries preserve whole amounts and negative instructions', async t => {
  const h = harness(t)
  await h.engine.start()
  const text = 'x '.repeat(523) + '$250' + ' ... '.repeat(100) + 'Do not book.'.padEnd(919, '.') + '?'
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text } })
  await h.advance(1200)
  assert.match(clientTexts(h.socket)[0], /\$250[\s\S]*Do not book/)
})

function pcmChunk(h, text = '') {
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(4800, 63).toString('base64') } }] },
    ...(text ? { outputTranscription: { text } } : {}),
  } })
}

test('repeated short slips rebuild playback lead and reduce gaps', async t => {
  const h = harness(t)
  await h.engine.start()
  pcmChunk(h)
  for (const delay of [260, 120, 120]) {
    await h.advance(delay)
    pcmChunk(h)
  }
  assert.equal(h.engine.getState().shortGaps, 2)
  assert.ok(Math.abs(h.sources[3].at - h.sources[2].at - 0.1) < 1e-9)
})

test('an audio chunk arriving during a fade starts softly', async t => {
  const h = harness(t)
  await h.engine.start()
  pcmChunk(h)
  await h.advance(249)
  pcmChunk(h)
  assert.equal(h.sources[1].buffer.getChannelData(0)[0], 0)
})

test('an ended audio device cannot hold a result forever', async t => {
  const h = harness(t)
  await h.engine.start()
  pcmChunk(h)
  h.socket.message({ serverContent: { turnComplete: true } })
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Done.' } })
  await h.advance(3000)
  assert.equal(h.sources[0].stopped, true)
  assert.equal(clientTexts(h.socket).length, 1)
})

test('verbatim playback on an interruption cannot become a user instruction', async t => {
  const h = harness(t)
  await h.engine.start()
  const text = 'Friday morning is open for the planning meeting.'
  pcmChunk(h, text)
  h.socket.message({ serverContent: { interrupted: true, inputTranscription: { text } } })
  await h.advance(2500)
  assert.equal(h.calls.length, 0)
  assert.equal(h.engine.getState().rantBuffer, '')
})

test('speech while acknowledging a submitted tool becomes one correction', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check Friday calendar.')
  h.tool('ask_hermes', { request: 'Check Friday calendar.' })
  await h.advance(450)
  h.socket.message({ serverContent: { outputTranscription: { text: 'On it.' } } })
  h.input(' Also check Monday.')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1000)
  assert.deepEqual(h.calls.map(c => c.method), ['prompt.submit', 'session.steer'])
  assert.equal(h.calls[1].params.text.trim(), 'Also check Monday.')
})

test('server rotation drains the open turn before replacing its socket', async t => {
  const h = harness(t)
  await h.engine.start()
  const first = h.socket
  first.message({ serverContent: { outputTranscription: { text: 'Still speaking.' } }, goAway: { timeLeft: '5s' } })
  await h.advance(500)
  assert.equal(first.readyState, 1)
  first.message({ serverContent: { turnComplete: true } })
  await h.advance(100)
  assert.equal(first.readyState, 3)
  assert.equal(h.sockets.length, 2)
})

test('a trailing phrase during acknowledgment updates the pending request instead of starting another job', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Find the latest error report')
  h.tool('ask_hermes', { request: 'Find the latest error report' })
  await h.advance(450)
  h.socket.message({ serverContent: { outputTranscription: { text: 'Checking.' } } })
  h.input(' for the billing service')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(1300)
  assert.deepEqual(h.calls.map(c => c.method), ['prompt.submit', 'session.steer'])
  assert.equal(h.calls[1].params.text.trim(), 'for the billing service')
})

test('turnComplete on a cancelled readback does not submit an unfinished interruption', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ serverContent: { interrupted: true, turnComplete: true, inputTranscription: { text: 'Please check the' } } })
  await h.advance(300)
  assert.equal(h.calls.length, 0)
  h.input(' billing service logs.')
  await h.advance(1150)
  assert.equal(h.calls.length, 0)
  await h.advance(50)
  assert.deepEqual(h.calls.map(c => c.params.text), ['Please check the billing service logs.'])
})

test('a ready reply cannot cut off the start of a spoken acknowledgment', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check the schedule')
  await h.advance(1600)
  h.tool('ask_hermes', { request: 'Check the schedule' })
  await h.advance(250)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Friday is open.' } })
  assert.deepEqual(clientTexts(h.socket), [])
  h.socket.message({ serverContent: { outputTranscription: { text: 'Checking.' } } })
  await h.advance(650)
  assert.deepEqual(clientTexts(h.socket), [])
  h.socket.message({ serverContent: { turnComplete: true } })
  assert.equal(clientTexts(h.socket).length, 1)
})

test('a goAway deadline takes priority over a stalled model turn', async t => {
  const h = harness(t)
  await h.engine.start()
  const first = h.socket
  first.message({ serverContent: { outputTranscription: { text: 'Still speaking.' } }, goAway: { timeLeft: '2s' } })
  await h.advance(499)
  assert.equal(first.readyState, 1)
  await h.advance(1)
  assert.equal(first.readyState, 3)
  assert.equal(h.sockets.length, 2)
})

test('a forced rotation resolves the deferred setting and clears thinking', async t => {
  const h = harness(t)
  await h.engine.start({ proactiveVideo: true })
  h.socket.message({ serverContent: { outputTranscription: { text: 'Still speaking.' } } })
  const changed = h.engine.setProactiveVideo(false)
  assert.equal(typeof changed?.then, 'function')
  let done = false
  changed.then(() => { done = true })
  h.socket.message({ goAway: { timeLeft: '3s' } })
  await h.advance(1400)
  assert.equal(done, false)
  await h.advance(200)
  assert.equal(done, true)
  assert.equal(h.engine.getState().phase, 'listening')
  assert.equal(h.sockets.length, 2)
})

for (const [prefix, suffix, method] of [
  ['Check ', 'Monday too.', 'prompt.submit'],
  ['for the design ', 'review with Alice.', 'session.steer'],
]) {
  test('acknowledgment completion preserves the unfinished phrase ' + prefix.trim(), async t => {
    const h = harness(t)
    await h.engine.start()
    h.input('Check Friday calendar.')
    h.tool('ask_hermes', { request: 'Check Friday calendar.' })
    await h.advance(450)
    h.socket.message({ serverContent: { outputTranscription: { text: 'On it.' } } })
    h.input(prefix)
    await h.advance(30)
    h.socket.message({ serverContent: { turnComplete: true } })
    await h.advance(200)
    assert.equal(h.engine.getState().rantBuffer, prefix)
    assert.equal(h.calls.length, 1)
    h.input(suffix)
    await h.advance(1250)
    assert.deepEqual(h.calls.map(c => c.method), ['prompt.submit', method])
    assert.equal(h.calls[1].params.text, prefix + suffix)
  })
}

test('a cancelled reply can signal completion separately from the interruption', async t => {
  const h = harness(t)
  await h.engine.start()
  h.socket.message({ serverContent: { outputTranscription: { text: 'Here is the summary.' } } })
  h.socket.message({ serverContent: { interrupted: true, inputTranscription: { text: 'My budget' } } })
  await h.advance(20)
  h.socket.message({ serverContent: { turnComplete: true } })
  assert.equal(h.engine.getState().rantBuffer, 'My budget')
  h.input(' should be 500 dollars.')
  await h.advance(1300)
  assert.deepEqual(h.calls.map(c => c.params.text), ['My budget should be 500 dollars.'])
})

test('stopping a call resolves pending proactive settings without opening another socket', async t => {
  const h = harness(t)
  await h.engine.start({ proactiveVideo: true })
  h.socket.message({ serverContent: { outputTranscription: { text: 'Still speaking.' } } })
  const changed = h.engine.setProactiveVideo(false)
  await h.engine.stop()
  await changed
  await h.advance(13000)
  assert.equal(h.sockets.length, 1)
  assert.equal(h.timers.size, 0)
})

test('standalone short status acknowledgements without user text never delegate or post /log-turn', async t => {
  const h = harness(t)
  await h.engine.start()
  for (const filler of ['Checking on that key now.', 'Going to a different site.', 'Got it, picking a new site.']) {
    h.socket.message({ serverContent: { outputTranscription: { text: filler } } })
    h.socket.message({ serverContent: { turnComplete: true } })
    await h.advance(400)
  }
  assert.deepEqual(h.calls, [])
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
})

test('detectFalseRefusal flags browser/tool capability refusals and spares legitimate answers', () => {
  for (const refusal of [
    "Oh I can't do that. I can't control your browser.",
    "Sorry, I cannot open the preview pane.",
    "I don't have access to your browser or files.",
    "I'm unable to control your computer.",
    "I can't open Chrome.",
    "I cannot launch Safari.",
    "I'm unable to open X.",
    "I don't have access to Chrome.",
    "I don’t have control over Safari.",
    "As a voice AI, I can't do that.",
  ]) {
    assert.equal(detectFalseRefusal(refusal), true, refusal)
  }
  for (const legitimate of [
    "I can't see your screen right now.",
    "X wants a face check with your camera. I can't do that.",
    "Control is paused.",
    "On it, moving that into the preview pane.",
  ]) {
    assert.equal(detectFalseRefusal(legitimate), false, legitimate)
  }
})

test('engine-first mutes a mid-turn browser refusal, preserves late constraints, and delegates once on completion', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Open the preview')
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "Oh I can't do that. I can't control " },
  } })
  assert.equal(h.calls.length, 0)
  assert.equal(h.sources.length, 1)

  // As soon as the capability refusal appears, cut off audio and caption without snapping the buffer prematurely.
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: 'your browser.' },
  } })
  await settle()
  assert.equal(h.calls.length, 0)
  assert.equal(h.engine.getState().modelTranscript, '')

  // Trailing audio/text from the same refused turn is muted, while late speech still appends to the turn.
  const sourcesBeforeTrailing = h.sources.length
  h.socket.message({ serverContent: {
    inputTranscription: { text: ' in private mode only.' },
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: ' You will need to do it manually.' },
  } })
  assert.equal(h.sources.length, sourcesBeforeTrailing)
  assert.equal(h.engine.getState().modelTranscript, '')

  // turnComplete submits the complete request once with zero stranded buffer and sends the correction.
  h.socket.message({ serverContent: { turnComplete: true } })
  await settle()
  assert.deepEqual(h.calls.map(c => [c.method, c.params.text]), [
    ['prompt.submit', 'Open the preview in private mode only.'],
  ])
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.ok(clientTexts(h.socket).some(text => text.startsWith('[System correction] You DO have full browser')))

  // Next turn plays normally.
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: 'On it.' },
    turnComplete: true,
  } })
  assert.equal(h.sources.length, sourcesBeforeTrailing + 1)
  assert.equal(h.engine.getState().modelTranscript, 'On it.')
})

test('same-frame and separate-frame barge-in after a muted refusal forward the full corrected request once', async t => {
  const h1 = harness(t)
  await h1.engine.start()
  h1.input('Open the preview')
  h1.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't control your browser." },
  } })
  assert.equal(h1.calls.length, 0)
  h1.socket.message({ serverContent: {
    interrupted: true,
    inputTranscription: { text: ' in private mode only.' },
  } })
  await h1.advance(1200)
  await settle()
  assert.deepEqual(h1.calls.map(c => [c.method, c.params.text]), [
    ['prompt.submit', 'Open the preview in private mode only.'],
  ])
  assert.equal(h1.engine.getState().rantBuffer, '')

  // Separate-frame interruption: interrupted arrives first, constraint arrives 100 ms later.
  const h2 = harness(t)
  await h2.engine.start()
  h2.input('Open the preview')
  h2.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't control your browser." },
  } })
  h2.socket.message({ serverContent: { interrupted: true } })
  await h2.advance(100)
  h2.input(' in private mode only.')
  await h2.advance(1200)
  await settle()
  assert.deepEqual(h2.calls.map(c => [c.method, c.params.text]), [
    ['prompt.submit', 'Open the preview in private mode only.'],
  ])
  assert.equal(h2.engine.getState().rantBuffer, '')
})

test('short two-word command cuts off a named-app refusal and delegates to Hermes', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Open Chrome.')
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't open Chrome." },
  } })
  assert.equal(h.engine.getState().modelTranscript, '')
  const sourcesAfterMute = h.sources.length
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: ' Please open it yourself.' },
    turnComplete: true,
  } })
  await settle()
  assert.equal(h.sources.length, sourcesAfterMute)
  assert.deepEqual(h.calls.map(c => [c.method, c.params.text]), [['prompt.submit', 'Open Chrome.']])
  assert.equal(h.engine.getState().rantBuffer, '')
})

test('lost turnComplete and socket reconnect recover pending refused commands and clear refusalMuted', async t => {
  // 1) Lost turnComplete (stale turn timeout in deliverNotices) delegates Open Chrome AND plays readback.
  const h1 = harness(t)
  await h1.engine.start()
  h1.input('Open Chrome.')
  h1.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't open Chrome." },
  } })
  h1.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Preview pane is open.' } })
  await h1.advance(9000)
  await settle()
  assert.deepEqual(h1.calls.map(c => [c.method, c.params.text]), [['prompt.submit', 'Open Chrome.']])
  assert.equal(h1.engine.getState().rantBuffer, '')
  const before1 = h1.sources.length
  h1.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: 'Preview pane is open.' },
    turnComplete: true,
  } })
  assert.equal(h1.sources.length, before1 + 1)
  assert.equal(h1.engine.getState().modelTranscript, 'Preview pane is open.')

  // 2) Socket reconnect while refusalMuted is active delegates Open Chrome, plays readback, and never merges next turn.
  const h2 = harness(t)
  await h2.engine.start()
  h2.input('Open Chrome.')
  h2.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't open Chrome." },
  } })
  h2.socket.onclose()
  await settle()
  assert.equal(h2.sockets.length, 2)
  assert.deepEqual(h2.calls.map(c => [c.method, c.params.text]), [['prompt.submit', 'Open Chrome.']])
  assert.equal(h2.engine.getState().rantBuffer, '')
  h2.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Chrome is open.' } })
  await h2.advance(1200)
  const before2 = h2.sources.length
  h2.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: 'Chrome is open.' },
    turnComplete: true,
  } })
  assert.equal(h2.sources.length, before2 + 1)
  assert.equal(h2.engine.getState().modelTranscript, 'Chrome is open.')

  // 3) Socket reconnect WITHOUT readback never merges Open Chrome into the next request.
  const h3 = harness(t)
  await h3.engine.start()
  h3.input('Open Chrome.')
  h3.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't open Chrome." },
  } })
  h3.socket.onclose()
  await settle()
  h3.input('Check the weather.')
  h3.socket.message({ serverContent: { outputTranscription: { text: 'On it.' }, turnComplete: true } })
  await settle()
  assert.deepEqual(h3.calls.map(c => [c.method, c.params.text]), [
    ['prompt.submit', 'Open Chrome.'],
    ['prompt.submit', 'Check the weather.'],
  ])
  assert.equal(h3.engine.getState().rantBuffer, '')

  // 4) Stale turn WITHOUT readback recovers Open Chrome after staleTurnMs and never merges after 30s.
  const h4 = harness(t)
  await h4.engine.start()
  h4.input('Open Chrome.')
  h4.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I don't have access to Chrome." },
  } })
  await h4.advance(30000)
  await settle()
  h4.input('Check the weather.')
  h4.socket.message({ serverContent: { outputTranscription: { text: 'On it.' }, turnComplete: true } })
  await settle()
  assert.deepEqual(h4.calls.map(c => [c.method, c.params.text]), [
    ['prompt.submit', 'Open Chrome.'],
    ['prompt.submit', 'Check the weather.'],
  ])
  assert.equal(h4.engine.getState().rantBuffer, '')

  // 5) Interrupted refusal with a queued readback (both after and before 1200ms quiet period + early turnComplete) preserves Open Chrome AND plays readback.
  const h5 = harness(t)
  await h5.engine.start()
  h5.input('Open Chrome.')
  h5.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I don’t have control over Safari." },
  } })
  h5.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Earlier report is ready.' } })
  await h5.advance(1500)
  h5.socket.message({ serverContent: { interrupted: true } })
  await h5.advance(1200)
  await settle()
  assert.deepEqual(h5.calls.map(c => [c.method, c.params.text]), [['prompt.submit', 'Open Chrome.']])
  assert.ok(clientTexts(h5.socket).some(text => text.includes('Earlier report is ready.')))

  const h6 = harness(t)
  await h6.engine.start()
  h6.input('Open Chrome.')
  h6.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't open Chrome." },
  } })
  h6.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Early report is ready.' } })
  await h6.advance(300)
  h6.socket.message({ serverContent: { interrupted: true } })
  h6.socket.message({ serverContent: { turnComplete: true } })
  await h6.advance(1500)
  await settle()
  assert.deepEqual(h6.calls.map(c => [c.method, c.params.text]), [['prompt.submit', 'Open Chrome.']])
  assert.ok(clientTexts(h6.socket).some(text => text.includes('Early report is ready.')))

  // 6) Ongoing muted refusal resets stale deadline on model activity; genuinely lost completion clears thinking.
  const h7 = harness(t)
  await h7.engine.start()
  h7.input('Open Chrome.')
  h7.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "I can't open Chrome." },
  } })
  const mutedSources = h7.sources.length
  await h7.advance(5000)
  h7.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: ' Still refusing.' },
  } })
  await h7.advance(5000)
  // Still within 8s of the latest model chunk: stays muted and does not prematurely submit or play audio.
  assert.equal(h7.calls.length, 0)
  assert.equal(h7.sources.length, mutedSources)
  // After 8s of genuine silence, recovers Open Chrome and leaves thinking phase.
  await h7.advance(4000)
  await settle()
  assert.deepEqual(h7.calls.map(c => [c.method, c.params.text]), [['prompt.submit', 'Open Chrome.']])
  assert.equal(h7.engine.getState().phase, 'listening')
})

test('false-refusal cutoff never triggers during a Hermes task result readback or live-call meta question', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Can you see my screen?')
  h.socket.message({ serverContent: {
    outputTranscription: { text: "I can't see your screen right now because sharing is off." },
    turnComplete: true,
  } })
  await settle()
  assert.equal(h.calls.length, 0)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[System correction]')), false)

  // A real Hermes reply readback that mentions "I can't control the browser" is never cut off.
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: {
    text: "X requires a live face check, so I can't control your browser past that step.",
  } })
  await h.advance(1200)
  h.socket.message({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AQAAAA==' } }] },
    outputTranscription: { text: "X requires a live face check, so I can't control your browser past that step." },
    turnComplete: true,
  } })
  await settle()
  assert.equal(h.calls.length, 0)
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[System correction]')), false)
  assert.equal(h.sources.length, 1)
})
