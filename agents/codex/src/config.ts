/**
 * Configuration loading from the control-plane (CP).
 *
 * Codex variant: writes AGENTS.md (system prompt) and runtime.json.
 * Codex-acp gets model/provider config via OPENAI_API_KEY env var
 * and MCP servers via ACP session/new.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { McpServer } from '@agentclientprotocol/sdk'
import { SkillManager } from '../../../internal/agent-skills/src/index.js'
import { nodeFetch, nodeFs, nodeShell } from '../../../internal/agent-skills/src/node.js'
import { renderPlatformSkillFiles } from '../../../internal/agent-skills/src/platform.js'
import { writePlatformPrompt } from '../../../internal/platform-prompt/src/index.js'
import { userMcpHeaders } from '../../../internal/types/mcp-forward.js'
import { captureWorkspaceToken } from '../../../internal/types/workspace-token.js'
import {
  applyModelProfile,
  sessionModelConfig,
  userTables,
  userTopLevelKeys,
} from './codex-config.js'

export const CP_URL = process.env.CP_URL
export const WORKSPACE_ID = process.env.WORKSPACE_ID
export const WORKSPACE_DIR = process.env.WORKSPACE_DIR || '/workspace'

/**
 * This module is imported before anything is spawned, so evaluating it here is
 * what keeps the token out of every child's environment. Unlike the user's
 * credentials — which are written to a file the shell sources on purpose — this
 * one is the server's own and the model never needs it.
 */
const WORKSPACE_TOKEN = captureWorkspaceToken()

/** Authorization header for cp calls, or nothing when no token was delivered. */
export function cpAuthHeaders(): Record<string, string> {
  return WORKSPACE_TOKEN ? { Authorization: `Bearer ${WORKSPACE_TOKEN}` } : {}
}

/**
 * URL for one of this workspace's own cp endpoints.
 *
 * A pod built from a template that predates token delivery has none, and its
 * calls here are refused until the workspace is rebuilt — accepted, because the
 * rebuild is what the deploy triggers anyway and the alternative is keeping an
 * unauthenticated path open for it to fall back to.
 */
export function cpWorkspaceUrl(suffix: string): string {
  return `${CP_URL}/workspace/v1/workspaces/${WORKSPACE_ID}/${suffix}`
}

/** Shell-quote a value for use in `export K=V` (single quotes, escape embedded quotes) */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

// env credentials are mutated into this process directly, but interactive
// shells are separate processes that won't see those mutations. Mirror the
// claude-code agent: write the env credentials to a file and have the login /
// interactive shells source it, so a freshly-opened terminal picks them up.
const CRED_ENV_FILE = join(process.env.HOME || '/root', '.agent-credentials.env')
const CRED_SOURCE_LINE = `[ -f "${CRED_ENV_FILE}" ] && . "${CRED_ENV_FILE}"`

/** Ensure ~/.bashrc and ~/.profile source the credentials env file (idempotent) */
function ensureShellSourceLine(): void {
  const home = process.env.HOME || '/root'
  for (const rc of [join(home, '.bashrc'), join(home, '.profile')]) {
    let content = ''
    try {
      content = readFileSync(rc, 'utf-8')
    } catch {}
    if (!content.includes(CRED_SOURCE_LINE)) {
      const sep = content.endsWith('\n') || !content ? '' : '\n'
      writeFileSync(rc, `${content}${sep}${CRED_SOURCE_LINE}\n`)
    }
  }
}

/** In-memory store for sensitive fields that must not be written to disk */
let _apiKey = ''

/** Whether the loaded config has any MCP servers (set by loadConfig) */
export let hasMcpServers = false

interface UserMcpServerConfig {
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  headers?: Record<string, string>
}

/**
 * Parsed user MCP servers from cp config. HTTP entries get promoted to the
 * ACP-session path in `loadAcpMcpServers` so each session can inject its own
 * `X-Session-Token`. Stdio entries remain on the codex-native config.toml
 * path (they're local processes — no proxy, no token needed).
 */
let _userMcpServers: Record<string, UserMcpServerConfig> = {}

// Cached so reload-only paths (skills refresh without re-fetching workspace
// config) can still render the platform skill with the user's display name.
let _userDisplayName: string | undefined

