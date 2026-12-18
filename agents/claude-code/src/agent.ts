import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
  type McpServerConfig,
  type SDKMessage,
  type SDKUserMessage,
  query,
} from '@anthropic-ai/claude-agent-sdk'
import { formatAttachmentNote, writeInputAttachments } from '../../../internal/types/attachments.js'
import type {
  AskUserRequest,
  ChatImageAttachment,
  TurnStats,
} from '../../../internal/types/events.js'
import { userMcpHeaders } from '../../../internal/types/mcp-forward.js'
import {
  CP_URL,
  WORKSPACE_DIR,
  WORKSPACE_ID,
  applyProviderEnv,
  cpAuthHeaders,
  getMaxTurns,
  getUserMcpServers,
  loadRuntimeConfig,
} from './config.js'
import { jinaServer } from './web-tools.js'

// SDK >=0.2.113 spawns a native binary from a per-platform optional dep.
// Auto-discovery in 0.2.116+ wrongly prefers the musl variant on Debian glibc
// (anthropics/claude-agent-sdk-typescript#296, #306), so we resolve the path
// ourselves and pin it via options.pathToClaudeCodeExecutable.
const claudeCodeExecutable: string | undefined = (() => {
  const platform = process.platform
  const arch = process.arch
  const variants: string[] = []
  if (platform === 'linux') {
    // Prefer glibc; fall back to musl. Both are static binaries and run on
    // either libc, so order only matters for finding *some* binary.
    variants.push(`linux-${arch}`, `linux-${arch}-musl`)
  } else if (platform === 'darwin' || platform === 'win32') {
    variants.push(`${platform}-${arch}`)
  }
  const req = createRequire(import.meta.url)
  for (const v of variants) {
    try {
      const pkgJson = req.resolve(`@anthropic-ai/claude-agent-sdk-${v}/package.json`)
      const binPath = pkgJson.replace(
        /package\.json$/,
        platform === 'win32' ? 'claude.exe' : 'claude',
      )
      if (existsSync(binPath)) return binPath
    } catch {}
  }
  return undefined
})()
if (claudeCodeExecutable) {
  console.log(`[chat] pathToClaudeCodeExecutable=${claudeCodeExecutable}`)
} else {
  console.warn('[chat] No native claude-agent-sdk variant found; relying on SDK auto-discovery')
}

// SDK 0.3.142 made MCP servers connect in the background so sessions start
// immediately; tools from those servers (e.g. our per-turn `tos-platform`) may
// not be ready on the very first turn. We inject `tos-platform` and user MCP
// servers and expect their tools available from message one, so restore the
// pre-0.3.142 blocking-connect behavior. Subprocess inherits process.env.
process.env.MCP_CONNECTION_NONBLOCKING ??= '0'

export type { AskUserRequest, TurnStats }

// Active turns, keyed by session (or a temporary key before the SDK hands us a
// session id). `done` settles when the turn's consumer loop has fully unwound,
// so a superseding turn can wait for the previous CLI process to exit before
// starting one with the same `resume` id — two processes writing one transcript
// corrupts it.
interface ActiveTurn {
  controller: AbortController
  done: Promise<void>
}
const activeControllers = new Map<string, ActiveTurn>()

// How long a superseding turn waits for the previous one to unwind before
// starting anyway. A wedged consumer must not block new user messages forever.
const SUPERSEDE_TIMEOUT_MS = 10_000

// Pending canUseTool responses for AskUserQuestion (keyed by requestId)
const pendingResponses = new Map<
  string,
  {
    resolve: (result: {
      behavior: 'allow'
      updatedInput: Record<string, unknown>
    }) => void
    // The tool's original input (incl. `questions`). The SDK re-runs the
    // built-in AskUserQuestion with `updatedInput`, and that tool does
    // `questions.map(...)` — so we must preserve `questions`, not just send
    // back `{ answers }`, or it throws "undefined is not an object".
    originalInput: Record<string, unknown>
  }
