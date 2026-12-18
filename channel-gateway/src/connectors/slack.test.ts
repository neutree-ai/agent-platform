import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NapClient } from '../../../internal/client/src/index'
import {
  appendAttachmentPaths,
  extractSlackText,
  genericSlackFiles,
  keepConnected,
  reconnectDelay,
  slackAttachmentPath,
  stageGenericFiles,
} from './slack'

afterEach(() => vi.unstubAllGlobals())

describe('extractSlackText', () => {
  it('returns text when present', () => {
    expect(extractSlackText({ text: 'hello world' })).toBe('hello world')
  })

  it('returns empty string when all fields absent', () => {
    expect(extractSlackText({})).toBe('')
  })

  it('returns empty string when text is empty string', () => {
    expect(extractSlackText({ text: '' })).toBe('')
  })

  describe('attachments fallback', () => {
    it('falls back to attachments when text is empty', () => {
      const msg = {
        text: '',
        attachments: [{ pretext: 'pre', title: 'title', text: 'body', fallback: 'fb' }],
      }
      expect(extractSlackText(msg)).toBe('pre title body fb')
    })

    it('skips null/undefined attachment fields', () => {
      const msg = {
        text: '',
        attachments: [{ text: 'only body' }],
      }
      expect(extractSlackText(msg)).toBe('only body')
    })

    it('joins multiple attachments with newlines', () => {
      const msg = {
        text: '',
        attachments: [{ text: 'first' }, { text: 'second' }],
      }
      expect(extractSlackText(msg)).toBe('first\nsecond')
    })

    it('does not fall back to attachments when text is non-empty', () => {
      const msg = {
        text: 'real text',
        attachments: [{ text: 'attachment body' }],
      }
      expect(extractSlackText(msg)).toBe('real text')
    })
  })

  describe('blocks fallback', () => {
    it('falls back to blocks when text and attachments are both empty', () => {
      const msg = {
        text: '',
        blocks: [
          { type: 'rich_text', text: { text: 'block one' } },
          { type: 'rich_text', text: { text: 'block two' } },
        ],
      }
      expect(extractSlackText(msg)).toBe('block one\nblock two')
    })

    it('skips blocks without text', () => {
      const msg = {
        text: '',
        blocks: [{ type: 'divider' }, { type: 'rich_text', text: { text: 'content' } }],
      }
      expect(extractSlackText(msg)).toBe('content')
    })

    it('does not fall back to blocks when attachments already provided text', () => {
      const msg = {
        text: '',
        attachments: [{ text: 'from attachment' }],
        blocks: [{ type: 'rich_text', text: { text: 'from block' } }],
      }
      expect(extractSlackText(msg)).toBe('from attachment')
    })

    it('handles the @bot-in-thread Block Kit scenario (text is only the mention)', () => {
      // After mention-stripping this becomes empty, but the caller strips — here we
      // verify that a message where Slack puts content in blocks is extracted correctly.
      const msg = {
        text: '<@U0AGMD5K475>',
        blocks: [
          {
            type: 'rich_text',
            elements: [],
            text: { text: 'please summarize this document' },
          },
        ],
      }
      // text is non-empty (the raw mention), so extractSlackText returns it as-is.
      // The caller strips the mention; after stripping, it re-calls with the event
      // which still has blocks. This test documents current behaviour: text wins.
      // The real fix is that after stripping the mention, if cleanText is empty,
      // the caller should fall back — modelled by the next test.
      expect(extractSlackText(msg)).toBe('<@U0AGMD5K475>')
    })

    it('extracts from blocks when text is only whitespace after trimming', () => {
      // Simulates: text contained only the bot mention, which was stripped to ''
      // Then the caller re-invokes extractSlackText with the original event but
      // an overridden text — or simply the blocks path applies on the first call
      // when text is genuinely empty (some Slack clients omit text entirely for
      // rich-text messages and put everything in blocks).
      const msg = {
        text: '',
        blocks: [{ type: 'rich_text', text: { text: 'please summarize this document' } }],
      }
      expect(extractSlackText(msg)).toBe('please summarize this document')
    })
  })
})

