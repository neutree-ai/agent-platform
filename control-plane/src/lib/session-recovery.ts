import { chatTurnHooks, drainPendingMessage } from '../services/chat/executeChat'
import { adoptSessionTurn } from '../services/chat/session-turn'
import { getLastMessageWithBlocks } from '../services/db/messages'
import { pool } from '../services/db/pool'
import { transitionSessionStatus } from '../services/db/sessions'
import { getWorkspace } from '../services/db/workspaces'
import { refreshReplicaRouter } from '../services/replica-router'
import { activeStreams, createInterceptedSSEResponse, streamKey } from './sse'
import { resolveAgentAddress } from './workspace-address'

/** How long to keep trying to reach an agent before giving its turn up. */
const RECONNECT_WINDOW_MS = 60_000
const RECONNECT_RETRY_MS = 2_000
/** Bounds one attempt's wait for response headers, not the stream after them. */
const RECONNECT_TIMEOUT_MS = 10_000

interface OrphanedSession {
  id: string
  workspace_id: string
  replica_ordinal: number | null
}

/**
 * Recover orphaned sessions that are stuck in chat_status='agent' after a CP restart.
 *
 * For each orphaned session, attempts to reconnect to the agent's buffered SSE stream.
 * If the agent still has the session (turn in progress or completed with buffered events),
 * the stream is intercepted and persisted as usual.
 * If the agent has no record of the session (404), the session is marked idle.
 *
 * Sessions are recovered concurrently, so an agent that can't be reached doesn't
 * hold up the others.
 */
export async function recoverOrphanedSessions() {
  const { rows } = await pool.query<OrphanedSession>(
    "SELECT id, workspace_id, replica_ordinal FROM sessions WHERE status = 'active' AND chat_status = 'agent'",
  )

  if (rows.length === 0) return

  console.log(`[Recovery] Found ${rows.length} orphaned agent session(s), attempting reconnect`)

  // An agent's address depends on its workspace's runtime shape, which lives in
  // the router's memory and is empty until the first refresh.
  await refreshReplicaRouter().catch((e) =>
    console.error('[Recovery] replica router refresh failed:', e),
  )

  await Promise.all(rows.map(recoverSession))
}

async function recoverSession({
  id: sessionId,
  workspace_id: workspaceId,
  replica_ordinal: replicaId,
}: OrphanedSession): Promise<void> {
  // Skip if there's already an active stream (shouldn't happen at startup)
  if (activeStreams.has(streamKey(workspaceId, sessionId))) return

  const tag = `workspace=${workspaceId} session=${sessionId}`
  let claim: Awaited<ReturnType<typeof adoptSessionTurn>> | undefined
  try {
    const workspace = await getWorkspace(workspaceId)
    if (!workspace || workspace.status !== 'running') {
      await transitionSessionStatus(sessionId, 'idle')
      console.log(`[Recovery] ${tag} → idle (workspace not running)`)
      return
    }

    // The turn is this replica's now: take its claim over from the one that was
    // running it, before connecting, so no new turn starts in the session while
    // the agent is still being reached.
    claim = await adoptSessionTurn(sessionId)
    const response = await reconnectToAgent(workspaceId, sessionId, replicaId)

    if (!response.ok || !response.headers.get('Content-Type')?.includes('text/event-stream')) {
      // Agent has no record of this turn — it finished before CP came back.
      // Free the session, then dispatch the follow-up the user queued, if any.
      await transitionSessionStatus(sessionId, 'idle')
      await claim.release()
      const drained = await drainPendingMessage(workspaceId, sessionId)
      console.log(
        drained
          ? `[Recovery] ${tag} → drained pending message into a new turn`
          : `[Recovery] ${tag} → idle (agent returned ${response.status})`,
      )
      return
    }

    // If the last message in the session is an in-progress assistant
    // message (the row persisted before CP died), seed the persist
    // plugin so replayed events append to it instead of creating a
    // duplicate. If the last message is the user's prompt (CP died
    // before the assistant row was inserted), leave initialAssistant
    // undefined — the plugin will addMessage on its first persist.
    let initialAssistant: { id: string; content: string; blocks: any[] } | undefined
    try {
      const last = await getLastMessageWithBlocks(sessionId)
      if (last && last.role === 'assistant') {
        initialAssistant = {
          id: last.id,
          content: last.content ?? '',
          blocks: last.blocks,
        }
        console.log(
          `[Recovery] ${tag} resuming assistant message=${last.id} blocks=${initialAssistant.blocks.length}`,
        )
      }
    } catch (e) {
      console.warn(`[Recovery] ${tag} failed to load existing assistant message:`, e)
    }

    // Agent has buffered events — intercept the SSE stream to persist them
    console.log(`[Recovery] ${tag} reconnecting to agent stream`)
    const held = claim
    createInterceptedSSEResponse(response, {
      workspaceId,
      userMessageText: null,
      existingSessionId: sessionId,
      source: 'recovery',
      initialAssistant,
      onSessionSettled: () => held.release(),
      turnHooks: chatTurnHooks(workspaceId),
    })
  } catch (e: any) {
    console.error(`[Recovery] ${tag} error:`, e.message)
    await transitionSessionStatus(sessionId, 'idle').catch((err) =>
      console.error(`[Recovery] ${tag} failed to mark idle:`, err),
    )
    await claim?.release()
  }
}

/**
 * Attach to the agent's buffered stream, retrying while the agent can't be
 * reached: a remote environment's tunnel takes a moment to come back after a
 * cp restart. The address is resolved anew each time, to pick that up. Only the
 * replica the session is bound to holds its turn, so no other one is tried.
 */
async function reconnectToAgent(
  workspaceId: string,
  sessionId: string,
  replicaId: number | null,
): Promise<Response> {
  const deadline = Date.now() + RECONNECT_WINDOW_MS
  for (;;) {
    // Aborting the signal would also cut the response body, so the timer is
    // cleared once headers are in and the stream can then run indefinitely.
    const connectCtrl = new AbortController()
    const connectTimer = setTimeout(
      () => connectCtrl.abort(new Error('reconnect connection timeout')),
      RECONNECT_TIMEOUT_MS,
    )
    try {
      const address = resolveAgentAddress(workspaceId, { sessionId, replicaId })
      return await fetch(`${address}/sessions/${encodeURIComponent(sessionId)}/reconnect`, {
        method: 'POST',
        signal: connectCtrl.signal,
      })
    } catch (e) {
      if (Date.now() + RECONNECT_RETRY_MS >= deadline) throw e
    } finally {
      clearTimeout(connectTimer)
    }
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_RETRY_MS))
  }
}