// Model settings from the last config load, handed to codex-acp by
// applyProviderEnv so they also reach sessions it reopens.
let _sessionModelConfig: Record<string, string> = {}

/** Size at which the codex log database is dropped, in bytes. Kept well under
 *  the ~200 MB where upstream reports write-lock contention crashing codex
 *  outright (openai/codex#29237). */
const CODEX_LOG_DB_MAX_BYTES = Number(process.env.CODEX_LOG_DB_MAX_BYTES) || 128 * 1024 * 1024

const CODEX_LOG_FILE = /^logs_\d+\.sqlite(-wal|-shm)?$/

/**
 * Drop the codex log database when it grows past the cap.
 *
 * Codex logs every turn to `~/.codex/logs_<n>.sqlite` and never rotates it, so
 * a long-lived workspace grows it without bound. Opening a database that large
 * — and replaying its write-ahead log — costs more memory than the workspace
 * container is allowed, so codex exits at startup with "failed to initialize
 * state runtime" and every turn fails with no usable error. Codex recreates
 * the database on its next run; session state lives in `state_<n>.sqlite` and
 * `sessions/`, which this leaves alone.
 *
 * Only safe to call while no codex process is running. Unlinking a file codex
 * still holds open reclaims nothing on the NFS-backed workspace volume — the
 * kernel silly-renames it to `.nfsXXXX` and codex keeps writing to it.
 */
export function pruneCodexLogs(
  codexDir: string = join(process.env.HOME || '/root', '.codex'),
): void {
  let names: string[]
  try {
    names = readdirSync(codexDir).filter((n) => CODEX_LOG_FILE.test(n))
  } catch {
    return
  }
  const total = names.reduce((sum, name) => {
    try {
      return sum + statSync(join(codexDir, name)).size
    } catch {
      return sum
    }
  }, 0)
  if (total <= CODEX_LOG_DB_MAX_BYTES) return

  for (const name of names) {
    try {
      rmSync(join(codexDir, name))
    } catch (e) {
      console.warn(`[agent] Failed to prune codex log ${name}:`, e)
    }
  }
  const mb = (bytes: number) => Math.round(bytes / 1024 / 1024)
  console.log(
    `[agent] Pruned codex log database (${mb(total)}MB over ${mb(CODEX_LOG_DB_MAX_BYTES)}MB cap)`,
  )
}

