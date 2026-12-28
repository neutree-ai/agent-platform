import { afterEach, describe, expect, it, vi } from 'vitest'
import deepseek from './deepseek'

const RATE = 16_000

/** A WAV as ffmpeg writes one to a pipe: a LIST chunk, and sizes it does not know. */
function piped(seconds: number, silence?: [number, number]): Buffer {
  const pcm = Buffer.alloc(seconds * RATE * 2)
  for (let i = 0; i < seconds * RATE; i++) {
    const t = i / RATE
    const silent = silence && t >= silence[0] && t < silence[1]
    pcm.writeInt16LE(silent ? 0 : i % 2 ? 8000 : -8000, i * 2)
  }
  const unknown = Buffer.from([0xff, 0xff, 0xff, 0xff])
  const fmt = Buffer.alloc(24)
  fmt.write('fmt ')
  fmt.writeUInt32LE(16, 4)
  const list = Buffer.from('LIST\x04\x00\x00\x00INFO', 'latin1')
  return Buffer.concat([
    Buffer.from('RIFF'),
    unknown,
    Buffer.from('WAVE'),
    fmt,
    list,
    Buffer.from('data'),
    unknown,
    pcm,
  ])
}

/** Answers each request with what `reply` says, and keeps the WAVs sent. */
function serve(reply: (n: number) => Response) {
  const sent: Buffer[] = []
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const file = (init.body as FormData).get('file') as File
    const n = sent.push(Buffer.alloc(0)) - 1
    sent[n] = Buffer.from(await file.arrayBuffer())
    return reply(n)
  })
  vi.stubGlobal('fetch', fetchMock)
  return { sent, fetchMock }
}

/** Runs timers at once, so retries do not wait. */
const skipWaits = () => vi.stubGlobal('setTimeout', (fn: () => void) => setImmediate(fn))

const provider = (config = {}) =>
  deepseek.create(deepseek.configSchema.parse({ api_key: 'key', ...config }))
const seconds = (wav: Buffer) => wav.readUInt32LE(40) / (RATE * 2)

afterEach(() => vi.unstubAllGlobals())

describe('deepseek asr', () => {
  it('sends a short recording once, with the real length in its header', async () => {
    const { sent, fetchMock } = serve(() => Response.json({ text: ' 你好 ', duration_ms: 3000 }))
    const result = await provider().transcribe({ audio: piped(3), language: 'zh', hint: 'x' })

    expect(result).toEqual({ text: '你好', duration_ms: 3000 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.deepseek.com/v1/tools/asr')
    expect(init.headers).toEqual({ Authorization: 'Bearer key' })
    expect([...(init.body as FormData).keys()]).toEqual(['file'])
    expect(seconds(sent[0])).toBe(3)
    expect(sent[0].readUInt32LE(4)).toBe(sent[0].length - 8)
  })

  it('cuts a long recording at a pause and keeps the order', async () => {
    const { sent } = serve((n) => Response.json({ text: `第${n}段`, duration_ms: 1000 }))
    const result = await provider().transcribe({ audio: piped(130, [110, 111]) })

    expect(result).toEqual({ text: '第0段\n第1段', duration_ms: 2000 })
    expect(seconds(sent[0])).toBeGreaterThan(110)
    expect(seconds(sent[0])).toBeLessThan(111)
    expect(seconds(sent[0]) + seconds(sent[1])).toBeCloseTo(130)
  })

  it('keeps every piece within the limit when there is no pause', async () => {
    const { sent } = serve(() => Response.json({ text: 'a', duration_ms: 1 }))
    await provider().transcribe({ audio: piped(250) })
    for (const wav of sent) expect(seconds(wav)).toBeLessThanOrEqual(120)
    expect(sent.reduce((sum, wav) => sum + seconds(wav), 0)).toBeCloseTo(250)
  })

  it('sends only the failed piece again when the service is busy or unreachable', async () => {
    skipWaits()
    const { sent, fetchMock } = serve((n) => {
      if (n === 0) return new Response('busy', { status: 503 })
      if (n === 2) throw new TypeError('fetch failed')
      return Response.json({ text: 'ok', duration_ms: 1000 })
    })
    const result = await provider().transcribe({ audio: piped(130, [110, 111]) })

    expect(result).toEqual({ text: 'ok\nok', duration_ms: 2000 })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(sent[2].equals(sent[0])).toBe(true)
    expect(sent[3].equals(sent[0])).toBe(true)
  })

  it('gives up with the status when the service stays busy', async () => {
    skipWaits()
    const { fetchMock } = serve(() => new Response('busy', { status: 503 }))
    await expect(provider().transcribe({ audio: piped(1) })).rejects.toThrow(
      'deepseek transcribe failed: 503 busy',
    )
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('fails at once when refused', async () => {
    const { fetchMock } = serve(() => new Response('bad key', { status: 401 }))
    await expect(provider().transcribe({ audio: piped(1) })).rejects.toThrow(
      'deepseek transcribe failed: 401 bad key',
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
