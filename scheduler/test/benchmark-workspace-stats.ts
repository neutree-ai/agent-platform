// Run with TEST_DATABASE_URL pointing to a disposable server:
// npx tsx test/benchmark-workspace-stats.ts
// ACTIVE_WORKSPACES=10|100|1000, SKEW=1 for a hot workspace, COMMIT_TICKS=100 for sustained writes.
// Creates and drops its own database; measures only the workspace interaction step.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { mock } from 'node:test'
import pg from 'pg'

const active = Number(process.env.ACTIVE_WORKSPACES ?? 1000)
const skew = process.env.SKEW === '1'
const ticks = Number(process.env.COMMIT_TICKS ?? 0)
assert.ok([10, 100, 1000].includes(active) && Number.isSafeInteger(ticks) && ticks >= 0)
const testUrl = process.env.TEST_DATABASE_URL
if (!testUrl) throw new Error('Set TEST_DATABASE_URL to a server with CREATE DATABASE permission')
const admin = new pg.Client({ connectionString: testUrl })
await admin.connect()
const database = `stats_bench_${randomUUID().replaceAll('-', '')}`
await admin.query(`CREATE DATABASE "${database}"`)
const url = new URL(testUrl)
url.pathname = `/${database}`
process.env.DATABASE_URL = url.toString()
const { pool } = await import('../src/db')
const { refreshAdminStats } = await import('../src/admin-stats-db')
const fixture = new pg.Client({ connectionString: url.toString() })
await fixture.connect()

