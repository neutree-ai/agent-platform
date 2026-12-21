import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatBody } from '../../../../internal/types/api'
import type { Workspace } from '../db/types'

vi.mock('./executeChat', () => ({ executeChat: vi.fn() }))
vi.mock('../db/schedules', () => ({ getSchedule: vi.fn() }))
vi.mock('../db/messages', () => ({ getMessages: vi.fn() }))
vi.mock('../db/agent-calls', () => ({ countOpenAgentCalls: vi.fn() }))
vi.mock('../../lib/sse-aggregate', () => ({
  aggregateChatStream: vi.fn(),
  awaitSessionId: vi.fn(),
}))

const { dispatchChatTurn } = await import('./dispatchChatTurn')
const { executeChat } = await import('./executeChat')
const { getSchedule } = await import('../db/schedules')

const SCHEDULE_ID = '6f1c1d0e-6f0b-4b52-9d0b-1f6f0f4f7a11'
const workspace = { id: 'ws1' } as unknown as Workspace

function dispatch(body: Partial<ChatBody>) {
  return dispatchChatTurn({
    workspace,
    body: { message: 'hi', source: 'schedule', ...body } as ChatBody,
    acceptHeader: undefined,
    callerUserId: 'u1',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(executeChat).mockResolvedValue(
    new Response('', { headers: { 'Content-Type': 'text/event-stream' } }),
  )
})

describe('dispatchChatTurn schedule_id', () => {
  it("passes on a schedule of the turn's workspace", async () => {
    vi.mocked(getSchedule).mockResolvedValue({ id: SCHEDULE_ID, workspace_id: 'ws1' } as any)
    const res = await dispatch({ schedule_id: SCHEDULE_ID })
    expect(res.status).toBe(200)
    expect(executeChat).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: SCHEDULE_ID }))
  })

  it.each([
    ['belongs to another workspace', { id: SCHEDULE_ID, workspace_id: 'ws2' }],
    ['does not exist', null],
  ])('starts no turn when the schedule %s', async (_case, schedule) => {
    vi.mocked(getSchedule).mockResolvedValue(schedule as any)
    const res = await dispatch({ schedule_id: SCHEDULE_ID })
    expect(res.status).toBe(400)
    expect(executeChat).not.toHaveBeenCalled()
  })

  it('looks up nothing for a turn no schedule started', async () => {
    await dispatch({ source: 'web' })
    expect(getSchedule).not.toHaveBeenCalled()
    expect(executeChat).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: null }))
  })
})
