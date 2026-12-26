import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The router and the address resolver are real: recovery runs before cp's first
// periodic router refresh, so what matters is the URL that actually gets dialed.

const listWorkspaceRouting = vi.hoisted(() => vi.fn())
const order = vi.hoisted(() => [] as string[])
const release = vi.hoisted(() => vi.fn())
vi.mock('../services/db/env-placements', () => ({ listWorkspaceRouting }))
vi.mock('../services/db/pool', () => ({ pool: { query: vi.fn() } }))
vi.mock('../services/db/workspaces', () => ({ getWorkspace: vi.fn() }))
vi.mock('../services/db/messages', () => ({ getLastMessageWithBlocks: vi.fn() }))
vi.mock('../services/db/sessions', () => ({ transitionSessionStatus: vi.fn() }))
vi.mock('../services/chat/session-turn', () => ({ adoptSessionTurn: vi.fn() }))
vi.mock('../services/chat/executeChat', () => ({
  chatTurnHooks: vi.fn(),
  drainPendingMessage: vi.fn(),
}))
vi.mock('./sse', () => ({
  activeStreams: new Map(),
  streamKey: (w: string, s: string) => `${w}:${s}`,
  createInterceptedSSEResponse: vi.fn(),
}))
vi.mock('./remote-proxy', () => ({ getRemoteProxyPort: vi.fn() }))

const { recoverOrphanedSessions } = await import('./session-recovery')
const { pool } = await import('../services/db/pool')
const { getWorkspace } = await import('../services/db/workspaces')
const { transitionSessionStatus } = await import('../services/db/sessions')
const { adoptSessionTurn } = await import('../services/chat/session-turn')
const { drainPendingMessage } = await import('../services/chat/executeChat')
const { createInterceptedSSEResponse } = await import('./sse')
const { getRemoteProxyPort } = await import('./remote-proxy')
const { __resetReplicaRouter } = await import('../services/replica-router')
const { builtinReplicaAddress, defaultCfg } = await import('../../../internal/k8s-provider')

const fetchMock = vi.fn()
const sse = () => new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
const orphans = (...rows: Array<[id: string, workspaceId: string, replica: number | null]>) =>
  vi.mocked(pool.query).mockResolvedValue({
    rows: rows.map(([id, workspace_id, replica_ordinal]) => ({
      id,
      workspace_id,
      replica_ordinal,
    })),
  } as never)
const dialed = () => fetchMock.mock.calls.map(([url]) => url)

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
  __resetReplicaRouter()
  order.length = 0
  release.mockImplementation(async () => void order.push('release'))
  vi.mocked(adoptSessionTurn).mockImplementation(async () => {
    order.push('adopt')
    return { release }
  })
  vi.mocked(transitionSessionStatus).mockImplementation(
    async (_id, status) => void order.push(status),
  )
  vi.mocked(drainPendingMessage).mockImplementation(async () => {
    order.push('drain')
    return false
  })
  vi.mocked(getWorkspace).mockResolvedValue({ status: 'running' } as never)
  listWorkspaceRouting.mockResolvedValue([
    { workspace_id: 'scaled', runtime_mode: 'auto-scaling', ready_replica_ids: [0, 1] },
    { workspace_id: 'fixed', runtime_mode: 'static', ready_replica_ids: [0] },
  ])
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('recoverOrphanedSessions', () => {
  it('dials the replica the session is bound to', async () => {
    orphans(['s1', 'scaled', 1])
    fetchMock.mockResolvedValue(sse())
    await recoverOrphanedSessions()
    expect(dialed()).toEqual([
      `${builtinReplicaAddress(defaultCfg, 'scaled', 1)}/sessions/s1/reconnect`,
    ])
    expect(createInterceptedSSEResponse).toHaveBeenCalledOnce()
    expect(order).toEqual(['adopt'])
  })

  it('dials the Service of a static workspace', async () => {
    orphans(['s1', 'fixed', null])
    fetchMock.mockResolvedValue(sse())
    await recoverOrphanedSessions()
    expect(dialed()).toEqual([
      `${builtinReplicaAddress(defaultCfg, 'fixed')}/sessions/s1/reconnect`,
    ])
  })

  it('retries an unreachable agent, picking up an address that appears meanwhile', async () => {
    orphans(['s1', 'fixed', null])
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValue(sse())
    const done = recoverOrphanedSessions()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(getRemoteProxyPort).mockReturnValue(41234)
    await vi.advanceTimersByTimeAsync(2_000)
    await done
    expect(dialed()[1]).toBe('http://127.0.0.1:41234/sessions/s1/reconnect')
    expect(createInterceptedSSEResponse).toHaveBeenCalledOnce()
    expect(transitionSessionStatus).not.toHaveBeenCalled()
  })

  it('gives up after the window, and does not hold up other sessions', async () => {
    orphans(['s1', 'fixed', null], ['s2', 'scaled', 0])
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/s1/')) throw new TypeError('fetch failed')
      return sse()
    })
    const done = recoverOrphanedSessions()
    await vi.advanceTimersByTimeAsync(0)
    expect(createInterceptedSSEResponse).toHaveBeenCalledOnce()
    expect(transitionSessionStatus).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    await done
    expect(transitionSessionStatus).toHaveBeenCalledExactlyOnceWith('s1', 'idle')
    expect(release).toHaveBeenCalledOnce()
  })

  it('frees the session before draining when the agent no longer has the turn', async () => {
    orphans(['s1', 'fixed', null])
    fetchMock.mockResolvedValue(new Response('{}', { status: 404 }))
    await recoverOrphanedSessions()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(order).toEqual(['adopt', 'idle', 'release', 'drain'])
  })
})
