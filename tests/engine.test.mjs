import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildVerbatimPrompt, createInlineLiveEngine, detectUnfiredPromise } from '../src/engine.js'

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
      return { token: 'test-fixture', model: 'gemini-4-live', voice: opts.body.voice || 'Aoede' }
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
  await h.engine.start()
  const spoken = 'Check Friday.\n  Use both accounts. Include the refunds.'
  h.input('Check Fri')
  h.input('day.\n  Use both accounts.')
  h.tool('ask_hermes', { request: 'Check Friday', visual_context: 'Dashboard shows two accounts' }, 'request-1')
  assert.deepEqual(h.socket.frames.at(-1), {
    toolResponse: { functionResponses: [{ id: 'request-1', name: 'ask_hermes', response: { status: 'accepted' } }] },
  })
  assert.equal(h.calls.length, 0)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(100)
  h.input(' Include the refunds.')
  await h.advance(449)
  assert.equal(h.calls.length, 0)
  await h.advance(1)
  assert.deepEqual(h.calls, [{
    method: 'prompt.submit', timeoutMs: 30000,
    params: {
      session_id: 'focused-chat', surface: 'voice-live', text: spoken,
      voice_context: 'Check Friday\n\n[Visual context: Dashboard shows two accounts]',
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
  assert.deepEqual(h.socket.frames.at(-1), {
    clientContent: { turns: [{ role: 'user', parts: [{ text: '[Task result — speak this answer clearly and faithfully to the user]:\nBoth accounts match.' }] }], turnComplete: true },
  })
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
    await h.engine.start()
    h.input('Check the dashboard.')
    h.tool('ask_hermes', { request: 'Review the dashboard', visual_context: '  The totals tab is selected.  ' })
    await h.advance(450)
    assert.deepEqual(submissions, [['focused-chat', 'Check the dashboard.\n\n[Visual context: The totals tab is selected.]']])
    assert.deepEqual(h.calls, [{
      method: 'prompt.submit',
      params: {
        session_id: 'focused-chat', surface: 'voice-live', text: 'Check the dashboard.',
        voice_context: 'Review the dashboard\n\n[Visual context: The totals tab is selected.]',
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
  await h.engine.start()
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
  h.tool('ask_hermes', { request: 'Draft the report' })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Right draft.'])
  assert.equal(h.creates, 0)
  assert.deepEqual(h.calls, [])
})

test('transcription settles 450 ms after the last update by default', async t => {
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
  await h.advance(449)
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

test('a missing transcript falls back to the brief and streams up to 2,000 reply characters', async t => {
  const h = harness(t)
  await h.engine.start()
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
  assert.deepEqual(clientTexts(h.socket), [
    `[Task result — speak this answer clearly and faithfully to the user]:\n${fullReply.trim().slice(0, 2000)}`,
  ])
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
  second.resolve({ status: 'started', admission_id: 'second' })
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.params.text), ['First request, verbatim.', 'Second request, verbatim.', 'Third request'])

  for (const id of ['first', 'second', 'third']) {
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { admission_id: id, text: `${id} done` } })
  }
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['first done'])
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(500)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['first done', 'second done'])
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(500)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['first done', 'second done', 'third done'])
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
  assert.deepEqual(h.requests.filter(request => request.path === '/log-turn').map(request => request.opts.body), [{
    session_id: 'focused-chat', user_text: 'Thank you for checking.', assistant_text: 'You’re welcome.',
  }])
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

  h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
  await h.advance(450)
  profile = 'default'
  h.setFocus('other-profile-chat')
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
  test(`prompt.submit steers the busy session after ${label}`, async t => {
    const steered = deferred()
    const h = harness(t, { rpc: method => method === 'prompt.submit' ? rejectSubmit() : steered.promise })
    await h.engine.start()
    h.input('Only check the Friday logs.')
    h.tool('ask_hermes', { request: 'Check Friday logs' })
    await h.advance(450)
    assert.deepEqual(h.calls[1], {
      method: 'session.steer', params: { session_id: 'focused-chat', text: 'Only check the Friday logs.' }, timeoutMs: 15000,
    })
    assert.equal(h.engine.getState().rantBuffer, 'Only check the Friday logs.')
    assert.deepEqual(clientTexts(h.socket), [])
    h.event({ type: 'message.delta', session_id: 'focused-chat', payload: { text: 'Friday logs are clear.' } })
    h.event({ type: 'message.completed', session_id: 'focused-chat' })
    steered.resolve({ status: 'queued' })
    await settle()
    assert.equal(h.engine.getState().rantBuffer, '')
    assert.equal(h.engine.getState().activeDelegation.status, 'done')
    assert.equal(h.engine.getState().lastError, null)
    await h.advance(1200)
    assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Friday logs are clear.'])
  })
}

test('a rejected busy fallback leaves the transcript available for retry', async t => {
  const h = harness(t, { rpc: method => method === 'prompt.submit' ? { error: 'Session is mid-turn' } : { status: 'rejected' } })
  await h.engine.start()
  h.input('Check the logs, please.')
  h.tool('ask_hermes', { request: 'Check logs' })
  await h.advance(450)
  assert.deepEqual(h.calls.map(call => call.method), ['prompt.submit', 'session.steer'])
  assert.equal(h.engine.getState().activeDelegation.status, 'error')
  assert.equal(h.engine.getState().rantBuffer, 'Check the logs, please.')
})

test('a prompt that Hermes already queued stays on its original admission', async t => {
  const h = harness(t, { rpc: () => ({ status: 'queued', reason: 'Session is busy', admission_id: 'queued-1' }) })
  await h.engine.start()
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
    h.tool('ask_hermes', { request: 'Read the report' })
    await h.advance(450)
    assert.equal(h.calls[0].params.session_id, 'ops-sess-1')
    h.event({ type: 'turn.completed', session_id: 'unrelated-chat', payload: { text: 'Wrong session.' } })
    h.event({ type: 'turn.completed', ...fields, payload: { admission_id: 'other', text: 'Wrong admission.' } })
    assert.equal(h.engine.getState().activeDelegation.status, 'running')
    h.event({ type: 'text.delta', ...fields, payload: { delta: 'Report is ready.' } })
    h.event({ type: 'turn.completed', ...fields, payload: { admission_id: 'admission-1' } })
    assert.equal(h.engine.getState().activeDelegation.status, 'done')
    await h.advance(1200)
    assert.deepEqual(clientTexts(h.socket), [
      '[Task result — speak this answer clearly and faithfully to the user]:\nReport is ready.',
    ])
  })
}

test('steer and cancel control the delegated chat after focus changes', async t => {
  const h = harness(t)
  h.setFocus(null)
  await h.engine.start()
  h.input('Check the logs.')
  h.tool('ask_hermes', { request: 'Check the logs.' })
  await h.advance(450)
  h.setFocus('unrelated-chat')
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
  const h = harness(t)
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
  assert.equal(h.calls[0].params.voice_context, 'Forward it\n\n[Visual context: Email composer visible]')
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

test('direct turns settle both transcripts and log once to the focused bot chat', async t => {
  const h = harness(t, { getFocusedProfile: () => 'alpha' })
  await h.engine.start()
  assert.equal(h.requests[0].opts.body.profile, 'alpha')
  await h.engine.getStatus()
  assert.deepEqual(h.requests.at(-1), { path: '/status?profile=alpha', opts: { method: 'GET' } })

  h.input('Is Friday')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Yes, Friday' }, interactionStatus: 'IDLE' } })
  await h.advance(100)
  h.input(' open?')
  h.socket.message({ serverContent: { outputTranscription: { text: ' is open.' }, turnComplete: true } })
  await h.advance(199)
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
  await h.advance(1)
  assert.deepEqual(h.requests.filter(request => request.path === '/log-turn'), [{
    path: '/log-turn',
    opts: {
      method: 'POST',
      body: { session_id: 'focused-chat', profile: 'alpha', user_text: 'Is Friday open?', assistant_text: 'Yes, Friday is open.' },
    },
  }])
  assert.equal(h.engine.getState().rantBuffer, '')
  assert.equal(h.creates, 0)
})

test('direct logs preserve turn order and stay with the call bot after focus switches', async t => {
  let profile = 'beta'
  const firstLog = deferred()
  const h = harness(t, { getFocusedProfile: () => profile, rest: path => path === '/log-turn' ? firstLog.promise : undefined })
  await h.engine.start()
  h.input('First turn.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'First reply.' }, turnComplete: true } })
  profile = 'alpha'
  h.setFocus('other-bot-chat')
  await h.advance(300)

  h.input('Second turn.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Second reply.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.requests.filter(request => request.path === '/log-turn').length, 1)
  firstLog.resolve({ ok: true })
  await settle()
  assert.deepEqual(h.requests.filter(request => request.path === '/log-turn').map(request => request.opts.body), [
    { session_id: 'focused-chat', profile: 'beta', user_text: 'First turn.', assistant_text: 'First reply.' },
    { session_id: 'focused-chat', profile: 'beta', user_text: 'Second turn.', assistant_text: 'Second reply.' },
  ])
})

test('a short greeting skips session creation and a longer direct turn creates a reusable chat', async t => {
  const h = harness(t, { getFocusedProfile: () => 'default' })
  h.setFocus(null)
  await h.engine.start()
  assert.equal(h.requests[0].opts.body.profile, 'default')
  await h.engine.getStatus()
  assert.equal(h.requests.at(-1).path, '/status?profile=default')
  async function direct(user, reply) {
    h.input(user)
    h.socket.message({ serverContent: { outputTranscription: { text: reply }, turnComplete: true } })
    await h.advance(300)
  }
  await direct('Hello', 'Hi!')
  assert.equal(h.creates, 0)
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
  await direct('What is two plus two?', 'Four.')
  await direct('Thanks', 'You’re welcome.')
  assert.equal(h.creates, 1)
  assert.deepEqual(h.requests.filter(request => request.path === '/log-turn').map(request => request.opts.body), [
    { session_id: 'new-chat', profile: 'default', user_text: 'What is two plus two?', assistant_text: 'Four.' },
    { session_id: 'new-chat', profile: 'default', user_text: 'Thanks', assistant_text: 'You’re welcome.' },
  ])
})

test('logging failure leaves the call active and respects the logging opt-out', async t => {
  const h = harness(t, { rest: path => { if (path === '/log-turn') throw new Error('Unavailable') } })
  await h.engine.start()
  h.input('Thanks for your help.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Anytime.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.requests.filter(request => request.path === '/log-turn').length, 1)
  assert.equal(h.engine.getState().phase, 'listening')
  assert.equal(h.engine.getState().lastError, null)
  await h.engine.stop()
  await h.engine.start({ logAllTurns: false })
  h.input('Please skip this one.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Skipped.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.requests.filter(request => request.path === '/log-turn').length, 1)
})

test('screen polls each second with one request in flight and discards stale results', async t => {
  const first = deferred()
  const stale = deferred()
  let polls = 0
  const h = harness(t, { rest: path => path === defaultScreenFrame ? [first.promise, stale.promise][polls++] : undefined })
  await h.engine.start({ videoMode: 'screen' })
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
  await h.engine.start({ videoMode: 'screen' })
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
  await h.engine.start()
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
  await h.engine.start()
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
  await h.advance(200)
  h.socket.message({ serverContent: { modelTurn: { parts: [part] } } })
  assert.ok(Math.abs(h.sources[2].at - 1.35) < 1e-12)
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
    path: '/session', opts: { method: 'POST', body: { voice: 'Puck', proactive_video: true, resume_handle: '' } },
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
  assert.equal(Object.hasOwn(body, 'proactive_video'), false)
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
  assert.equal(h.requests.at(-1).path, defaultScreenFrame)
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
  const h = harness(t, { rest: path => path === '/session' ? { token: 'fixture', log_all_turns: false } : undefined })
  h.setFocus(null)
  await h.engine.start()
  h.input('Please answer this directly.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'Sure.' }, turnComplete: true } })
  await h.advance(300)
  assert.equal(h.creates, 0)
  assert.equal(h.engine.getState().rantBuffer, '')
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

for (const interrupted of [false, true]) {
  test(`a busy composer speaks one reply ${interrupted ? 'after an interruption' : 'for a steered turn'}`, async t => {
    const h = harness(t, { submitToComposer: () => true, history: () => ({
      messages: [{ role: 'user', row_id: 4, text: 'Only the morning' }],
    }) })
    await h.engine.start()
    h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
    await h.advance(450)
    h.tool('ask_hermes', { request: 'Only the morning' }, 'morning')
    await h.advance(450)
    if (interrupted) {
      h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'interrupted', text: 'Friday is' } })
      assert.equal(h.engine.getState().activeDelegation.status, 'running')
      assert.deepEqual(clientTexts(h.socket), [])
    }
    h.event({ type: 'message.start', session_id: 'focused-chat' })
    h.event({ type: 'message.delta', session_id: 'focused-chat', payload: { text: 'Friday morning is clear.' } })
    h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', persisted_turn: { user_row_ids: [1, 4] } } })
    await h.advance(1200)
    assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Friday morning is clear.'])
    assert.equal(h.engine.getState().activeDelegation.status, 'done')
    assert.deepEqual(h.calls, [])
  })
}

test('a voice ask queued behind a typed turn waits for its own user row', async t => {
  const h = harness(t, { isSessionBusy: () => true, submitToComposer: () => true, history: () => ({
    messages: [{ role: 'user', row_id: 7, text: 'Earlier typed request' },
      { role: 'user', row_id: 9, text: 'Voice follow-up' }],
  }) })
  await h.engine.start()
  h.tool('ask_hermes', { request: 'Voice follow-up' })
  await h.advance(450)
  const complete = (id, text) => h.event({ type: 'message.complete', session_id: 'focused-chat',
    payload: { text, persisted_turn: { user_row_id: id } } })
  complete(7, 'Earlier answer')
  await h.advance(1200)
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  assert.deepEqual(clientTexts(h.socket), [])
  complete(9, 'Follow-up answer')
  await h.advance(1)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Follow-up answer'])
})

test('a queued follow-up behind a completed answer speaks both answers in order', async t => {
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
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Friday is clear.'])
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(500)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Friday is clear.', 'Monday is booked.'])
})

test('a queued ask with no voice task ahead skips the running turn of the chat', async t => {
  const h = harness(t, { rpc: () => ({ status: 'queued' }) })
  await h.engine.start()
  h.tool('ask_hermes', { request: 'Check Monday' }, 'monday')
  await h.advance(450)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Typed answer.' } })
  assert.equal(h.engine.getState().activeDelegation.status, 'running')
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Monday is booked.' } })
  await h.advance(1200)
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['Monday is booked.'])
})

for (const status of ['redirected', 'steered']) {
  test(`a follow-up Hermes ${status} into the running turn is answered once`, async t => {
    const replies = [{ status: 'streaming' }, { status }]
    const h = harness(t, { rpc: () => replies.shift() })
    await h.engine.start()
    h.tool('ask_hermes', { request: 'Check Friday' }, 'friday')
    await h.advance(450)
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
  assert.deepEqual(clientTexts(h.socket).map(text => text.split('\n').at(-1)), ['A dashboard.'])
})

test('direct turns on a pinned chat send its stored id for a backend that does not hold it', async t => {
  const h = harness(t)
  h.setFocus(null)
  await h.engine.start({ sessionId: 'ops-sess-1', storedSessionId: 'ops-stored-1' })
  h.input('Thank you for checking.')
  h.socket.message({ serverContent: { outputTranscription: { text: 'You’re welcome.' }, turnComplete: true } })
  await h.advance(300)
  assert.deepEqual(h.requests.filter(request => request.path === '/log-turn').map(request => request.opts.body), [{
    session_id: 'ops-sess-1', stored_session_id: 'ops-stored-1',
    user_text: 'Thank you for checking.', assistant_text: 'You’re welcome.',
  }])
})

test('ending a call keeps the chat connection until a running ask reports', async t => {
  let stopped = 0
  const h = harness(t, { onStopped: () => { stopped += 1 }, rpc: () => ({ status: 'streaming' }) })
  await h.engine.start()
  h.tool('ask_hermes', { request: 'Draft the report' })
  await h.advance(450)
  await h.engine.stop()
  await settle()
  assert.equal(stopped, 0)
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { status: 'complete', text: 'Drafted.' } })
  await settle()
  assert.equal(stopped, 1)

  await h.engine.start()
  h.tool('ask_hermes', { request: 'Draft another' }, 'again')
  await h.advance(450)
  await h.engine.stop()
  await h.advance(899999)
  assert.equal(stopped, 1)
  await h.advance(1)
  assert.equal(stopped, 2)
})

test('a finished question met with silence gets one reply reminder and the reply is logged beside it', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Why is the release card blocked?')
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(300)
  assert.deepEqual(clientTexts(h.socket).filter(text => text.startsWith('[Reply reminder]')).length, 1)
  assert.equal(h.requests.some(request => request.path === '/log-turn'), false)
  h.socket.message({ serverContent: { turnComplete: true } })
  await h.advance(300)
  assert.deepEqual(clientTexts(h.socket).filter(text => text.startsWith('[Reply reminder]')).length, 1)
  assert.deepEqual(h.requests.filter(request => request.path === '/log-turn').map(request => request.opts.body), [{
    session_id: 'focused-chat', user_text: 'Why is the release card blocked?', assistant_text: '',
  }])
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

test('a result read aloud is not logged again, and words spoken over it get answered', async t => {
  const h = harness(t)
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
  assert.deepEqual(h.requests.filter(request => request.path === '/log-turn').map(request => request.opts.body), [{
    session_id: 'focused-chat', user_text: 'Are they ready for me to review?', assistant_text: 'Yes, all three are ready.',
  }])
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
  const h = harness(t)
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

test('steady room noise cannot hold a result back past the maximum wait', async t => {
  const h = harness(t)
  await h.engine.start()
  h.input('Check Friday.')
  h.tool('ask_hermes', { request: 'Check Friday' })
  await h.advance(1200)
  h.input(' hm')
  h.event({ type: 'message.complete', session_id: 'focused-chat', payload: { text: 'Friday is clear.' } })
  for (let i = 0; i < 5; i++) {
    h.input(' hm')
    await h.advance(1000)
  }
  assert.equal(clientTexts(h.socket).some(text => text.startsWith('[Task result')), false)
  h.input(' hm')
  await h.advance(1000)
  assert.equal(clientTexts(h.socket).at(-1).split('\n').at(-1), 'Friday is clear.')
})

test('a question that starts with an acknowledgement word still gets a reply reminder', async t => {
  for (const words of ['Okay, what is the status?', 'Great, send it to the owner.', "You're not doing anything."]) {
    const h = harness(t)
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
