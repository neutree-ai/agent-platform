import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Only containers that carry their own audio. Playlists and manifests (hls,
// dash, concat) name other files, which ffmpeg would open from the local disk.
const INPUT_FORMATS = 'mov,matroska,ogg,wav,mp3,amr,flac,aac,aiff,caf,asf'

/**
 * Decode any audio container (webm/opus, amr, mp3, m4a, ...) into a uniform
 * wav 16k mono buffer. All ASR providers accept this; clients don't need to
 * know what the active provider expects.
 *
 * The input goes through a file, as ffmpeg has to seek in it: an mp4/m4a may
 * have its index at the end, and cannot be decoded from a pipe.
 */
export async function transcodeToWav16kMono(input: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'asr-'))
  try {
    const file = join(dir, 'audio')
    await writeFile(file, input)
    return await decode(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function decode(file: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ff = spawn(
      'ffmpeg',
      [
        ...['-loglevel', 'error'],
        ...['-format_whitelist', INPUT_FORMATS, '-i', file],
        ...['-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'],
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )

    const out: Buffer[] = []
    const err: Buffer[] = []
    ff.stdout.on('data', (c) => out.push(c))
    ff.stderr.on('data', (c) => err.push(c))
    ff.on('error', reject)
    ff.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(err).toString('utf8')}`))
        return
      }
      resolve(Buffer.concat(out))
    })
  })
}