describe('generic Slack attachments', () => {
  it('keeps generic files out of the image and audio paths', () => {
    expect(
      genericSlackFiles([
        { id: 'F1', name: 'report.pdf', mimetype: 'application/pdf' },
        { id: 'F2', name: 'photo.png', mimetype: 'image/png' },
        { id: 'F3', name: 'voice.m4a', mimetype: 'audio/mp4' },
      ]),
    ).toEqual([{ id: 'F1', name: 'report.pdf', mimetype: 'application/pdf' }])
  })

  it('uses a safe, deterministic workspace path', () => {
    expect(slackAttachmentPath({ id: 'F/1', name: '../report.pdf' })).toBe(
      '.attachments/slack/F_1/_report.pdf',
    )
    expect(slackAttachmentPath({ id: 'F2', name: '季度报告.pdf' })).toBe(
      '.attachments/slack/F2/季度报告.pdf',
    )
  })

  it('tells the agent about staged paths and download failures', () => {
    expect(
      appendAttachmentPaths(
        'summarize these',
        ['.attachments/slack/F1/report.pdf'],
        ['missing.csv — attachment download failed: 403'],
      ),
    ).toBe(
      'summarize these\n<attachments>\n- /workspace/.attachments/slack/F1/report.pdf\n- [failed] missing.csv — attachment download failed: 403\n</attachments>',
    )
  })

  it('streams a downloaded file through the route-owner client', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === 'https://files.slack.com/report') {
        calls.push('download')
        return new Response('report body')
      }
      calls.push('write')
      expect(String(url)).toBe(
        'https://nap.test/api/workspaces/ws1/agent/files?path=.attachments%2Fslack%2FF1%2Freport.pdf',
      )
      expect(init?.body).toBeInstanceOf(ReadableStream)
      expect((init as RequestInit & { duplex?: string }).duplex).toBe('half')
      expect(init?.headers).toMatchObject({
        Authorization: 'Bearer route-owner-token',
        'Content-Type': 'application/pdf',
      })
      return new Response(null, { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await stageGenericFiles(
      [
        {
          id: 'F1',
          name: 'report.pdf',
          mimetype: 'application/pdf',
          url_private: 'https://files.slack.com/report',
        },
      ],
      new NapClient({ baseUrl: 'https://nap.test', serviceToken: 'route-owner-token' }),
      'ws1',
      'xoxb-test',
    )

    expect(result).toEqual({ paths: ['.attachments/slack/F1/report.pdf'], failures: [] })
    expect(calls).toEqual(['download', 'write'])
    expect(fetchMock).toHaveBeenNthCalledWith(1, new URL('https://files.slack.com/report'), {
      headers: { Authorization: 'Bearer xoxb-test' },
      signal: expect.any(AbortSignal),
    })
  })

  it('does not send the bot token to an untrusted file host', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      stageGenericFiles(
        [{ id: 'F1', name: 'report.pdf', url_private: 'https://example.com/report' }],
        new NapClient({ baseUrl: 'https://nap.test', serviceToken: 'route-owner-token' }),
        'ws1',
        'xoxb-test',
      ),
    ).resolves.toEqual({
      paths: [],
      failures: ['report.pdf — attachment download failed: untrusted file URL'],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a Slack login page instead of staging it as the attachment', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('<html>sign in</html>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      stageGenericFiles(
        [
          {
            id: 'F1',
            name: 'report.pdf',
            mimetype: 'application/pdf',
            url_private: 'https://files.slack.com/report',
          },
        ],
        new NapClient({ baseUrl: 'https://nap.test', serviceToken: 'route-owner-token' }),
        'ws1',
        'xoxb-test',
      ),
    ).resolves.toEqual({
      paths: [],
      failures: [
        'report.pdf — attachment download failed: Slack returned an HTML login page; add the files:read bot scope and reinstall the app',
      ],
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a download that draws no response and succeeds on a later address', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('Connect Timeout Error'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        }),
      )
      .mockResolvedValueOnce(new Response('report body'))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      stageGenericFiles(
        [
          {
            id: 'F1',
            name: 'report.pdf',
            mimetype: 'application/pdf',
            url_private: 'https://files.slack.com/report',
          },
        ],
        new NapClient({ baseUrl: 'https://nap.test', serviceToken: 'route-owner-token' }),
        'ws1',
        'xoxb-test',
      ),
    ).resolves.toEqual({ paths: ['.attachments/slack/F1/report.pdf'], failures: [] })
    // download, download again after the dead address, then the workspace write
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('unwraps the cause chain undici hides behind "fetch failed"', async () => {
    const cause = Object.assign(new Error('getaddrinfo EAI_AGAIN slack-files.com'), {
      code: 'EAI_AGAIN',
    })
    const fetchMock = vi
      .fn()
      .mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      stageGenericFiles(
        [{ id: 'F1', name: 'report.pdf', url_private: 'https://files.slack.com/report' }],
        new NapClient({ baseUrl: 'https://nap.test', serviceToken: 'route-owner-token' }),
        'ws1',
        'xoxb-test',
      ),
    ).resolves.toEqual({
      paths: [],
      failures: [
        'report.pdf — attachment download failed: fetch failed <- EAI_AGAIN: getaddrinfo EAI_AGAIN slack-files.com',
      ],
    })
    // the whole retry budget is spent before the failure is reported
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('reports download failures without attempting a workspace write', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 403 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      stageGenericFiles(
        [{ id: 'F1', name: 'report.pdf', url_private: 'https://files.slack.com/report' }],
        new NapClient({ baseUrl: 'https://nap.test', serviceToken: 'route-owner-token' }),
        'ws1',
        'xoxb-test',
      ),
    ).resolves.toEqual({
      paths: [],
      failures: ['report.pdf — attachment download failed: 403'],
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('surfaces workspace staging errors and does not hide the 503 message', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('report body'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Workspace is stopped and auto-start is disabled' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      stageGenericFiles(
        [{ id: 'F1', name: 'report.pdf', url_private: 'https://files.slack.com/report' }],
        new NapClient({ baseUrl: 'https://nap.test', serviceToken: 'route-owner-token' }),
        'ws1',
        'xoxb-test',
      ),
    ).rejects.toThrow('Workspace is stopped and auto-start is disabled')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('reconnectDelay', () => {
  it('retries immediately first, then backs off exponentially up to a cap', () => {
    expect(reconnectDelay(0)).toBe(0)
    expect(reconnectDelay(1)).toBe(2_000)
    expect(reconnectDelay(2)).toBe(4_000)
    expect(reconnectDelay(20)).toBe(5 * 60_000)
  })
})

describe('keepConnected', () => {
  function fakeSocket(results: Array<'ok' | 'fail'>) {
    const socket = Object.assign(new EventEmitter(), {
      start: vi.fn(async () => {
        if (results.shift() === 'fail') throw new Error('invalid_auth')
      }),
      disconnect: vi.fn(async () => {}),
    })
    return socket
  }

  afterEach(() => vi.useRealTimers())

  it('keeps retrying after failures until start succeeds', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const socket = fakeSocket(['fail', 'fail', 'ok'])
    keepConnected(socket, 'test', () => true)

    socket.emit('disconnected')
    await vi.advanceTimersByTimeAsync(0)
    expect(socket.start).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(socket.start).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(socket.start).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socket.start).toHaveBeenCalledTimes(3)
  })

  it('schedules one attempt when start fails and also emits disconnected', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const socket = fakeSocket([])
    socket.start.mockImplementationOnce(async () => {
      socket.emit('disconnected')
      throw new Error('socket closed')
    })
    keepConnected(socket, 'test', () => true)

    socket.emit('disconnected')
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(socket.start).toHaveBeenCalledTimes(2)
  })

  it('retries a failed first start through the returned scheduler', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const socket = fakeSocket(['fail', 'fail', 'ok'])
    const reconnect = keepConnected(socket, 'test', () => true)

    await expect(socket.start()).rejects.toThrow()
    reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(socket.start).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(socket.start).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socket.start).toHaveBeenCalledTimes(3)
  })

  it('abandons a connect that never settles and retries', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const socket = fakeSocket(['ok'])
    socket.start.mockImplementationOnce(() => new Promise(() => {}))
    keepConnected(socket, 'test', () => true, 1_000)

    socket.emit('disconnected')
    await vi.advanceTimersByTimeAsync(0)
    expect(socket.start).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(socket.disconnect).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(socket.start).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socket.start).toHaveBeenCalledTimes(2)
  })

  it('stops once the connector is no longer current', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let current = true
    const socket = fakeSocket([])
    keepConnected(socket, 'test', () => current)

    current = false
    socket.emit('disconnected')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socket.start).not.toHaveBeenCalled()
  })
})