try {
  const migrations = new URL('../../control-plane/migrations/', import.meta.url)
  const migrate = async (name: string) => {
    await fixture.query('BEGIN')
    await fixture.query(await readFile(new URL(name, migrations), 'utf8'))
    await fixture.query('RESET search_path')
    await fixture.query('COMMIT')
  }
  const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()
  const cacheMigration = files.find((name) => name.endsWith('_workspace_daily_interactions.sql'))
  assert.ok(cacheMigration)
  for (const name of files) {
    if (name === cacheMigration) break
    await migrate(name)
  }
  await fixture.query(`
    INSERT INTO users (id, username, display_name) VALUES ('bench', 'bench', 'Benchmark');
    INSERT INTO workspaces (id, user_id, name, created_at)
      SELECT 'w' || i, 'bench', 'Benchmark', current_date - 190 FROM generate_series(0, 999) g(i);
    INSERT INTO sessions (id, workspace_id, created_at, last_active_at)
      SELECT id, id, created_at, current_date FROM workspaces;
  `)
  await fixture.query(
    `
    INSERT INTO messages (id, workspace_id, session_id, role, content, created_at, event_count)
      SELECT 'm' || i, 'w' || ws, 'w' || ws,
             CASE WHEN i % 2 = 0 THEN 'user' ELSE 'assistant' END, repeat('x', 550),
             CASE WHEN i <= 590000 THEN current_date - 8 - ((i - 1) / 1000 % 180)
                  ELSE current_date - ((i - 590001) / 1000 % 8) END,
             CASE WHEN i % 2 = 0 THEN 0 ELSE 3 END
        FROM generate_series(1, 600000) g(i)
        CROSS JOIN LATERAL (SELECT CASE WHEN i <= 590000 THEN (i-1)%1000
          WHEN $2::boolean AND i > 591000 THEN 0 ELSE (i-1)%$1::int END AS ws) ids
  `,
    [active, skew],
  )
  await fixture.query('VACUUM ANALYZE messages')
  await refreshAdminStats()

  // Capture SQL from the actual scheduler, including its pre-migration fallback.
  const capture = async () => {
    const spy = mock.method(pg.Client.prototype, 'query')
    try {
      await refreshAdminStats()
      return spy.mock.calls.flatMap(({ arguments: args }) => {
        const sql = args[0]
        return typeof sql === 'string' &&
          /\b(?:INSERT INTO|DELETE FROM) public\.admin_workspace_(stats|daily_interactions)\b/.test(
            sql,
          )
          ? [{ sql, values: Array.isArray(args[1]) ? args[1] : [] }]
          : []
      })
    } finally {
      spy.mock.restore()
    }
  }
  const before = await capture()
  assert.equal(before.length, 1)
  await migrate(cacheMigration)
  await refreshAdminStats()
  const after = await capture()
  assert.equal(after.length, 3)
  assert.deepEqual(
    (await fixture.query('SELECT * FROM admin_workspace_stats ORDER BY workspace_id')).rows,
    (
      await fixture.query(`
      SELECT workspace_id, (count(*) FILTER (WHERE role = 'user') +
        COALESCE(sum(event_count) FILTER (WHERE role = 'assistant'), 0))::integer AS interactions
        FROM messages GROUP BY workspace_id ORDER BY workspace_id
    `)
    ).rows,
  )
  await fixture.query('VACUUM ANALYZE admin_workspace_daily_interactions')
  const cacheStats = async () => {
    await fixture.query('SELECT pg_stat_force_next_flush()')
    return (
      await fixture.query(`SELECT n_tup_ins, n_tup_upd, n_tup_del, n_dead_tup,
      pg_total_relation_size(relid) AS bytes FROM pg_stat_user_tables
      WHERE relname = 'admin_workspace_daily_interactions'`)
    ).rows[0]
  }
  const start = await cacheStats()
  const timings: Record<string, number[]> = { before: [], after: [] }
  const plans: unknown[] = []
  for (let round = 0; round < 10; round++) {
    const paths = [
      ['before', before],
      ['after', after],
    ] as const
    for (const [label, queries] of round % 2 ? [...paths].reverse() : paths) {
      await fixture.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      const statements = []
      for (const { sql, values } of queries) {
        const { rows } = await fixture.query(
          `EXPLAIN (ANALYZE, WAL, BUFFERS, FORMAT JSON) ${sql}`,
          values,
        )
        statements.push({ sql, explain: rows[0]['QUERY PLAN'][0] })
      }
      await fixture.query('ROLLBACK')
      timings[label].push(statements.reduce((total, s) => total + s.explain['Execution Time'], 0))
      plans.push({ round: round + 1, label, statements })
    }
  }
  // Commit only the captured workspace step, without the other scheduler jobs.
  const committed: number[] = []
  for (let i = 0; i < ticks; i++) {
    const begin = performance.now()
    await fixture.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    for (const { sql, values } of after) await fixture.query(sql, values)
    await fixture.query('COMMIT')
    committed.push(performance.now() - begin)
  }
  const summary = (values: number[]) => {
    const ordered = [...values].sort((a, b) => a - b)
    return {
      samples: values.length,
      p50: ordered[Math.ceil(values.length * 0.5) - 1],
      p95: ordered[Math.ceil(values.length * 0.95) - 1],
    }
  }
  console.log(
    JSON.stringify(
      {
        skew,
        beforeMs: summary(timings.before),
        afterMs: summary(timings.after),
        committedMs: summary(committed),
        cache: { start, end: await cacheStats() },
        environment: (
          await fixture.query(`
      SELECT version(), current_setting('shared_buffers') AS shared_buffers,
             current_setting('TimeZone') AS timezone
    `)
        ).rows[0],
        fixture: (
          await fixture.query(`
      SELECT count(*)::int AS messages,
             count(*) FILTER (WHERE created_at >= current_date - 7)::int AS recent_messages,
             count(DISTINCT workspace_id)::int AS workspaces,
             count(DISTINCT workspace_id) FILTER (WHERE created_at >= current_date - 7)::int AS active_workspaces,
             pg_relation_size('messages') AS message_heap_bytes,
             pg_total_relation_size('admin_workspace_daily_interactions') AS daily_cache_bytes,
             (SELECT count(*)::int FROM admin_workspace_daily_interactions) AS daily_cache_rows
        FROM messages
    `)
        ).rows[0],
        plans,
      },
      null,
      2,
    ),
  )
} finally {
  await fixture.query('ROLLBACK')
  await pool.end()
  await fixture.end()
  await admin.query(`DROP DATABASE "${database}"`)
  await admin.end()
}