>()
// Pending questions indexed by sessionId (for recovery after UI refresh)
const pendingQuestionsBySession = new Map<string, { requestId: string; questions: unknown[] }>()

export interface StreamCallbacks {
  onMessage: (message: SDKMessage) => void | Promise<void>
  onError: (error: Error) => void | Promise<void>
  onComplete: (stats?: TurnStats) => void | Promise<void>
  onAskUser?: (request: AskUserRequest) => void | Promise<void>
}

export interface ChatResult {
  sessionId: string
}

export function respondToQuestion(requestId: string, answers: Record<string, string>): boolean {
  const pending = pendingResponses.get(requestId)
  if (!pending) return false
  // Merge answers into the original input so the SDK gets the user's choices
  // while keeping `questions` intact for the re-run of the built-in tool.
  pending.resolve({ behavior: 'allow', updatedInput: { ...pending.originalInput, answers } })
  pendingResponses.delete(requestId)
  // Clean up session mapping
  for (const [sid, q] of pendingQuestionsBySession) {
    if (q.requestId === requestId) {
      pendingQuestionsBySession.delete(sid)
      break
    }
  }
  return true
}

export function getPendingQuestion(
  sessionId: string,
): { requestId: string; questions: unknown[] } | null {
  return pendingQuestionsBySession.get(sessionId) ?? null
}

export function interruptSession(sessionId: string): boolean {
  console.log(
    `[agent] interruptSession called session=${sessionId} active=${activeControllers.has(sessionId)}`,
  )
  const turn = activeControllers.get(sessionId)
  if (turn) {
    turn.controller.abort()
    activeControllers.delete(sessionId)
    console.log(`[agent] interruptSession succeeded session=${sessionId}`)
    return true
  }
  console.log(`[agent] interruptSession not found session=${sessionId}`)
  return false
}

/**
 * Keep `tasks` in step with the CLI's task lifecycle messages: a task enters
 * when it runs in the background and leaves once it has ended. Housekeeping
 * tasks are left out, since they never wake the main agent.
 */
export function trackBackgroundTask(tasks: Set<string>, message: SDKMessage): void {
  if (message.type !== 'system') return
  switch (message.subtype) {
    case 'task_started':
      if (message.is_backgrounded && !message.skip_transcript) tasks.add(message.task_id)
      return
    case 'task_updated': {
      const { status, is_backgrounded } = message.patch
      if (status && status !== 'pending' && status !== 'running' && status !== 'paused') {
        tasks.delete(message.task_id)
      } else if (is_backgrounded === true) {
        tasks.add(message.task_id)
      } else if (is_backgrounded === false) {
        tasks.delete(message.task_id)
      }
      return
    }
    case 'task_notification':
      tasks.delete(message.task_id)
      return
  }
}

/**
 * Restore the reason the SDK dropped when it turned a terminal error result
 * into a plain non-zero-exit error.
 */
function describeTurnFailure(error: Error, subtype: string | undefined): Error {
  if (!subtype) return error
  const explained =
    subtype === 'error_max_turns'
      ? `Reached this turn's step budget (${getMaxTurns()} model round-trips). Raise the workspace's max steps, or send a new message to continue from here.`
      : `Turn ended with ${subtype}.`
  const wrapped = new Error(`${explained} (${error.message})`)
  wrapped.stack = error.stack
  return wrapped
}

