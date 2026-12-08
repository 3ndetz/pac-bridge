import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { createOpencodeTurnChannel } from './opencode-turn-channel.mjs'
import { mapQuestionAnswers } from './question-answers.mjs'
import { normalizePacBackgroundTasks } from './pac-background-tasks.mjs'

function userPrompt(content) {
  if (typeof content === 'string' && content) return [{ type: 'text', text: content }]
  if (!Array.isArray(content) || !content.length || content.length > 32) throw new Error('Unsupported user message')
  return content.map((part) => {
    if (part?.type === 'text' && typeof part.text === 'string') return { type: 'text', text: part.text }
    const url = part?.type === 'image_url' && (typeof part.image_url === 'string' ? part.image_url : part.image_url?.url)
    const match = typeof url === 'string' && /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url)
    if (!match || match[2].length % 4 !== 0 || Buffer.from(match[2], 'base64').toString('base64') !== match[2]) throw new Error('Unsupported user attachment')
    return { type: 'image', mimeType: match[1], data: match[2] }
  })
}

// Experimental transport. Unsupported events and permissions terminate the
// turn rather than being translated into a successful text answer.
export function createOpencodeProvider({ router, token, cwd, maxBodyBytes = 16 * 1024 * 1024, permissionTimeoutMs = 600000, onFailure = () => {}, onBackgroundTasks = () => {}, onToolUpdate, requestQuestionForm, stopGuard, enableExperimentalTaskStop = false }) {
  if (!router || typeof router.prompt !== 'function' || typeof token !== 'string' || token.length < 32 || typeof cwd !== 'string' || !cwd || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || !Number.isSafeInteger(permissionTimeoutMs) || permissionTimeoutMs < 1 || typeof onBackgroundTasks !== 'function' || (requestQuestionForm !== undefined && typeof requestQuestionForm !== 'function') || (onToolUpdate !== undefined && typeof onToolUpdate !== 'function') || typeof enableExperimentalTaskStop !== 'boolean' || (stopGuard !== undefined && typeof stopGuard?.claim !== 'function')) throw new Error('Invalid provider configuration')
  const expected = Buffer.from(`Bearer ${token}`)
  const seen = new Map()
  const turns = new Map()
  const compacted = new Map()
  const compacting = new Set()
  let closing = false
  const stopRequests = new Set()
  function cancelTurn(sessionId, turn) {
    clearTimeout(turn.timer)
    turn.cancellation.abort()
    turn.channel.close()
    if (turns.get(sessionId) === turn) turns.delete(sessionId)
  }
  const server = createServer(async (request, response) => {
    const fail = (status, message) => { if (!response.headersSent) response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } })); else response.destroy() }
    const auth = Buffer.from(request.headers.authorization || '')
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return fail(401, 'Unauthorized')
    if (closing) return fail(503, 'PAC provider is shutting down')
    if (request.method !== 'POST' || !['/v1/chat/completions', '/pac/approval', '/pac/compact', '/pac/tasks/stop'].includes(request.url)) return fail(404, 'Not found')
    const sessionId = request.headers['x-pac-session-id']
    const messageId = request.headers['x-pac-message-id']
    if (request.url === '/v1/chat/completions' && (typeof sessionId !== 'string' || typeof messageId !== 'string' || !sessionId || !messageId || sessionId.length > 512 || messageId.length > 512 || /[\x00-\x1f]/.test(sessionId + messageId))) return fail(400, 'Missing OpenCode session or message identity')
    let messages
    try {
      let size = 0
      const chunks = []
      const bodyLimit = request.url === '/v1/chat/completions' ? maxBodyBytes : Math.min(maxBodyBytes, 1024 * 1024)
      for await (const chunk of request) {
        size += chunk.length
        if (size > bodyLimit) return fail(413, 'Request too large')
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (closing) return fail(503, 'PAC provider is shutting down')
      if (request.url === '/pac/tasks/stop') {
        if (!enableExperimentalTaskStop) return fail(404, 'Not found')
        const valid = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\x00-\x1f\x7f]/.test(value)
        if (!valid(body.sessionId) || !valid(body.taskId) || !valid(body.requestId)) return fail(400, 'Invalid task stop request')
        const turn = turns.get(body.sessionId)
        if (!turn || typeof router.stopTask !== 'function' || !router.hasSession?.(body.sessionId)) return fail(400, 'No active PAC session for this task')
        const key = JSON.stringify([body.sessionId, body.requestId])
        if (stopRequests.has(key)) return fail(409, 'Duplicate stop request; outcome may be unknown')
        if (stopRequests.size >= 4096) return fail(503, 'Stop request capacity reached')
        stopRequests.add(key)
        try { await stopGuard?.claim(body.sessionId, body.taskId) }
        catch { return fail(409, 'Task stop was already requested or its state requires review') }
        let result
        try { result = await router.stopTask({ sessionId: body.sessionId, model: turn.model, cwd }, body.taskId) }
        catch { return fail(502, 'Task stop failed or its outcome is unknown; do not retry without review') }
        if (!['stop_requested', 'stopped', 'completed', 'failed', 'timed_out'].includes(result?.status)) return fail(502, 'Task stop outcome is unknown; do not retry without review')
        return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: result.status }))
      }
      if (request.url === '/pac/compact') {
        if (typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 512 || /[\x00-\x1f]/.test(body.sessionId) || typeof router.compact !== 'function') return fail(400, 'Invalid compaction request')
        if (compacted.has(body.sessionId) || compacting.has(body.sessionId)) return fail(409, 'PAC compaction result is already pending')
        compacting.add(body.sessionId)
        try {
          const result = await router.compact(body.sessionId)
          if (closing) return fail(503, 'PAC provider is shutting down')
          if (!result) return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ handled: false }))
          const nonce = randomUUID()
          compacted.set(body.sessionId, { nonce, summary: result.summary || 'The PAC conversation was compacted; its retained context remains on the controller.' })
          return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ handled: true, nonce }))
        } finally { compacting.delete(body.sessionId) }
      }
      if (request.url === '/pac/approval') {
        const turn = turns.get(body.sessionId)
        const permission = turn?.pending
        if (!permission || permission.id !== body.id || (permission.resolved && body.action !== 'cancel') || !['inspect', 'resolve', 'cancel'].includes(body.action)) return fail(400, 'Unknown permission')
        if (body.action === 'inspect') {
          const toolCall = permission.toolCall || {}
          const title = typeof toolCall.title === 'string' ? toolCall.title.slice(0, 512) : 'PAC action'
          return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ title, toolCall }))
        }
        if (body.action === 'cancel') {
          if (turn.streaming) return fail(409, 'A PAC response segment is active')
          if (!permission.resolved) {
            const option = permission.options.find((entry) => entry.kind === 'reject_once')
            if (!option) return fail(400, 'Permission cancellation is unsupported')
            turn.channel.resolvePermission(permission.id, body.sessionId, option.optionId)
            permission.resolved = true
          }
          clearTimeout(turn.timer)
          // OpenCode ends the assistant message on rejection without sending
          // a continuation. Cancel remotely and retain the turn until ACP
          // confirms its end; a following user message must wait for that.
          turn.cancellation.abort()
          turn.timer = setTimeout(() => cancelTurn(body.sessionId, turn), 15000)
          turn.settled = (async () => {
            while (true) {
              const event = await turn.channel.next()
              if (event.type === 'done' || event.type === 'error') break
              if (event.type === 'permission') { cancelTurn(body.sessionId, turn); break }
            }
            clearTimeout(turn.timer)
            if (turns.get(body.sessionId) === turn) turns.delete(body.sessionId)
            turn.channel.close()
          })()
          return response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
        }
        if (permission.question && body.action === 'resolve') {
          if (!Array.isArray(body.answers) || body.answers.length !== permission.questions.length) return fail(400, 'Invalid question answers')
          const answers = Object.fromEntries(body.answers.map((answer, index) => [String(index), answer]))
          try { mapQuestionAnswers(permission.questions, answers) } catch { return fail(400, 'Invalid question answers') }
          const option = permission.options.find((entry) => entry.kind === 'allow_once')
          if (!option) return fail(400, 'Answer is unsupported')
          turn.channel.resolvePermission(permission.id, body.sessionId, option.optionId, answers)
          permission.resolved = true
          return response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
        }
        if (!['allow', 'deny'].includes(body.decision)) return fail(400, 'Invalid decision')
        const kind = body.decision === 'allow' ? 'allow_once' : 'reject_once'
        const option = permission.options.find((entry) => entry.kind === kind)
        if (!option) return fail(400, 'Decision is unsupported')
        turn.channel.resolvePermission(permission.id, body.sessionId, option.optionId)
        permission.resolved = true
        return response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      }
      const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
      const providerId = request.headers['x-pac-provider-id']
      if (providerId !== undefined) {
        if (typeof providerId !== 'string' || !/^PAC_[A-Za-z0-9_.-]+$/.test(providerId) || typeof body.model !== 'string' || !body.model) return fail(400, 'Invalid PAC provider identity')
        body.model = `${providerId}/${body.model}`
      }
      if (body.stream !== true || typeof body.model !== 'string' || !body.model.startsWith('PAC_') || !last || !['user', 'tool'].includes(last.role)) return fail(400, 'Unsupported provider request')
      const pendingCompaction = compacted.get(sessionId)
      const compactText = typeof last.content === 'string' ? last.content : Array.isArray(last.content) ? last.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : ''
      if (pendingCompaction && compactText.startsWith(`PAC_BRIDGE_COMPACT_RESULT:${pendingCompaction.nonce}`)) {
        compacted.delete(sessionId)
        const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: messageId, object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        return response.end(chunk({ role: 'assistant', content: pendingCompaction.summary }) + chunk({}, 'stop') + 'data: [DONE]\n\n')
      }
      // OpenCode also sends auxiliary requests with the same message id and
      // no tools (for example title generation). Never send those to Claude.
      // A real turn with tools disabled is intentionally unsupported for now.
      if (!Array.isArray(body.tools) || !body.tools.length) return fail(400, 'PAC requests without tools are unsupported')
      messages = seen.get(sessionId)
      if (!messages) {
        if (seen.size >= 1024) return fail(503, 'Session capacity reached')
        messages = new Map()
        seen.set(sessionId, messages)
      }
      let turn = turns.get(sessionId)
      if (last.role === 'user') {
        let prompt
        try { prompt = userPrompt(last.content) } catch { return fail(400, 'Unsupported user message or attachment') }
        const hasPriorConversation = body.messages.some((entry) => entry.role === 'assistant' || entry.role === 'tool') || body.messages.filter((entry) => entry.role === 'user').length > 1
        if (hasPriorConversation && !router.hasSession?.(sessionId) && !await router.canResume?.(sessionId)) return fail(400, 'PAC session binding is unavailable; refusing to start a different conversation')
        if (messages.has(messageId)) return fail(400, messages.get(messageId))
        if (messages.size >= 4096) return fail(503, 'Session turn capacity reached')
        const stop = prompt.length === 1 && prompt[0].type === 'text' && /^PAC_BRIDGE_STOP_TASK ([^\s\x00-\x1f]{1,512})$/.exec(prompt[0].text)
        if (stop) {
          messages.set(messageId, 'Duplicate turn; outcome may be unknown')
          if (typeof router.stopTask !== 'function' || !router.hasSession?.(sessionId)) return fail(400, 'No live PAC session for this task')
          try { await stopGuard?.claim(sessionId, stop[1]) }
          catch { return fail(409, 'Task stop was already requested or its state requires review') }
          const result = await router.stopTask({ sessionId, model: body.model, cwd }, stop[1])
          const statuses = { stop_requested: '[PAC stop request accepted]', stopped: '[PAC task stopped]', completed: '[PAC task already completed]', failed: '[PAC task already failed]', timed_out: '[PAC task already timed out]' }
          if (!Object.hasOwn(statuses, result?.status)) throw new Error('PAC task stop outcome is unknown')
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: messageId, object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
          return response.end(chunk({ role: 'assistant', content: statuses[result.status] }) + chunk({}, 'stop') + 'data: [DONE]\n\n')
        }
        if (turn?.settled) { await turn.settled; turn = turns.get(sessionId) }
        if (turn) return fail(400, 'A PAC turn is already active')
        messages.set(messageId, 'Duplicate turn; outcome may be unknown')
        const cancellation = new AbortController()
        const channel = createOpencodeTurnChannel({ sessionId })
        turn = { messageId, model: body.model, cancellation, channel, pending: null, streaming: false }
        turns.set(sessionId, turn)
        channel.start((update) => router.prompt({ sessionId, model: body.model, cwd }, prompt, update, { signal: cancellation.signal, mustResume: hasPriorConversation }))
      } else {
        if (!turn || turn.messageId !== messageId || turn.model !== body.model || last.tool_call_id !== turn.pending?.id) return fail(400, 'Invalid PAC continuation')
        if (!turn.pending.resolved && turn.pending.question) {
          const option = turn.pending.options.find((entry) => entry.kind === 'reject_once')
          if (!option) return fail(400, 'Question cancellation is unsupported')
          turn.channel.resolvePermission(turn.pending.id, sessionId, option.optionId)
          turn.pending.resolved = true
        }
        if (!turn.pending.resolved) return fail(400, 'Invalid PAC continuation')
        clearTimeout(turn.timer)
        turn.pending = null
      }
      if (turn.streaming) return fail(400, 'A PAC response segment is already active')
      turn.streaming = true
      let completed = false
      response.on('close', () => { if (!completed) cancelTurn(sessionId, turn) })
      let started = false
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: messageId, object: 'chat.completion.chunk', created: 0,
        model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      const write = (delta, finish = null) => {
        if (!started) {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          response.write(chunk({ role: 'assistant' }))
          started = true
        }
        response.write(chunk(delta, finish))
      }
      while (true) {
        const event = await turn.channel.next()
        if (event.type === 'permission') {
          if (event.question) {
            const questions = event.toolCall?.rawInput?.questions
            if (!Array.isArray(questions) || !questions.length || questions.length > 4 ||
                questions.some((q) => typeof q?.question !== 'string' || !q.question || q.question.length > 16384 || typeof q.header !== 'string' ||
                  !Array.isArray(q.options) || !q.options.length || q.options.length > 20 || q.options.some((o) => typeof o?.label !== 'string' || !o.label || typeof o.description !== 'string'))) throw new Error('PAC interactive questions are not supported by this OpenCode adapter')
            const form = requestQuestionForm?.(sessionId, event.toolCall?.toolCallId, questions,
              { signal: turn.cancellation.signal, timeoutMs: permissionTimeoutMs })
            if (form) {
              write({})
              const answers = await form
              if (turn.cancellation.signal.aborted) return
              const option = event.options.find((entry) => entry.kind === (answers === null ? 'reject_once' : 'allow_once'))
              if (!option) throw new Error('PAC question response is unsupported')
              if (answers !== null) mapQuestionAnswers(questions, answers)
              turn.channel.resolvePermission(event.id, sessionId, option.optionId, answers)
              continue
            }
            if (!body.tools.some((tool) => tool.function?.name === 'question')) throw new Error('PAC interactive questions are not supported by this OpenCode adapter')
            turn.pending = { ...event, questions, resolved: false }
            turn.timer = setTimeout(() => cancelTurn(sessionId, turn), permissionTimeoutMs)
            turn.timer.unref()
            write({ tool_calls: [{ index: 0, id: event.id, type: 'function', function: { name: 'question', arguments: JSON.stringify({ questions: questions.map((q) => ({ question: q.question, header: q.header, options: q.options, multiple: q.multiSelect === true })) }) } }] })
            write({}, 'tool_calls')
            turn.streaming = false
            completed = true
            response.end('data: [DONE]\n\n')
            return
          }
          if (!body.tools.some((tool) => tool.function?.name === 'pac_approval') ||
              !event.options.some((option) => option.kind === 'allow_once') || !event.options.some((option) => option.kind === 'reject_once')) throw new Error('PAC permission cannot be represented')
          turn.pending = { ...event, resolved: false }
          turn.timer = setTimeout(() => cancelTurn(sessionId, turn), permissionTimeoutMs)
          turn.timer.unref()
          const operation = Object.fromEntries(['title', 'kind', 'rawInput'].filter((key) => Object.hasOwn(event.toolCall || {}, key)).map((key) => [key, event.toolCall[key]]))
          const description = JSON.stringify(operation)
          if (Buffer.byteLength(description) > 1024 * 1024) throw new Error('PAC approval details exceed size limit')
          if (!onToolUpdate) write({ content: `\n[PAC approval requested]\n${description}\n` })
          write({ tool_calls: [{ index: 0, id: event.id, type: 'function', function: { name: 'pac_approval', arguments: JSON.stringify({ id: event.id }) } }] })
          write({}, 'tool_calls')
          turn.streaming = false
          completed = true
          response.end('data: [DONE]\n\n')
          return
        }
        if (event.type === 'error') throw event.error
        if (event.type === 'done') {
          if (event.result?.stopReason !== 'end_turn') throw new Error('PAC turn did not finish normally')
          write({}, 'stop')
          turn.streaming = false
          turns.delete(sessionId)
          completed = true
          turn.channel.close()
          response.end('data: [DONE]\n\n')
          return
        }
        const { method, params } = event.event
        const update = params?.update
        if (method === 'opencode/session/child_update') {
          if (params?.background !== undefined && typeof params.background !== 'boolean') throw new Error('Invalid PAC subagent background state')
          if (params?.name !== undefined && typeof params.name !== 'string') throw new Error('Invalid PAC subagent name')
          const visible = Object.fromEntries(['childSessionId', 'parentSessionId', 'depth', 'type', 'status', 'name', 'background'].filter((key) => Object.hasOwn(params || {}, key)).map((key) => [key, params[key]]))
          if (update) visible.update = Object.fromEntries(['sessionUpdate', 'toolCallId', 'title', 'kind', 'status', 'rawInput', 'rawOutput', 'content', 'locations']
            .filter((key) => Object.hasOwn(update, key)).map((key) => [key, update[key]]))
          const description = JSON.stringify(visible)
          if (Buffer.byteLength(description) > 1024 * 1024) throw new Error('PAC child update exceeds size limit')
          write({ content: `\n[PAC subagent event]\n${description}\n` })
          continue
        }
        if (method === 'pac/background_tasks_changed') {
          const tasks = normalizePacBackgroundTasks(params?.tasks)
          const description = JSON.stringify(tasks)
          if (Buffer.byteLength(description) > 1024 * 1024) throw new Error('PAC background task update exceeds size limit')
          onBackgroundTasks(sessionId, tasks)
          write({ content: `\n[PAC background tasks]\n${description}\n` })
          continue
        }
        if (method === 'session/update' && update?.sessionUpdate === 'available_commands_update') {
          continue
        }
        if (method === '_auth/status_update') {
          continue
        }
        if (method === 'session/update' && update?.sessionUpdate === 'usage_update') {
          continue
        }
        if (method === 'session/update' && update?.sessionUpdate === 'session_info_update') {
          // Session metadata is not assistant text, including after compaction or resume.
          continue
        }
        if (method === 'session/update' && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
          const visible = Object.fromEntries(['sessionUpdate', 'toolCallId', 'title', 'kind', 'status', 'rawInput', 'rawOutput', 'content', 'locations']
            .filter((key) => Object.hasOwn(update, key)).map((key) => [key, update[key]]))
          const description = JSON.stringify(visible)
          if (Buffer.byteLength(description) > 1024 * 1024) throw new Error('PAC tool update exceeds size limit')
          if (onToolUpdate) onToolUpdate(sessionId, visible)
          else write({ content: `\n[PAC tool event]\n${description}\n` })
          continue
        }
        if (method === 'session/update' && update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
          write({ reasoning_content: update.content.text })
          continue
        }
        if (method !== 'session/update' || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text') throw new Error('Unsupported PAC event; turn cannot be represented')
        write({ content: update.content.text })
      }
    } catch (error) {
      const category = ['Selected PAC model is unavailable', 'PAC model selection was not confirmed', 'Unsupported ACP version',
        'ACP session identity is missing', 'ACP connection lost', 'ACP request timed out', 'ACP session cannot be restored',
        'PAC session binding is unavailable', 'PAC cannot load an existing session', 'Unsupported PAC event',
        'PAC turn did not finish normally'].find((value) => error?.message?.includes(value)) || 'other'
      const phase = ['initialize', 'session-new', 'select-model', 'prompt'].includes(error?.pacPhase) ? error.pacPhase : 'unknown'
      const detail = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
      const authenticationFailure = ['authentication', 'oauth session expired', 'failed to authenticate', 'not logged in'].some((term) => detail.includes(term))
      const hint = authenticationFailure ? 'authentication' : ['rate limit', 'quota', 'system prompt', 'cancelled', 'timed out', 'connection lost', 'overloaded']
        .find((term) => detail.includes(term))
      const known = new Map([
        ['PAC interactive questions are not supported by this OpenCode adapter', 'PAC interactive questions are not supported by this OpenCode adapter; the turn was not retried.'],
        ['Previous PAC turn outcome is unknown; reconciliation is required', 'Previous PAC turn outcome is unknown; reconcile it before continuing this session: https://github.com/3ndetz/pac-bridge/blob/main/docs/recovery.md'],
        ['PAC journal is locked; do not alter an active or unreviewed session', 'PAC recovery lock is present; review the session and follow https://github.com/3ndetz/pac-bridge/blob/main/docs/recovery.md before continuing.'],
        ['PAC model or workspace changed; start a new session', 'The PAC model or workspace changed; start a new session.'],
        ['PAC session state is uncertain; start a new session', 'PAC session state is uncertain. Archive this chat and review https://github.com/3ndetz/pac-bridge/blob/main/docs/recovery.md before continuing; do not replay the previous action.'],
        ['Unsupported PAC event; turn cannot be represented', 'This PAC event cannot be represented in OpenCode; the turn was interrupted and its outcome may be unknown.'],
      ])
      const controllerBusy = phase === 'session-new' && error?.code === 'PAC_CONTROLLER_BUSY'
      const safeMessage = (controllerBusy ? 'PAC controller busy; the model prompt was not sent. Send a new message when a slot is available.' : known.get(error?.message)) || (hint === 'authentication'
        ? 'PAC reported an authentication-related error; check the relay and controller sign-in. The turn was not retried; review any actions already started before resuming.'
        : `PAC turn failed (${category}, ${phase}); its outcome may be unknown. The turn was not retried.`)
      if (messages?.has(messageId)) messages.set(messageId, safeMessage)
      try { onFailure(`${category} (${phase})${hint ? ` ${hint}` : ''}`) } catch {}
      fail(400, safeMessage)
    }
  })
  server.requestPermission = (sessionId, params) => {
    const turn = turns.get(sessionId)
    if (!turn) throw new Error('No active PAC turn for permission')
    return turn.channel.requestPermission(params, turn.cancellation.signal)
  }
  // The HTTP 'close' event waits for active streams. Cancel at the start of
  // shutdown, then disconnect only sockets owned by this provider so a stalled
  // body, permission or remote call cannot deadlock its close callback.
  const closeHttp = server.close.bind(server)
  server.close = (callback) => {
    closing = true
    for (const [sessionId, turn] of turns) cancelTurn(sessionId, turn)
    const result = closeHttp(callback)
    server.closeAllConnections()
    return result
  }
  return server
}
