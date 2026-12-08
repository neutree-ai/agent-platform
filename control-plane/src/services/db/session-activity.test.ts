import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./pool', () => ({ pool: { query: vi.fn() } }))

import { pool } from './pool'
import { flushSessionActivity, touchSessionActivity } from './session-activity'

const query = vi.mocked(pool.query)
beforeEach(() => {
  query.mockReset()
  query.mockResolvedValue({ rows: [], rowCount: 0 } as never)
})

describe('flushSessionActivity', () => {
  it('writes pending beats sorted by session id', async () => {
    touchSessionActivity('s-b')
    touchSessionActivity('s-a')
    touchSessionActivity('s-c')
    await flushSessionActivity()
    expect(query).toHaveBeenCalledTimes(1)
    expect(String(query.mock.calls[0][0])).toContain('ORDER BY u.id')
    expect((query.mock.calls[0][1] as unknown[])[0]).toEqual(['s-a', 's-b', 's-c'])
  })

  it('skips while a flush is in flight and carries beats to the next one', async () => {
    let release!: () => void
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ rows: [], rowCount: 0 } as never)
        }) as never,
    )

    touchSessionActivity('s-1')
    const first = flushSessionActivity()
    touchSessionActivity('s-2')
    await flushSessionActivity()
    expect(query).toHaveBeenCalledTimes(1)

    release()
    await first
    await flushSessionActivity()
    expect(query).toHaveBeenCalledTimes(2)
    expect((query.mock.calls[1][1] as unknown[])[0]).toEqual(['s-2'])
  })

  it('releases the in-flight guard after a failed flush', async () => {
    query.mockRejectedValueOnce(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    touchSessionActivity('s-x')
    await flushSessionActivity()
    touchSessionActivity('s-y')
    await flushSessionActivity()
    expect(query).toHaveBeenCalledTimes(2)
  })
})
