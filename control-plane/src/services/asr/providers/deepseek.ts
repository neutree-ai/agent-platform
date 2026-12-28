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

const configSchema = z.object({
  api_key: z.string().min(1),
  base_url: z.string().url().default('https://api.deepseek.com/v1'),
})

type Config = z.infer<typeof configSchema>

interface AsrResponse {
  text: string
  duration_ms: number
}

function create(config: Config): AsrProvider {
  const url = `${config.base_url.replace(/\/+$/, '')}/tools/asr`

  const transcribePiece = async (wav: Buffer): Promise<AsrResponse> => {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav')
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.api_key}` },
      body: form,
    })
    if (!res.ok) {
      throw new Error(
        `deepseek transcribe failed: ${res.status} ${await res.text().catch(() => '')}`,
      )
    }
    return (await res.json()) as AsrResponse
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
