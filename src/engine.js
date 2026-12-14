const INLINE_LIVE_SOCKET = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained'
const INLINE_LIVE_TOOLS = new Set(['ask_hermes', 'steer_hermes', 'cancel_hermes'])
const INLINE_LIVE_PLAYBACK_RATE = 24000
const INLINE_LIVE_RESULT_LIMIT = 2000
const INLINE_LIVE_CAPTION_LIMIT = 600
// A task result waits this long after the user's last transcribed words before it is read.
const NOTICE_QUIET_MS = 1200
// Lead before the first chunk of a reply, so a late second chunk does not leave a hole.
const PLAYBACK_LEAD_S = 0.15
const STALE_TURN_MS = 8000
const ACKNOWLEDGEMENT = /^(?:ok(?:ay)?|thanks?|thank you|cool|great|got it|all ?right|sounds good|perfect|nice|yes|yeah|no|nope|sure)\b[\s\S]{0,24}$/i
const ACKNOWLEDGEMENT_PREFIX = /^\s*(?:(?:ok(?:ay)?|thanks?|thank you|cool|great|got it|all ?right|sounds good|perfect|nice|yes|yeah|no|nope|sure)\b[\s,.!]*)+/i
// A result waits at most this long for the user to go quiet, so steady room noise cannot hold it.
const NOTICE_MAX_WAIT_MS = 6000
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'about', 'what', 'their', 'there', 'please', 'can', 'you', 'your', 'our', 'his', 'her', 'them', 'they', 'into', 'any', 'all', 'are', 'was', 'were', 'will', 'would', 'should', 'could', 'have', 'has', 'had', 'does', 'did', 'not', 'but', 'also', 'just', 'then', 'than', 'its', 'it', 'user', 'users'])
const WANTS_ANSWER = /\?|^\s*(?:(?:so|and|but|okay|ok|um|uh|wait|well|like),?\s+)*(?:what|why|how|when|where|who|which|is|are|was|were|do|does|did|can|could|would|will|should|have|has|tell|show|give|send|check|find|make|get|put|go|let(?!['’]s talk)|pull|open|draft|explain|walk|i\s+(?:need|want|['’]d\s+like)|you(?:['’]re|\s+are)\s+not)\b/i
const INLINE_LIVE_VIDEO_MODES = ['off', 'screen', 'webcam']
const INLINE_LIVE_DEFAULT_VIDEO_FPS = 1

function clampInlineSetting(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback
}

function buildVerbatimPrompt(rantBuffer = '', brief = '', visualContext = '') {
  const sections = []
  if (rantBuffer.trim()) sections.push(rantBuffer)
  if (brief.trim() && brief.trim() !== rantBuffer.trim()) {
    sections.push(rantBuffer.trim() ? `[Gemini's restated brief: ${brief.trim()}]` : brief.trim())
  }
  if (visualContext.trim()) sections.push(`[Visual context: ${visualContext.trim()}]`)
  return sections.join('\n\n')
}

function detectUnfiredPromise(text) {
  return /\b(?:i(?:['’]ll| will| am|['’]m going to|['’]m)|let me)\s+(?:(?:just|quickly|now|go ahead and)\s+)*(?:check|pull|look\s+(?:up|into|for)|find|fetch|verify|update|send|run|search|start|create|write|open|draft|present|message|text|email|ensure|remember|bring\s+(?:it|that|them|those|up)|show\s+(?:you|them)\s+(?:the|those|that|it|them|your|his|her|their)\b|(?:get|take)\s+(?:that|a look)|(?:check|pull|updat|send|search|fetch|runn|draft|present|messag|email|bring)ing)\b|\b(?:checking|pulling|updating|sending|drafting|looking (?:it|that) up)\s+(?:on\s+)?(?:that|this|it|the [\w -]{1,45})\s+(?:right\s+)?now\b/i.test(text) || /\bfrom now on\b/i.test(text)
}

function isBusyAdmission(issue) {
  const busy = /(?:^|[\W_])(?:4009|busy|already[\s_-]+running|in[\s_-]+progress|mid[\s_-]?turn)(?=$|[\W_])/i
  const detail = issue?.error
  return [issue, issue?.code, issue?.message, issue?.reason, issue?.status, issue?.outcome,
    detail, detail?.code, detail?.message, detail?.reason].some(value =>
    (typeof value === 'string' || typeof value === 'number') && busy.test(value))
}

// Integrate the input over each output sample's time window. Carry the fractional
// sample and the partial window across callbacks so 44.1 kHz streams do not drift.
function createInlineMicEncoder(inputRate) {
  const span = inputRate / 16000
  let remaining = span
  let sum = 0
  return samples => {
    const buffer = new ArrayBuffer(Math.ceil(samples.length / span) * 2)
    const pcm = new DataView(buffer)
    let written = 0
    for (const sample of samples) {
      let available = 1
      while (available > 1e-8) {
        const weight = Math.min(available, remaining)
        sum += sample * weight
        available -= weight
        remaining -= weight
        if (remaining > 1e-8) continue
        const value = Math.max(-1, Math.min(1, sum / span))
        pcm.setInt16(written, value * (value < 0 ? 32768 : 32767), true)
        written += 2
        remaining = span
        sum = 0
      }
    }
    return btoa(String.fromCharCode(...new Uint8Array(buffer, 0, written)))
  }
}

function createInlineLiveEngine(deps) {
  const {
    rest, rpc, submitToComposer, getFocusedSessionId, getFocusedProfile, createSession, onEvent, notify, onState,
    WebSocketImpl = globalThis.WebSocket,
    navigatorImpl = globalThis.navigator,
    AudioContextImpl = globalThis.AudioContext ?? globalThis.webkitAudioContext,
    setIntervalImpl = globalThis.setInterval,
    clearIntervalImpl = globalThis.clearInterval,
    setTimeoutImpl = globalThis.setTimeout,
    clearTimeoutImpl = globalThis.clearTimeout,
    nowImpl = Date.now,
  } = deps
  const state = {
    active: false, phase: 'idle', muted: false, videoMode: 'off', videoFps: INLINE_LIVE_DEFAULT_VIDEO_FPS,
    screenSource: null, screenSources: { displays: [], windows: [], loading: false, error: null },
    webcamReady: false,
    proactiveVideo: true, rantLock: false, rantBuffer: '', rantWordCount: 0,
    userTranscript: '', modelTranscript: '',
    previewDataUrl: '', activeDelegation: null, lastError: null,
    model: 'gemini-4-live', voice: '', elapsedSec: 0, micLevel: 0,
  }
  let live = null
  let disposed = false
  let audioPaused = false
  let capture = null
  let captureGeneration = 0
  let screenSourcesRequest = 0
  let pendingRant = null
  let submitting = null
  let latestTask = null
  let taskNumber = 0
  let utterance = 0
  let utteranceEnded = true
  let asked = false
  let replyNudged = false
  let promiseNudged = false
  // A model turn is open from the first output (or a text we send) until its real end. Text sent
  // with turnComplete interrupts an open turn, so results and notices wait for it to close.
  let turnOpen = false
  let turnInterrupted = false
  let turnHandled = false
  let modelCaptionStarted = false
  // True while the open turn is one reading a task result aloud.
  let readback = false
  let submittedUtterance = -1
  let spoken = ''
  let modelText = ''
  const tasks = new Set()
  const notices = []
  const noticeTimes = []
  const askedBriefs = []
  let deliverTimer = null
  const reported = new WeakSet()
  const idleWaiters = []

  function getState() {
    return { ...state, activeDelegation: state.activeDelegation && { ...state.activeDelegation } }
  }

  function publish(changes) {
    Object.assign(state, changes)
    if (!disposed) onState?.(getState())
  }

  function report(message) {
    if (disposed) return
    publish({ lastError: message })
    notify?.({ kind: 'error', message })
  }

  function setBuffer(rantBuffer, userTranscript = state.userTranscript) {
    publish({ rantBuffer, rantWordCount: rantBuffer.match(/\S+/g)?.length ?? 0, userTranscript })
  }

  function send(connection, frame) {
    if (connection?.socket.readyState !== 1) return false
    try {
      connection.socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  function realtime(input) {
    return send(live?.connection, { realtimeInput: input })
  }

  function clientText(text) {
    const sent = send(live?.connection, {
      clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true },
    })
    if (sent) modelCaptionStarted = false
    return sent
  }

  function taskResult(text) {
    const reply = String(text).trim().slice(0, INLINE_LIVE_RESULT_LIMIT)
    const message = `[Task result — speak this answer clearly and faithfully to the user]:\n${reply}`
    if (disposed) return
    notices.push(message)
    noticeTimes.push(nowImpl())
    deliverNotices()
  }

  // Sends queued results when no model turn is open and the user has not spoken in the last
  // moment; anything else would cut off her current sentence or talk over the user.
  function deliverNotices() {
    clearTimeoutImpl(deliverTimer)
    deliverTimer = null
    if (disposed || !notices.length) return
    const retry = ms => { deliverTimer = setTimeoutImpl(deliverNotices, Math.max(50, ms)) }
    if (!live?.connection) return retry(500)
    const now = nowImpl()
    const quietFor = now - (live.lastInputAt ?? 0)
    const overdue = now - (noticeTimes[0] ?? now) >= NOTICE_MAX_WAIT_MS
    // A turn that has sent nothing for a while is treated as over, so a lost turnComplete cannot
    // hold results back for the rest of the call.
    const busy = turnOpen && now - (live.lastModelAt ?? 0) < STALE_TURN_MS
    const ranting = live.connection.rantLock && (live.connection.activity || pendingRant)
    if (busy || ranting) return retry(500)
    if (!overdue && quietFor < NOTICE_QUIET_MS) return retry(Math.min(NOTICE_QUIET_MS - quietFor, NOTICE_MAX_WAIT_MS - (now - noticeTimes[0])))
    if (!clientText(notices[0])) return retry(500)
    notices.shift()
    noticeTimes.shift()
    live.lastModelAt = now
    openTurn()
    readback = true
    turnInterrupted = false
  }

  function updateTask(task, status) {
    task.status = status
    if (task === latestTask) {
      const { id, summary } = task
      publish({ activeDelegation: { id, summary, status } })
    }
  }

  function finishTask(task, status, text, quiet = false) {
    if (!tasks.delete(task)) return
    updateTask(task, status)
    if (!quiet) taskResult(text)
    if (!tasks.size) for (const resolve of idleWaiters.splice(0)) resolve()
  }

  // True while another task on this chat still waits for a later turn, so it will report instead.
  function reportsLater(task, interrupted) {
    for (const other of tasks) {
      if (other !== task && other.sessionId === task.sessionId &&
        (!other.accepted || other.awaiting > 1 || (interrupted && other.verifyComposerTurn))) return true
    }
    return false
  }

  function eventAdmission(event) {
    return event.admission_id ?? event.payload?.admission_id ?? event.payload?.persisted_turn?.submission_id
  }

  function matchesSession(task, event) {
    const storedId = event.stored_session_id || event.payload?.stored_session_id
    return Boolean((task.sessionId && task.sessionId === event.session_id) ||
      (task.storedSessionId && (task.storedSessionId === event.session_id || task.storedSessionId === storedId)))
  }

  function readTaskEvent(task, event, confirmed = false) {
    const payload = event.payload ?? {}
    const admission = eventAdmission(event)
    if (!confirmed && task.admission && admission && admission !== task.admission) return
    if (event.type === 'message.delta' || event.type === 'text.delta') {
      task.partial = (task.partial + (payload.text ?? payload.delta ?? '')).slice(0, INLINE_LIVE_RESULT_LIMIT)
      return
    }
    if (event.type === 'message.start') {
      task.partial = ''
      return
    }
    const interrupted = payload.status === 'interrupted'
    // A prompt Hermes queued behind a running turn ends on that turn's completion first.
    task.awaiting -= 1
    if (task.awaiting > 0) {
      task.partial = ''
      return
    }
    const failed = event.type === 'run.failed' ||
      ['error', 'failed', 'cancelled', 'interrupted', 'unknown', 'rejected'].includes(payload.status)
    const text = payload.text || payload.output || payload.error || task.partial
    // One turn answers every ask it absorbed (a redirect or steer): speak it once. A turn cut
    // short for a queued follow-up stays quiet; the follow-up's answer is the one to speak.
    const quiet = reported.has(event) || (failed && reportsLater(task, interrupted))
    if (!quiet) reported.add(event)
    finishTask(task, failed ? 'error' : 'done',
      typeof text === 'string' && text ? text : failed ? 'Hermes stopped before finishing.' : 'Hermes finished.', quiet)
  }

  function bindComposerSession(task, sessionId, storedSessionId) {
    task.awaitingNewSession = false
    task.sessionId = sessionId
    task.storedSessionId = storedSessionId || task.storedSessionId
    if (task.generation) {
      task.generation.createdSessionId = task.generation.focusedSessionId = sessionId
      task.generation.storedSessionId = task.storedSessionId
      deps.onComposerSession?.(sessionId, task.storedSessionId)
    }
  }

  // A composer claim has no turn id. A queued input and a steer into the current turn
  // look identical until the gateway identifies the user rows that produced the reply.
  async function confirmComposerTurn(task, event, partial) {
    const payload = event.payload ?? {}
    const receipt = payload.persisted_turn
    const ids = receipt?.user_row_ids ?? (receipt?.user_row_id != null ? [receipt.user_row_id] : [])
    const sessionId = event.session_id
    const history = await rpc('session.history', { session_id: sessionId }, 2000)
    if (!tasks.has(task) || disposed || (!task.awaitingNewSession && !matchesSession(task, event))) return
    const rows = history?.messages ?? []
    let users
    if (ids.length) {
      users = rows.filter(row => ids.includes(row.row_id))
    } else {
      // Older completions lack row ids. Use the last exchange only if the saved answer
      // matches this very completion; a late history read might already show another turn.
      const last = rows.at(-1)
      if (last?.role !== 'assistant' || !payload.text || last.text !== payload.text) return
      users = []
      for (let i = rows.length - 2; i >= 0 && rows[i].role === 'user'; --i) users.push(rows[i])
    }
    if (!users.some(row => row.role === 'user' && row.text?.trim() === task.composerText)) return
    if (task.awaitingNewSession) bindComposerSession(task, sessionId, event.stored_session_id || payload.stored_session_id)
    task.partial = partial
    readTaskEvent(task, event, true)
  }

  function receiveTaskEvent(task, event) {
    const payload = event.payload ?? {}
    const sessionId = event.session_id
    const storedId = event.stored_session_id || payload.stored_session_id
    const profile = event.profile ?? payload.profile
    if (profile && task.profile && profile !== task.profile) return
    if (task.awaitingNewSession) {
      if (!sessionId || sessionId === 'new') return
      if (task.storedSessionId && storedId && task.storedSessionId !== storedId) return
      const primaryId = deps.getPrimarySessionId?.()
      if (primaryId && primaryId !== sessionId && primaryId !== storedId) return
    } else if (!matchesSession(task, event)) return
    if (!task.accepted) {
      if (task.events.length < 128 || event.type !== 'message.delta') task.events.push(event)
      return
    }
    if (event.type === 'session.info') {
      if (!task.composerText || !Array.isArray(payload.pending_submissions)) return
      const entry = payload.pending_submissions.find(row => (row.user ?? row.text)?.trim() === task.composerText && row.admission_id)
      if (entry) {
        if (task.awaitingNewSession) {
          bindComposerSession(task, sessionId, storedId)
          task.verifyComposerTurn = true
        }
        task.admission = entry.admission_id
      }
      return
    }
    if (task.awaitingNewSession || task.verifyComposerTurn) {
      const admission = eventAdmission(event)
      if (!task.admission || !admission || task.admission !== admission) {
        if (!task.awaitingNewSession && ['message.start', 'message.delta', 'text.delta'].includes(event.type)) {
          readTaskEvent(task, event)
        } else if (event.type === 'message.complete' || event.type === 'message.completed') {
          const partial = task.partial
          task.partial = ''
          void confirmComposerTurn(task, event, partial).catch(() => {})
        }
        return
      }
    }
    readTaskEvent(task, event)
  }

  const unsubscribe = onEvent?.('*', event => {
    if (event?.replayed) return
    if (!['session.info', 'message.start', 'message.delta', 'message.complete', 'message.completed',
      'text.delta', 'turn.completed', 'run.completed', 'run.failed'].includes(event?.type)) return
    for (const task of tasks) receiveTaskEvent(task, event)
  })

  function createChat(run) {
    if (!run) return createSession()
    run.session ??= Promise.resolve().then(createSession).then(sessionId => {
      run.createdSessionId = sessionId
      return sessionId
    }).finally(() => { run.session = null })
    return run.session
  }

  function profileFields() {
    const profile = getFocusedProfile?.()?.trim()
    return profile ? { profile } : {}
  }

  function callSession(run) {
    if (!run) {
      const sessionId = getFocusedSessionId()
      return sessionId === 'new' ? null : sessionId
    }
    if (run.profileFields.profile === profileFields().profile) {
      const sessionId = getFocusedSessionId()
      if (sessionId && sessionId !== 'new') run.focusedSessionId = sessionId
    }
    return run.focusedSessionId || run.pinnedSessionId || run.createdSessionId
  }

  function getStatus() {
    const { profile } = live?.profileFields ?? profileFields()
    return rest(profile ? `/status?profile=${encodeURIComponent(profile)}` : '/status', { method: 'GET' })
  }

  function contentWords(text) {
    return new Set((text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter(word => !STOP_WORDS.has(word)))
  }

  // True when this brief mostly repeats one already sent for the same utterance.
  function repeatsEarlierAsk(brief) {
    const words = contentWords(brief)
    if (!words.size) return false
    return askedBriefs.some(entry => {
      if (entry.utterance !== utterance || !entry.words.size) return false
      let shared = 0
      for (const word of words) if (entry.words.has(word)) shared += 1
      return shared >= 3 && shared / Math.min(words.size, entry.words.size) >= 0.6
    })
  }

  function acceptTask(task, transcript, turn, admission) {
    const { generation } = task
    // Server transcription can continue while the gateway acknowledges. Keep the new suffix.
    if ((!live || !generation || live === generation) && state.rantBuffer.startsWith(transcript)) {
      setBuffer(state.rantBuffer.slice(transcript.length))
    }
    submittedUtterance = turn
    task.admission = admission
    task.accepted = true
    for (const event of task.events) {
      if (!tasks.has(task)) break
      receiveTaskEvent(task, event)
    }
    task.events = []
  }

  async function submitTask(args, { frame, visualMode, generation } = {}, fromTool = false) {
    let transcript = state.rantBuffer
    const brief = typeof args.request === 'string' ? args.request : ''
    const visual = typeof args.visual_context === 'string' ? args.visual_context : ''
    if (!transcript.trim() && !brief.trim()) {
      if (fromTool) taskResult('No Hermes request was provided.')
      return
    }
    // The model re-calling ask_hermes with its own paraphrase after this utterance was already
    // sent verbatim would make Hermes do the same work twice.
    if (fromTool && !transcript.trim() && repeatsEarlierAsk(brief)) return
    if (brief.trim()) askedBriefs.push({ utterance, words: contentWords(brief) })
    const task = {
      id: `voice-${++taskNumber}`, summary: (brief.trim() || transcript.trim()).slice(0, 160),
      accepted: false, awaiting: 1, events: [], partial: '', sessionId: null,
      storedSessionId: generation?.storedSessionId || '', generation,
    }
    const turn = utterance
    latestTask = task
    tasks.add(task)
    updateTask(task, 'running')
    try {
      if (!frame && typeof submitToComposer === 'function') {
        const existingSession = callSession(generation)
        const baseText = transcript.trim() ? transcript : brief.trim()
        const submitText = visual.trim() ? `${baseText}\n\n[Visual context: ${visual.trim()}]` : baseText
        const address = generation?.storedSessionId || existingSession || 'new'
        const chatWasRunning = Boolean(existingSession) && Array.from(tasks).some(other =>
          other.accepted && other.sessionId === existingSession)
        task.composerText = submitText.trim()
        task.events = []
        task.sessionId = existingSession || null
        // The composer can emit events synchronously. Buffer them until it claims the submit.
        task.awaitingNewSession = !task.sessionId
        task.profile = generation ? generation.profileFields.profile : profileFields().profile
        task.verifyComposerTurn = chatWasRunning || Boolean(deps.isSessionBusy?.(existingSession))
        let claimed = false
        try { claimed = Boolean(submitToComposer(address, submitText)) } catch { claimed = false }
        if (claimed) {
          acceptTask(task, transcript, turn)
          return
        }
        task.awaitingNewSession = task.verifyComposerTurn = false
        task.composerText = ''
      }
      task.sessionId = callSession(generation) || await createChat(generation)
      if (!task.sessionId) throw new Error('No Hermes chat')
      if (disposed || (generation && live !== generation)) {
        tasks.delete(task)
        updateTask(task, 'error')
        return
      }

      const params = { session_id: task.sessionId, surface: 'voice-live' }
      let context = visual
      if (frame) {
        const label = visualMode === 'webcam' ? 'webcam' : 'shared screen'
        try {
          const image = await rpc('image.attach_bytes', {
            session_id: task.sessionId,
            content_base64: frame.slice('data:image/jpeg;base64,'.length),
            filename: 'voice-context.jpg',
          }, 10000)
          if (!image?.attached || !image.path) throw new Error('No image attachment')
          params.attachments = [{ path: image.path, mime: 'image/jpeg' }]
          context = [visual, `A frame from the ${label} is attached.`].filter(Boolean).join(' ')
        } catch {
          context = visual || `The ${label} was shared during this rant. The frame could not be attached.`
        }
      }

      if (disposed || (generation && live !== generation)) {
        tasks.delete(task)
        updateTask(task, 'error')
        return
      }
      if (turn === utterance) transcript = state.rantBuffer
      params.text = transcript.trim() ? transcript : brief.trim()
      const voiceContext = buildVerbatimPrompt('', brief, context)
      if (voiceContext) params.voice_context = voiceContext
      // Events seen while the frame attached belong to an earlier turn of this chat.
      task.events = []
      let reply
      try {
        reply = await rpc('prompt.submit', params, 30000)
      } catch (error) {
        if (!isBusyAdmission(error)) throw error
        reply = error
      }
      const rejected = reply?.error || reply?.voice_stopped || reply?.outcome === 'rejected' ||
        ['error', 'failed', 'rejected', 'unknown', 'cancelled'].includes(reply?.status)
      const admitted = reply?.admission_id || ['started', 'queued', 'accepted'].includes(reply?.status)
      let steered = false
      if ((rejected || !admitted) && isBusyAdmission(reply)) {
        if (disposed || (generation && live !== generation)) {
          tasks.delete(task)
          updateTask(task, 'error')
          return
        }
        reply = await rpc('session.steer', { session_id: task.sessionId, text: params.text }, 15000)
        if (reply?.error || reply?.status === 'rejected') throw new Error('Hermes did not accept the steer')
        steered = true
      } else if (rejected) {
        throw new Error('Hermes did not admit the prompt')
      }
      // Hermes answers a busy chat by folding the ask into the running turn (redirected, steered)
      // or by queueing it behind that turn: then two completions arrive and the second is ours.
      task.awaiting = !steered && reply?.status === 'queued' && !reply?.admission_id ? 2 : 1

      acceptTask(task, transcript, turn, reply?.admission_id)
    } catch {
      finishTask(task, 'error', 'Hermes could not accept the request. The transcript is still available.')
      report('Could not submit to Hermes. Your transcript is still available.')
    }
  }

  function settleInput(run) {
    const startedAt = nowImpl()
    const { settleMs } = run.runtime
    return new Promise(resolve => {
      let timer
      const finish = () => {
        clearTimeoutImpl(timer)
        run.finishInputSettle = null
        resolve()
      }
      const check = () => {
        const wait = Math.max(startedAt, run.lastInputAt) + settleMs - nowImpl()
        if (wait > 0) timer = setTimeoutImpl(check, wait)
        else finish()
      }
      run.finishInputSettle = finish
      check()
    })
  }

  function beginSubmit(args, options, waitForInput = false) {
    if (submitting && !waitForInput) return submitting
    // Take the lock before calling deps, which may synchronously emit an event.
    const ready = submitting?.catch(() => {}) ?? Promise.resolve()
    const submission = ready.then(async () => {
      const run = options?.generation
      if (disposed || (run && live !== run)) return
      if (waitForInput) await settleInput(run)
      if (!disposed && (!run || live === run)) await submitTask(args, options, waitForInput)
    }).finally(() => { if (submitting === submission) submitting = null })
    submitting = submission
    return submission
  }

  function finishRant(rant, submission) {
    if (rant.timer !== undefined) clearTimeoutImpl(rant.timer)
    rant.timer = undefined
    void submission.finally(() => {
      if (pendingRant === rant) pendingRant = null
      rant.resolve()
    })
  }

  function sendRant() {
    if (disposed) return Promise.resolve()
    if (pendingRant) return pendingRant.promise
    if (submitting) return submitting

    const rant = { frame: state.previewDataUrl, visualMode: state.videoMode, generation: live }
    rant.promise = new Promise(resolve => { rant.resolve = resolve })
    pendingRant = rant
    const connection = live?.connection
    if (connection) {
      realtime(connection.rantLock ? { activityEnd: {} } : { audioStreamEnd: true })
      connection.activity = false
      rant.timer = setTimeoutImpl(() => finishRant(rant, beginSubmit({}, rant)), 1200)
    } else {
      finishRant(rant, beginSubmit({}, rant))
    }
    return rant.promise
  }

  async function controlTask(name, args) {
    await submitting
    const task = args.delegation_id
      ? Array.from(tasks).find(entry => entry.id === args.delegation_id)
      : Array.from(tasks).at(-1)
    if (disposed) return
    if (task?.accepted && !task.sessionId) {
      taskResult('The new chat is still opening. Try again once the request appears.')
      return
    }
    if (!task?.accepted) {
      // The earlier task already finished, so a correction is a new request, not a lost one.
      if (name === 'steer_hermes' && typeof args.message === 'string' && args.message.trim()) {
        await beginSubmit({ request: args.message, visual_context: args.visual_context }, { generation: live }, true)
      } else if (name !== 'steer_hermes') {
        taskResult('Nothing is running in Hermes right now.')
      }
      return
    }
    try {
      if (name === 'steer_hermes') {
        if (typeof args.message !== 'string' || !args.message.trim()) return
        const text = buildVerbatimPrompt('', args.message,
          typeof args.visual_context === 'string' ? args.visual_context : '')
        const response = await rpc('session.steer', { session_id: task.sessionId, text }, 15000)
        if (response?.status === 'rejected' || response?.error) throw new Error('Steer rejected')
      } else {
        const response = await rpc('session.interrupt', { session_id: task.sessionId }, 10000)
        if (response?.error) throw new Error('Interrupt rejected')
        finishTask(task, 'error', response?.interrupted === false
          ? 'The Hermes task was no longer running.'
          : 'The Hermes task was stopped.')
      }
    } catch {
      const action = name === 'steer_hermes' ? 'steer' : 'stop'
      taskResult(`Hermes could not ${action} that task.`)
      report(`Could not ${action} the Hermes task.`)
    }
  }

  function handleTools(connection, calls) {
    const responses = []
    const fresh = []
    for (const call of calls) {
      if (!call?.name) continue
      const supported = INLINE_LIVE_TOOLS.has(call.name)
      responses.push({ id: call.id, name: call.name, response: supported ? { status: 'accepted' } : { error: 'Unknown tool' } })
      if (!supported || (call.id && connection.run.toolIds.has(call.id))) continue
      if (call.id) connection.run.toolIds.add(call.id)
      fresh.push(call)
    }
    if (responses.length) send(connection, { toolResponse: { functionResponses: responses } })
    if (fresh.length) asked = true
    for (const { name, args = {} } of fresh) {
      if (name !== 'ask_hermes') {
        void controlTask(name, args ?? {})
      } else {
        const rant = pendingRant?.timer !== undefined ? pendingRant : null
        const options = rant ? { ...rant, frame: rant.frame || state.previewDataUrl } : { generation: connection.run }
        const submission = beginSubmit(args ?? {}, options, true)
        if (rant) finishRant(rant, submission)
      }
    }
  }

  function refreshPhase(run) {
    if (live !== run || !run.connection) return
    const phase = run.playing.size ? 'speaking' : run.thinking ? 'thinking' : 'listening'
    if (state.phase !== phase) publish({ phase })
  }

  function flushAudio(run) {
    for (const [source, gain] of run.playing) {
      source.onended = null
      try { source.stop() } catch { /* already stopped */ }
      source.disconnect()
      gain.disconnect()
    }
    run.playing.clear()
    run.playAt = 0
    run.playTail = null
  }

  function playPcm(run, data) {
    const ctx = run.playAudio
    if (audioPaused || !ctx) return
    const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0))
    if (bytes.length < 2) return
    if (ctx.state === 'suspended') void Promise.resolve(ctx.resume?.()).catch(() => {})
    const pcm = new DataView(bytes.buffer)
    const buffer = ctx.createBuffer(1, bytes.length >> 1, INLINE_LIVE_PLAYBACK_RATE)
    const samples = buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i += 1) samples[i] = pcm.getInt16(i * 2, true) / 32768
    const now = ctx.currentTime
    const continuing = run.playAt > now + 0.005
    const startAt = continuing ? run.playAt : now + PLAYBACK_LEAD_S
    const endAt = startAt + buffer.duration
    if (!continuing) {
      const fadeSamples = Math.min(48, samples.length)
      for (let i = 0; i < fadeSamples; i += 1) samples[i] *= i / fadeSamples
    }

    const source = ctx.createBufferSource()
    const gain = ctx.createGain()
    // Fade this tail if the stream goes quiet. A contiguous chunk cancels the
    // previous tail's automation before it starts, preserving the PCM at the seam.
    const fadeOutAt = endAt - Math.min(0.002, buffer.duration)
    gain.gain.setValueAtTime(1, fadeOutAt)
    gain.gain.linearRampToValueAtTime(0, endAt)
    if (continuing && run.playTail) run.playTail.gain.cancelScheduledValues(run.playTail.fadeOutAt)
    source.buffer = buffer
    source.connect(gain)
    gain.connect(ctx.destination)
    source.onended = () => {
      run.playing.delete(source)
      source.disconnect()
      gain.disconnect()
      refreshPhase(run)
    }
    source.start(startAt)
    run.playAt = endAt
    run.playTail = { gain: gain.gain, fadeOutAt }
    run.playing.set(source, gain)
  }

  async function logVoiceTurn(run, sessionId, userText, assistantText) {
    try {
      sessionId ||= run.createdSessionId || await run.session
      if (!sessionId && (userText.match(/\S+/g)?.length ?? 0) >= 3) sessionId = await createChat(run)
      if (!sessionId) return
      // ctx.rest follows focus, so the backend answering may not hold the open chat. The stored
      // id still finds it in that profile's state.db.
      const stored = run.storedSessionId && sessionId !== run.createdSessionId ? { stored_session_id: run.storedSessionId } : {}
      await rest('/log-turn', {
        method: 'POST',
        body: { session_id: sessionId, ...stored, ...run.profileFields, user_text: userText, assistant_text: assistantText },
      })
    } catch { /* chat logging is best-effort */ }
  }

  function settleDirectTurn(run, wasReadback = false) {
    if (run.finishDirectTurn || asked || pendingRant || submittedUtterance === utterance) return
    const sessionId = callSession(run)
    const timer = setTimeoutImpl(() => run.finishDirectTurn(), 300)
    run.finishDirectTurn = (cancel = false) => {
      clearTimeoutImpl(timer)
      run.finishDirectTurn = null
      if (cancel || asked || pendingRant || submittedUtterance === utterance) return
      const userText = state.rantBuffer.trim()
      // A task result read aloud is already in the chat as Hermes's reply; logging it again would
      // pair it with whatever the user said over it.
      const assistantText = wasReadback ? '' : spoken.trim()
      if (!userText && !assistantText) return
      // Consume the completed turn before starting any asynchronous chat work.
      const target = sessionId || callSession(run)
      spoken = modelText = ''
      setBuffer('')
      if (!run.logAllTurns) return
      run.logging = (run.logging ?? Promise.resolve()).then(() => logVoiceTurn(run, target, userText, assistantText))
    }
  }

  function handleFrame(connection, frame) {
    const run = connection.run
    const update = frame.sessionResumptionUpdate
    if (connection.voice === run.voice && update?.newHandle && update.resumable !== false) {
      run.resumeHandle = update.newHandle
    }

    const content = frame.serverContent
    if (content) {
      const input = content.inputTranscription?.text
      if (typeof input === 'string' && input.length) {
        run.lastInputAt = nowImpl()
        const newUtterance = utteranceEnded && !run.finishInputSettle && !run.finishDirectTurn && input.trim()
        if (newUtterance) {
          utterance += 1
          utteranceEnded = asked = replyNudged = promiseNudged = false
          spoken = modelText = ''
        }
        const caption = newUtterance || !state.userTranscript ? input.trimStart() : state.userTranscript + input
        setBuffer(state.rantBuffer + input, caption.slice(-INLINE_LIVE_CAPTION_LIMIT))
      }
      if (content.interrupted) {
        flushAudio(run)
        run.thinking = false
        // The server has cancelled the generation, so the turn is over for queued results.
        readback = turnOpen = false
        turnInterrupted = true
        run.finishDirectTurn?.(true)
        utteranceEnded = true
        asked = replyNudged = promiseNudged = false
        spoken = modelText = ''
        if (state.modelTranscript) publish({ modelTranscript: '' })
      } else {
        if (content.interactionStatus) run.thinking = content.interactionStatus === 'IN_PROGRESS'
        else if (content.turnComplete) run.thinking = false
        else if (content.modelTurn || content.outputTranscription) run.thinking = true
        if (content.modelTurn || content.outputTranscription) {
          run.lastModelAt = nowImpl()
          openTurn()
        }
        for (const part of content.modelTurn?.parts ?? []) {
          if (!part.thought && typeof part.text === 'string') modelText = (modelText + part.text).slice(-1800)
          if (part.inlineData?.mimeType?.startsWith('audio/pcm') && part.inlineData.data) {
            try { playPcm(run, part.inlineData.data) } catch { /* discard a malformed audio part */ }
          }
        }
        const output = content.outputTranscription?.text
        if (typeof output === 'string' && output.length) {
          spoken += output
          const caption = modelCaptionStarted ? state.modelTranscript + output : output.trimStart()
          modelCaptionStarted = true
          publish({ modelTranscript: caption.slice(-INLINE_LIVE_CAPTION_LIMIT) })
        }
      }
    }

    if (Array.isArray(frame.toolCall?.functionCalls)) handleTools(connection, frame.toolCall.functionCalls)

    // IN_PROGRESS means more output may follow, so only IDLE or a bare turnComplete ends a turn.
    const status = content?.interactionStatus
    if ((content?.turnComplete && status !== 'IN_PROGRESS') || status === 'IDLE') {
      if (endTurn(run)) {
        if (frame.goAway) void connect(run)
        return
      }
    }
    refreshPhase(run)
    if (frame.goAway) void connect(run)
  }

  function wantsAnswer(text) {
    return WANTS_ANSWER.test(text) || WANTS_ANSWER.test(text.replace(ACKNOWLEDGEMENT_PREFIX, ''))
  }

  function isAcknowledgement(text) {
    if (!ACKNOWLEDGEMENT.test(text) || text.includes('?')) return false
    return !WANTS_ANSWER.test(text.replace(ACKNOWLEDGEMENT_PREFIX, ''))
  }

  function openTurn() {
    if (!turnOpen) modelCaptionStarted = false
    turnOpen = true
    turnHandled = false
    turnInterrupted = false
  }

  function sendText(text) {
    if (!clientText(text)) return false
    if (live) live.lastModelAt = nowImpl()
    openTurn()
    return true
  }

  // Runs once per model turn. True when it sent a reply reminder and the frame is finished.
  function endTurn(run) {
    turnOpen = false
    utteranceEnded = true
    if (turnHandled) {
      deliverNotices()
      return false
    }
    turnHandled = true
    const wasReadback = readback
    const interrupted = turnInterrupted
    readback = turnInterrupted = false
    const heard = state.rantBuffer.trim()
    const said = (spoken || modelText).trim()
    const waiting = !interrupted && !asked && !replyNudged && !pendingRant && submittedUtterance !== utterance &&
      (heard.match(/\S+/g)?.length ?? 0) >= 3 && !isAcknowledgement(heard)
    if (waiting && (wasReadback || (!said && wantsAnswer(heard)))) {
      // The user asked something and got silence, or spoke over a result being read aloud.
      // Ask once for the answer and keep the turn open so the reply is logged beside it.
      replyNudged = sendText(wasReadback
        ? `[Reply reminder] While you were reading that result, the user said: "${heard.slice(-600)}". Answer it now, or call ask_hermes if it is about their work.`
        : '[Reply reminder] The user finished speaking and is waiting. Answer now, or call ask_hermes if it is about their work.')
      if (replyNudged) {
        if (wasReadback) spoken = modelText = ''
        refreshPhase(run)
        return true
      }
    }
    if (!wasReadback && !asked && !promiseNudged && heard && detectUnfiredPromise(said)) {
      promiseNudged = sendText('[Delegation reminder] You promised to do work for the user. Call ask_hermes now with their request and any relevant visual context.')
    }
    settleDirectTurn(run, wasReadback)
    deliverNotices()
    return false
  }

  function closeSocket(connection) {
    const { socket } = connection
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
    try { socket.close(1000, 'closed') } catch { /* already closed */ }
  }

  function openSocket(run, { model, token, ws_url }, options) {
    return new Promise((resolve, reject) => {
      // The constrained endpoint and token are used only for the socket constructor.
      const url = new URL(ws_url || INLINE_LIVE_SOCKET)
      const expected = new URL(INLINE_LIVE_SOCKET)
      if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
        reject(new Error('Unexpected Gemini Live endpoint'))
        return
      }
      url.searchParams.set('access_token', token)
      const socket = new WebSocketImpl(url.href)
      const connection = { socket, run, voice: options.voice, rantLock: options.rantLock, activity: false }
      socket.binaryType = 'arraybuffer'
      const abort = event => {
        clearTimeoutImpl(timeout)
        closeSocket(connection)
        const error = new Error('Gemini Live setup failed')
        // Gateway close reasons can contain provider details. Retain only the signal for retry.
        error.quota = event?.code === 1011 && (!event.reason || /quota|rate limit|resource.?exhausted|billing/i.test(event.reason))
        reject(error)
      }
      const timeout = setTimeoutImpl(abort, 15000)
      run.abortSetup = abort
      socket.onclose = abort
      socket.onopen = () => {
        if (!send(connection, { setup: { model: model.startsWith('models/') ? model : `models/${model}` } })) abort()
      }
      socket.onmessage = ({ data }) => {
        let frame
        try {
          frame = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data))
        } catch {
          return
        }
        if (!frame || typeof frame !== 'object') return
        if (run.connection === connection) {
          handleFrame(connection, frame)
          return
        }
        if (live !== run || !frame?.setupComplete) return
        clearTimeoutImpl(timeout)
        run.abortSetup = null
        if (run.connection) {
          if (run.connection.voice !== connection.voice) {
            flushAudio(run)
            run.thinking = false
          }
          closeSocket(run.connection)
        }
        run.connection = connection
        socket.onerror = null
        socket.onclose = () => {
          if (run.connection !== connection || live !== run) return
          run.connection = null
          void connect(run)
        }
        resolve()
      }
    })
  }

  async function recentHistory(run) {
    const sessionId = run.pinnedSessionId
    if (!sessionId) return null
    let timer
    const deadline = new Promise(resolve => {
      run.skipHistory = () => resolve(null)
      timer = setTimeoutImpl(run.skipHistory, 2000)
    })
    try {
      const response = await Promise.race([rpc('session.history', { session_id: sessionId }, 2000), deadline])
      if (live !== run || !Array.isArray(response?.messages)) return null
      const history = []
      for (let i = response.messages.length - 1; i >= 0 && history.length < 12; i--) {
        const row = response.messages[i]
        if ((row?.role === 'user' || row?.role === 'assistant') && typeof row.text === 'string' && row.text.trim()) {
          history.push({ role: row.role, text: row.text.trim().slice(0, 500) })
        }
      }
      return history.reverse()
    } catch {
      return null
    } finally {
      clearTimeoutImpl(timer)
      run.skipHistory = null
    }
  }

  function connect(run) {
    if (run.connecting) return run.connecting
    run.connecting = Promise.resolve().then(async () => {
      const history = await run.history
      if (live !== run) return
      do {
        const voice = run.voice
        const proactiveVideo = run.proactiveVideo
        const rantLock = run.rantLock
        const resume = run.resumeHandle
        if (!run.connection) publish({ phase: 'connecting' })
        const mint = resumeHandle => rest('/session', {
          method: 'POST',
          body: {
            ...(voice ? { voice } : {}),
            ...(proactiveVideo === undefined ? {} : { proactive_video: proactiveVideo }),
            ...(history?.length && !resumeHandle ? { history } : {}),
            ...(rantLock === undefined ? {} : { rant_lock: rantLock }),
            resume_handle: resumeHandle,
            ...(run.noSearch ? { no_search: true } : {}),
            ...run.profileFields,
          },
        })
        const open = async resumeHandle => {
          const result = await mint(resumeHandle)
          if (live !== run) return null
          if (!result?.token) throw new Error('Missing Gemini Live session')
          const model = result.model || 'gemini-4-live'
          const effectiveVoice = result.voice || voice || ''
          const effectiveRantLock = result.rant_lock ?? rantLock ?? result.default_rant_lock
          await openSocket(run, { ...result, model }, { voice: effectiveVoice, rantLock: effectiveRantLock ?? false })
          return {
            model, voice: effectiveVoice,
            proactiveVideo: result.proactive_video ?? proactiveVideo ?? true,
            rantLock: effectiveRantLock,
            logAllTurns: result.log_all_turns !== false,
            defaultVideoMode: INLINE_LIVE_VIDEO_MODES.includes(result.default_video_mode) ? result.default_video_mode : 'off',
            runtime: {
              settleMs: clampInlineSetting(result.settle_ms, 150, 1500, 450),
              videoFps: clampInlineSetting(result.video_fps, 0.5, 2, INLINE_LIVE_DEFAULT_VIDEO_FPS),
              screenMaxWidth: Math.round(clampInlineSetting(result.screen_max_width, 640, 1920, 1280)),
              screenQuality: Math.round(clampInlineSetting(result.screen_quality, 40, 95, 82)),
            },
          }
        }
        const openWithQuotaRecovery = async resumeHandle => {
          try {
            return await open(resumeHandle)
          } catch (error) {
            if (live !== run || !error?.quota || run.noSearch) throw error
            run.noSearch = true
            return open(resumeHandle)
          }
        }
        let properties
        try {
          properties = await openWithQuotaRecovery(resume)
        } catch (error) {
          if (!resume || live !== run) throw error
          if (run.resumeHandle === resume) run.resumeHandle = ''
          properties = await openWithQuotaRecovery('')
        } finally {
          run.abortSetup = null
        }
        if (live !== run || !properties) return
        run.history = null
        const { model, runtime, logAllTurns, defaultVideoMode } = properties
        const previousRuntime = run.runtime
        const optionsChanged = voice !== run.voice || proactiveVideo !== run.proactiveVideo || rantLock !== run.rantLock
        if (voice === run.voice) run.voice = properties.voice
        if (proactiveVideo === run.proactiveVideo) run.proactiveVideo = properties.proactiveVideo
        if (rantLock === run.rantLock) run.rantLock = properties.rantLock
        run.runtime = runtime
        run.logAllTurns = run.allowLogging && logAllTurns
        if (capture?.timer !== undefined && previousRuntime?.videoFps !== runtime.videoFps) scheduleVideoPoll(capture)
        clearTimeoutImpl(run.rotation)
        run.rotation = setTimeoutImpl(() => { void connect(run) }, 600000)
        publish({
          model, voice: run.voice, videoFps: runtime.videoFps, proactiveVideo: run.proactiveVideo,
          rantLock: run.rantLock ?? false,
          phase: run.playing.size ? 'speaking' : run.thinking ? 'thinking' : 'listening',
        })
        if (!previousRuntime && live === run) void setVideoMode(run.videoMode ?? defaultVideoMode)
        turnOpen = readback = turnInterrupted = false
        deliverNotices()
        if (!optionsChanged) break
      } while (live === run)
    }).catch(async () => {
      if (live !== run) return
      await stop()
      if (disposed || live) return
      publish({ phase: 'error' })
      report('Could not connect to Gemini Live. Check the Gemini configuration and try again.')
    }).finally(() => { run.connecting = null })
    return run.connecting
  }

  function stopTracks(stream) {
    for (const track of stream?.getTracks() ?? []) track.stop()
  }

  async function openMicrophone(run) {
    const media = navigatorImpl?.mediaDevices
    if (!media?.getUserMedia || !AudioContextImpl) throw new Error('Audio capture unavailable')
    const ctx = new AudioContextImpl()
    run.audio = ctx
    try {
      run.playAudio = new AudioContextImpl({ sampleRate: INLINE_LIVE_PLAYBACK_RATE })
    } catch {
      run.playAudio = new AudioContextImpl()
    }
    // Start from the button gesture so the browser can grant playback.
    const resumed = Promise.all([ctx.resume(), run.playAudio.resume()])
    const captured = media.getUserMedia({
      audio: { channelCount: 1, autoGainControl: true, echoCancellation: true, noiseSuppression: true },
    })
      .then(stream => {
        if (live === run) run.micStream = stream
        else stopTracks(stream)
        return stream
      })
    const [, stream] = await Promise.all([resumed, captured])
    if (live !== run) return
    const encoder = createInlineMicEncoder(ctx.sampleRate || 48000)
    const mic = ctx.createMediaStreamSource(stream)
    const processor = ctx.createScriptProcessor(2048, 1, 1)
    const silentGain = ctx.createGain()
    run.mic = mic
    run.processor = processor
    run.silentGain = silentGain
    silentGain.gain.value = 0
    processor.onaudioprocess = ({ inputBuffer, outputBuffer }) => {
      outputBuffer.getChannelData(0).fill(0)
      const connection = run.connection
      if (live !== run || state.muted) return
      const samples = inputBuffer.getChannelData(0)
      let power = 0
      for (const value of samples) power += value * value
      const level = Math.min(1, Math.sqrt(power / Math.max(1, samples.length)))
      if (ctx.currentTime >= run.nextMeter) {
        run.nextMeter = ctx.currentTime + 0.1
        publish({ micLevel: level })
      }
      if (audioPaused || !connection || (connection.rantLock && pendingRant)) return
      if (connection.rantLock && !connection.activity) {
        if (level < 0.01 || !realtime({ activityStart: {} })) return
        connection.activity = true
      }
      const data = encoder(samples)
      if (data) realtime({ audio: { data, mimeType: 'audio/pcm;rate=16000' } })
    }
    mic.connect(processor)
    processor.connect(silentGain)
    silentGain.connect(ctx.destination)
  }

  function stopVideo() {
    if (!capture) return
    const current = capture
    capture = null
    captureGeneration += 1
    clearIntervalImpl(current.timer)
    if (current.video) {
      current.video.pause()
      current.video.srcObject = null
    }
    stopTracks(current.stream)
  }

  function videoUnavailable(current, error) {
    if (current.generation !== captureGeneration) return
    stopVideo()
    publish({ videoMode: 'off', previewDataUrl: '', webcamReady: false })
    const label = current.mode === 'screen' ? 'Screen capture' : 'Camera'
    if (current.mode === 'screen' && /may be closed/i.test(error?.message)) {
      report('Screen capture failed. The selected window or display may be closed. Choose another source.')
      return
    }
    const denied = /permission|denied|notallowed|not authorized/i.test(`${error?.name} ${error?.message}`)
    report(denied ? `${label} permission was denied. Allow access in your system or browser settings and try again.` :
      `${label} is unavailable. Check that it is available in this browser and try again.`)
  }

  async function openVideo(current) {
    const media = navigatorImpl?.mediaDevices
    const screen = current.mode === 'screen'
    const stream = screen
      ? await media.getDisplayMedia({ video: true, audio: false })
      : await media.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      })
    if (current.generation !== captureGeneration) {
      stopTracks(stream)
      return
    }
    current.stream = stream
    const video = document.createElement('video')
    current.video = video
    current.canvas = document.createElement('canvas')
    video.muted = video.playsInline = true
    video.srcObject = stream
    for (const track of stream.getVideoTracks()) {
      track.addEventListener('ended', () => {
        if (current.generation === captureGeneration) void setVideoMode('off')
      }, { once: true })
    }
    if (stream.active === false) throw new Error('Video stream ended')
    if (!screen) publish({ webcamReady: true })
    await video.play()
  }

  function screenNeedsBrowser(issue) {
    return /(?:unsupported|non[-_ ]?macos|macos.only|only (?:supported )?on macos|not (?:on )?macos|requires macos)/i.test(issue)
  }

  async function pollVideo(current) {
    if (current.inFlight || current.generation !== captureGeneration) return
    current.inFlight = true
    try {
      const { screenMaxWidth, screenQuality } = current.run.runtime
      let data
      if (current.video) {
        const { video, canvas } = current
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
        const scale = current.mode === 'webcam'
          ? Math.min(1, 960 / video.videoWidth)
          : Math.min(1, screenMaxWidth / Math.max(video.videoWidth, video.videoHeight))
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height)
        data = canvas.toDataURL('image/jpeg', screenQuality / 100).split(',')[1]
      } else if (current.mode === 'screen') {
        const params = new URLSearchParams()
        const sourceId = state.screenSource?.id
        if (sourceId) params.set('source', sourceId)
        params.set('max_width', screenMaxWidth)
        params.set('quality', screenQuality)
        const frame = await rest(`/screen-frame?${params}`, { method: 'GET' })
        if (current.generation !== captureGeneration) return
        const issue = [frame?.code, frame?.error, frame?.detail, frame?.reason, frame?.message].join(' ')
        if (screenNeedsBrowser(issue)) {
          await openVideo(current)
          return
        }
        if (frame?.ok === false || frame?.error || frame?.detail) throw new Error(issue)
        data = frame?.data ?? frame?.jpeg_base64
      }
      if (current.generation !== captureGeneration || typeof data !== 'string' || !data) return
      realtime({ video: { data, mimeType: 'image/jpeg' } })
      publish({ previewDataUrl: `data:image/jpeg;base64,${data}` })
    } catch (error) {
      if (current.generation !== captureGeneration) return
      const detail = `${error?.code} ${error?.message}`
      if (!current.stream && current.mode === 'screen' && screenNeedsBrowser(detail)) {
        try { await openVideo(current) } catch (fallbackError) { videoUnavailable(current, fallbackError) }
      } else {
        videoUnavailable(current, error)
      }
    } finally {
      current.inFlight = false
    }
  }

  function scheduleVideoPoll(current) {
    clearIntervalImpl(current.timer)
    current.timer = setIntervalImpl(() => { void pollVideo(current) }, Math.round(1000 / current.run.runtime.videoFps))
  }

  async function setVideoMode(mode, { screenSource } = {}) {
    if (disposed || !INLINE_LIVE_VIDEO_MODES.includes(mode)) return
    const run = live
    if (run) run.videoMode = mode
    if (capture?.mode === mode && screenSource === undefined) return
    stopVideo()
    const current = mode === 'off' || !run?.runtime ? null : { mode, run, generation: ++captureGeneration, inFlight: false }
    capture = current
    publish({
      videoMode: mode, previewDataUrl: '', webcamReady: false,
      screenSource: screenSource === undefined ? state.screenSource : screenSource,
    })
    if (!current || current.generation !== captureGeneration) return
    if (mode === 'webcam') {
      try { await openVideo(current) } catch (error) { videoUnavailable(current, error) }
    }
    if (current.generation !== captureGeneration) return
    scheduleVideoPoll(current)
    await pollVideo(current)
  }

  async function refreshScreenSources() {
    if (disposed) return state.screenSources
    const request = ++screenSourcesRequest
    const previous = state.screenSources
    publish({ screenSources: { ...previous, loading: true, error: null } })
    let screenSources
    try {
      const result = await rest('/screen-sources')
      if (result?.ok === false || result?.error || result?.detail) {
        throw new Error(result.error || result.detail || 'Could not load screen sources.')
      }
      screenSources = {
        displays: Array.isArray(result?.displays) ? result.displays : [],
        windows: Array.isArray(result?.windows) ? result.windows : [],
        loading: false, error: null,
      }
    } catch (error) {
      screenSources = { ...previous, loading: false, error: error?.message || 'Could not load screen sources.' }
    }
    if (!disposed && request === screenSourcesRequest) publish({ screenSources })
    return screenSources
  }

  function setScreenSource(source) {
    let screenSource = null
    if (source) {
      const id = String(source.id)
      screenSource = {
        id,
        kind: source.kind || (id.startsWith('window:') ? 'window' : 'display'),
        label: String(source.label || source.id),
      }
    }
    return setVideoMode('screen', { screenSource })
  }

  function getWebcamStream() {
    return capture?.mode === 'webcam' ? capture.stream ?? null : null
  }

  function setOption(key, enabled) {
    const value = Boolean(enabled)
    if (disposed || (live ? live[key] : state[key]) === value) return Promise.resolve()
    if (live) live[key] = value
    publish({ [key]: value })
    return live ? connect(live) : Promise.resolve()
  }

  function setVoice(voice) {
    if (disposed || typeof voice !== 'string') return
    voice = voice.trim()
    const run = live
    if (!voice || voice === (run?.voice ?? state.voice)) return
    if (run) {
      run.voice = voice
      // The resume handle belongs to the session configured with the previous voice.
      run.resumeHandle = ''
    }
    publish({ voice })
    if (run && live === run) return connect(run)
  }

  function setAudioPaused(paused) {
    paused = Boolean(paused)
    if (disposed || audioPaused === paused) return
    audioPaused = paused
    if (paused && live) {
      flushAudio(live)
      refreshPhase(live)
    }
  }

  async function start(opts = {}) {
    if (disposed) return
    if (live) {
      await live.starting
      return
    }
    audioPaused = false
    const voice = typeof opts.voice === 'string' ? opts.voice.trim() : ''
    const sessionId = (typeof opts.sessionId === 'string' && opts.sessionId.trim()) || getFocusedSessionId()
    const pinnedSessionId = sessionId && sessionId !== 'new' ? sessionId : ''
    const storedSessionId = (typeof opts.storedSessionId === 'string' && opts.storedSessionId.trim()) || ''
    const run = {
      resumeHandle: '', toolIds: new Set(), playing: new Map(), playAt: 0, nextMeter: 0, thinking: false,
      lastInputAt: 0, profileFields: profileFields(), allowLogging: (opts.logAllTurns ?? deps.logAllTurns) !== false,
      pinnedSessionId, storedSessionId, focusedSessionId: pinnedSessionId,
      voice: voice || undefined,
      proactiveVideo: opts.proactiveVideo === undefined ? undefined : Boolean(opts.proactiveVideo),
      rantLock: opts.rantLock === undefined ? undefined : Boolean(opts.rantLock),
      videoMode: INLINE_LIVE_VIDEO_MODES.includes(opts.videoMode) ? opts.videoMode : undefined,
    }
    live = run
    run.history = recentHistory(run)
    asked = replyNudged = promiseNudged = readback = turnOpen = turnInterrupted = turnHandled = false
    utteranceEnded = true
    spoken = modelText = ''
    publish({
      active: true, phase: 'connecting', elapsedSec: 0, lastError: null,
      userTranscript: '', modelTranscript: '',
      ...(voice ? { voice } : {}),
      rantLock: run.rantLock ?? false, proactiveVideo: run.proactiveVideo ?? true,
      videoMode: run.videoMode ?? 'off', videoFps: INLINE_LIVE_DEFAULT_VIDEO_FPS,
    })
    const startedAt = nowImpl()
    run.clock = setIntervalImpl(() => {
      if (live === run) publish({ elapsedSec: Math.floor((nowImpl() - startedAt) / 1000) })
    }, 1000)
    const mic = openMicrophone(run).catch(async () => {
      if (live !== run) return
      await stop()
      if (disposed || live) return
      publish({ phase: 'error' })
      report('Could not open the microphone. Allow microphone access and try again.')
    })
    run.starting = Promise.all([mic, connect(run)])
    await run.starting
  }

  function tasksSettled() {
    if (!tasks.size) return Promise.resolve()
    return new Promise(resolve => {
      const timer = setTimeoutImpl(done, 900000)
      function done() {
        clearTimeoutImpl(timer)
        resolve()
      }
      idleWaiters.push(done)
    })
  }

  async function stop() {
    audioPaused = false
    const run = live
    if (!run) return
    live = null
    run.skipHistory?.()
    run.finishInputSettle?.()
    run.finishDirectTurn?.()
    if (pendingRant) {
      clearTimeoutImpl(pendingRant.timer)
      pendingRant.resolve()
      pendingRant = null
    }
    stopVideo()
    clearIntervalImpl(run.clock)
    clearTimeoutImpl(run.rotation)
    run.abortSetup?.()
    if (run.connection) closeSocket(run.connection)
    if (run.processor) {
      run.processor.onaudioprocess = null
      run.processor.disconnect()
    }
    run.mic?.disconnect()
    run.silentGain?.disconnect()
    stopTracks(run.micStream)
    flushAudio(run)
    publish({ active: false, phase: 'idle', previewDataUrl: '', webcamReady: false, micLevel: 0,
      userTranscript: '', modelTranscript: '' })
    // Delegated turns keep the chat's connection until they report, or 15 minutes pass.
    void Promise.all([run.logging, tasksSettled()]).finally(() => deps.onStopped?.())
    await Promise.all([run.audio, run.playAudio].map(async ctx => {
      try { await ctx?.close() } catch { /* already closed */ }
    }))
  }

  function toggleMute() {
    if (disposed) return
    const muted = !state.muted
    publish({ muted, micLevel: 0 })
    if (muted && live?.connection && !live.connection.rantLock) realtime({ audioStreamEnd: true })
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (pendingRant) {
      clearTimeoutImpl(pendingRant.timer)
      pendingRant.resolve()
      pendingRant = null
    }
    unsubscribe?.()
    tasks.clear()
    for (const resolve of idleWaiters.splice(0)) resolve()
    notices.length = 0
    noticeTimes.length = 0
    clearTimeoutImpl(deliverTimer)
    deliverTimer = null
    void stop()
  }

  return {
    start, stop, toggleMute, setVoice, setAudioPaused, setVideoMode, sendRant, getState, getStatus, dispose,
    refreshScreenSources, setScreenSource, getWebcamStream,
    setProactiveVideo: enabled => setOption('proactiveVideo', enabled),
    setRantLock: enabled => setOption('rantLock', enabled),
  }
}

/* __EXPORT_START__ */
export { createInlineLiveEngine, detectUnfiredPromise, buildVerbatimPrompt };
/* __EXPORT_END__ */
