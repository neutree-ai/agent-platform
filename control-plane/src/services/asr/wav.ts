// 16 kHz mono 16-bit PCM, as transcodeToWav16kMono produces.
const SAMPLE_RATE = 16_000
const BYTES_PER_SAMPLE = 2
const BYTES_PER_SECOND = SAMPLE_RATE * BYTES_PER_SAMPLE

// How far back from the length limit to look for a pause, and how long a
// stretch is compared.
const SEARCH_SECONDS = 20
const WINDOW_BYTES = BYTES_PER_SECOND / 5

/** The PCM samples of a WAV. A size past the end (ffmpeg cannot know it when writing to a pipe) means "to the end". */
function pcmOf(wav: Buffer): Buffer {
  let at = 12 // past "RIFF" <size> "WAVE"
  while (at + 8 <= wav.length) {
    const size = wav.readUInt32LE(at + 4)
    const start = at + 8
    if (wav.toString('latin1', at, at + 4) === 'data') {
      const end = Math.min(start + size, wav.length)
      return wav.subarray(start, end - ((end - start) % BYTES_PER_SAMPLE))
    }
    at = start + size + (size % 2)
  }
  throw new Error('wav has no data chunk')
}

function wavOf(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'latin1')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8, 'latin1')
  header.writeUInt32LE(16, 16) // fmt chunk size
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(BYTES_PER_SECOND, 28)
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32)
  header.writeUInt16LE(8 * BYTES_PER_SAMPLE, 34)
  header.write('data', 36, 'latin1')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/** The middle of the quietest stretch in `pcm[from, to)`. */
function quietest(pcm: Buffer, from: number, to: number): number {
  let best = to
  let lowest = Number.POSITIVE_INFINITY
  for (let start = from; start + WINDOW_BYTES <= to; start += WINDOW_BYTES) {
    let level = 0
    for (let i = start; i < start + WINDOW_BYTES; i += BYTES_PER_SAMPLE) {
      level += Math.abs(pcm.readInt16LE(i))
    }
    if (level < lowest) {
      lowest = level
      best = start + WINDOW_BYTES / 2
    }
  }
  return best
}

/**
 * Cut a 16 kHz mono WAV into WAVs of at most `maxSeconds`, each with a correct
 * header, cutting where the speaker pauses. One that is short enough comes back
 * as a single piece.
 */
export function splitWav(wav: Buffer, maxSeconds: number): Buffer[] {
  const pcm = pcmOf(wav)
  const max = maxSeconds * BYTES_PER_SECOND
  const pieces: Buffer[] = []
  let start = 0
  while (pcm.length - start > max) {
    const limit = start + max
    const cut = quietest(pcm, limit - SEARCH_SECONDS * BYTES_PER_SECOND, limit)
    pieces.push(wavOf(pcm.subarray(start, cut)))
    start = cut
  }
  pieces.push(wavOf(pcm.subarray(start)))
  return pieces
}