export async function loadConfig(): Promise<boolean> {
  if (!CP_URL || !WORKSPACE_ID) {
    console.log(
      `[agent] Config skipped: CP_URL=${CP_URL ?? '(unset)'} WORKSPACE_ID=${WORKSPACE_ID ?? '(unset)'}`,
    )
    return false
  }
  const url = cpWorkspaceUrl('config')
  const resp = await fetch(url, { headers: cpAuthHeaders() })
  if (!resp.ok) {
    console.error(`[agent] Config fetch failed: ${resp.status} ${resp.statusText} url=${url}`)
    return false
  }
  const config = await resp.json()
  _maxSteps = readMaxSteps(config.max_steps)

  if (config.user_display_name) {
    _userDisplayName = config.user_display_name
  }
  // Always re-render the platform prompt on config fetch — memory attachments
  // and instructions can change between fetches independently of display name.
  writePlatformPrompt({
    agentKind: 'codex',
    homeSubdir: '.codex',
    filename: 'AGENTS.md',
    workspaceId: WORKSPACE_ID,
    userName: _userDisplayName,
    memoryAttachments: (config.memory_attachments ?? []).map((a: any) => ({
      storeId: a.store_id,
      storeName: a.store_name,
      storeDescription: a.store_description ?? '',
      access: a.access,
      instructions: a.instructions ?? '',
      indexContent: a.index_content ?? null,
    })),
  })

  // Write system prompt as AGENTS.md (prefer library prompt content over inline)
  const prompt = config.prompt_content || config.system_prompt
  writeFileSync(join(WORKSPACE_DIR, 'AGENTS.md'), prompt)

  // Parse MCP config
  let mcpServers: Record<string, any> = {}
  try {
    const parsed = JSON.parse(config.mcp_config)
    mcpServers = parsed.mcpServers ?? parsed
  } catch {
    // mcp_config might be empty or invalid — that's fine
  }
  _userMcpServers = mcpServers as Record<string, UserMcpServerConfig>

  const home = process.env.HOME || '/root'
  const codexDir = join(home, '.codex')
  mkdirSync(codexDir, { recursive: true })
  pruneCodexLogs(codexDir)

  // Store MCP config as JSON for loadAcpMcpServers() (ACP adapter)
  writeFileSync(join(codexDir, 'mcp.json'), JSON.stringify({ mcpServers }, null, 2))

  // Write runtime.json (shared format for model/provider info)
  const model = config.model || ''
  const providerType = config.provider_type || ''
  _apiKey = config.api_key || ''
  writeFileSync(
    join(WORKSPACE_DIR, 'runtime.json'),
    JSON.stringify({
      model,
      provider_type: providerType,
      base_url: config.base_url || '',
      small_model: config.small_model || '',
    }),
  )

  // Write ~/.codex/config.toml (model + provider + MCP servers)
  hasMcpServers = Object.keys(mcpServers).length > 0
  const providerName = config.base_url ? 'custom' : 'openai'
  const agentSettings = (config.agent_settings || '').trim()
  const isTomlAgentSettings =
    agentSettings && agentSettings !== '{}' && !agentSettings.startsWith('{')
  const userKeys = isTomlAgentSettings ? userTopLevelKeys(agentSettings) : new Set<string>()
  const userTableNames = isTomlAgentSettings ? userTables(agentSettings) : new Set<string>()

  // The provider's declaration about the models it serves. Without it codex
  // warns once per session that it has no metadata for the model and falls back
  // to defaults that misstate the context window and reasoning levels.
  const profile = applyModelProfile(codexDir, config.model_profile, model)

  // Platform-owned top-level keys. A key the user set at the top level of
  // agent_settings wins: their line is emitted verbatim below, and writing both
  // would be a duplicate-key TOML error that stops codex from starting.
  const topLevel: [string, string][] = [
    ['model_provider', `"${providerName}"`],
    ['model', `"${model}"`],
    // Workspace pod is isolated; grant full access up front so codex skips
    // the sandbox-then-escalate dance that surfaces a spurious first-call failure.
    ['sandbox_mode', '"danger-full-access"'],
    ['approval_policy', '"never"'],
    // Must be a top-level key: written after a table header it parses as that
    // table's field and codex silently keeps warning about missing metadata.
    ...(profile.catalogPath
      ? ([['model_catalog_json', JSON.stringify(profile.catalogPath)]] as [string, string][])
      : []),
    ...(profile.reasoningEffort
      ? ([['model_reasoning_effort', `"${profile.reasoningEffort}"`]] as [string, string][])
      : []),
  ]
  const tomlLines = topLevel
    .filter(([key]) => !userKeys.has(key))
    .map(([key, value]) => `${key} = ${value}`)

  // agent_settings goes here — after the platform's top-level keys and before
  // any table. Appended at the end instead, a bare key in it would parse as a
  // field of whatever table came last and never take effect.
  if (isTomlAgentSettings) {
    tomlLines.push('')
    tomlLines.push('# agent_settings')
    tomlLines.push(agentSettings)
  }
  // Same duplicate-table rule as [features] below: the user's own definition
  // wins, because emitting both stops codex from starting at all.
  if (config.base_url && !userTableNames.has('model_providers.custom')) {
    tomlLines.push('')
    tomlLines.push('[model_providers.custom]')
    tomlLines.push('name = "custom"')
    tomlLines.push(`base_url = "${config.base_url}"`)
    tomlLines.push(`wire_api = "${profile.wireApi ?? 'responses'}"`)
    // A custom provider sends no credentials unless it names them: codex does
    // not fall back to auth.json or OPENAI_API_KEY for it. applyProviderEnv
    // sets OPENAI_API_KEY whenever there is a key; a keyless endpoint must not
    // get env_key, since codex fails every turn when the named var is unset.
    if (_apiKey) tomlLines.push('env_key = "OPENAI_API_KEY"')
  }
  // MCP servers in config.toml format. HTTP entries skip this path: they are
  // wired through `loadAcpMcpServers` instead so per-session headers (notably
  // `X-Session-Token`) can be injected. Only stdio (command) entries stay
  // here — local processes don't go through cp proxy and don't need tokens.
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (cfg.url) continue
    if (
      userTableNames.has(`mcp_servers.${name}`) ||
      userTableNames.has(`mcp_servers.${JSON.stringify(name)}`)
    ) {
      continue
    }
    tomlLines.push('')
    tomlLines.push(`[mcp_servers.${JSON.stringify(name)}]`)
    if (cfg.command) {
      tomlLines.push(`command = ${JSON.stringify(cfg.command)}`)
      if (cfg.args?.length) {
        tomlLines.push(`args = [${cfg.args.map((a: string) => JSON.stringify(a)).join(', ')}]`)
      }
      if (cfg.env && Object.keys(cfg.env).length > 0) {
        const pairs = Object.entries(cfg.env)
          .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`)
          .join(', ')
        tomlLines.push(`env = { ${pairs} }`)
      }
    }
  }
  // Platform-enforced: disable built-in memory (managed by platform memory).
  // Skipped when the user declared their own [features]: a table defined twice
  // is a TOML error, and codex would refuse to start over it.
  if (!userTableNames.has('features')) {
    tomlLines.push('')
    tomlLines.push('[features]')
    tomlLines.push('memories = false')
  }
  const configToml = `${tomlLines.join('\n')}\n`
  writeFileSync(join(codexDir, 'config.toml'), configToml)
  _sessionModelConfig = sessionModelConfig(configToml)

  // Write ~/.codex/auth.json
  if (_apiKey) {
    writeFileSync(join(codexDir, 'auth.json'), `${JSON.stringify({ OPENAI_API_KEY: _apiKey })}\n`)
  }

  console.log(
    `[agent] Config written: model=${config.model} provider=${config.provider_type} prompt=${prompt.length}chars catalog=${profile.catalogPath ? 'yes' : 'no'} maxSteps=${_maxSteps}`,
  )
  return true
}

/**
 * The step budget used when the workspace sets none. Codex has no budget of
 * its own, so this matches the claude-code core's default.
 */
export const DEFAULT_MAX_STEPS = 100
let _maxSteps = DEFAULT_MAX_STEPS

// Guards a malformed config payload, not the operator's choice of number: a
// workspace that asks for a big budget gets it.
function readMaxSteps(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_STEPS
  const n = Math.floor(raw)
  return n >= 1 ? n : DEFAULT_MAX_STEPS
}

/** The workspace's step budget, enforced per turn by the ACP adapter. */
export function getMaxSteps(): number {
  return _maxSteps
}

let _skillManager: SkillManager | null = null

export function getSkillManager(): SkillManager | null {
  return _skillManager
}

export async function loadSkills(): Promise<{ ok: boolean; failed: string[] }> {
  if (!CP_URL || !WORKSPACE_ID) {
    console.log(
      `[agent] Skills skipped: CP_URL=${CP_URL ?? '(unset)'} WORKSPACE_ID=${WORKSPACE_ID ?? '(unset)'}`,
    )
    return { ok: false, failed: [] }
  }

  const home = process.env.HOME || '/root'
  _skillManager = new SkillManager({
    cpUrl: CP_URL,
    workspaceId: WORKSPACE_ID,
    cpHeaders: cpAuthHeaders(),
    skillsDir: join(home, '.codex', 'skills'),
    localBase: '/tmp',
    // Drafts (unpublished edits) live here on the persistent workspace volume so
    // they survive pod rebuilds; published skills stay on tmpfs (localBase).
    draftBase: join(WORKSPACE_DIR, '.skills-draft'),
    useSymlink: true,
    filesBrowsePath: '/.home/.codex/skills',
    fetch: nodeFetch,
    fs: nodeFs,
    shell: nodeShell,
  })

  const { loaded, failed } = await _skillManager.load()
  console.log(`[agent] Skills loaded: ${loaded.length} total (${loaded.join(', ')})`)

  // Stamp the platform-managed `__platform__` skill on top. Done after load()
  // so its sweeps run first (they skip reserved names, but ordering keeps the
  // intent explicit: user skills resolve from CP, then the platform layer goes
  // down readonly). Failure counts as a load failure: the agent without
  // `__platform__` can't describe its workspace capabilities, so kicking
  // outer retry + kubelet restart is the right move.
  try {
    await _skillManager.installPlatformSkill(
      renderPlatformSkillFiles({
        workspaceId: WORKSPACE_ID,
        userName: _userDisplayName,
        agentKind: 'codex',
      }),
    )
    console.log('[agent] Platform skill installed')
  } catch (e) {
    console.error('[agent] Failed to install platform skill:', e)
    failed.push('__platform__')
  }

  return { ok: failed.length === 0, failed }
}

interface Credential {
  name: string
  value: string
  inject: string
  path: string | null
  mode: string | null
  status: string
}

export async function loadCredentials(): Promise<boolean> {
  if (!CP_URL || !WORKSPACE_ID) {
    console.log(
      `[agent] Credentials skipped: CP_URL=${CP_URL ?? '(unset)'} WORKSPACE_ID=${WORKSPACE_ID ?? '(unset)'}`,
    )
    return false
  }
  const url = cpWorkspaceUrl('credentials')
  const resp = await fetch(url, { headers: cpAuthHeaders() })
  if (!resp.ok) {
    console.error(`[agent] Credentials fetch failed: ${resp.status} ${resp.statusText} url=${url}`)
    return false
  }
  const credentials: Credential[] = await resp.json()

  const home = process.env.HOME || '/root'
  let injected = 0
  let cleaned = 0
  const envLines: string[] = []

  // Ensure ~/.ssh exists with correct permissions
  const sshDir = join(home, '.ssh')
  if (!existsSync(sshDir)) {
    mkdirSync(sshDir, { recursive: true, mode: 0o700 })
  }
  chmodSync(sshDir, 0o700)
  const sshConfig = join(sshDir, 'config')
  if (!existsSync(sshConfig)) {
    writeFileSync(sshConfig, 'StrictHostKeyChecking accept-new\n', {
      mode: 0o644,
    })
    console.log('[agent] SSH config created with StrictHostKeyChecking=accept-new')
  }

  for (const cred of credentials) {
    if (cred.status === 'deleting') {
      if (cred.inject === 'env') {
        delete process.env[cred.name]
        console.log(`[agent] Credential cleaned: env ${cred.name}`)
      } else if (cred.inject === 'file' && cred.path) {
        const resolvedPath = cred.path.startsWith('~') ? join(home, cred.path.slice(1)) : cred.path
        try {
          unlinkSync(resolvedPath)
          console.log(`[agent] Credential cleaned: file ${resolvedPath}`)
        } catch {
          // File may not exist
        }
      }
      cleaned++
    } else {
      if (cred.inject === 'env') {
        process.env[cred.name] = cred.value
        // Collect for BASH_ENV file so interactive/child shells also see it
        envLines.push(`export ${cred.name}=${shellQuote(cred.value)}`)
        console.log(`[agent] Credential injected: env ${cred.name}`)
      } else if (cred.inject === 'file' && cred.path) {
        const resolvedPath = cred.path.startsWith('~') ? join(home, cred.path.slice(1)) : cred.path
        const parentDir = dirname(resolvedPath)
        mkdirSync(parentDir, { recursive: true })
        if (resolvedPath.startsWith(sshDir)) {
          chmodSync(parentDir, 0o700)
        }
        const fileMode = cred.mode ? Number.parseInt(cred.mode, 8) : 0o600
        writeFileSync(resolvedPath, cred.value, { mode: fileMode })
        console.log(
          `[agent] Credential injected: file ${resolvedPath} (mode=${cred.mode || '0600'})`,
        )
      }
      injected++
    }
  }

  // Write env credentials to a file sourced by ~/.bashrc and ~/.profile so
  // interactive terminals (separate shell processes) pick them up.
  if (envLines.length > 0) {
    writeFileSync(CRED_ENV_FILE, `${envLines.join('\n')}\n`, { mode: 0o600 })
    process.env.BASH_ENV = CRED_ENV_FILE
    ensureShellSourceLine()
    console.log(`[agent] Credentials env file written: ${CRED_ENV_FILE} (${envLines.length} vars)`)
  } else {
    // No env credentials — write empty file (don't delete, source line is harmless)
    writeFileSync(CRED_ENV_FILE, '', { mode: 0o600 })
  }

  console.log(`[agent] Credentials loaded: ${injected} injected, ${cleaned} cleaned`)
  return true
}

export interface RuntimeConfig {
  model: string
  provider_type: string
  base_url?: string
  api_key?: string
  small_model?: string
}

export function loadRuntimeConfig(): RuntimeConfig | null {
  try {
    const rc = JSON.parse(readFileSync(join(WORKSPACE_DIR, 'runtime.json'), 'utf-8'))
    rc.api_key = _apiKey
    return rc
  } catch {
    return null
  }
}

/**
 * Load MCP servers for ACP session.
 *
 * All HTTP MCP servers — `tos-platform` plus user-configured ones — go through
 * this path so each session can inject its own `X-Session-Token` header. cp's
 * MCP proxy translates that token into `X-Tos-Session-Id` for upstream
 * (third-party) servers, while cp's own `/mcp` endpoint resolves it directly.
 * Stdio MCPs stay on the config.toml path (no proxy, no token need).
 *
 * Cold-start risk: codex-acp hardcodes a 10s MCP startup timeout for
 * ACP-session servers (config.toml supports 30s). In-cluster servers like
 * cp and rd answer within 1s, well under the ceiling.
 */
export function loadAcpMcpServers(sessionToken?: string): McpServer[] {
  if (!CP_URL || !WORKSPACE_ID) return []

  const servers: McpServer[] = []

  // Platform MCP — merge user-configured headers (e.g. X-Builder set via the
  // workspace MCP editor) with platform-controlled ones. User headers go in
  // first so the platform-controlled ones win on any name collision.
  const platformHeaders = new Map<string, string>()
  const userPlatform = _userMcpServers['tos-platform']
  if (userPlatform?.headers) {
    for (const [k, v] of Object.entries(userPlatform.headers)) {
      if (typeof v === 'string') platformHeaders.set(k, v)
    }
  }
  platformHeaders.set('X-Workspace-ID', WORKSPACE_ID)
  platformHeaders.set('X-Agent-ID', WORKSPACE_ID)
  // cp's /mcp authenticates the caller as this workspace. Without the token the
  // endpoint answers 401 — a pod predating token delivery has none and needs a
  // rebuild, the same trade-off the other cp calls here already make.
  for (const [name, value] of Object.entries(cpAuthHeaders())) platformHeaders.set(name, value)
  if (sessionToken) platformHeaders.set('X-Session-Token', sessionToken)
  servers.push({
    type: 'http',
    name: 'tos-platform',
    url: `${CP_URL}/mcp`,
    headers: Array.from(platformHeaders, ([name, value]) => ({ name, value })),
  })

  // User-configured HTTP MCPs; see userMcpHeaders for the session token.
  for (const [name, cfg] of Object.entries(_userMcpServers)) {
    if (name === 'tos-platform') continue
    if (!cfg.url) continue
    const headers = userMcpHeaders({ url: cfg.url, headers: cfg.headers }, sessionToken)
    servers.push({
      type: 'http',
      name,
      url: cfg.url,
      headers: Object.entries(headers).map(([n, v]) => ({ name: n, value: v })),
    })
  }

  return servers
}

/**
 * Apply provider environment variables for codex-acp.
 * Codex only supports OpenAI-compatible APIs.
 */
export function applyProviderEnv(rc: RuntimeConfig): void {
  // biome-ignore lint/performance/noDelete: env vars must be removed, not set to "undefined"
  delete process.env.ANTHROPIC_API_KEY
  // biome-ignore lint/performance/noDelete: env vars must be removed, not set to "undefined"
  delete process.env.ANTHROPIC_BASE_URL
  // biome-ignore lint/performance/noDelete: env vars must be removed, not set to "undefined"
  delete process.env.OPENAI_API_KEY
  // biome-ignore lint/performance/noDelete: env vars must be removed, not set to "undefined"
  delete process.env.OPENAI_BASE_URL
  // biome-ignore lint/performance/noDelete: env vars must be removed, not set to "undefined"
  delete process.env.CODEX_API_KEY

  process.env.CODEX_CONFIG = JSON.stringify(_sessionModelConfig)

  // Codex-acp uses OPENAI_API_KEY or CODEX_API_KEY
  if (rc.api_key) {
    process.env.OPENAI_API_KEY = rc.api_key
    if (rc.base_url) {
      process.env.OPENAI_BASE_URL = rc.base_url
    }
  }
}