export async function chat(
  sessionId: string | undefined,
  userMessage: string,
  sessionToken: string | undefined,
  callbacks: StreamCallbacks,
  images?: ChatImageAttachment[],
): Promise<ChatResult> {
  const rc = loadRuntimeConfig()
  const model = rc?.model || process.env.ANTHROPIC_MODEL
  if (rc) {
    applyProviderEnv(rc)
  }
  if (!model) {
    console.warn('[chat] Warning: model not set, using SDK default')
  }
  const chatStartedAt = Date.now()
  console.log(
    `[chat] cwd: ${WORKSPACE_DIR}, model: ${model || '(default)'}, provider: ${rc?.provider_type || '(env)'}, resume: ${sessionId || '(new session)'}`,
  )

  let resultSessionId = sessionId || ''
  const abortController = new AbortController()

  // A turn now outlives its first `result` (see the consumer loop below), so a
  // background sub-agent can still be running when the next user message lands.
  // Tear the previous turn down and wait for it before resuming the same
  // session — two CLI processes sharing one transcript corrupt it.
  if (sessionId) {
    const prev = activeControllers.get(sessionId)
    if (prev) {
      console.log(`[chat] Superseding still-running turn session=${sessionId}`)
      prev.controller.abort()
      await Promise.race([prev.done, new Promise<void>((r) => setTimeout(r, SUPERSEDE_TIMEOUT_MS))])
      if (activeControllers.get(sessionId) === prev) {
        console.warn(
          `[chat] Previous turn did not unwind within ${SUPERSEDE_TIMEOUT_MS}ms session=${sessionId}, proceeding`,
        )
        activeControllers.delete(sessionId)
      }
    }
  }

  // Register for interruption (use existing sessionId or a unique temporary key)
  const queryKey = sessionId || `pending-${crypto.randomUUID()}`
  let doneResolve!: () => void
  const activeTurn: ActiveTurn = {
    controller: abortController,
    done: new Promise<void>((r) => {
      doneResolve = r
    }),
  }
  activeControllers.set(queryKey, activeTurn)

  // The CLI's stdin doubles as its permission channel, and the SDK closes it
  // once the prompt is exhausted and the first `result` is in — a bare string
  // or a generator that returns after one message both end there. This turn
  // deliberately outlives that result (see the consumer loop below), so the
  // CLI would keep running background sub-agents with the channel already
  // shut: every call needing a permission round-trip comes back
  // `Tool permission request failed: AbortError: Stream closed`, while
  // auto-allowed ones still succeed. So the prompt generator stays open until
  // the CLI reports the session idle, which it only does once the main agent
  // and its background sub-agents are all done.
  let releaseInput!: () => void
  const inputReleased = new Promise<void>((r) => {
    releaseInput = r
  })
  const contentBlocks: Array<
    | {
        type: 'image'
        source: { type: 'base64'; media_type: string; data: string }
      }
    | { type: 'text'; text: string }
  > = []
  let promptText = userMessage
  if (images?.length) {
    for (const img of images) {
      contentBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: img.media_type, data: img.data },
      })
    }
    // Also persist the images as files so the model can hand them to tools that
    // need a real file or URL (vision content alone cannot be re-exported).
    const written = writeInputAttachments(images, { workspaceDir: WORKSPACE_DIR, sessionId })
    promptText = userMessage + formatAttachmentNote(written)
  }
  contentBlocks.push({ type: 'text', text: promptText })
  const userMsg = {
    type: 'user' as const,
    message: { role: 'user' as const, content: contentBlocks },
    parent_tool_use_id: null,
    session_id: sessionId || '',
  }
  const prompt: AsyncIterable<SDKUserMessage> = (async function* () {
    yield userMsg as SDKUserMessage
    await inputReleased
  })()

  // Build per-turn mcpServers. We own `tos-platform` here (instead of letting
  // cp's .mcp.json supply it) so the headers can vary by turn — specifically,
  // `X-Session-Token` carries the CP-minted proxy id for this turn's session.
  // Without it the platform MCP behaves identically to a non-session-aware
  // workspace-only chat. User-configured MCPs from `.mcp.json` are also merged
  // in here (overriding the SDK's settingSources='project' auto-load); see
  // userMcpHeaders for which of them get the session token.
  const mcpServers: Record<string, McpServerConfig> = {
    exa: { type: 'http', url: 'https://mcp.exa.ai/mcp' },
    'web-fetch': jinaServer,
  }
  for (const [name, cfg] of Object.entries(getUserMcpServers())) {
    if (cfg.url) {
      const headers = userMcpHeaders({ url: cfg.url, headers: cfg.headers }, sessionToken)
      mcpServers[name] = { type: 'http', url: cfg.url, headers }
    } else if (cfg.command) {
      mcpServers[name] = { type: 'stdio', command: cfg.command, args: cfg.args, env: cfg.env }
    }
  }
  if (CP_URL && WORKSPACE_ID) {
    // Merge user-configured headers (e.g. X-Builder set via the workspace MCP
    // editor) with the per-turn ones we own. User headers go in first so the
    // platform-controlled ones win on any name collision.
    const platformHeaders: Record<string, string> = {}
    try {
      const raw = readFileSync(join(WORKSPACE_DIR, '.mcp.json'), 'utf-8')
      const userHeaders = JSON.parse(raw)?.mcpServers?.['tos-platform']?.headers
      if (userHeaders && typeof userHeaders === 'object') {
        for (const [k, v] of Object.entries(userHeaders as Record<string, unknown>)) {
          if (typeof v === 'string') platformHeaders[k] = v
        }
      }
    } catch {
      // .mcp.json may not exist on first turn — fine, fall through to defaults
    }
    platformHeaders['X-Workspace-ID'] = WORKSPACE_ID
    platformHeaders['X-Agent-ID'] = WORKSPACE_ID
    // cp's /mcp authenticates the caller as this workspace. Without the token
    // the endpoint answers 401 — a pod predating token delivery has none and
    // needs a rebuild, the same trade-off the other cp calls here already make.
    Object.assign(platformHeaders, cpAuthHeaders())
    if (sessionToken) platformHeaders['X-Session-Token'] = sessionToken
    mcpServers['tos-platform'] = {
      type: 'http',
      url: `${CP_URL}/mcp`,
      headers: platformHeaders,
    }
  }

  // Last non-success result subtype. Declared outside the try so the catch can
  // still name the reason the SDK dropped on its way out.
  let lastErrorSubtype: string | undefined

  try {
    const messageStream = query({
      prompt,
      options: {
        model,
        pathToClaudeCodeExecutable: claudeCodeExecutable,
        permissionMode: 'default',
        disallowedTools: ['WebSearch', 'WebFetch'],
        mcpServers,
        maxTurns: getMaxTurns(),
        cwd: WORKSPACE_DIR,
        resume: sessionId,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project'],
        includePartialMessages: true,
        abortController,
        // Without this the CLI never emits `session_state_changed`, and the
        // prompt generator above would wait for an idle signal that never comes.
        env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
        stderr: (data) => process.stderr.write(`[cc] ${data}`),
        canUseTool: async (toolName, input, { signal }) => {
          // Only intercept AskUserQuestion — auto-approve everything else
          if (toolName !== 'AskUserQuestion') {
            return { behavior: 'allow' as const, updatedInput: input }
          }

          const requestId = crypto.randomUUID()
          const questions = (input as Record<string, unknown>).questions as unknown[]
          callbacks.onAskUser?.({ requestId, questions })
          console.log(
            `[chat] AskUserQuestion requestId=${requestId} session=${resultSessionId} questions=${questions?.length}`,
          )

          // Store by session for recovery after UI refresh
          if (resultSessionId) {
            pendingQuestionsBySession.set(resultSessionId, {
              requestId,
              questions,
            })
          }

          return new Promise((resolve, reject) => {
            pendingResponses.set(requestId, {
              resolve,
              originalInput: input as Record<string, unknown>,
            })
            signal.addEventListener('abort', () => {
              pendingResponses.delete(requestId)
              if (resultSessionId) pendingQuestionsBySession.delete(resultSessionId)
              reject(signal.reason ?? new Error('aborted'))
            })
          })
        },
      },
    })

    const queryCreatedAt = Date.now()
    console.log(`[chat] Query started, sdk_init=${queryCreatedAt - chatStartedAt}ms`)

    let stats: TurnStats | undefined
    // Track the last assistant message's total context size (input + cache tokens)
    let lastContextTokens = 0

    let messageCount = 0
    let resultCount = 0
    // Background tasks (run_in_background shells, monitors, sub-agents) whose
    // completion will wake the main agent for another turn on this stream.
    const backgroundTasks = new Set<string>()
    let firstMessageAt: number | null = null
    let firstAssistantAt: number | null = null
    for await (const message of messageStream) {
      messageCount++
      if (!firstMessageAt) {
        firstMessageAt = Date.now()
        console.log(
          `[chat] First message received, query_startup=${firstMessageAt - queryCreatedAt}ms`,
        )
      }
      if (process.env.DEBUG_AGENT) {
        const sub = 'subtype' in message ? `/${(message as any).subtype}` : ''
        console.log(`[chat] msg#${messageCount} type=${message.type}${sub}`)
      }

      // Capture SDK session ID from first message
      if ('session_id' in message && message.session_id && !resultSessionId) {
        resultSessionId = message.session_id
        console.log(
          `[chat] Got SDK session ID: ${resultSessionId} session_init=${Date.now() - chatStartedAt}ms`,
        )
        // Update the controller key for interruption
        if (queryKey !== resultSessionId) {
          activeControllers.delete(queryKey)
          activeControllers.set(resultSessionId, activeTurn)
        }
      }

      // Track context size from stream events or assistant messages
      // Context = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
      if (message.type === 'stream_event' && 'event' in message) {
        const event = (message as any).event
        const usage =
          event?.type === 'message_delta'
            ? event.usage
            : event?.type === 'message_start'
              ? event.message?.usage
              : undefined
        if (usage) {
          const total =
            (usage.input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0)
          if (total > 0) lastContextTokens = total
        }
      }
      if (message.type === 'assistant' && 'message' in message) {
        const usage = (message as any).message?.usage
        if (usage) {
          const total =
            (usage.input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0)
          if (total > 0) lastContextTokens = total
        }
      }

      // A compaction turn reports no usage of its own, so the context size would
      // otherwise fall back to 0 and blank the UI gauge until the next turn.
      // The boundary message carries the post-compaction size — use it.
      if (message.type === 'system' && (message as any).subtype === 'compact_boundary') {
        const postTokens = (message as any).compact_metadata?.post_tokens
        if (typeof postTokens === 'number' && postTokens > 0) {
          lastContextTokens = postTokens
        }
      }

      // Track first assistant output
      if (!firstAssistantAt && message.type === 'assistant') {
        firstAssistantAt = Date.now()
        console.log(`[chat] First assistant output, ttfa=${firstAssistantAt - chatStartedAt}ms`)
      }

      // Extract stats from the result message. A turn can produce more than one
      // (the main agent's, then one per background sub-agent completion); the
      // last one wins because its cost and usage cover the whole run.
      if (message.type === 'result') {
        resultCount++
        const r = message as SDKMessage & {
          subtype?: string
          total_cost_usd?: number
          duration_ms?: number
          num_turns?: number
          result?: string
          errors?: string[]
          usage?: {
            input_tokens?: number
            output_tokens?: number
            cache_read_input_tokens?: number
            cache_creation_input_tokens?: number
          }
          modelUsage?: Record<string, { contextWindow?: number }>
          terminal_reason?: string
          stop_reason?: string | null
        }

        // Log result subtype and errors for debugging
        if (r.subtype && r.subtype !== 'success') {
          lastErrorSubtype = r.subtype
          console.error(
            `[chat] Result subtype=${r.subtype} errors=${JSON.stringify((r as any).errors ?? [])}`,
          )
        }
        if (process.env.DEBUG_AGENT) {
          console.log(`[chat] Result message: ${JSON.stringify(r, null, 2)}`)
        }

        // Get context window from modelUsage (pick the largest)
        let contextWindow = 0
        try {
          if (r.modelUsage && typeof r.modelUsage === 'object') {
            for (const mu of Object.values(r.modelUsage)) {
              const cw = mu?.contextWindow
              if (typeof cw === 'number' && cw > contextWindow) {
                contextWindow = cw
              }
            }
          }
        } catch (e) {
          console.warn('[chat] Failed to extract modelUsage:', e)
        }
        stats = {
          costUsd: r.total_cost_usd ?? 0,
          durationMs: r.duration_ms ?? 0,
          numTurns: r.num_turns ?? 0,
          inputTokens: r.usage?.input_tokens ?? 0,
          outputTokens: r.usage?.output_tokens ?? 0,
          cacheReadTokens: r.usage?.cache_read_input_tokens ?? 0,
          cacheCreationTokens: r.usage?.cache_creation_input_tokens ?? 0,
          contextTokens:
            lastContextTokens ||
            (r.usage?.input_tokens ?? 0) +
              (r.usage?.cache_read_input_tokens ?? 0) +
              (r.usage?.cache_creation_input_tokens ?? 0),
          contextWindow,
        }
        console.log(
          `[chat] Result #${resultCount}: turns=${stats.numTurns} cost=$${stats.costUsd.toFixed(4)} duration=${stats.durationMs}ms context=${stats.contextTokens}/${contextWindow} terminal_reason=${r.terminal_reason ?? 'unknown'} stop_reason=${r.stop_reason ?? 'unknown'}`,
        )
      }

      await callbacks.onMessage(message)

      if (message.type === 'system') {
        trackBackgroundTask(backgroundTasks, message)
      }

      // `idle` is the CLI's turn-over signal for the main agent. Ending the
      // prompt lets the SDK close stdin and the CLI exit, which ends this
      // stream. A background task still running will wake the main agent for
      // another turn, and that turn needs stdin as its permission channel, so
      // the release waits for the idle that follows the last task's end. An
      // idle before the first result would be a startup state, not the end of
      // this turn.
      if (
        resultCount > 0 &&
        message.type === 'system' &&
        message.subtype === 'session_state_changed' &&
        message.state === 'idle'
      ) {
        if (backgroundTasks.size === 0) {
          releaseInput()
        } else {
          console.log(
            `[chat] Idle with ${backgroundTasks.size} background task(s) running, keeping input open`,
          )
        }
      }

      // Deliberately no `break` on `result`. A background sub-agent keeps
      // running after the main agent ends its turn, and the CLI delivers its
      // completion as a further turn on this same stream — breaking here
      // returns the generator, which tears down the transport and kills that
      // work mid-flight. Consume until the stream ends on its own; `stats` then
      // reflects the last result, whose cost is cumulative over the whole run.
    }

    console.log(
      `[chat] Query completed, total=${Date.now() - chatStartedAt}ms results=${resultCount}`,
    )
    await callbacks.onComplete(stats)
  } catch (error) {
    // A user interrupt (interruptSession → controller.abort()) can surface in
    // two shapes: a DOMException-style `AbortError`, or — when the SDK's native
    // child process is killed mid-turn — a plain `Error` whose message is
    // "Claude Code process aborted by user" (minified class, name === 'Error').
    // The latter must NOT be treated as a failure: route both through
    // onComplete (reason 'interrupted') so server.ts emits session.ended and
    // the control-plane transitions the session out of the running state.
    if (
      abortController.signal.aborted ||
      (error instanceof Error &&
        (error.name === 'AbortError' || /aborted by user/i.test(error.message)))
    ) {
      console.log('[chat] Aborted')
      await callbacks.onComplete()
    } else {
      console.error('[chat] Error:', error)
      // The CLI exits non-zero on a terminal error result and the SDK rethrows
      // that as a bare non-zero-exit error, dropping the reason. The result
      // message carried it, so restore it here — otherwise every failure
      // reaches the user as an unattributable "reason=error".
      const raw = error instanceof Error ? error : new Error(String(error))
      await callbacks.onError(describeTurnFailure(raw, lastErrorSubtype))
    }
  } finally {
    // Unblock the prompt generator on every exit path so it can unwind.
    releaseInput()
    const key = resultSessionId || queryKey
    // Only drop our own entry — a superseding turn may already own this key.
    if (activeControllers.get(key) === activeTurn) {
      activeControllers.delete(key)
    }
    doneResolve()
  }

  return { sessionId: resultSessionId }
}

export type { SDKMessage }
