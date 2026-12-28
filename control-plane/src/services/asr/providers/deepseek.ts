import { z } from 'zod'
import type { AsrProviderModule } from '../registry'
import type { AsrInput, AsrProvider, AsrResult } from '../types'
import { splitWav } from '../wav'

const name = 'deepseek'

// https://api-docs.deepseek.com/guides/asr/
// The endpoint takes the audio and nothing else: no model, language (it is
// detected) or prompt, so the caller's `language` and `hint` are not used.
const MAX_SECONDS = 120
// An account may have 50 requests in progress; one long recording should not
// take them all.
const CONCURRENCY = 4
// Waits before trying a piece again, so that one busy response does not lose
// the whole recording.
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000]

const configSchema = z.object({
  api_key: z.string().min(1),
  base_url: z.string().url().default('https://api.deepseek.com/v1'),
})

type Config = z.infer<typeof configSchema>

interface AsrResponse {
  text: string
  duration_ms: number
}

/** A response that would be the same if the piece were sent again. */
class RefusedError extends Error {}

function create(config: Config): AsrProvider {
  const url = `${config.base_url.replace(/\/+$/, '')}/tools/asr`

  const send = async (wav: Buffer): Promise<AsrResponse> => {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav')
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.api_key}` },
      body: form,
    })
    if (!res.ok) {
      const message = `deepseek transcribe failed: ${res.status} ${await res.text().catch(() => '')}`
      throw res.status === 429 || res.status >= 500 ? new Error(message) : new RefusedError(message)
    }
    return (await res.json()) as AsrResponse
  }

  const transcribePiece = async (wav: Buffer): Promise<AsrResponse> => {
    for (const delay of RETRY_DELAYS_MS) {
      try {
        return await send(wav)
      } catch (e) {
        if (e instanceof RefusedError) throw e
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
    return send(wav)
  }

  return {
    name,
    async transcribe(input: AsrInput): Promise<AsrResult> {
      const pieces = splitWav(input.audio, MAX_SECONDS)
      const results: AsrResponse[] = []
      for (let i = 0; i < pieces.length; i += CONCURRENCY) {
        results.push(...(await Promise.all(pieces.slice(i, i + CONCURRENCY).map(transcribePiece))))
      }
      return {
        // One piece per line, as the pieces are cut at pauses.
        text: results
          .map((r) => r.text.trim())
          .filter(Boolean)
          .join('\n'),
        duration_ms: results.reduce((sum, r) => sum + r.duration_ms, 0),
      }
    },
  }
}

export default { name, configSchema, create } satisfies AsrProviderModule<Config>
