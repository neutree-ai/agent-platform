import { spawn } from 'node:child_process'
import { serve } from '@hono/node-server'
import { AcpBridge } from '../../../internal/acp-adapter/acp-bridge.js'
import { loadConfigAtBoot } from '../../../internal/acp-adapter/boot.js'
import { writePlatformPrompt } from '../../../internal/platform-prompt/src/index.js'
import {
  CP_URL,
  WORKSPACE_DIR,
  WORKSPACE_ID,
  applyProviderEnv,
  loadConfig,
  loadCredentials,
  loadRuntimeConfig,
  loadSkills,
  pruneCodexLogs,
} from './config.js'
import {
  app,
  getLiveBridgeCount,
  injectWebSocket,
  setBridgeFactory,
  setRestartBridge,
} from './server.js'

writePlatformPrompt({
  agentKind: 'codex',
  homeSubdir: '.codex',
  filename: 'AGENTS.md',
  workspaceId: WORKSPACE_ID,
})

process.on('uncaughtException', (err) => {
  console.error('[fatal] Uncaught exception (process kept alive):', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] Unhandled rejection (process kept alive):', reason)
})

// ── Load config from CP ──

await loadConfigAtBoot(loadConfig, {
  cpConfigured: Boolean(CP_URL && WORKSPACE_ID),
  workspaceId: WORKSPACE_ID,
})

try {
  const { ok, failed } = await loadSkills()
  if (ok) {
    console.log('[agent] Skills loaded from CP')
  } else if (failed.length > 0) {
    // Boot-time download retries exhausted for at least one skill. Existing
    // disk state was preserved by the atomic swap, but we'd rather restart and
    // try again than silently serve a degraded workspace for hours (the
    // 0zh57cmu incident: 18h of empty .codex/skills/ until the user noticed).
    console.error(
      `[skills] BOOT_FAILED workspace=${process.env.WORKSPACE_ID} failed_names=${failed.join(',')} — exiting for kubelet restart`,
    )
    process.exit(1)
  }
} catch (e) {
  console.error(
    `[skills] BOOT_FAILED workspace=${process.env.WORKSPACE_ID} reason=${(e as Error).message} — exiting for kubelet restart`,
  )
  process.exit(1)
}

try {
  if (await loadCredentials()) {
    console.log('[agent] Credentials loaded from CP')
  }
} catch (e) {
  console.error('[agent] Failed to load credentials from CP:', e)
}

// ── Apply provider env vars ──

const rc = loadRuntimeConfig()
if (rc) {
  applyProviderEnv(rc)
  console.log(`[agent] Provider env applied: ${rc.provider_type} model=${rc.model}`)
}

// ── ACP bridge factory (1 bridge per session to avoid SQLite contention) ──

// codex-acp picks the sandbox from the INITIAL_AGENT_MODE env var
// (`read-only` | `agent` | `agent-full-access`) — NOT from config.toml's
// `sandbox_mode`, which it ignores. Unset, it defaults to `agent` =
// workspace-write, whose writable roots are only /workspace + /tmp; writes to
// /mnt/memory and /mnt/afs are then rejected with EROFS at the sandbox layer,
// before they ever reach the FUSE mount. Force full access so agents can
// persist memory and exchange files as the platform contract promises.
const BRIDGE_OPTS = {
  program: 'codex-acp',
  args: [] as string[],
  cwd: WORKSPACE_DIR,
  env: { INITIAL_AGENT_MODE: 'agent-full-access' },
  runsTurnsInWorkerProcess: true,
}

setBridgeFactory(async () => {
  const b = new AcpBridge(BRIDGE_OPTS)
  await b.start()
  return b
})
console.log('[agent] ACP bridge factory ready')

// On config/credentials reload: refresh env so newly spawned bridges pick up
// the new provider config. Existing bridges keep their old env until they
// naturally die — killing them mid-turn would abort in-flight sessions.
setRestartBridge(async () => {
  const rc = loadRuntimeConfig()
  if (rc) applyProviderEnv(rc)
})

// ── Keep the codex log database bounded ──

// The boot-time prune in loadConfig() only bounds growth across restarts, and
// codex fills this database fast enough (~0.75 GB/day under steady scheduled
// load, per openai/codex#26374) that a long-lived pod would blow past the cap
// and stay there. So re-check on an interval — but only act between sessions:
// a live bridge means a live codex process holding the files open, and
// unlinking them then reclaims nothing. Deliberately best effort. A workspace
// that never goes idle is never pruned, which is the right trade: the boot
// path still catches it, and no turn is ever interrupted to reclaim disk.
const LOG_PRUNE_INTERVAL_MS = Number(process.env.CODEX_LOG_PRUNE_INTERVAL_MS) || 10 * 60 * 1000

setInterval(() => {
  if (getLiveBridgeCount() > 0) return
  try {
    pruneCodexLogs()
  } catch (e) {
    console.warn('[agent] Codex log prune failed:', e)
  }
}, LOG_PRUNE_INTERVAL_MS).unref()

// ── Start HTTP server ──

const port = Number.parseInt(process.env.PORT || '3001')
const server = serve({ fetch: app.fetch, port })
injectWebSocket(server)
console.log(`Agent server running on http://localhost:${port}`)

// ── Start ttyd (web terminal) ──

function startTtyd() {
  const child = spawn(
    'ttyd',
    // -a accepts ?arg=<name> from the connection URL and appends to the
    // spawned command, so each terminal panel slot can attach to its own
    // tmux session. Trailing -s without a value lets the URL arg supply the
    // session name; the agent server validates+defaults before forwarding.
    ['-W', '-a', '-p', '7681', 'tmux', '-f', '/etc/tmux.conf', 'new-session', '-A', '-s'],
    {
      stdio: 'inherit',
      cwd: WORKSPACE_DIR,
    },
  )
  child.on('error', (err) => {
    console.error('[agent] Failed to start ttyd:', err.message)
  })
  child.on('exit', (code) => {
    console.warn(`[agent] ttyd exited with code ${code}, restarting in 2s...`)
    setTimeout(startTtyd, 2000)
  })
}
startTtyd()

// ── Start dufs (file browser) ──

function startDufs(label: string, servePath: string, port: string, restart: () => void) {
  const child = spawn('dufs', [servePath, '-A', '--external-symlinks', '--port', port], {
    stdio: 'inherit',
  })
  child.on('error', (err) => {
    console.error(`[agent] Failed to start dufs (${label}):`, err.message)
  })
  child.on('exit', (code) => {
    console.warn(`[agent] dufs (${label}) exited with code ${code}, restarting in 2s...`)
    setTimeout(restart, 2000)
  })
}

function startWorkspaceDufs() {
  startDufs('workspace', WORKSPACE_DIR, '8000', startWorkspaceDufs)
}
startWorkspaceDufs()

// Mount-point for AgentFS shared folders (see sidecar config).
const AFS_MOUNT_BASE = '/mnt/afs'
function startAfsDufs() {
  startDufs('afs', AFS_MOUNT_BASE, '8001', startAfsDufs)
}
startAfsDufs()
