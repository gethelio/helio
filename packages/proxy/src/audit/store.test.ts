import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import {
  ACTIVATION_TIMELINE_SQL,
  ACTIVATION_WINDOW_SQL,
  AuditStore,
  EXPORT_MAX_RECORDS,
  NON_BLOCK_REASONS,
  PERSISTED_SUMMARY_SQL,
  buildAnyPolicyBlockSql,
  migrateAdditiveAuditColumns,
} from './store.js'
import { StartupError } from '../startup-error.js'
import type { AuditRecord, AuditRecordInput, ConfigEpochRun } from './types.js'

/** The one-time index build notice (issue #396). */
const MIGRATION_LINE =
  '[helio] Audit DB migrated: adding index "idx_audit_kind_created_at" (once; about two seconds per million rows)'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type InsertRecord = AuditRecordInput

function makeRecord(overrides: Partial<InsertRecord> = {}): InsertRecord {
  const defaults: InsertRecord = {
    timestamp: new Date().toISOString(),
    session_id: null,
    session_source: null,
    agent_id: null,
    environment: null,
    tool_name: 'test_tool',
    tool_input: { key: 'value' },
    policy_decision: 'allow',
    block_reason: null,
    matched_rule: null,
    matched_rule_index: null,
    evidence_chain: null,
    approval_status: null,
    approved_by: null,
    upstream_response: { result: 'ok' },
    upstream_error: null,
    upstream_http_status: 200,
    upstream_latency_ms: 10,
    total_duration_ms: 15,
    approval_wait_ms: 0,
    proxy_compute_ms: 5,
    flagged_destructive: false,
    dry_run: false,
    record_kind: 'tool_call',
    origin: 'mcp',
    metadata: null,
    protocol_version: null,
    upstream: null,
  }
  return {
    ...defaults,
    ...overrides,
    environment: overrides.environment ?? defaults.environment,
    matched_rule_index: overrides.matched_rule_index ?? defaults.matched_rule_index,
  }
}

function createStore(overrides: { includeResponses?: boolean } = {}): AuditStore {
  return new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: overrides.includeResponses ?? true,
    cleanupIntervalMs: 0,
  })
}

/** Insert + get with assertion that the record exists. */
function insertAndGet(s: AuditStore, record: InsertRecord, createdAt?: string): AuditRecord {
  const id = s.insert(record, createdAt)
  const result = s.get(id)
  expect(result).toBeDefined()
  return result as AuditRecord
}

// The exact v0.12.0 shipped schema (29 columns, no `upstream`) — the one
// population the ratified additive-migration exception applies to.
const V012_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  session_source    TEXT,
  agent_id          TEXT,
  environment       TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  block_reason      TEXT,
  matched_rule      TEXT,
  matched_rule_index INTEGER,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_http_status INTEGER,
  upstream_latency_ms REAL,
  total_duration_ms REAL NOT NULL,
  approval_wait_ms  REAL NOT NULL DEFAULT 0,
  proxy_compute_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  record_kind       TEXT NOT NULL DEFAULT 'tool_call',
  origin            TEXT NOT NULL DEFAULT 'mcp',
  metadata          TEXT,
  protocol_version  TEXT,
  created_at        TEXT NOT NULL
);`
// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AuditStore', () => {
  let store: AuditStore

  beforeEach(() => {
    store = createStore()
  })

  afterEach(() => {
    store.close()
  })

  // -------------------------------------------------------------------------
  // Constructor
  // -------------------------------------------------------------------------

  describe('constructor', () => {
    it('creates the database and table successfully', () => {
      expect(() => createStore()).not.toThrow()
    })

    it('is idempotent when called on an existing schema', () => {
      // Creating a second store on :memory: is a separate DB, so instead
      // verify that the first store can be used immediately after construction
      const id = store.insert(makeRecord())
      expect(store.get(id)).toBeDefined()
    })

    it('creates the canonical duration schema', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-migrate-'))
      const dbPath = join(dir, 'audit.db')
      const fileStore = new AuditStore({
        path: dbPath,
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })

      try {
        const schemaDb = new Database(dbPath)
        try {
          const schemaRows = schemaDb.pragma('table_info(audit_records)') as Array<{ name: string }>
          expect(schemaRows.map((row) => row.name)).toEqual(
            expect.arrayContaining([
              'total_duration_ms',
              'approval_wait_ms',
              'proxy_compute_ms',
              'upstream_http_status',
            ]),
          )
        } finally {
          schemaDb.close()
        }
      } finally {
        fileStore.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('fails fast with actionable guidance for stale local schemas', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-stale-'))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      legacyDb
        .prepare(
          `
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  agent_id          TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  matched_rule      TEXT,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_latency_ms REAL,
  proxy_latency_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL
);`,
        )
        .run()
      legacyDb.close()

      try {
        expect(
          () =>
            new AuditStore({
              path: dbPath,
              retention: '90d',
              includeResponses: true,
              cleanupIntervalMs: 0,
            }),
        ).toThrow(
          /Audit DB schema mismatch: missing required columns .*"block_reason".*Delete ".*audit\.db".*then restart Helio\./,
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('throws a StartupError on a schema mismatch, for the CLI clean-exit path (issue #233)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-startup-error-'))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      // MANY required columns missing: a DB missing only `upstream` is
      // silently repaired on open (the #292 additive exception) and would
      // never reach the mismatch throw.
      legacyDb.exec(
        'CREATE TABLE audit_records (' +
          'id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, tool_name TEXT NOT NULL, ' +
          'policy_decision TEXT NOT NULL, matched_rule TEXT, tool_input TEXT, ' +
          'flagged_destructive INTEGER, dry_run INTEGER)',
      )
      legacyDb.close()

      try {
        let caught: unknown
        try {
          new AuditStore({
            path: dbPath,
            retention: '90d',
            includeResponses: true,
            cleanupIntervalMs: 0,
          })
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(StartupError)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('fails fast when legacy schema is missing upstream_http_status', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-migrate-upstream-status-'))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      legacyDb
        .prepare(
          `
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  agent_id          TEXT,
  environment       TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  block_reason      TEXT,
  matched_rule      TEXT,
  matched_rule_index INTEGER,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_latency_ms REAL,
  total_duration_ms REAL NOT NULL,
  approval_wait_ms  REAL NOT NULL DEFAULT 0,
  proxy_compute_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL
);`,
        )
        .run()
      legacyDb.close()

      try {
        expect(
          () =>
            new AuditStore({
              path: dbPath,
              retention: '90d',
              includeResponses: true,
              cleanupIntervalMs: 0,
            }),
        ).toThrow(
          /Audit DB schema mismatch: missing required columns .*"upstream_http_status".*Delete ".*audit\.db".*then restart Helio\./,
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('fails fast when a pre-0.12 schema is missing session_source (issue #218)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-migrate-session-source-'))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      legacyDb
        .prepare(
          `
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  agent_id          TEXT,
  environment       TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  block_reason      TEXT,
  matched_rule      TEXT,
  matched_rule_index INTEGER,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_http_status INTEGER,
  upstream_latency_ms REAL,
  total_duration_ms REAL NOT NULL,
  approval_wait_ms  REAL NOT NULL DEFAULT 0,
  proxy_compute_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  record_kind       TEXT NOT NULL DEFAULT 'tool_call',
  origin            TEXT NOT NULL DEFAULT 'mcp',
  metadata          TEXT,
  created_at        TEXT NOT NULL
);`,
        )
        .run()
      legacyDb.close()

      try {
        expect(
          () =>
            new AuditStore({
              path: dbPath,
              retention: '90d',
              includeResponses: true,
              cleanupIntervalMs: 0,
            }),
        ).toThrow(
          /Audit DB schema mismatch: missing required columns .*"session_source".*Delete ".*audit\.db".*then restart Helio\./,
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('fails fast when a pre-#219 schema is missing protocol_version', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-migrate-protocol-version-'))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      legacyDb
        .prepare(
          `
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  session_source    TEXT,
  agent_id          TEXT,
  environment       TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  block_reason      TEXT,
  matched_rule      TEXT,
  matched_rule_index INTEGER,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_http_status INTEGER,
  upstream_latency_ms REAL,
  total_duration_ms REAL NOT NULL,
  approval_wait_ms  REAL NOT NULL DEFAULT 0,
  proxy_compute_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  record_kind       TEXT NOT NULL DEFAULT 'tool_call',
  origin            TEXT NOT NULL DEFAULT 'mcp',
  metadata          TEXT,
  created_at        TEXT NOT NULL
);`,
        )
        .run()
      legacyDb.close()

      try {
        expect(
          () =>
            new AuditStore({
              path: dbPath,
              retention: '90d',
              includeResponses: true,
              cleanupIntervalMs: 0,
            }),
        ).toThrow(
          /Audit DB schema mismatch: missing required columns .*"protocol_version".*Delete ".*audit\.db".*then restart Helio\./,
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('round-trips protocol_version through insert, get, and list (issue #219)', () => {
      const store = createStore()
      const claimedId = store.insert(makeRecord({ protocol_version: '2026-07-28' }))
      store.insert(makeRecord({ protocol_version: 'not-a-version' }))
      store.insert(makeRecord({ protocol_version: null }))

      expect(store.get(claimedId)?.protocol_version).toBe('2026-07-28')
      const versions = store.list({}, { order: 'asc' }).records.map((r) => r.protocol_version)
      expect(versions).toEqual(['2026-07-28', 'not-a-version', null])

      store.close()
    })

    it('round-trips session_source through insert and list (issue #218)', () => {
      const store = new AuditStore({
        path: ':memory:',
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })
      try {
        store.insert(makeRecord({ session_id: 'run-a', session_source: 'header' }))
        store.insert(makeRecord({ session_id: 'oc-1', session_source: 'sideband' }))
        store.insert(makeRecord({ session_id: null, session_source: null }))

        const sources = store.list().records.map((record) => record.session_source)
        expect(new Set(sources)).toEqual(new Set(['header', 'sideband', null]))
      } finally {
        store.close()
      }
    })

    it('filters by session_source with exact match; null rows never match (issue #250)', () => {
      const store = createStore()
      try {
        store.insert(makeRecord({ session_id: 'run-a', session_source: 'header' }))
        store.insert(makeRecord({ session_id: 'oc-1', session_source: 'meta' }))
        store.insert(makeRecord({ session_id: null, session_source: null }))

        const result = store.list({ session_source: 'header' })
        expect(result.total).toBe(1)
        expect(result.records[0]?.session_source).toBe('header')
      } finally {
        store.close()
      }
    })

    it.runIf(process.platform !== 'win32')(
      'creates the audit database file with 0600 permissions',
      () => {
        // Write to a tempdir path so we can stat the file on disk. The audit
        // database is the sole record of every governance decision — it must
        // not be world- or group-readable regardless of the operator's umask.
        const dir = mkdtempSync(join(tmpdir(), 'helio-audit-perm-'))
        const dbPath = join(dir, 'audit.db')
        const fileStore = new AuditStore({
          path: dbPath,
          retention: '90d',
          includeResponses: true,
          cleanupIntervalMs: 0,
        })
        try {
          // Force a second write so the -wal and -shm sidecar files are
          // guaranteed to exist. WAL mode creates them on the first write
          // transaction, which the constructor's purgeExpired() triggers.
          fileStore.insert(makeRecord())

          const mainMode = statSync(dbPath).mode & 0o777
          expect(mainMode).toBe(0o600)

          // The WAL and SHM files land on disk as soon as any write
          // transaction runs. Both must also be 0o600.
          for (const suffix of ['-wal', '-shm'] as const) {
            const mode = statSync(dbPath + suffix).mode & 0o777
            expect(mode).toBe(0o600)
          }
        } finally {
          fileStore.close()
          rmSync(dir, { recursive: true, force: true })
        }
      },
    )
  })

  // -------------------------------------------------------------------------
  // upstream column + one-time additive migration (issue #292)
  // -------------------------------------------------------------------------

  describe('upstream column and additive migration (issue #292)', () => {
    /** Create a v0.12.0-schema database file holding one pre-existing row. */
    function createV012Fixture(prefix: string): { dir: string; dbPath: string } {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      legacyDb.exec(V012_TABLE_DDL)
      const yesterday = new Date(Date.now() - 86_400_000).toISOString()
      legacyDb
        .prepare(
          `INSERT INTO audit_records (id, timestamp, tool_name, tool_input, policy_decision,
             total_duration_ms, proxy_compute_ms, created_at)
           VALUES ('pre-1', ?, 'legacy_tool', '{}', 'allow', 1, 1, ?)`,
        )
        .run(yesterday, yesterday)
      legacyDb.close()
      return { dir, dbPath }
    }

    it('round-trips upstream through insert, get, and list', () => {
      const record = insertAndGet(store, makeRecord({ upstream: 'github' }))
      expect(record.upstream).toBe('github')
      expect(store.list().records[0]?.upstream).toBe('github')
    })

    it('stores null upstream as null (singular mode)', () => {
      const record = insertAndGet(store, makeRecord({ upstream: null }))
      expect(record.upstream).toBeNull()
    })

    it('migrates a v0.12.0 database in place with a one-time stderr notice', () => {
      const { dir, dbPath } = createV012Fixture('helio-audit-upstream-migrate-')
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      errorSpy.mockClear()
      let migrated: AuditStore | null = null
      try {
        migrated = new AuditStore({
          path: dbPath,
          retention: '90d',
          includeResponses: true,
          cleanupIntervalMs: 0,
        })
        expect(errorSpy).toHaveBeenCalledWith('[helio] Audit DB migrated: added column "upstream"')

        // The pre-existing row reads back with upstream null — no backfill.
        const listed = migrated.list({}, { order: 'asc' }).records
        expect(listed[0]?.tool_name).toBe('legacy_tool')
        expect(listed[0]?.upstream).toBeNull()

        // A fresh insert works against the migrated schema.
        const id = migrated.insert(makeRecord({ upstream: 'github' }))
        expect(migrated.get(id)?.upstream).toBe('github')
      } finally {
        migrated?.close()
        errorSpy.mockRestore()
      }

      // The migrated file's column order matches the fresh DDL: upstream, then
      // config_sha256 LAST, so positional consumers agree across populations.
      const probeDb = new Database(dbPath)
      try {
        const names = (probeDb.pragma('table_info(audit_records)') as Array<{ name: string }>).map(
          (row) => row.name,
        )
        expect(names.slice(-2)).toEqual(['upstream', 'config_sha256'])
      } finally {
        probeDb.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('does not log again on a second open of an already-migrated database', () => {
      const { dir, dbPath } = createV012Fixture('helio-audit-upstream-remigrate-')
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      errorSpy.mockClear()
      const options = {
        path: dbPath,
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      }
      try {
        const first = new AuditStore(options)
        first.close()
        expect(errorSpy).toHaveBeenCalledWith('[helio] Audit DB migrated: added column "upstream"')

        errorSpy.mockClear()
        const second = new AuditStore(options)
        second.close()
        expect(errorSpy).not.toHaveBeenCalledWith(
          '[helio] Audit DB migrated: added column "upstream"',
        )
        expect(errorSpy).not.toHaveBeenCalledWith(
          '[helio] Audit DB migrated: added column "config_sha256"',
        )
      } finally {
        errorSpy.mockRestore()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('filters by upstream with exact match; null rows never match', () => {
      store.insert(makeRecord({ upstream: 'github' }))
      store.insert(makeRecord({ upstream: null }))
      const result = store.list({ upstream: 'github' })
      expect(result.total).toBe(1)
      expect(result.records[0]?.upstream).toBe('github')
    })

    it('recovers when a second opener wins the probe-then-ALTER race', () => {
      // Part 1 — the helper itself: dbA probes, then a second connection
      // lands the ALTER first; dbA's own ALTER throws duplicate-column and
      // the helper recovers by re-probing instead of crashing the open.
      const { dir, dbPath } = createV012Fixture('helio-audit-upstream-race-')
      const dbA = new Database(dbPath)
      const dbB = new Database(dbPath)
      const realExec = dbA.exec.bind(dbA)
      const execSpy = vi.spyOn(dbA, 'exec').mockImplementationOnce((sql: string) => {
        dbB.exec(sql) // the race winner lands the column first
        return realExec(sql) // the lost race: throws duplicate column name
      })
      try {
        // The lost race on upstream is not reported; config_sha256 is still
        // this opener's own column to add.
        expect(migrateAdditiveAuditColumns(dbA)).toEqual(['config_sha256'])
        const names = (dbA.pragma('table_info(audit_records)') as Array<{ name: string }>).map(
          (row) => row.name,
        )
        expect(names).toContain('upstream')
      } finally {
        execSpy.mockRestore()
        dbA.close()
        dbB.close()
      }

      // Part 2 — the constructor on the post-race file: the skip-if-present
      // gate finds nothing missing, so there is no migration log and the
      // store reads and writes normally. (The catch path itself is pinned at
      // the helper above; the constructor is pinned on both outcomes —
      // one notice per added column elsewhere, no notice here.)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      errorSpy.mockClear()
      let racedStore: AuditStore | null = null
      try {
        racedStore = new AuditStore({
          path: dbPath,
          retention: '90d',
          includeResponses: true,
          cleanupIntervalMs: 0,
        })
        expect(errorSpy).not.toHaveBeenCalledWith(
          '[helio] Audit DB migrated: added column "upstream"',
        )
        const id = racedStore.insert(makeRecord())
        expect(racedStore.get(id)).toBeDefined()
        const rows = racedStore.list().records
        expect(rows.length).toBeGreaterThanOrEqual(2)
        expect(rows.every((row) => row.upstream === null)).toBe(true)
      } finally {
        racedStore?.close()
        errorSpy.mockRestore()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('still clean-breaks a pre-0.12 database without ALTERing it', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-upstream-pre012-'))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      legacyDb.exec(`
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  agent_id          TEXT,
  environment       TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  block_reason      TEXT,
  matched_rule      TEXT,
  matched_rule_index INTEGER,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_http_status INTEGER,
  upstream_latency_ms REAL,
  total_duration_ms REAL NOT NULL,
  approval_wait_ms  REAL NOT NULL DEFAULT 0,
  proxy_compute_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  record_kind       TEXT NOT NULL DEFAULT 'tool_call',
  origin            TEXT NOT NULL DEFAULT 'mcp',
  metadata          TEXT,
  created_at        TEXT NOT NULL
);`)
      legacyDb.close()

      try {
        const open = (): AuditStore =>
          new AuditStore({
            path: dbPath,
            retention: '90d',
            includeResponses: true,
            cleanupIntervalMs: 0,
          })
        expect(open).toThrow(/session_source/)
        expect(open).toThrow(/config_sha256/)

        // No schema change: the migration gate must never ALTER a pre-0.12
        // file it is about to refuse. There is no store instance after the
        // throw, so probe with a raw connection. (WAL/SHM sidecars
        // legitimately exist on this path.)
        const probeDb = new Database(dbPath)
        try {
          const names = (
            probeDb.pragma('table_info(audit_records)') as Array<{ name: string }>
          ).map((row) => row.name)
          expect(names).not.toContain('upstream')
          expect(names).not.toContain('config_sha256')
        } finally {
          probeDb.close()
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('config_sha256 column and additive migration (issue #341)', () => {
    // The exact v0.13 shipped schema (30 columns, `upstream` last, no
    // `config_sha256`): the population the second additive column migrates.
    const V013_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  session_source    TEXT,
  agent_id          TEXT,
  environment       TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  block_reason      TEXT,
  matched_rule      TEXT,
  matched_rule_index INTEGER,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_http_status INTEGER,
  upstream_latency_ms REAL,
  total_duration_ms REAL NOT NULL,
  approval_wait_ms  REAL NOT NULL DEFAULT 0,
  proxy_compute_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  record_kind       TEXT NOT NULL DEFAULT 'tool_call',
  origin            TEXT NOT NULL DEFAULT 'mcp',
  metadata          TEXT,
  protocol_version  TEXT,
  created_at        TEXT NOT NULL,
  upstream          TEXT
);`

    function createFixture(prefix: string, ddl: string): { dir: string; dbPath: string } {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      const dbPath = join(dir, 'audit.db')
      const legacyDb = new Database(dbPath)
      legacyDb.exec(ddl)
      const yesterday = new Date(Date.now() - 86_400_000).toISOString()
      legacyDb
        .prepare(
          `INSERT INTO audit_records (id, timestamp, tool_name, tool_input, policy_decision,
             total_duration_ms, proxy_compute_ms, created_at)
           VALUES ('pre-1', ?, 'legacy_tool', '{}', 'allow', 1, 1, ?)`,
        )
        .run(yesterday, yesterday)
      legacyDb.close()
      return { dir, dbPath }
    }

    function openAndCollectNotices(dbPath: string): { store: AuditStore; notices: string[] } {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      errorSpy.mockClear()
      const opened = new AuditStore({
        path: dbPath,
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })
      const notices = errorSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith('[helio] Audit DB migrated'))
      errorSpy.mockRestore()
      return { store: opened, notices }
    }

    it('round-trips config_sha256 through insert, get, and list, and keeps null as null', () => {
      const hash = 'f'.repeat(64)
      expect(insertAndGet(store, makeRecord({ config_sha256: hash })).config_sha256).toBe(hash)
      expect(insertAndGet(store, makeRecord({ config_sha256: null })).config_sha256).toBeNull()
      expect(insertAndGet(store, makeRecord()).config_sha256).toBeNull()
      expect(store.list().records.map((row) => row.config_sha256)).toEqual([null, null, hash])
    })

    it('migrates a v0.13 database in place, adding exactly config_sha256 with one notice', () => {
      const { dir, dbPath } = createFixture('helio-audit-sha-migrate-013-', V013_TABLE_DDL)
      let migrated: AuditStore | null = null
      try {
        const opened = openAndCollectNotices(dbPath)
        migrated = opened.store
        // A non-empty legacy file also lacks the (record_kind, created_at)
        // index (issue #396): its one-time build is announced after the
        // column notices, once.
        expect(opened.notices).toEqual([
          '[helio] Audit DB migrated: added column "config_sha256"',
          MIGRATION_LINE,
        ])
        expect(migrated.get('pre-1')?.config_sha256).toBeNull()
        expect(migrated.get('pre-1')?.upstream).toBeNull()
        const id = migrated.insert(makeRecord({ config_sha256: 'a'.repeat(64) }))
        expect(migrated.get(id)?.config_sha256).toBe('a'.repeat(64))
      } finally {
        migrated?.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('migrates a v0.12.0 database in place, adding upstream then config_sha256 with one notice each', () => {
      const { dir, dbPath } = createFixture('helio-audit-sha-migrate-012-', V012_TABLE_DDL)
      let migrated: AuditStore | null = null
      try {
        const opened = openAndCollectNotices(dbPath)
        migrated = opened.store
        expect(opened.notices).toEqual([
          '[helio] Audit DB migrated: added column "upstream"',
          '[helio] Audit DB migrated: added column "config_sha256"',
          MIGRATION_LINE,
        ])
        expect(migrated.get('pre-1')?.config_sha256).toBeNull()
      } finally {
        migrated?.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('does not log again on a second open of a migrated v0.13 database', () => {
      const { dir, dbPath } = createFixture('helio-audit-sha-second-open-', V013_TABLE_DDL)
      const first = openAndCollectNotices(dbPath)
      first.store.close()
      const second = openAndCollectNotices(dbPath)
      try {
        expect(second.notices).toEqual([])
      } finally {
        second.store.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('recovers when a second opener wins the probe-then-ALTER race on config_sha256', () => {
      const { dir, dbPath } = createFixture('helio-audit-sha-race-', V013_TABLE_DDL)
      const dbA = new Database(dbPath)
      const dbB = new Database(dbPath)
      const realExec = dbA.exec.bind(dbA)
      const execSpy = vi.spyOn(dbA, 'exec').mockImplementationOnce((sql: string) => {
        dbB.exec(sql)
        return realExec(sql)
      })
      try {
        expect(migrateAdditiveAuditColumns(dbA)).toEqual([])
        const names = (dbA.pragma('table_info(audit_records)') as Array<{ name: string }>).map(
          (row) => row.name,
        )
        expect(names).toContain('config_sha256')
      } finally {
        execSpy.mockRestore()
        dbA.close()
        dbB.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  // -------------------------------------------------------------------------
  // Insert
  // -------------------------------------------------------------------------

  describe('insert', () => {
    it('returns a UUID', () => {
      const id = store.insert(makeRecord())
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    })

    it('auto-generates created_at timestamp', () => {
      const record = insertAndGet(store, makeRecord())
      expect(record.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    })

    it('serializes and deserializes tool_input as JSON', () => {
      const input = { nested: { deep: [1, 2, 3] }, flag: true }
      const record = insertAndGet(store, makeRecord({ tool_input: input }))
      expect(record.tool_input).toEqual(input)
    })

    it('round-trips record_kind, origin, and metadata (issue #12)', () => {
      const metadata = { channel_id: 'C1', sender_id: 'U7', nested: { a: 1 } }
      const record = insertAndGet(
        store,
        makeRecord({ record_kind: 'install_scan', origin: 'openclaw', metadata }),
      )
      expect(record.record_kind).toBe('install_scan')
      expect(record.origin).toBe('openclaw')
      expect(record.metadata).toEqual(metadata)
    })

    it('stores null metadata as null, not the string "null"', () => {
      const record = insertAndGet(store, makeRecord({ metadata: null }))
      expect(record.metadata).toBeNull()
    })

    it('filters by record_kind and origin', () => {
      store.insert(makeRecord({ record_kind: 'tool_call', origin: 'mcp' }))
      store.insert(makeRecord({ record_kind: 'install_scan', origin: 'openclaw' }))
      store.insert(makeRecord({ record_kind: 'install_scan', origin: 'openclaw' }))

      expect(store.list({ record_kind: 'install_scan' }).total).toBe(2)
      expect(store.list({ origin: 'mcp' }).total).toBe(1)
      expect(store.list({ origin: 'openclaw' }).total).toBe(2)
    })

    it('stores upstream_response when includeResponses is true', () => {
      const response = { status: 'ok', data: [1, 2] }
      const record = insertAndGet(store, makeRecord({ upstream_response: response }))
      expect(record.upstream_response).toEqual(response)
    })

    it('stores response summary when includeResponses is false', () => {
      const noResponseStore = createStore({ includeResponses: false })
      try {
        const record = insertAndGet(
          noResponseStore,
          makeRecord({
            upstream_response: {
              jsonrpc: '2.0',
              id: 1,
              result: { content: [{ type: 'text', text: 'ok' }] },
            },
          }),
        )
        const summary = record.upstream_response as Record<string, unknown>
        expect(summary['success']).toBe(true)
        expect(summary['has_error']).toBe(false)
        expect(summary['content_types']).toEqual(['text'])
        expect(summary['content_count']).toBe(1)
      } finally {
        noResponseStore.close()
      }
    })

    it('stores null when includeResponses is false and upstream_response is null', () => {
      const noResponseStore = createStore({ includeResponses: false })
      try {
        const record = insertAndGet(noResponseStore, makeRecord({ upstream_response: null }))
        expect(record.upstream_response).toBeNull()
      } finally {
        noResponseStore.close()
      }
    })

    it('summary contains error info for failed upstream response', () => {
      const noResponseStore = createStore({ includeResponses: false })
      try {
        const record = insertAndGet(
          noResponseStore,
          makeRecord({
            upstream_response: {
              jsonrpc: '2.0',
              id: 1,
              error: { code: -32601, message: 'Method not found' },
            },
          }),
        )
        const summary = record.upstream_response as Record<string, unknown>
        expect(summary['success']).toBe(false)
        expect(summary['has_error']).toBe(true)
        expect(summary['error_code']).toBe(-32601)
      } finally {
        noResponseStore.close()
      }
    })

    describe('a sideband row under includeResponses: false', () => {
      const bareResult = { content: [{ type: 'text', text: 'ok' }] }

      it('summarizes an adapter-origin bare result as the success the adapter reported', () => {
        const noResponseStore = createStore({ includeResponses: false })
        try {
          const record = insertAndGet(
            noResponseStore,
            makeRecord({ origin: 'lab-adapter', upstream_response: bareResult }),
          )
          expect(record.upstream_response).toEqual({
            success: true,
            has_error: false,
            error_code: null,
            content_types: ['text'],
            content_count: 1,
          })
        } finally {
          noResponseStore.close()
        }
      })

      it('summarizes an adapter-origin result beside upstream_error as a failure', () => {
        const noResponseStore = createStore({ includeResponses: false })
        try {
          const record = insertAndGet(
            noResponseStore,
            makeRecord({
              origin: 'lab-adapter',
              upstream_response: bareResult,
              upstream_error: 'host failed',
            }),
          )
          expect(record.upstream_response).toEqual({
            success: false,
            has_error: true,
            error_code: null,
            content_types: ['text'],
            content_count: 1,
          })
        } finally {
          noResponseStore.close()
        }
      })

      it('summarizes a bare result on an origin: mcp row as an envelope', () => {
        // `mcp` is a legal adapter origin, so an adapter declaring it collides
        // with the MCP door and its bare result is read as a JSON-RPC envelope.
        const noResponseStore = createStore({ includeResponses: false })
        try {
          const record = insertAndGet(
            noResponseStore,
            makeRecord({ origin: 'mcp', upstream_response: bareResult }),
          )
          expect(record.upstream_response).toEqual({
            success: false,
            has_error: false,
            error_code: null,
            content_types: [],
            content_count: 0,
          })
        } finally {
          noResponseStore.close()
        }
      })

      it('stores the same rows verbatim under includeResponses: true', () => {
        const succeeded = insertAndGet(
          store,
          makeRecord({ origin: 'lab-adapter', upstream_response: bareResult }),
        )
        expect(succeeded.upstream_response).toEqual(bareResult)
        const failed = insertAndGet(
          store,
          makeRecord({
            origin: 'lab-adapter',
            upstream_response: bareResult,
            upstream_error: 'host failed',
          }),
        )
        expect(failed.upstream_response).toEqual(bareResult)
        const collided = insertAndGet(
          store,
          makeRecord({ origin: 'mcp', upstream_response: bareResult }),
        )
        expect(collided.upstream_response).toEqual(bareResult)
      })
    })

    it('preserves the createdAt override', () => {
      const past = '2020-01-01T00:00:00.000Z'
      const record = insertAndGet(store, makeRecord(), past)
      expect(record.created_at).toBe(past)
    })

    it('converts dry_run boolean to integer and back', () => {
      const record = insertAndGet(store, makeRecord({ dry_run: true }))
      expect(record.dry_run).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // Get
  // -------------------------------------------------------------------------

  describe('get', () => {
    it('returns a record by ID', () => {
      const record = insertAndGet(
        store,
        makeRecord({
          tool_name: 'my_tool',
          policy_decision: 'deny',
          matched_rule: 'block-all',
        }),
      )
      expect(record.tool_name).toBe('my_tool')
      expect(record.policy_decision).toBe('deny')
      expect(record.matched_rule).toBe('block-all')
    })

    it('returns undefined for non-existent ID', () => {
      expect(store.get('00000000-0000-0000-0000-000000000000')).toBeUndefined()
    })
  })

  // -------------------------------------------------------------------------
  // List
  // -------------------------------------------------------------------------

  describe('list', () => {
    it('returns all records when no filters specified', () => {
      store.insert(makeRecord())
      store.insert(makeRecord())
      store.insert(makeRecord())
      const result = store.list()
      expect(result.total).toBe(3)
      expect(result.records).toHaveLength(3)
    })

    it('filters by tool_name', () => {
      store.insert(makeRecord({ tool_name: 'alpha' }))
      store.insert(makeRecord({ tool_name: 'beta' }))
      store.insert(makeRecord({ tool_name: 'alpha' }))
      const result = store.list({ tool_name: 'alpha' })
      expect(result.total).toBe(2)
      expect(result.records.every((r) => r.tool_name === 'alpha')).toBe(true)
    })

    it('filters by policy_decision', () => {
      store.insert(makeRecord({ policy_decision: 'allow' }))
      store.insert(makeRecord({ policy_decision: 'deny' }))
      store.insert(makeRecord({ policy_decision: 'deny' }))
      const result = store.list({ policy_decision: 'deny' })
      expect(result.total).toBe(2)
    })

    it('filters by block_reason', () => {
      store.insert(makeRecord({ policy_decision: 'deny', block_reason: 'evidence_missing' }))
      store.insert(makeRecord({ policy_decision: 'deny', block_reason: 'evidence_expired' }))
      store.insert(makeRecord({ policy_decision: 'deny', block_reason: 'evidence_missing' }))
      const result = store.list({ block_reason: 'evidence_missing' })
      expect(result.total).toBe(2)
      expect(result.records.every((r) => r.block_reason === 'evidence_missing')).toBe(true)
    })

    it('filters blocked=true using non-null block_reason', () => {
      store.insert(makeRecord({ policy_decision: 'allow', block_reason: null }))
      store.insert(makeRecord({ policy_decision: 'deny', block_reason: 'policy_denied' }))
      store.insert(makeRecord({ policy_decision: 'rate_limit', block_reason: 'rate_limited' }))
      const result = store.list({ blocked: true })
      expect(result.total).toBe(2)
      expect(result.records.every((r) => r.block_reason !== null)).toBe(true)
    })

    it('filters blocked=false using null block_reason', () => {
      store.insert(makeRecord({ policy_decision: 'allow', block_reason: null }))
      store.insert(makeRecord({ policy_decision: 'deny', block_reason: 'policy_denied' }))
      const result = store.list({ blocked: false })
      expect(result.total).toBe(1)
      expect(result.records.every((r) => r.block_reason === null)).toBe(true)
    })

    it('filters by session_id', () => {
      store.insert(makeRecord({ session_id: 'session-1' }))
      store.insert(makeRecord({ session_id: 'session-2' }))
      const result = store.list({ session_id: 'session-1' })
      expect(result.total).toBe(1)
      expect(result.records[0]?.session_id).toBe('session-1')
    })

    it('filters by time range with from and to', () => {
      store.insert(makeRecord(), '2024-01-01T00:00:00.000Z')
      store.insert(makeRecord(), '2024-06-15T00:00:00.000Z')
      store.insert(makeRecord(), '2024-12-31T00:00:00.000Z')
      const result = store.list({
        from: '2024-03-01T00:00:00.000Z',
        to: '2024-09-01T00:00:00.000Z',
      })
      expect(result.total).toBe(1)
    })

    it('filters by dry_run', () => {
      store.insert(makeRecord({ dry_run: true }))
      store.insert(makeRecord({ dry_run: false }))
      store.insert(makeRecord({ dry_run: true }))
      const result = store.list({ dry_run: true })
      expect(result.total).toBe(2)
      expect(result.records.every((r) => r.dry_run)).toBe(true)
    })

    it('filters by upstream_status_min', () => {
      store.insert(makeRecord({ upstream_http_status: 200 }))
      store.insert(makeRecord({ upstream_http_status: 404 }))
      store.insert(makeRecord({ upstream_http_status: 500 }))
      store.insert(makeRecord({ upstream_http_status: null }))
      const result = store.list({ upstream_status_min: 500 })
      expect(result.total).toBe(1)
      expect(result.records[0]?.upstream_http_status).toBe(500)
    })

    it('filters by upstream_status_max', () => {
      store.insert(makeRecord({ upstream_http_status: 200 }))
      store.insert(makeRecord({ upstream_http_status: 404 }))
      store.insert(makeRecord({ upstream_http_status: 500 }))
      const result = store.list({ upstream_status_max: 404 })
      expect(result.total).toBe(2)
      expect(result.records.every((r) => (r.upstream_http_status ?? 0) <= 404)).toBe(true)
    })

    it('combines multiple filters', () => {
      store.insert(makeRecord({ tool_name: 'alpha', policy_decision: 'allow' }))
      store.insert(makeRecord({ tool_name: 'alpha', policy_decision: 'deny' }))
      store.insert(makeRecord({ tool_name: 'beta', policy_decision: 'allow' }))
      const result = store.list({ tool_name: 'alpha', policy_decision: 'allow' })
      expect(result.total).toBe(1)
    })

    it('paginates with limit and offset', () => {
      for (let i = 0; i < 10; i++) {
        store.insert(makeRecord({ tool_name: `tool_${String(i)}` }))
      }
      const page1 = store.list({}, { limit: 3, offset: 0 })
      const page2 = store.list({}, { limit: 3, offset: 3 })
      expect(page1.records).toHaveLength(3)
      expect(page2.records).toHaveLength(3)
      expect(page1.total).toBe(10)
      expect(page2.total).toBe(10)
      // No overlap between pages
      const ids1 = new Set(page1.records.map((r) => r.id))
      expect(page2.records.every((r) => !ids1.has(r.id))).toBe(true)
    })

    it('defaults to descending order by created_at', () => {
      store.insert(makeRecord(), '2024-01-01T00:00:00.000Z')
      store.insert(makeRecord(), '2024-06-01T00:00:00.000Z')
      store.insert(makeRecord(), '2024-12-01T00:00:00.000Z')
      const result = store.list()
      expect(result.records[0]?.created_at).toBe('2024-12-01T00:00:00.000Z')
      expect(result.records[2]?.created_at).toBe('2024-01-01T00:00:00.000Z')
    })

    it('supports ascending order', () => {
      store.insert(makeRecord(), '2024-01-01T00:00:00.000Z')
      store.insert(makeRecord(), '2024-12-01T00:00:00.000Z')
      const result = store.list({}, { order: 'asc' })
      expect(result.records[0]?.created_at).toBe('2024-01-01T00:00:00.000Z')
    })

    it('clamps limit to maximum of 1000', () => {
      store.insert(makeRecord())
      const result = store.list({}, { limit: 5000 })
      expect(result.limit).toBe(1000)
    })

    it('returns correct total regardless of pagination', () => {
      for (let i = 0; i < 10; i++) {
        store.insert(makeRecord())
      }
      const result = store.list({}, { limit: 3 })
      expect(result.records).toHaveLength(3)
      expect(result.total).toBe(10)
    })
  })

  // -------------------------------------------------------------------------
  // List for export
  // -------------------------------------------------------------------------

  describe('listForExport', () => {
    it('returns more than 1000 records in one call', () => {
      const records = Array.from({ length: 1500 }, () => makeRecord())
      store.insertBatch(records)
      const result = store.listForExport({}, 1500)
      expect(result.records).toHaveLength(1500)
      expect(result.total).toBe(1500)
    })

    it('defaults to the export maximum', () => {
      store.insert(makeRecord())
      const result = store.listForExport()
      expect(result.limit).toBe(EXPORT_MAX_RECORDS)
    })

    it('clamps limit to the export maximum', () => {
      store.insert(makeRecord())
      const result = store.listForExport({}, 20_000)
      expect(result.limit).toBe(EXPORT_MAX_RECORDS)
    })

    it('clamps limit to a minimum of 1', () => {
      store.insert(makeRecord())
      store.insert(makeRecord())
      const result = store.listForExport({}, 0)
      expect(result.records).toHaveLength(1)
      expect(result.limit).toBe(1)
    })

    it.each([
      { limit: 2.5, returned: 2 },
      { limit: NaN, returned: 1 },
      { limit: Infinity, returned: 3 },
    ])('takes a limit of $limit in every read, like list()', ({ limit, returned }) => {
      store.insertBatch([makeRecord(), makeRecord(), makeRecord()])
      expect(store.list({}, { limit }).records).toHaveLength(returned)
      expect(store.listForExport({}, limit).records).toHaveLength(returned)
      expect([...store.iterateForExport({}, limit)]).toHaveLength(returned)
    })

    it('returns records oldest-first', () => {
      store.insert(makeRecord(), '2024-12-01T00:00:00.000Z')
      store.insert(makeRecord(), '2024-01-01T00:00:00.000Z')
      const result = store.listForExport()
      expect(result.records[0]?.created_at).toBe('2024-01-01T00:00:00.000Z')
      expect(result.records[1]?.created_at).toBe('2024-12-01T00:00:00.000Z')
    })

    // SQLite happens to return equal-created_at rows in rowid order on the
    // query plans in use today; the explicit `rowid` tiebreaker in query()
    // turns that planner accident into a contract. These tests pin the
    // contract — insertion order within ties, in both sort directions, and
    // under a filtered plan that goes through a secondary index — so a future
    // query-plan or schema change cannot silently reorder ties or move the
    // cut point of a capped export.
    it('breaks created_at ties deterministically in insertion order', () => {
      const ts = '2024-06-01T00:00:00.000Z'
      store.insert(makeRecord({ tool_name: 'before' }), '2024-01-01T00:00:00.000Z')
      for (const name of ['tie_a', 'tie_b', 'tie_c']) {
        store.insert(makeRecord({ tool_name: name }), ts)
      }
      store.insert(makeRecord({ tool_name: 'after' }), '2024-12-01T00:00:00.000Z')

      const expected = ['before', 'tie_a', 'tie_b', 'tie_c', 'after']
      const first = store.listForExport()
      const second = store.listForExport()
      expect(first.records.map((r) => r.tool_name)).toEqual(expected)
      expect(second.records.map((r) => r.tool_name)).toEqual(expected)
    })

    it('keeps tie order deterministic under a secondary-index filter plan', () => {
      const ts = '2024-06-01T00:00:00.000Z'
      for (const name of ['tie_a', 'tie_b', 'tie_c']) {
        store.insert(makeRecord({ tool_name: name, policy_decision: 'deny' }), ts)
        store.insert(makeRecord({ tool_name: `skip_${name}`, policy_decision: 'allow' }), ts)
      }

      const result = store.listForExport({ policy_decision: 'deny' })
      expect(result.records.map((r) => r.tool_name)).toEqual(['tie_a', 'tie_b', 'tie_c'])
    })

    it('reverses tie order for descending list() reads', () => {
      const ts = '2024-06-01T00:00:00.000Z'
      for (const name of ['tie_a', 'tie_b', 'tie_c']) {
        store.insert(makeRecord({ tool_name: name }), ts)
      }

      const result = store.list({}, { order: 'desc' })
      expect(result.records.map((r) => r.tool_name)).toEqual(['tie_c', 'tie_b', 'tie_a'])
    })

    it('applies filters', () => {
      store.insert(makeRecord({ policy_decision: 'deny', block_reason: 'policy_denied' }))
      store.insert(makeRecord())
      const result = store.listForExport({ policy_decision: 'deny' })
      expect(result.records).toHaveLength(1)
      expect(result.records[0]?.policy_decision).toBe('deny')
      expect(result.total).toBe(1)
    })
  })

  // -------------------------------------------------------------------------
  // Count
  // -------------------------------------------------------------------------

  describe('count', () => {
    it('counts all records', () => {
      store.insert(makeRecord())
      store.insert(makeRecord())
      expect(store.count()).toBe(2)
    })

    it('counts with filters', () => {
      store.insert(makeRecord({ policy_decision: 'allow' }))
      store.insert(makeRecord({ policy_decision: 'deny' }))
      store.insert(makeRecord({ policy_decision: 'deny' }))
      expect(store.count({ policy_decision: 'deny' })).toBe(2)
    })
  })

  // -------------------------------------------------------------------------
  // Aggregate
  // -------------------------------------------------------------------------

  describe('aggregate', () => {
    it('returns correct total', () => {
      store.insert(makeRecord())
      store.insert(makeRecord())
      store.insert(makeRecord())
      const stats = store.aggregate()
      expect(stats.total).toBe(3)
    })

    it('groups by policy_decision', () => {
      store.insert(makeRecord({ policy_decision: 'allow' }))
      store.insert(makeRecord({ policy_decision: 'allow' }))
      store.insert(makeRecord({ policy_decision: 'deny' }))
      const stats = store.aggregate()
      expect(stats.by_decision).toEqual(
        expect.arrayContaining([
          { decision: 'allow', count: 2 },
          { decision: 'deny', count: 1 },
        ]),
      )
    })

    it('returns blocked totals and reason buckets', () => {
      store.insert(makeRecord({ policy_decision: 'allow', block_reason: null }))
      store.insert(makeRecord({ policy_decision: 'deny', block_reason: 'policy_denied' }))
      store.insert(makeRecord({ policy_decision: 'rate_limit', block_reason: 'rate_limited' }))
      store.insert(makeRecord({ policy_decision: 'rate_limit', block_reason: 'rate_limited' }))
      const stats = store.aggregate()
      expect(stats.allowed_total).toBe(1)
      expect(stats.blocked_total).toBe(3)
      expect(stats.by_block_reason).toEqual(
        expect.arrayContaining([
          { reason: 'policy_denied', count: 1 },
          { reason: 'rate_limited', count: 2 },
        ]),
      )
    })

    it('returns dry-run and applied totals', () => {
      store.insert(makeRecord({ dry_run: false, block_reason: null }))
      store.insert(makeRecord({ dry_run: false, block_reason: 'policy_denied' }))
      store.insert(makeRecord({ dry_run: true, block_reason: null }))
      const stats = store.aggregate()
      expect(stats.total).toBe(3)
      expect(stats.dry_run_total).toBe(1)
      expect(stats.applied_total).toBe(2)
      expect(stats.allowed_total).toBe(2)
      expect(stats.blocked_total).toBe(1)
    })

    it('returns top tools sorted by count', () => {
      store.insert(makeRecord({ tool_name: 'alpha' }))
      store.insert(makeRecord({ tool_name: 'alpha' }))
      store.insert(makeRecord({ tool_name: 'alpha' }))
      store.insert(makeRecord({ tool_name: 'beta' }))
      store.insert(makeRecord({ tool_name: 'beta' }))
      store.insert(makeRecord({ tool_name: 'gamma' }))
      const stats = store.aggregate()
      expect(stats.top_tools[0]).toEqual({ tool_name: 'alpha', upstream: null, count: 3 })
      expect(stats.top_tools[1]).toEqual({ tool_name: 'beta', upstream: null, count: 2 })
      expect(stats.top_tools[2]).toEqual({ tool_name: 'gamma', upstream: null, count: 1 })
    })

    it('calculates approval rate', () => {
      store.insert(
        makeRecord({
          policy_decision: 'require_approval',
          approval_status: 'approved',
        }),
      )
      store.insert(
        makeRecord({
          policy_decision: 'require_approval',
          approval_status: 'approved',
        }),
      )
      store.insert(
        makeRecord({
          policy_decision: 'require_approval',
          approval_status: 'denied',
        }),
      )
      const stats = store.aggregate()
      // 2 approved out of 3 require_approval
      expect(stats.approval_rate).toBeCloseTo(2 / 3)
    })

    it('returns null approval_rate when no require_approval decisions', () => {
      store.insert(makeRecord({ policy_decision: 'allow' }))
      const stats = store.aggregate()
      expect(stats.approval_rate).toBeNull()
    })

    it('groups records by hour', () => {
      store.insert(makeRecord(), '2024-06-15T10:05:00.000Z')
      store.insert(makeRecord(), '2024-06-15T10:30:00.000Z')
      store.insert(makeRecord(), '2024-06-15T11:15:00.000Z')
      const stats = store.aggregate()
      expect(stats.per_hour).toHaveLength(2)
      const hour10 = stats.per_hour.find((b) => b.bucket.includes('T10:'))
      const hour11 = stats.per_hour.find((b) => b.bucket.includes('T11:'))
      expect(hour10?.count).toBe(2)
      expect(hour11?.count).toBe(1)
    })

    it('filters by time range', () => {
      store.insert(makeRecord(), '2024-01-01T00:00:00.000Z')
      store.insert(makeRecord(), '2024-06-15T00:00:00.000Z')
      store.insert(makeRecord(), '2024-12-31T00:00:00.000Z')
      const stats = store.aggregate('2024-03-01T00:00:00.000Z', '2024-09-01T00:00:00.000Z')
      expect(stats.total).toBe(1)
    })
  })

  describe('aggregate with drift-event records', () => {
    it('excludes tool_drift records from allowed_total and top_tools', () => {
      const s = createStore()
      s.insert(
        makeRecord({ tool_name: 'get_weather', policy_decision: 'allow', block_reason: null }),
      ) // a normal allowed call
      s.insert(
        makeRecord({
          tool_name: 'send_email',
          policy_decision: 'tool_drift',
          block_reason: null,
          tool_input: {},
        }),
      )
      s.insert(
        makeRecord({
          tool_name: 'send_email',
          policy_decision: 'tool_drift_reverted',
          block_reason: null,
          tool_input: {},
        }),
      )

      const stats = s.aggregate()
      expect(stats.total).toBe(3) // drift events remain visible in totals
      expect(stats.allowed_total).toBe(1) // but do not count as allowed calls
      expect(stats.blocked_total).toBe(0)
      expect(stats.top_tools).toEqual([{ tool_name: 'get_weather', upstream: null, count: 1 }])
      expect(stats.by_decision).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ decision: 'tool_drift', count: 1 }),
          expect.objectContaining({ decision: 'tool_drift_reverted', count: 1 }),
        ]),
      )

      s.close()
    })

    it('excludes baseline_accepted records from allowed_total and top_tools', () => {
      const s = createStore()
      s.insert(
        makeRecord({ tool_name: 'get_weather', policy_decision: 'allow', block_reason: null }),
      )
      s.insert(
        makeRecord({
          tool_name: 'send_email',
          policy_decision: 'baseline_accepted',
          block_reason: null,
          tool_input: {},
          record_kind: 'drift_event',
          approved_by: 'oli',
        }),
      )

      const stats = s.aggregate()
      expect(stats.total).toBe(2)
      expect(stats.allowed_total).toBe(1)
      expect(stats.blocked_total).toBe(0)
      expect(stats.top_tools).toEqual([{ tool_name: 'get_weather', upstream: null, count: 1 }])
      expect(stats.by_decision).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ decision: 'baseline_accepted', count: 1 }),
        ]),
      )

      s.close()
    })

    it('excludes rejected records from top_tools but keeps them in totals and by_decision', () => {
      const s = createStore()
      s.insert(
        makeRecord({ tool_name: 'get_weather', policy_decision: 'allow', block_reason: null }),
      ) // a normal allowed call
      s.insert(
        makeRecord({
          tool_name: '<nameless>',
          policy_decision: 'rejected',
          block_reason: 'missing_tool_name',
        }),
      )

      const stats = s.aggregate()
      expect(stats.total).toBe(2) // rejected records remain visible in totals
      expect(stats.allowed_total).toBe(1) // rejected is not an allowed call
      expect(stats.blocked_total).toBe(1) // rejected has a non-null block_reason
      expect(stats.top_tools).toEqual([{ tool_name: 'get_weather', upstream: null, count: 1 }])
      expect(stats.by_decision).toEqual(
        expect.arrayContaining([expect.objectContaining({ decision: 'rejected', count: 1 })]),
      )
      expect(stats.by_block_reason).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: 'missing_tool_name', count: 1 }),
        ]),
      )

      s.close()
    })
  })

  describe('aggregate upstream dimension (issue #297)', () => {
    it('keeps same-named tools on different upstreams as distinct top_tools rows', () => {
      const s = createStore()
      try {
        s.insert(makeRecord({ tool_name: 'search', upstream: 'alpha' }))
        s.insert(makeRecord({ tool_name: 'search', upstream: 'alpha' }))
        s.insert(makeRecord({ tool_name: 'search', upstream: 'alpha' }))
        s.insert(makeRecord({ tool_name: 'search', upstream: 'beta' }))
        s.insert(makeRecord({ tool_name: 'search', upstream: 'beta' }))
        s.insert(makeRecord({ tool_name: 'fetch', upstream: 'beta' }))

        const stats = s.aggregate()
        // All counts distinct, so ORDER BY count DESC fully pins the array.
        expect(stats.top_tools).toEqual([
          { tool_name: 'search', upstream: 'alpha', count: 3 },
          { tool_name: 'search', upstream: 'beta', count: 2 },
          { tool_name: 'fetch', upstream: 'beta', count: 1 },
        ])
      } finally {
        s.close()
      }
    })

    it('applies the upstream filter to every sub-aggregate; null rows never match', () => {
      const s = createStore()
      try {
        s.insert(makeRecord({ tool_name: 'search', upstream: 'alpha', policy_decision: 'allow' }))
        s.insert(makeRecord({ tool_name: 'search', upstream: 'alpha', policy_decision: 'allow' }))
        s.insert(
          makeRecord({
            tool_name: 'search',
            upstream: 'alpha',
            policy_decision: 'deny',
            block_reason: 'policy_denied',
          }),
        )
        s.insert(makeRecord({ tool_name: 'fetch', upstream: 'beta', policy_decision: 'allow' }))
        s.insert(makeRecord({ tool_name: 'fetch', upstream: null, policy_decision: 'allow' }))

        const stats = s.aggregate(undefined, undefined, { upstream: 'alpha' })
        expect(stats.total).toBe(3)
        expect(stats.allowed_total).toBe(2)
        expect(stats.blocked_total).toBe(1)
        expect(stats.top_tools).toEqual([{ tool_name: 'search', upstream: 'alpha', count: 3 }])
        expect(stats.by_decision).toEqual(
          expect.arrayContaining([
            { decision: 'allow', count: 2 },
            { decision: 'deny', count: 1 },
          ]),
        )
        expect(stats.by_block_reason).toEqual([{ reason: 'policy_denied', count: 1 }])
      } finally {
        s.close()
      }
    })
  })

  describe('policy_reload records and the aggregates (issue #341)', () => {
    function reloadRecord(outcome: 'applied' | 'rejected_pinned'): InsertRecord {
      return makeRecord({
        tool_name: 'helio.yaml',
        tool_input: {},
        policy_decision: 'policy_reload',
        block_reason: outcome === 'applied' ? null : outcome,
        record_kind: 'policy_reload',
        origin: 'config',
        upstream_response: null,
        upstream_http_status: null,
        upstream_latency_ms: null,
        evidence_chain: { policy_reload: { outcome } },
      })
    }

    it('keeps reload rows out of the decision aggregates and in the raw totals', () => {
      store.insert(reloadRecord('applied'))
      store.insert(reloadRecord('rejected_pinned'))
      store.insert(makeRecord({ tool_name: 'delete_record', policy_decision: 'allow' }))
      const stats = store.aggregate()
      expect(stats.total).toBe(3)
      expect(stats.allowed_total).toBe(1)
      expect(stats.blocked_total).toBe(0)
      expect(stats.applied_total).toBe(1)
      expect(stats.by_decision.map((row) => row.decision)).not.toContain('policy_reload')
      expect(stats.by_block_reason.map((row) => row.reason)).not.toContain('rejected_pinned')
      expect(stats.top_tools.map((row) => row.tool_name)).not.toContain('helio.yaml')
      expect(stats.per_hour.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(3)
    })

    it('filters reload rows by kind and reads the outcome back from the evidence', () => {
      const id = store.insert(reloadRecord('rejected_pinned'))
      const rows = store.list({ record_kind: 'policy_reload' })
      expect(rows.total).toBe(1)
      expect(rows.records[0]?.id).toBe(id)
      expect(rows.records[0]?.evidence_chain).toEqual({
        policy_reload: { outcome: 'rejected_pinned' },
      })
    })
  })

  // -------------------------------------------------------------------------
  // Purge
  // -------------------------------------------------------------------------

  describe('purgeExpired', () => {
    it('deletes records older than retention period', () => {
      // Insert a record backdated to well before the 90d retention
      store.insert(makeRecord(), '2020-01-01T00:00:00.000Z')
      store.insert(makeRecord()) // recent
      expect(store.count()).toBe(2)
      const deleted = store.purgeExpired()
      expect(deleted).toBe(1)
      expect(store.count()).toBe(1)
    })

    it('preserves records within retention period', () => {
      store.insert(makeRecord()) // recent
      const deleted = store.purgeExpired()
      expect(deleted).toBe(0)
      expect(store.count()).toBe(1)
    })

    it('returns count of deleted records', () => {
      store.insert(makeRecord(), '2019-01-01T00:00:00.000Z')
      store.insert(makeRecord(), '2019-06-01T00:00:00.000Z')
      store.insert(makeRecord(), '2019-12-01T00:00:00.000Z')
      const deleted = store.purgeExpired()
      expect(deleted).toBe(3)
    })
  })

  // -------------------------------------------------------------------------
  // Retention sweep hooks (issue #14 — budget ledger co-residence)
  // -------------------------------------------------------------------------

  describe('runRetentionSweep', () => {
    it('purges expired audit records like purgeExpired', () => {
      store.insert(makeRecord(), '2020-01-01T00:00:00.000Z')
      store.insert(makeRecord()) // recent
      store.runRetentionSweep()
      expect(store.count()).toBe(1)
    })

    it('fires registered hooks with the sweep cutoff in both spellings', () => {
      const cutoffs: Array<{ iso: string; ms: number }> = []
      store.onRetentionSweep((cutoff) => {
        cutoffs.push(cutoff)
      })

      const before = Date.now()
      store.runRetentionSweep()
      const after = Date.now()

      expect(cutoffs).toHaveLength(1)
      const cutoff = cutoffs[0]
      if (!cutoff) throw new Error('hook did not fire')
      // retention is 90d in this store; the cutoff is now - retention,
      // computed once per sweep and shared with every hook.
      const retentionMs = 90 * 24 * 60 * 60 * 1000
      expect(cutoff.ms).toBeGreaterThanOrEqual(before - retentionMs)
      expect(cutoff.ms).toBeLessThanOrEqual(after - retentionMs)
      expect(cutoff.iso).toBe(new Date(cutoff.ms).toISOString())
    })

    it('isolates a throwing hook: the purge and other hooks still run', () => {
      const seen: string[] = []
      store.onRetentionSweep(() => {
        seen.push('first')
        throw new Error('hook bug')
      })
      store.onRetentionSweep(() => {
        seen.push('second')
      })
      store.insert(makeRecord(), '2020-01-01T00:00:00.000Z')

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(() => {
          store.runRetentionSweep()
        }).not.toThrow()
      } finally {
        errorSpy.mockRestore()
      }
      expect(seen).toEqual(['first', 'second'])
      expect(store.count()).toBe(0)
    })
  })

  // -------------------------------------------------------------------------
  // List – metadata filters
  // -------------------------------------------------------------------------

  describe('list – metadata filters', () => {
    it('filters by metadata.channel_id – positive match', () => {
      const store = createStore()
      store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C123', sender_id: 'U1' } }),
      )
      store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C999', sender_id: 'U2' } }),
      )
      store.insert(makeRecord({ origin: 'mcp', metadata: null }))

      const result = store.list({ channel_id: 'C123' })
      expect(result.total).toBe(1)
      expect(result.records[0]?.metadata).toEqual({ channel_id: 'C123', sender_id: 'U1' })
    })

    it('filters by metadata.channel_id – excludes records with null metadata', () => {
      const store = createStore()
      store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C123', sender_id: 'U1' } }),
      )
      store.insert(makeRecord({ origin: 'mcp', metadata: null }))

      // The mcp record has no channel_id in metadata; filtering by C999 must return nothing
      const result = store.list({ channel_id: 'C999' })
      expect(result.total).toBe(0)
    })

    it('filters by metadata.sender_id', () => {
      const store = createStore()
      store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C1', sender_id: 'U_alice' } }),
      )
      store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C1', sender_id: 'U_bob' } }),
      )

      const result = store.list({ sender_id: 'U_alice' })
      expect(result.total).toBe(1)
      expect(result.records[0]?.metadata).toMatchObject({ sender_id: 'U_alice' })
    })

    it('combines channel_id and sender_id filters (AND composition)', () => {
      const store = createStore()
      const aliceId = store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C1', sender_id: 'U_alice' } }),
      )
      const bobId = store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C1', sender_id: 'U_bob' } }),
      )
      // Insert a bob record in a different channel to confirm channel filter is respected
      store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C2', sender_id: 'U_bob' } }),
      )

      const result = store.list({ channel_id: 'C1', sender_id: 'U_bob' })
      expect(result.total).toBe(1)
      expect(result.records[0]?.id).toBe(bobId)
      // alice's record must not appear
      expect(result.records.find((r) => r.id === aliceId)).toBeUndefined()
    })

    it('matches origin by substring (partial input narrows as you type)', () => {
      const store = createStore()
      store.insert(makeRecord({ origin: 'openclaw' }))
      store.insert(makeRecord({ origin: 'mcp' }))

      // A partial slug ("open") must match "openclaw" — substring, not exact.
      const result = store.list({ origin: 'open' })
      expect(result.total).toBe(1)
      expect(result.records[0]?.origin).toBe('openclaw')
    })

    it('matches metadata.channel_id/sender_id by substring', () => {
      const store = createStore()
      store.insert(
        makeRecord({
          origin: 'openclaw',
          metadata: { channel_id: 'C-eng-releases', sender_id: 'U-alice' },
        }),
      )
      store.insert(
        makeRecord({ origin: 'openclaw', metadata: { channel_id: 'C-ops', sender_id: 'U-bob' } }),
      )

      expect(store.list({ channel_id: 'eng' }).total).toBe(1)
      expect(store.list({ sender_id: 'alice' }).records[0]?.metadata).toMatchObject({
        sender_id: 'U-alice',
      })
    })
  })

  // -------------------------------------------------------------------------
  // Close
  // -------------------------------------------------------------------------

  describe('close', () => {
    it('closes the database gracefully', () => {
      store.insert(makeRecord())
      expect(() => {
        store.close()
      }).not.toThrow()
      // Create a new store so afterEach doesn't double-close
      store = createStore()
    })
  })

  // -------------------------------------------------------------------------
  // Edge cases
  // -------------------------------------------------------------------------

  describe('edge cases', () => {
    it('handles empty database gracefully', () => {
      expect(store.list().records).toHaveLength(0)
      expect(store.list().total).toBe(0)
      expect(store.count()).toBe(0)
      const stats = store.aggregate()
      expect(stats.total).toBe(0)
      expect(stats.allowed_total).toBe(0)
      expect(stats.by_decision).toHaveLength(0)
      expect(stats.blocked_total).toBe(0)
      expect(stats.dry_run_total).toBe(0)
      expect(stats.applied_total).toBe(0)
      expect(stats.by_block_reason).toHaveLength(0)
      expect(stats.top_tools).toHaveLength(0)
      expect(stats.approval_rate).toBeNull()
      expect(stats.per_hour).toHaveLength(0)
    })

    it('handles records with all nullable fields set to null', () => {
      const record = insertAndGet(
        store,
        makeRecord({
          session_id: null,
          agent_id: null,
          matched_rule: null,
          evidence_chain: null,
          approval_status: null,
          approved_by: null,
          upstream_response: null,
          upstream_error: null,
          upstream_http_status: null,
          upstream_latency_ms: null,
        }),
      )
      expect(record.session_id).toBeNull()
      expect(record.agent_id).toBeNull()
      expect(record.matched_rule).toBeNull()
      expect(record.evidence_chain).toBeNull()
      expect(record.upstream_response).toBeNull()
      expect(record.upstream_error).toBeNull()
      expect(record.upstream_latency_ms).toBeNull()
    })

    it('handles large tool_input objects', () => {
      const largeInput: Record<string, unknown> = {}
      for (let i = 0; i < 100; i++) {
        largeInput[`key_${String(i)}`] = { nested: Array.from({ length: 10 }, (_, j) => j) }
      }
      const record = insertAndGet(store, makeRecord({ tool_input: largeInput }))
      expect(record.tool_input).toEqual(largeInput)
    })

    it('handles special characters in string fields', () => {
      const record = insertAndGet(
        store,
        makeRecord({
          tool_name: 'tool "with" quotes',
          matched_rule: "rule's with 'apostrophes'",
          upstream_error: 'error\nwith\nnewlines\tand\ttabs',
          session_id: 'unicode-session',
        }),
      )
      expect(record.tool_name).toBe('tool "with" quotes')
      expect(record.matched_rule).toBe("rule's with 'apostrophes'")
      expect(record.upstream_error).toBe('error\nwith\nnewlines\tand\ttabs')
      expect(record.session_id).toBe('unicode-session')
    })
  })
})

// ---------------------------------------------------------------------------
// persistedSummary and the (record_kind, created_at) index (issue #396)
// ---------------------------------------------------------------------------

/** Seed `n` tool_call rows round-robin over `pairs` through one transaction. */
function seedToolCalls(
  target: AuditStore,
  n: number,
  opts: {
    pairs: ReadonlyArray<{ tool: string; upstream: string | null; origin?: string }>
    sessions?: number
    decision?: string
    dryRun?: boolean
    /** The rule name every seeded row carries (issue #400). */
    matchedRule?: string
    /** The block reason every seeded row carries (issue #400). */
    blockReason?: string
    /** The config hash every seeded row carries (issue #400). */
    configSha256?: string
    /** `created_at` per row; rows are inserted one by one when set (issue #400). */
    createdAt?: (i: number) => string
  },
): void {
  const records: InsertRecord[] = []
  for (let i = 0; i < n; i++) {
    const pair = opts.pairs[i % opts.pairs.length]
    if (!pair) throw new Error('no pairs')
    records.push(
      makeRecord({
        tool_name: pair.tool,
        upstream: pair.upstream,
        origin: pair.origin ?? 'mcp',
        session_id: `s-${String(i % (opts.sessions ?? 1))}`,
        policy_decision: opts.decision ?? 'allow',
        dry_run: opts.dryRun ?? false,
        matched_rule: opts.matchedRule ?? null,
        block_reason: opts.blockReason ?? null,
        ...(opts.configSha256 !== undefined ? { config_sha256: opts.configSha256 } : {}),
      }),
    )
  }
  const createdAt = opts.createdAt
  if (createdAt === undefined) {
    target.insertBatch(records)
    return
  }
  target.database.transaction(() => {
    for (const [i, record] of records.entries()) target.insert(record, createdAt(i))
  })()
}

describe('AuditStore large tool arguments', () => {
  const large = { path: '/srv/a.txt', content: 'x'.repeat(100_000) }

  it('truncates a record inserted without the writer and marks it in evidence_chain', () => {
    const store = createStore()
    const record = insertAndGet(
      store,
      makeRecord({ tool_input: large, evidence_chain: { budgets: [{ name: 'pot' }] } }),
    )

    expect(record.tool_input).toEqual({ path: '/srv/a.txt' })
    expect(record.evidence_chain).toEqual({
      budgets: [{ name: 'pot' }],
      tool_input_truncated: {
        bytes: Buffer.byteLength(JSON.stringify(large)),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
        omitted_fields: 1,
      },
    })
    store.close()
  })

  it('writes no marker for a caller that sends one as an argument', () => {
    const store = createStore()
    const forged = { tool_input_truncated: { bytes: 1, sha256: 'f', omitted_fields: 9 } }
    const record = insertAndGet(store, makeRecord({ tool_input: forged }))

    expect(record.tool_input).toEqual(forged)
    expect(record.evidence_chain).toBeNull()
    store.close()
  })
})

describe('AuditStore reads over oversized rows', () => {
  const KIB = 1_024
  const MIB = 1_024 * KIB
  let store: AuditStore

  beforeEach(() => {
    store = createStore()
  })
  afterEach(() => {
    store.close()
  })

  /** Insert a row, then grow its stored arguments or name in SQL, as a release without the bounds left them. */
  function oldRow(
    options: { inputBytes?: number; name?: string; nameBytes?: number },
    minute: number,
  ): string {
    const at = new Date(Date.now() - (60 - minute) * 60_000).toISOString()
    const id = store.insert(
      makeRecord({ tool_name: options.name ?? 'old_tool', upstream_response: null }),
      at,
    )
    if (options.inputBytes !== undefined) {
      store.database
        .prepare(
          `UPDATE audit_records SET tool_input = '{"c":"' || hex(zeroblob(?)) || '"}' WHERE id = ?`,
        )
        .run((options.inputBytes - '{"c":""}'.length) / 2, id)
    }
    if (options.nameBytes !== undefined) {
      store.database
        .prepare(`UPDATE audit_records SET tool_name = tool_name || hex(zeroblob(?)) WHERE id = ?`)
        .run(options.nameBytes / 2, id)
    }
    return id
  }

  it('returns every row in order and stops carrying bodies past 4 MiB a page', () => {
    const ids = Array.from({ length: 8 }, (_, i) => oldRow({ inputBytes: 900 * KIB }, i))
    const small = store.insert(makeRecord({ tool_input: { a: 1 } }), new Date(0).toISOString())

    const page = store.list()

    expect(page.total).toBe(9)
    expect(page.records.map((record) => record.id)).toEqual([...ids.reverse(), small])
    const whole = page.records.map((record) => record.tool_input !== undefined)
    // Four of 900 KiB fit, the next four do not, and a small one still does.
    expect(whole).toEqual([true, true, true, true, false, false, false, false, true])
    expect(page.records[4]).toMatchObject({
      tool_name: 'old_tool',
      body_omitted_bytes: 900 * KIB,
    })
    for (const key of ['tool_input', 'upstream_response', 'evidence_chain']) {
      expect(page.records[4]).not.toHaveProperty(key)
    }
    expect(page.records[8]).not.toHaveProperty('body_omitted_bytes')
  })

  it('omits a body over 1 MiB even when the page has room', () => {
    const over = oldRow({ inputBytes: MIB + 2 }, 2)
    const fits = oldRow({ inputBytes: MIB }, 1)

    const [first, second] = store.list().records

    expect(first?.id).toBe(over)
    expect(first).toHaveProperty('body_omitted_bytes', MIB + 2)
    expect(second?.id).toBe(fits)
    expect(second).toHaveProperty('tool_input')
  })

  it('reads one record whole up to 8 MiB and reduced past it', () => {
    const fits = oldRow({ inputBytes: 7 * MIB }, 1)
    const over = oldRow({ inputBytes: 9 * MIB }, 2)

    expect(store.getBounded(fits)).toEqual(store.get(fits))
    const reduced = store.getBounded(over)
    expect(reduced).toMatchObject({ id: over, tool_name: 'old_tool' })
    expect(reduced).not.toHaveProperty('tool_input')
    expect(reduced?.body_omitted_bytes).toBe(9 * MIB)
    expect(store.getBounded('unknown')).toBeUndefined()
  })

  it('shortens names over 4 KiB in lists, and keeps shorter ones', () => {
    oldRow({ name: 'n'.repeat(4 * KIB) }, 1)
    oldRow({ name: 'long_', nameBytes: 4 * MIB }, 2)

    const [long, kept] = store.list().records

    expect(long?.tool_name).toBe(`long_${'0'.repeat(1_019)}… (truncated)`)
    expect(kept?.tool_name).toBe('n'.repeat(4 * KIB))
  })

  it('shortens names in every aggregate and keeps two that share a prefix apart', () => {
    for (const minute of [1, 2]) oldRow({ nameBytes: 4 * MIB }, minute)
    const other = oldRow({ nameBytes: 4 * MIB }, 3)
    store.database
      .prepare(`UPDATE audit_records SET tool_name = tool_name || 'z' WHERE id = ?`)
      .run(other)
    const short = `old_tool${'0'.repeat(1_016)}… (truncated)`

    expect(store.aggregate().top_tools).toEqual([
      { tool_name: short, upstream: null, count: 2 },
      { tool_name: short, upstream: null, count: 1 },
    ])
    const { pairs } = store.persistedSummary(new Date(0).toISOString())
    expect(pairs.map((pair) => [pair.tool_name, pair.calls]).sort()).toEqual([
      [short, 1],
      [short, 2],
    ])
    store.database.exec(`UPDATE audit_records SET block_reason = 'policy_denied'`)
    expect(store.activationTimeline().first_blocked_call?.tool_name).toBe(short)
  })

  it('exports every row whole, one at a time', () => {
    const big = oldRow({ inputBytes: 3 * MIB }, 2)
    const first = oldRow({}, 1)

    const rows = [...store.iterateForExport()]

    expect(rows.map((record) => record.id)).toEqual([first, big])
    expect(rows).toEqual(store.listForExport().records)
  })

  it('exports the earliest rows up to the limit, under the filters', () => {
    const ids = [1, 2, 3].map((minute) => oldRow({ name: 'kept' }, minute))
    oldRow({ name: 'other' }, 0)

    const rows = [...store.iterateForExport({ tool_name: 'kept' }, 2)]

    expect(rows.map((record) => record.id)).toEqual(ids.slice(0, 2))
  })

  it('stays usable when an export stops halfway', () => {
    for (const minute of [1, 2, 3]) oldRow({}, minute)
    const rows = store.iterateForExport()
    rows.next()

    // Neither a write nor another read waits on the open export.
    store.insert(makeRecord())
    expect(store.list().total).toBe(4)
    rows.return()
    expect(store.list().total).toBe(4)
  })
})

describe('AuditStore.persistedSummary', () => {
  const since = () => new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString()

  it('groups called pairs by tool_name, upstream and origin', () => {
    const s = createStore()
    try {
      seedToolCalls(s, 5, {
        pairs: [
          { tool: 'send', upstream: null },
          { tool: 'send', upstream: null, origin: 'openclaw' },
          { tool: 'send', upstream: 'crm' },
          { tool: 'send', upstream: 'files' },
          { tool: 'send', upstream: null },
        ],
        sessions: 2,
      })
      const summary = s.persistedSummary(since())
      expect(summary.calls).toBe(5)
      expect(summary.sessions).toBe(2)
      expect(summary.first_seen).not.toBeNull()
      expect(summary.first_seen_in_window).toBe(summary.first_seen)
      const pairs = [...summary.pairs].sort((a, b) =>
        `${a.upstream ?? ''}|${a.origin}`.localeCompare(`${b.upstream ?? ''}|${b.origin}`),
      )
      expect(pairs).toEqual([
        { tool_name: 'send', upstream: null, origin: 'mcp', calls: 2 },
        { tool_name: 'send', upstream: null, origin: 'openclaw', calls: 1 },
        { tool_name: 'send', upstream: 'crm', origin: 'mcp', calls: 1 },
        { tool_name: 'send', upstream: 'files', origin: 'mcp', calls: 1 },
      ])
    } finally {
      s.close()
    }
  })

  it('is empty against an empty store', () => {
    const s = createStore()
    try {
      const at = since()
      expect(s.persistedSummary(at)).toEqual({
        since: at,
        calls: 0,
        sessions: 0,
        first_seen_in_window: null,
        last_seen_in_window: null,
        pairs: [],
        first_seen: null,
      })
    } finally {
      s.close()
    }
  })

  it('does not move when reload, drift, rejected, install and expired rows land', () => {
    const s = createStore()
    try {
      seedToolCalls(s, 6, {
        pairs: [
          { tool: 'a', upstream: null },
          { tool: 'b', upstream: null },
          { tool: 'c', upstream: null },
        ],
        sessions: 3,
      })
      const before = s.persistedSummary(since())
      expect(before.calls).toBe(6)
      expect(before.pairs).toHaveLength(3)
      expect(before.sessions).toBe(3)

      // policy_reload (store.test.ts reload shape)
      s.insert(
        makeRecord({
          tool_name: 'helio.yaml',
          tool_input: {},
          policy_decision: 'policy_reload',
          record_kind: 'policy_reload',
          origin: 'config',
          upstream_response: null,
          upstream_http_status: null,
          upstream_latency_ms: null,
          evidence_chain: { policy_reload: { outcome: 'applied' } },
        }),
      )
      // drift event in its production shape (governed-forwarder.ts drift audit)
      s.insert(
        makeRecord({
          tool_name: 'a',
          policy_decision: 'tool_drift',
          record_kind: 'drift_event',
          origin: 'mcp',
          upstream_response: null,
          upstream_http_status: null,
          upstream_latency_ms: null,
        }),
      )
      // reverted drift and a header-mismatch rejection, both as tool_call rows
      s.insert(makeRecord({ tool_name: 'a', policy_decision: 'tool_drift_reverted' }))
      s.insert(
        makeRecord({
          tool_name: '<nameless>',
          tool_input: { raw_params: null, body_method: 'tools/call', mismatch_reason: 'x' },
          policy_decision: 'rejected',
          block_reason: 'header_mismatch',
          upstream_response: null,
          upstream_http_status: null,
          upstream_latency_ms: null,
          record_kind: 'tool_call',
          origin: 'mcp',
        }),
      )
      s.insert(
        makeRecord({ tool_name: 'left-pad', record_kind: 'install_scan', origin: 'openclaw' }),
      )
      s.insert(
        makeRecord({
          tool_name: 'd',
          policy_decision: 'evaluation_expired',
          record_kind: 'evaluation_expired',
          origin: 'openclaw',
        }),
      )

      const after = s.persistedSummary(since())
      expect(after.calls).toBe(before.calls)
      expect(after.pairs).toHaveLength(before.pairs.length)
      expect(after.sessions).toBe(before.sessions)
      expect(after.first_seen).toBe(before.first_seen)

      // A dry-run call and a deny are calls: included, as documented.
      s.insert(makeRecord({ tool_name: 'a', policy_decision: 'dry_run', dry_run: true }))
      s.insert(makeRecord({ tool_name: 'b', policy_decision: 'deny', block_reason: 'policy' }))
      expect(s.persistedSummary(since()).calls).toBe(before.calls + 2)
    } finally {
      s.close()
    }
  })

  it('excludes rows persisted before the window and dates first_seen from them', () => {
    const s = createStore()
    try {
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
      s.insert(makeRecord({ tool_name: 'old' }), tenDaysAgo)
      const summary = s.persistedSummary(since())
      expect(summary.calls).toBe(0)
      expect(summary.pairs).toEqual([])
      expect(summary.first_seen_in_window).toBeNull()
      expect(summary.last_seen_in_window).toBeNull()
      expect(summary.first_seen).toBe(tenDaysAgo)
    } finally {
      s.close()
    }
  })

  it('dates last_seen_in_window from the newest row in the window, rows after it excluded (issue #522)', () => {
    const s = createStore()
    try {
      const hour = 60 * 60 * 1000
      const oldest = new Date(Date.now() - 10 * 24 * hour).toISOString()
      const early = new Date(Date.now() - 3 * hour).toISOString()
      const late = new Date(Date.now() - 1 * hour).toISOString()
      s.insert(makeRecord({ tool_name: 'old' }), oldest)
      s.insert(makeRecord({ tool_name: 'a' }), late)
      s.insert(makeRecord({ tool_name: 'b' }), early)
      const summary = s.persistedSummary(since())
      expect(summary.first_seen_in_window).toBe(early)
      expect(summary.last_seen_in_window).toBe(late)
      expect(summary.first_seen).toBe(oldest)
    } finally {
      s.close()
    }
  })

  it('folds an adapter that declares origin mcp into the singular door (documented residual)', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ tool_name: 'send', upstream: null, origin: 'mcp' }))
      s.insert(makeRecord({ tool_name: 'send', upstream: null, origin: 'mcp', metadata: { k: 1 } }))
      s.insert(makeRecord({ tool_name: 'send', upstream: null, origin: 'openclaw' }))
      const summary = s.persistedSummary(since())
      expect(summary.pairs).toHaveLength(2)
      expect(summary.pairs.find((p) => p.origin === 'mcp')?.calls).toBe(2)
      expect(summary.pairs.find((p) => p.origin === 'openclaw')?.calls).toBe(1)
    } finally {
      s.close()
    }
  })

  it('serves every shipped statement from idx_audit_kind_created_at', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helio-audit-plan-'))
    const dbPath = join(dir, 'audit.db')
    const fileStore = new AuditStore({
      path: dbPath,
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    try {
      seedToolCalls(fileStore, 300, {
        pairs: [
          { tool: 'a', upstream: null },
          { tool: 'b', upstream: 'crm' },
          { tool: 'c', upstream: null, origin: 'openclaw' },
        ],
        sessions: 5,
      })
      const raw = new Database(dbPath, { readonly: true })
      try {
        const indexes = raw
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_records'",
          )
          .all() as Array<{ name: string }>
        expect(indexes.map((i) => i.name)).toContain('idx_audit_kind_created_at')
        for (const [label, sql] of Object.entries(PERSISTED_SUMMARY_SQL)) {
          const params = sql.includes('?') ? [since()] : []
          const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
            detail: string
          }>
          const detail = plan.map((row) => row.detail).join(' | ')
          expect(detail, label).toContain('idx_audit_kind_created_at')
        }
      } finally {
        raw.close()
      }
    } finally {
      fileStore.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prints the migration line once when a non-empty database without the index is opened', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helio-audit-index-migrate-'))
    const dbPath = join(dir, 'audit.db')
    const lines: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0]))
    })
    try {
      const open = () =>
        new AuditStore({
          path: dbPath,
          retention: '90d',
          includeResponses: true,
          cleanupIntervalMs: 0,
        })
      const dropIndex = () => {
        const raw = new Database(dbPath)
        try {
          raw.exec('DROP INDEX IF EXISTS idx_audit_kind_created_at')
        } finally {
          raw.close()
        }
      }

      // A fresh file: nothing printed.
      const fresh = open()
      fresh.close()
      expect(lines).not.toContain(MIGRATION_LINE)

      // An existing EMPTY database without the index: nothing printed.
      dropIndex()
      const emptyReopen = open()
      emptyReopen.close()
      expect(lines).not.toContain(MIGRATION_LINE)

      // An existing non-empty database without the index: the line, once.
      const seeded = open()
      seedToolCalls(seeded, 10, { pairs: [{ tool: 'a', upstream: null }] })
      seeded.close()
      dropIndex()
      const migrated = open()
      migrated.close()
      expect(lines.filter((l) => l === MIGRATION_LINE)).toHaveLength(1)

      // A second open of the migrated database: nothing more.
      const again = open()
      again.close()
      expect(lines.filter((l) => l === MIGRATION_LINE)).toHaveLength(1)
    } finally {
      spy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('AuditStore activation statements (issue #400)', () => {
  const HOUR = 60 * 60 * 1000
  const DAY = 24 * HOUR
  const since = () => new Date(Date.now() - 4 * HOUR).toISOString()
  const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
  const HASH_A = 'a'.repeat(64)
  const HASH_B = 'b'.repeat(64)

  /** A reload record in the store's own shape; `applied` stores a null block_reason. */
  function reloadRecord(outcome: string, hash: string | null): InsertRecord {
    return makeRecord({
      tool_name: 'helio.yaml',
      tool_input: {},
      policy_decision: 'policy_reload',
      block_reason: outcome === 'applied' ? null : outcome,
      record_kind: 'policy_reload',
      origin: 'config',
      upstream_response: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
      evidence_chain: { policy_reload: { outcome, config_path: '/home/someone/helio.yaml' } },
      ...(hash !== null ? { config_sha256: hash } : {}),
    })
  }

  /** The shipped header-mismatch rejection shape (`policy_decision: rejected`). */
  function rejectedRecord(hash: string | null = null): InsertRecord {
    return makeRecord({
      tool_name: '<nameless>',
      tool_input: { raw_params: null, body_method: 'tools/call', mismatch_reason: 'x' },
      policy_decision: 'rejected',
      block_reason: 'header_mismatch',
      upstream_response: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
      ...(hash !== null ? { config_sha256: hash } : {}),
    })
  }

  describe('activationWindow', () => {
    it('partitions a four-call window into three disjoint classes that sum to the persisted calls', () => {
      const s = createStore()
      try {
        s.insert(makeRecord({ tool_name: 'a', session_id: 's-1' }))
        s.insert(
          makeRecord({
            tool_name: 'b',
            session_id: 's-1',
            policy_decision: 'deny',
            block_reason: 'policy_denied',
            matched_rule: 'block-b',
          }),
        )
        s.insert(makeRecord({ tool_name: 'c', session_id: null, dry_run: true }))
        // A dry-run deny carries a block_reason on a dry_run = 1 row: it is
        // dry-run, not blocked, and never enters the histogram.
        s.insert(
          makeRecord({
            tool_name: 'd',
            session_id: null,
            policy_decision: 'deny',
            block_reason: 'policy_denied',
            dry_run: true,
          }),
        )
        // A rejected row is not a call anywhere: not in the classes, not in the histogram.
        s.insert(rejectedRecord())
        const window = s.activationWindow(since())
        expect(window.permitted).toBe(1)
        expect(window.blocked).toBe(1)
        expect(window.dry_run).toBe(2)
        expect(window.permitted + window.blocked + window.dry_run).toBe(
          s.persistedSummary(since()).calls,
        )
        expect(window.anonymous_calls).toBe(2)
        expect(window.blocked_by_reason).toEqual([{ reason: 'policy_denied', count: 1 }])
      } finally {
        s.close()
      }
    })

    it('counts approvals requested and distinct config versions inside the window only', () => {
      const s = createStore()
      try {
        seedToolCalls(s, 4, {
          pairs: [{ tool: 'pay', upstream: null }],
          decision: 'require_approval',
          configSha256: HASH_A,
        })
        seedToolCalls(s, 2, { pairs: [{ tool: 'get', upstream: null }], configSha256: HASH_B })
        // Outside the window: a third hash that must not count.
        seedToolCalls(s, 1, {
          pairs: [{ tool: 'old', upstream: null }],
          configSha256: 'c'.repeat(64),
          createdAt: () => at(10 * DAY),
        })
        const window = s.activationWindow(since())
        expect(window.approvals_requested).toBe(4)
        expect(window.config_versions).toBe(2)
        expect(window.since).toBe(window.since)
      } finally {
        s.close()
      }
    })

    it('counts reload records in the window and the applied subset, a refused reload excluded from applied', () => {
      const s = createStore()
      try {
        s.insert(reloadRecord('applied', HASH_B))
        s.insert(reloadRecord('rejected_invalid', HASH_B))
        s.insert(reloadRecord('applied', HASH_A), at(10 * DAY))
        const window = s.activationWindow(since())
        expect(window.reloads_recorded).toBe(2)
        expect(window.reloads_applied).toBe(1)
        // Reload rows are not calls: every class stays at zero.
        expect(window.permitted + window.blocked + window.dry_run).toBe(0)
      } finally {
        s.close()
      }
    })

    it('coalesces every sum to 0 over an empty window', () => {
      const s = createStore()
      try {
        const window = s.activationWindow(since())
        expect(window).toEqual({
          since: window.since,
          permitted: 0,
          blocked: 0,
          dry_run: 0,
          approvals_requested: 0,
          anonymous_calls: 0,
          config_versions: 0,
          blocked_by_reason: [],
          reloads_recorded: 0,
          reloads_applied: 0,
        })
      } finally {
        s.close()
      }
    })
  })

  describe('activationTimeline', () => {
    it('is empty against an empty store', () => {
      const s = createStore()
      try {
        expect(s.activationTimeline()).toEqual({
          first_rule_decided_call: null,
          first_applied_reload: null,
          first_policy_generation: null,
          any_policy_block: false,
          first_blocked_call: null,
          newest_record_hash: null,
        })
      } finally {
        s.close()
      }
    })

    it('dates the first rule-decided call and the first applied reload by created_at, a refused reload skipped', () => {
      const s = createStore()
      try {
        // Inserted out of order: the earliest created_at must win, not the first insert.
        seedToolCalls(s, 1, {
          pairs: [{ tool: 'later', upstream: null }],
          matchedRule: 'later-rule',
          createdAt: () => at(1 * DAY),
        })
        seedToolCalls(s, 1, {
          pairs: [{ tool: 'earlier', upstream: null }],
          matchedRule: 'earlier-rule',
          createdAt: () => at(3 * DAY),
        })
        seedToolCalls(s, 1, {
          pairs: [{ tool: 'no-rule', upstream: null }],
          createdAt: () => at(5 * DAY),
        })
        s.insert(reloadRecord('rejected_invalid', HASH_A), at(4 * DAY))
        s.insert(reloadRecord('applied', HASH_B), at(2 * DAY))
        const timeline = s.activationTimeline()
        expect(timeline.first_rule_decided_call?.matched_rule).toBe('earlier-rule')
        expect(timeline.first_rule_decided_call?.created_at.slice(0, 13)).toBe(
          at(3 * DAY).slice(0, 13),
        )
        expect(timeline.first_applied_reload?.created_at.slice(0, 13)).toBe(
          at(2 * DAY).slice(0, 13),
        )
      } finally {
        s.close()
      }
    })

    it('dates the first blocked call from real blocks only: not a dry-run deny, not a rejected row', () => {
      const s = createStore()
      try {
        s.insert(rejectedRecord(), at(5 * DAY))
        s.insert(
          makeRecord({
            tool_name: 'dry',
            policy_decision: 'deny',
            block_reason: 'policy_denied',
            dry_run: true,
          }),
          at(4 * DAY),
        )
        s.insert(
          makeRecord({ tool_name: 'real', policy_decision: 'deny', block_reason: 'policy_denied' }),
          at(3 * DAY),
        )
        s.insert(
          makeRecord({ tool_name: 'late', policy_decision: 'deny', block_reason: 'rate_limited' }),
          at(1 * DAY),
        )
        const timeline = s.activationTimeline()
        expect(timeline.any_policy_block).toBe(true)
        expect(timeline.first_blocked_call?.tool_name).toBe('real')
        expect(timeline.first_blocked_call?.block_reason).toBe('policy_denied')
        expect(timeline.first_blocked_call?.created_at.slice(0, 13)).toBe(at(3 * DAY).slice(0, 13))
      } finally {
        s.close()
      }
    })

    it('misses the existence check on a store holding only excluded reasons and skips the walk', () => {
      const s = createStore()
      try {
        s.insert(rejectedRecord())
        s.insert(reloadRecord('rejected_invalid', HASH_A))
        s.insert(
          makeRecord({
            tool_name: 'left-pad',
            record_kind: 'install_scan',
            origin: 'openclaw',
            policy_decision: 'deny',
            block_reason: 'install_denied',
          }),
        )
        s.insert(
          makeRecord({
            tool_name: '<nameless>',
            policy_decision: 'rejected',
            block_reason: 'missing_tool_name',
          }),
        )
        const timeline = s.activationTimeline()
        expect(timeline.any_policy_block).toBe(false)
        expect(timeline.first_blocked_call).toBeNull()
      } finally {
        s.close()
      }
    })

    it('hits the existence check on one real block behind a prefix of excluded reasons', () => {
      const s = createStore()
      try {
        for (let i = 0; i < 200; i++) s.insert(rejectedRecord(), at(10 * DAY - i))
        s.insert(
          makeRecord({ tool_name: 'real', policy_decision: 'deny', block_reason: 'policy_denied' }),
          at(1 * DAY),
        )
        const timeline = s.activationTimeline()
        expect(timeline.any_policy_block).toBe(true)
        expect(timeline.first_blocked_call?.tool_name).toBe('real')
      } finally {
        s.close()
      }
    })

    it('reads the newest record of ANY kind for the config hash', () => {
      const cases: ReadonlyArray<{
        label: string
        seed: (s: AuditStore) => void
        hash: string | null
      }> = [
        {
          label: 'an applied reload with no later call carries the new hash',
          seed: (s) => {
            seedToolCalls(s, 2, {
              pairs: [{ tool: 'a', upstream: null }],
              configSha256: HASH_A,
              createdAt: () => at(2 * DAY),
            })
            s.insert(reloadRecord('applied', HASH_B), at(1 * DAY))
          },
          hash: HASH_B,
        },
        {
          label: 'a reload-only store',
          seed: (s) => {
            s.insert(reloadRecord('applied', HASH_B))
          },
          hash: HASH_B,
        },
        {
          label: 'a drift-only store',
          seed: (s) => {
            s.insert(
              makeRecord({
                tool_name: 'a',
                policy_decision: 'tool_drift',
                record_kind: 'drift_event',
                config_sha256: HASH_A,
              }),
            )
          },
          hash: HASH_A,
        },
        {
          label: 'an install-scan-only store',
          seed: (s) => {
            s.insert(
              makeRecord({
                tool_name: 'left-pad',
                record_kind: 'install_scan',
                origin: 'openclaw',
                config_sha256: HASH_A,
              }),
            )
          },
          hash: HASH_A,
        },
        {
          label: 'a refused reload carrying a hash that differs from the calls before it',
          seed: (s) => {
            seedToolCalls(s, 1, {
              pairs: [{ tool: 'a', upstream: null }],
              configSha256: HASH_A,
              createdAt: () => at(2 * DAY),
            })
            s.insert(reloadRecord('rejected_invalid', HASH_B), at(1 * DAY))
          },
          hash: HASH_B,
        },
        {
          label: 'a newest row with no hash (a history that predates the column)',
          seed: (s) => {
            seedToolCalls(s, 1, {
              pairs: [{ tool: 'a', upstream: null }],
              configSha256: HASH_A,
              createdAt: () => at(2 * DAY),
            })
            seedToolCalls(s, 1, {
              pairs: [{ tool: 'b', upstream: null }],
              createdAt: () => at(1 * DAY),
            })
          },
          hash: null,
        },
      ]
      for (const c of cases) {
        const s = createStore()
        try {
          c.seed(s)
          expect(s.activationTimeline().newest_record_hash, c.label).toEqual({ hash: c.hash })
        } finally {
          s.close()
        }
      }
    })
  })

  describe('the statements and their plans', () => {
    it('lists the non-block reasons in byte order and generates one covering range seek per gap', () => {
      const sorted = [...NON_BLOCK_REASONS].sort((a, b) =>
        Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
      )
      expect([...NON_BLOCK_REASONS]).toEqual(sorted)
      expect(NON_BLOCK_REASONS).toContain('header_mismatch')
      expect(NON_BLOCK_REASONS).toContain('missing_tool_name')
      expect(NON_BLOCK_REASONS).toContain('tool_name_too_long')
      expect(NON_BLOCK_REASONS).toContain('tool_name_control_character')
      expect(NON_BLOCK_REASONS).toContain('install_denied')
      expect(NON_BLOCK_REASONS).toContain('rejected_invalid')
      expect(NON_BLOCK_REASONS).toContain('watch_failed')
      expect(NON_BLOCK_REASONS).not.toContain('applied')

      // Byte order, not JavaScript code-unit order: U+10000 (four UTF-8 bytes,
      // a surrogate pair in UTF-16) sorts AFTER U+FFFD in SQLite's BINARY
      // collation and BEFORE it under Array.prototype.sort.
      const sql = buildAnyPolicyBlockSql(['�', '\u{10000}', 'm'])
      const pos = (key: string) => sql.indexOf(`'${key}'`)
      expect(pos('m')).toBeGreaterThan(-1)
      expect(pos('m')).toBeLessThan(pos('�'))
      expect(pos('�')).toBeLessThan(pos('\u{10000}'))
      expect(sql.split('UNION ALL')).toHaveLength(4)
      expect(sql).not.toContain('dry_run')
      expect(sql).not.toContain('NOT IN')
    })

    it('serves every activation statement from its index', () => {
      const dir = mkdtempSync(join(tmpdir(), 'helio-audit-activation-plan-'))
      const dbPath = join(dir, 'audit.db')
      const fileStore = new AuditStore({
        path: dbPath,
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })
      try {
        seedToolCalls(fileStore, 300, {
          pairs: [
            { tool: 'a', upstream: null },
            { tool: 'b', upstream: 'crm' },
          ],
          sessions: 5,
        })
        const raw = new Database(dbPath, { readonly: true })
        try {
          const explain = (sql: string, params: unknown[]): string[] =>
            (
              raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>
            ).map((row) => row.detail)
          for (const [label, sql] of Object.entries(ACTIVATION_WINDOW_SQL)) {
            expect(explain(sql, [since()]).join(' | '), label).toContain(
              'idx_audit_kind_created_at',
            )
          }
          for (const label of [
            'first_rule_decided_call',
            'first_applied_reload',
            'first_policy_generation',
            'first_blocked_call',
          ] as const) {
            expect(explain(ACTIVATION_TIMELINE_SQL[label], []).join(' | '), label).toContain(
              'idx_audit_kind_created_at',
            )
          }
          expect(explain(ACTIVATION_TIMELINE_SQL.newest_record_hash, []).join(' | ')).toContain(
            'idx_audit_created_at',
          )
          const searches = explain(ACTIVATION_TIMELINE_SQL.any_policy_block, []).filter((d) =>
            d.startsWith('SEARCH'),
          )
          expect(searches).toHaveLength(NON_BLOCK_REASONS.length + 1)
          for (const [i, line] of searches.entries()) {
            expect(line, `branch ${String(i)}`).toContain(
              'USING COVERING INDEX idx_audit_block_reason (block_reason>?',
            )
            if (i < searches.length - 1)
              expect(line, `branch ${String(i)}`).toContain('AND block_reason<?)')
          }
        } finally {
          raw.close()
        }
      } finally {
        fileStore.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
})

// ---------------------------------------------------------------------------
// kill_switch records and the aggregates (issue #402)
// ---------------------------------------------------------------------------

describe('kill_switch records and the aggregates (issue #402)', () => {
  const HOUR = 60 * 60 * 1000
  const DAY = 24 * HOUR
  const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

  /** An operator kill or resume record in the store's own shape. */
  function killSwitchRecord(action: 'kill' | 'resume'): InsertRecord {
    return makeRecord({
      tool_name: '<kill_switch>',
      tool_input: {},
      policy_decision: 'kill_switch',
      block_reason: action === 'kill' ? 'kill_switch' : null,
      record_kind: 'kill_switch',
      origin: 'operator',
      upstream_response: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
      evidence_chain: {
        kill_switch: {
          action,
          surface: 'file',
          actor: null,
          durable: true,
          at_boot: false,
          pending_approvals: 0,
        },
      },
    })
  }

  /** A governed call refused while killed: deny with the kill_switch reason. */
  function refusedCall(tool = 'get_customer'): InsertRecord {
    return makeRecord({
      tool_name: tool,
      policy_decision: 'deny',
      block_reason: 'kill_switch',
      upstream_response: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
    })
  }

  it('keeps both operator rows out of every decision aggregate and in the raw totals', () => {
    const s = createStore()
    try {
      s.insert(killSwitchRecord('kill'))
      s.insert(refusedCall())
      s.insert(killSwitchRecord('resume'))
      s.insert(makeRecord({ tool_name: 'get_customer', policy_decision: 'allow' }))
      const stats = s.aggregate()
      expect(stats.total).toBe(4)
      expect(stats.allowed_total).toBe(1)
      expect(stats.blocked_total).toBe(1)
      expect(stats.dry_run_total).toBe(0)
      expect(stats.applied_total).toBe(2)
      expect(stats.by_decision.map((row) => row.decision)).not.toContain('kill_switch')
      expect(stats.by_decision).toEqual(
        expect.arrayContaining([
          { decision: 'allow', count: 1 },
          { decision: 'deny', count: 1 },
        ]),
      )
      expect(stats.by_block_reason).toEqual([{ reason: 'kill_switch', count: 1 }])
      expect(stats.top_tools.map((row) => row.tool_name)).not.toContain('<kill_switch>')
      expect(stats.top_tools).toEqual([{ tool_name: 'get_customer', upstream: null, count: 2 }])
      expect(stats.per_hour.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(4)
    } finally {
      s.close()
    }
  })

  it('still keeps reload rows out beside them (the shared kind exclusion)', () => {
    const s = createStore()
    try {
      s.insert(killSwitchRecord('kill'))
      s.insert(
        makeRecord({
          tool_name: 'helio.yaml',
          tool_input: {},
          policy_decision: 'policy_reload',
          block_reason: 'rejected_pinned',
          record_kind: 'policy_reload',
          origin: 'config',
          evidence_chain: { policy_reload: { outcome: 'rejected_pinned' } },
        }),
      )
      const stats = s.aggregate()
      expect(stats.total).toBe(2)
      expect(stats.blocked_total).toBe(0)
      expect(stats.allowed_total).toBe(0)
      expect(stats.by_decision).toEqual([])
      expect(stats.by_block_reason).toEqual([])
      expect(stats.top_tools).toEqual([])
    } finally {
      s.close()
    }
  })

  it('filters kill_switch rows by kind and reads the facts back from the evidence', () => {
    const s = createStore()
    try {
      const id = s.insert(killSwitchRecord('resume'))
      s.insert(refusedCall())
      const rows = s.list({ record_kind: 'kill_switch' })
      expect(rows.total).toBe(1)
      expect(rows.records[0]?.id).toBe(id)
      expect(rows.records[0]?.evidence_chain).toEqual({
        kill_switch: {
          action: 'resume',
          surface: 'file',
          actor: null,
          durable: true,
          at_boot: false,
          pending_approvals: 0,
        },
      })
    } finally {
      s.close()
    }
  })

  it('counts a refused call as blocked under kill_switch in the activation window, operator rows out', () => {
    const s = createStore()
    try {
      s.insert(killSwitchRecord('kill'))
      s.insert(refusedCall())
      s.insert(killSwitchRecord('resume'))
      const window = s.activationWindow(new Date(Date.now() - 4 * HOUR).toISOString())
      expect(window.permitted).toBe(0)
      expect(window.blocked).toBe(1)
      expect(window.blocked_by_reason).toEqual([{ reason: 'kill_switch', count: 1 }])
    } finally {
      s.close()
    }
  })

  it('lists kill_switch among the non-block reasons, in byte order', () => {
    expect(NON_BLOCK_REASONS).toContain('kill_switch')
    const sorted = [...NON_BLOCK_REASONS].sort((a, b) =>
      Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
    )
    expect([...NON_BLOCK_REASONS]).toEqual(sorted)
    expect(NON_BLOCK_REASONS.indexOf('kill_switch')).toBe(
      NON_BLOCK_REASONS.indexOf('install_denied') + 1,
    )
  })

  it('misses the existence check over kill rows alone and skips the walk', () => {
    const s = createStore()
    try {
      s.insert(killSwitchRecord('kill'), at(3 * DAY))
      s.insert(refusedCall(), at(2 * DAY))
      s.insert(killSwitchRecord('resume'), at(1 * DAY))
      const timeline = s.activationTimeline()
      expect(timeline.any_policy_block).toBe(false)
      expect(timeline.first_blocked_call).toBeNull()
    } finally {
      s.close()
    }
  })

  it('never names a kill refusal as the first enforcement decision when a real block follows', () => {
    const s = createStore()
    try {
      s.insert(killSwitchRecord('kill'), at(5 * DAY))
      s.insert(refusedCall('early'), at(4 * DAY))
      s.insert(killSwitchRecord('resume'), at(3 * DAY))
      s.insert(
        makeRecord({ tool_name: 'real', policy_decision: 'deny', block_reason: 'policy_denied' }),
        at(2 * DAY),
      )
      const timeline = s.activationTimeline()
      expect(timeline.any_policy_block).toBe(true)
      expect(timeline.first_blocked_call?.tool_name).toBe('real')
      expect(timeline.first_blocked_call?.block_reason).toBe('policy_denied')
    } finally {
      s.close()
    }
  })

  it('leaves the decision list untouched and keeps the walk on the kind index', () => {
    expect(PERSISTED_SUMMARY_SQL.totals).toContain(
      "('tool_drift', 'tool_drift_reverted', 'baseline_accepted', 'rejected')",
    )
    expect(ACTIVATION_TIMELINE_SQL.first_blocked_call).toContain(
      "policy_decision NOT IN ('tool_drift', 'tool_drift_reverted', 'baseline_accepted', 'rejected')",
    )
    expect(ACTIVATION_TIMELINE_SQL.first_blocked_call).toContain("block_reason <> 'kill_switch'")
    const dir = mkdtempSync(join(tmpdir(), 'helio-audit-kill-plan-'))
    const dbPath = join(dir, 'audit.db')
    const fileStore = new AuditStore({
      path: dbPath,
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    try {
      seedToolCalls(fileStore, 300, {
        pairs: [
          { tool: 'a', upstream: null },
          { tool: 'b', upstream: 'crm' },
        ],
        sessions: 5,
      })
      const raw = new Database(dbPath, { readonly: true })
      try {
        const plan = (
          raw
            .prepare(`EXPLAIN QUERY PLAN ${ACTIVATION_TIMELINE_SQL.first_blocked_call}`)
            .all() as Array<{
            detail: string
          }>
        )
          .map((row) => row.detail)
          .join(' | ')
        expect(plan).toContain('idx_audit_kind_created_at')
        expect(plan).not.toContain('SCAN')
      } finally {
        raw.close()
      }
    } finally {
      fileStore.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// Replay reads (issue #488): the rows a policy simulation walks
// ---------------------------------------------------------------------------

describe('replay reads', () => {
  const A = 'a'.repeat(64)
  const B = 'b'.repeat(64)
  const at = (minute: number): string => new Date(Date.UTC(2026, 6, 10, 12, minute)).toISOString()

  /**
   * Six tool calls whose `timestamp` order is A, A, B, A, null, null, with
   * `created_at` deliberately reversed so a read ordered by insert time
   * would come out backwards.
   */
  function seedEpochs(s: AuditStore): void {
    const rows: ReadonlyArray<readonly [string, string | null, string]> = [
      [at(0), A, at(5)],
      [at(1), A, at(4)],
      [at(2), B, at(3)],
      [at(3), A, at(2)],
      [at(4), null, at(1)],
      [at(5), null, at(0)],
    ]
    for (const [timestamp, hash, createdAt] of rows) {
      s.insert(makeRecord({ timestamp, config_sha256: hash, session_id: 's-1' }), createdAt)
    }
  }

  it('cuts the tool_call rows into runs of equal config_sha256, a rollback giving three', () => {
    const s = createStore()
    try {
      seedEpochs(s)
      s.insert(
        makeRecord({
          timestamp: at(6),
          config_sha256: A,
          record_kind: 'drift_event',
          policy_decision: 'tool_drift',
        }),
      )
      expect(s.listConfigEpochs({})).toEqual([
        {
          config_sha256: A,
          rows: 2,
          first_timestamp: at(0),
          last_timestamp: at(1),
          first_rowid: 1,
          last_rowid: 2,
        },
        {
          config_sha256: B,
          rows: 1,
          first_timestamp: at(2),
          last_timestamp: at(2),
          first_rowid: 3,
          last_rowid: 3,
        },
        {
          config_sha256: A,
          rows: 1,
          first_timestamp: at(3),
          last_timestamp: at(3),
          first_rowid: 4,
          last_rowid: 4,
        },
        {
          config_sha256: null,
          rows: 2,
          first_timestamp: at(4),
          last_timestamp: at(5),
          first_rowid: 5,
          last_rowid: 6,
        },
      ])
    } finally {
      s.close()
    }
  })

  it('applies the window on timestamp inclusively and the upstream and session filters exactly', () => {
    const s = createStore()
    try {
      seedEpochs(s)
      s.insert(
        makeRecord({ timestamp: at(7), config_sha256: B, upstream: 'crm', session_id: 's-2' }),
      )
      expect(s.listConfigEpochs({ from: at(1), to: at(3) })).toEqual([
        {
          config_sha256: A,
          rows: 1,
          first_timestamp: at(1),
          last_timestamp: at(1),
          first_rowid: 2,
          last_rowid: 2,
        },
        {
          config_sha256: B,
          rows: 1,
          first_timestamp: at(2),
          last_timestamp: at(2),
          first_rowid: 3,
          last_rowid: 3,
        },
        {
          config_sha256: A,
          rows: 1,
          first_timestamp: at(3),
          last_timestamp: at(3),
          first_rowid: 4,
          last_rowid: 4,
        },
      ])
      expect(s.listConfigEpochs({ upstream: 'crm' })).toEqual([
        {
          config_sha256: B,
          rows: 1,
          first_timestamp: at(7),
          last_timestamp: at(7),
          first_rowid: 7,
          last_rowid: 7,
        },
      ])
      expect(s.listConfigEpochs({ sessionId: 's-2' })).toEqual([
        {
          config_sha256: B,
          rows: 1,
          first_timestamp: at(7),
          last_timestamp: at(7),
          first_rowid: 7,
          last_rowid: 7,
        },
      ])
      expect(s.listConfigEpochs({ sessionId: 's-9' })).toEqual([])
    } finally {
      s.close()
    }
  })

  it('iterates tool_call and evaluation_expired rows in timestamp order, created_at out of order', () => {
    const s = createStore()
    try {
      seedEpochs(s)
      s.insert(
        makeRecord({
          timestamp: at(7),
          config_sha256: null,
          record_kind: 'evaluation_expired',
          origin: 'lab-adapter',
        }),
      )
      s.insert(
        makeRecord({
          timestamp: at(8),
          record_kind: 'policy_reload',
          policy_decision: 'policy_reload',
        }),
      )
      const rows = [...s.iterateReplayRows({})]
      expect(rows.map((row) => row.timestamp)).toEqual([
        at(0),
        at(1),
        at(2),
        at(3),
        at(4),
        at(5),
        at(7),
      ])
      expect(rows.map((row) => row.record_kind)).toContain('evaluation_expired')
      expect(rows.map((row) => row.record_kind)).not.toContain('policy_reload')
    } finally {
      s.close()
    }
  })

  it('bounds the iteration with an exclusive before and filters by epoch, the null bucket included', () => {
    const s = createStore()
    try {
      seedEpochs(s)
      const timestamps = (
        filters: Parameters<AuditStore['iterateReplayRows']>[0],
      ): readonly string[] => [...s.iterateReplayRows(filters)].map((row) => row.timestamp)
      expect(timestamps({ before: at(3) })).toEqual([at(0), at(1), at(2)])
      expect(timestamps({ configSha256: null })).toEqual([at(4), at(5)])
      expect(timestamps({ configSha256: A })).toEqual([at(0), at(1), at(3)])
      expect(timestamps({ configSha256: A, before: at(3) })).toEqual([at(0), at(1)])
      expect(timestamps({ from: at(1), to: at(4), configSha256: A })).toEqual([at(1), at(3)])
    } finally {
      s.close()
    }
  })

  it('lists baseline acceptances in timestamp order and nothing else', () => {
    const s = createStore()
    try {
      const acceptance = (timestamp: string, tool: string): InsertRecord =>
        makeRecord({
          timestamp,
          tool_name: tool,
          record_kind: 'drift_event',
          policy_decision: 'baseline_accepted',
          evidence_chain: { tool_drift: { changes: [] }, baseline_accepted: { by: 'ops' } },
        })
      s.insert(acceptance(at(9), 'later'))
      s.insert(acceptance(at(8), 'earlier'))
      s.insert(
        makeRecord({ timestamp: at(7), record_kind: 'drift_event', policy_decision: 'tool_drift' }),
      )
      s.insert(makeRecord({ timestamp: at(6) }))
      const rows = s.listBaselineAcceptances()
      expect(rows.map((row) => [row.timestamp, row.tool_name])).toEqual([
        [at(8), 'earlier'],
        [at(9), 'later'],
      ])
      expect(rows.every((row) => row.policy_decision === 'baseline_accepted')).toBe(true)
    } finally {
      s.close()
    }
  })

  it('reads the largest limiter window snapshotted in the selected epoch', () => {
    const s = createStore()
    try {
      s.insert(
        makeRecord({
          timestamp: at(0),
          config_sha256: A,
          evidence_chain: {
            rate_limit: { allowed: true, current: 1, limit: 5, window_ms: 3_600_000 },
          },
        }),
      )
      s.insert(
        makeRecord({
          timestamp: at(1),
          config_sha256: A,
          evidence_chain: {
            spend_limit: { allowed: true, current_spend: 1, window_ms: 7_200_000 },
          },
        }),
      )
      s.insert(makeRecord({ timestamp: at(2), config_sha256: A, evidence_chain: null }))
      s.insert(
        makeRecord({
          timestamp: at(3),
          config_sha256: B,
          evidence_chain: { rate_limit: { window_ms: 86_400_000 } },
        }),
      )
      expect(s.maxSnapshotWindowMs({ configSha256: A })).toBe(7_200_000)
      expect(s.maxSnapshotWindowMs({ configSha256: B })).toBe(86_400_000)
      expect(s.maxSnapshotWindowMs({ configSha256: null })).toBe(0)
      expect(s.maxSnapshotWindowMs({})).toBe(86_400_000)
      expect(s.maxSnapshotWindowMs({ from: at(1), to: at(2) })).toBe(7_200_000)
    } finally {
      s.close()
    }
  })
})

// ---------------------------------------------------------------------------
// Policy simulation records (issue #490)
// ---------------------------------------------------------------------------

describe('policy_simulation records and the aggregates (issue #490)', () => {
  const HOUR = 3_600_000
  const DAY = 24 * HOUR
  const HASH_A = 'a'.repeat(64)
  const HASH_B = 'b'.repeat(64)
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString()

  /** A simulation record in the store's own shape, stamped with the candidate's hash. */
  function simulationRecord(hash: string, tool = 'helio.candidate.yaml'): InsertRecord {
    return makeRecord({
      tool_name: tool,
      tool_input: {},
      policy_decision: 'policy_simulation',
      block_reason: null,
      record_kind: 'policy_simulation',
      origin: 'operator',
      upstream_response: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
      evidence_chain: { policy_simulation: { candidate_sha256: hash } },
      config_sha256: hash,
    })
  }

  it('keeps the record in total and per_hour and out of every decision aggregate', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ tool_name: 'get_weather' }))
      s.insert(makeRecord({ tool_name: 'send_email' }))
      s.insert(
        makeRecord({
          tool_name: 'delete_record',
          policy_decision: 'deny',
          block_reason: 'policy_denied',
        }),
      )
      s.insert(simulationRecord(HASH_B))
      const stats = s.aggregate()
      expect(stats.total).toBe(4)
      expect(stats.allowed_total).toBe(2)
      expect(stats.blocked_total).toBe(1)
      expect(stats.dry_run_total).toBe(0)
      expect(stats.applied_total).toBe(3)
      expect(stats.by_decision.map((d) => d.decision)).not.toContain('policy_simulation')
      expect(stats.by_decision.reduce((sum, d) => sum + d.count, 0)).toBe(3)
      expect(stats.by_block_reason).toEqual([{ reason: 'policy_denied', count: 1 }])
      expect(stats.top_tools.map((t) => t.tool_name)).not.toContain('helio.candidate.yaml')
      expect(stats.per_hour.reduce((sum, b) => sum + b.count, 0)).toBe(4)
      const rows = s.list({ record_kind: 'policy_simulation' })
      expect(rows.total).toBe(1)
      expect(rows.records[0]?.tool_name).toBe('helio.candidate.yaml')
    } finally {
      s.close()
    }
  })

  it('does not count the record in the persisted summary or the activation window', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ tool_name: 'get_weather' }))
      s.insert(simulationRecord(HASH_B))
      const since = ago(4 * HOUR)
      expect(s.persistedSummary(since).calls).toBe(1)
      const window = s.activationWindow(since)
      expect(window.permitted).toBe(1)
      expect(window.blocked).toBe(0)
      expect(window.reloads_recorded).toBe(0)
      expect(window.reloads_applied).toBe(0)
    } finally {
      s.close()
    }
  })

  it('ignores a simulation record newer than the last call for the last-policy-write seek', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ config_sha256: HASH_A }), ago(2 * DAY))
      s.insert(simulationRecord(HASH_B), ago(1 * DAY))
      expect(s.activationTimeline().newest_record_hash).toEqual({ hash: HASH_A })
    } finally {
      s.close()
    }
  })

  it('answers no record for the last-policy-write seek when only a simulation record exists', () => {
    const s = createStore()
    try {
      s.insert(simulationRecord(HASH_B))
      expect(s.activationTimeline().newest_record_hash).toBeNull()
    } finally {
      s.close()
    }
  })

  it('counts the rows the open purged and reports zero when nothing was older than retention', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helio-purged-at-open-'))
    const path = join(dir, 'audit.db')
    try {
      const fresh = new AuditStore({
        path,
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })
      try {
        expect(fresh.purgedAtOpen).toBe(0)
        fresh.insert(makeRecord(), ago(100 * DAY))
        fresh.insert(makeRecord(), ago(100 * DAY))
        fresh.insert(makeRecord(), ago(100 * DAY))
        fresh.insert(makeRecord(), ago(1 * DAY))
      } finally {
        fresh.close()
      }
      const reopened = new AuditStore({
        path,
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })
      try {
        expect(reopened.purgedAtOpen).toBe(3)
        expect(reopened.count()).toBe(1)
      } finally {
        reopened.close()
      }
      const again = new AuditStore({
        path,
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })
      try {
        expect(again.purgedAtOpen).toBe(0)
      } finally {
        again.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// Policy generation records (issue #522)
// ---------------------------------------------------------------------------

describe('policy_generation records and the aggregates (issue #522)', () => {
  const HOUR = 3_600_000
  const DAY = 24 * HOUR
  const HASH_A = 'a'.repeat(64)
  const HASH_C = 'c'.repeat(64)
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString()

  /** A generation record in the store's own shape; `hash` null when no candidate was written. */
  function generationRecord(hash: string | null, tool = 'helio.candidate.yaml'): InsertRecord {
    return makeRecord({
      tool_name: tool,
      tool_input: {},
      policy_decision: 'policy_generation',
      block_reason: null,
      record_kind: 'policy_generation',
      origin: 'operator',
      upstream_response: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
      evidence_chain: { policy_generation: { candidate_sha256: hash } },
      config_sha256: hash,
    })
  }

  it('keeps the record in total and per_hour and out of every decision aggregate', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ tool_name: 'get_weather' }))
      s.insert(makeRecord({ tool_name: 'send_email' }))
      s.insert(
        makeRecord({
          tool_name: 'delete_record',
          policy_decision: 'deny',
          block_reason: 'policy_denied',
        }),
      )
      s.insert(generationRecord(HASH_C))
      const stats = s.aggregate()
      expect(stats.total).toBe(4)
      expect(stats.allowed_total).toBe(2)
      expect(stats.blocked_total).toBe(1)
      expect(stats.dry_run_total).toBe(0)
      expect(stats.applied_total).toBe(3)
      expect(stats.by_decision.map((d) => d.decision)).not.toContain('policy_generation')
      expect(stats.by_decision.reduce((sum, d) => sum + d.count, 0)).toBe(3)
      expect(stats.by_block_reason).toEqual([{ reason: 'policy_denied', count: 1 }])
      expect(stats.top_tools.map((t) => t.tool_name)).not.toContain('helio.candidate.yaml')
      expect(stats.per_hour.reduce((sum, b) => sum + b.count, 0)).toBe(4)
      const rows = s.list({ record_kind: 'policy_generation' })
      expect(rows.total).toBe(1)
      expect(rows.records[0]?.tool_name).toBe('helio.candidate.yaml')
    } finally {
      s.close()
    }
  })

  it('does not count the record in the persisted summary or the activation window', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ tool_name: 'get_weather' }))
      s.insert(generationRecord(HASH_C))
      s.insert(generationRecord(null, '<policy_generation>'))
      const since = ago(4 * HOUR)
      expect(s.persistedSummary(since).calls).toBe(1)
      expect(s.persistedSummary(since).pairs).toHaveLength(1)
      const window = s.activationWindow(since)
      expect(window.permitted).toBe(1)
      expect(window.blocked).toBe(0)
      expect(window.reloads_recorded).toBe(0)
      expect(window.reloads_applied).toBe(0)
    } finally {
      s.close()
    }
  })

  it('ignores a hash-bearing generation record newer than the last call for the last-policy-write seek', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ config_sha256: HASH_A }), ago(2 * DAY))
      s.insert(generationRecord(HASH_C), ago(1 * DAY))
      expect(s.activationTimeline().newest_record_hash).toEqual({ hash: HASH_A })
    } finally {
      s.close()
    }
  })

  it('ignores a null-hashed generation record newer than the last call for the last-policy-write seek', () => {
    const s = createStore()
    try {
      s.insert(makeRecord({ config_sha256: HASH_A }), ago(2 * DAY))
      s.insert(generationRecord(null, '<policy_generation>'), ago(1 * DAY))
      expect(s.activationTimeline().newest_record_hash).toEqual({ hash: HASH_A })
    } finally {
      s.close()
    }
  })

  it('answers no record for the last-policy-write seek when only a generation record exists', () => {
    const s = createStore()
    try {
      s.insert(generationRecord(HASH_C))
      expect(s.activationTimeline().newest_record_hash).toBeNull()
    } finally {
      s.close()
    }
  })

  it('dates first_policy_generation from the earliest generation record by created_at', () => {
    const s = createStore()
    try {
      expect(s.activationTimeline().first_policy_generation).toBeNull()
      s.insert(makeRecord({ tool_name: 'get_weather' }), ago(5 * DAY))
      s.insert(generationRecord(HASH_C), ago(1 * DAY))
      expect(s.activationTimeline().first_policy_generation?.created_at.slice(0, 13)).toBe(
        ago(1 * DAY).slice(0, 13),
      )
      // A zero-rule run inserted later but dated earlier wins: created_at, not insert order.
      s.insert(generationRecord(null, '<policy_generation>'), ago(3 * DAY))
      expect(s.activationTimeline().first_policy_generation?.created_at.slice(0, 13)).toBe(
        ago(3 * DAY).slice(0, 13),
      )
    } finally {
      s.close()
    }
  })

  it('does not date first_policy_generation from a simulation record', () => {
    const s = createStore()
    try {
      s.insert(
        makeRecord({
          tool_name: 'helio.candidate.yaml',
          policy_decision: 'policy_simulation',
          record_kind: 'policy_simulation',
          origin: 'operator',
          config_sha256: HASH_C,
        }),
        ago(1 * DAY),
      )
      expect(s.activationTimeline().first_policy_generation).toBeNull()
    } finally {
      s.close()
    }
  })
})

// ---------------------------------------------------------------------------
// The reloads of a config epoch (issue #490)
// ---------------------------------------------------------------------------

describe('AuditStore.epochReloads (issue #490)', () => {
  const A = 'a'.repeat(64)
  const B = 'b'.repeat(64)
  /** `2026-07-10T12:00:00.000Z` plus `seconds`, as a stored ISO instant. */
  const at = (seconds: number): string =>
    new Date(Date.UTC(2026, 6, 10, 12, 0, 0) + seconds * 1000).toISOString()

  interface ReloadCounts {
    readonly rules: number
    readonly budgets: number
    readonly defaultAction: 'allow' | 'deny'
  }
  const ZERO: ReloadCounts = { rules: 0, budgets: 0, defaultAction: 'allow' }
  const FIVE: ReloadCounts = { rules: 5, budgets: 0, defaultAction: 'allow' }

  /** A tool call stamped with `hash`, inserted at `createdAt` (its own instant when absent). */
  function call(
    s: AuditStore,
    timestamp: string,
    hash: string | null,
    createdAt = timestamp,
    extra: Partial<InsertRecord> = {},
  ): void {
    s.insert(makeRecord({ timestamp, config_sha256: hash, session_id: 's-1', ...extra }), createdAt)
  }

  /** An applied reload to `hash`, inserted at `createdAt`, recording `counts` after. */
  function reload(
    s: AuditStore,
    timestamp: string,
    hash: string,
    counts: ReloadCounts = ZERO,
    createdAt = timestamp,
  ): string {
    return s.insert(
      makeRecord({
        timestamp,
        tool_name: 'helio.yaml',
        tool_input: {},
        policy_decision: 'policy_reload',
        block_reason: null,
        record_kind: 'policy_reload',
        origin: 'config',
        upstream_response: null,
        upstream_http_status: null,
        upstream_latency_ms: null,
        config_sha256: hash,
        evidence_chain: {
          policy_reload: {
            outcome: 'applied',
            config_path: '/etc/helio/helio.yaml',
            sha256_before: 'f'.repeat(64),
            sha256_after: hash,
            rule_count_before: 0,
            rule_count_after: counts.rules,
            default_action_before: 'allow',
            default_action_after: counts.defaultAction,
            budget_count_before: 0,
            budget_count_after: counts.budgets,
            rules_removed: [],
            restart_required_paths: [],
            error: null,
          },
        },
      }),
      createdAt,
    )
  }

  /** A refused reload (the proxy stays on `hash`), inserted at its own instant. */
  function refusedReload(s: AuditStore, timestamp: string, hash: string): string {
    return s.insert(
      makeRecord({
        timestamp,
        tool_name: 'helio.yaml',
        tool_input: {},
        policy_decision: 'policy_reload',
        block_reason: 'rejected_invalid',
        record_kind: 'policy_reload',
        origin: 'config',
        upstream_response: null,
        upstream_http_status: null,
        upstream_latency_ms: null,
        config_sha256: hash,
        evidence_chain: { policy_reload: { outcome: 'rejected_invalid' } },
      }),
    )
  }

  function runs(s: AuditStore, filters: Parameters<AuditStore['listConfigEpochs']>[0] = {}) {
    return s.listConfigEpochs(filters)
  }

  function ids(records: ReadonlyArray<{ readonly id: string }>): string[] {
    return records.map((r) => r.id)
  }

  describe('the opener', () => {
    it('finds the applied reload to the run hash that precedes its first call', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        const opener = reload(s, at(10), B)
        call(s, at(20), B)
        call(s, at(30), B)
        const [runA, runB] = runs(s)
        const reloads = s.epochReloads(runB as ConfigEpochRun, runA)
        expect(reloads.opener?.id).toBe(opener)
        expect(ids(reloads.within)).toEqual([opener])
      } finally {
        s.close()
      }
    })

    it('keeps the opener when the run first row is a call in flight across the reload', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        const opener = reload(s, at(10), B)
        call(s, at(5), B, at(20))
        call(s, at(30), B)
        const [runA, runB] = runs(s)
        expect(runB?.first_timestamp).toBe(at(5))
        expect(s.epochReloads(runB as ConfigEpochRun, runA).opener?.id).toBe(opener)
      } finally {
        s.close()
      }
    })

    it('keeps the opener when one batched flush stamped the reload and a late call alike', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        const opener = reload(s, at(10), B, ZERO, at(40))
        call(s, at(5), B, at(40))
        call(s, at(30), B, at(40))
        const [runA, runB] = runs(s)
        expect(s.epochReloads(runB as ConfigEpochRun, runA).opener?.id).toBe(opener)
      } finally {
        s.close()
      }
    })

    it('keeps the opener when every call of the run was in flight', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        const opener = reload(s, at(10), B)
        call(s, at(5), B, at(20))
        call(s, at(6), B, at(21))
        const [runA, runB] = runs(s)
        expect(s.epochReloads(runB as ConfigEpochRun, runA).opener?.id).toBe(opener)
      } finally {
        s.close()
      }
    })

    it('finds no opener when a genuine row of the run precedes every reload to its hash', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        call(s, at(5), B)
        const later = reload(s, at(10), B, FIVE)
        call(s, at(20), B)
        const [runA, runB] = runs(s)
        const reloads = s.epochReloads(runB as ConfigEpochRun, runA)
        expect(reloads.opener).toBeUndefined()
        expect(ids(reloads.within)).toEqual([later])
      } finally {
        s.close()
      }
    })

    it('finds the opener on a same-millisecond tie through the previous run last rowid', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        call(s, at(10), A)
        const opener = reload(s, at(10), B)
        call(s, at(10), B)
        call(s, at(20), B)
        const [runA, runB] = runs(s)
        expect(runA?.last_timestamp).toBe(at(10))
        expect(runB?.first_timestamp).toBe(at(10))
        expect(s.epochReloads(runB as ConfigEpochRun, runA).opener?.id).toBe(opener)
      } finally {
        s.close()
      }
    })

    it('finds the opener among four rows at one instant by the previous run own last rowid, not the hash largest', () => {
      const s = createStore()
      try {
        for (let i = 1; i <= 9; i++) call(s, at(0), B)
        call(s, at(10), B)
        const opener = reload(s, at(10), A)
        call(s, at(10), A)
        call(s, at(10), B)
        const listed = runs(s)
        expect(listed.map((r) => [r.config_sha256, r.first_rowid, r.last_rowid])).toEqual([
          [B, 1, 10],
          [A, 12, 12],
          [B, 13, 13],
        ])
        const [runB1, runA] = listed
        expect(s.epochReloads(runA as ConfigEpochRun, runB1).opener?.id).toBe(opener)
      } finally {
        s.close()
      }
    })

    it('ignores a refused reload between the opener and the first call', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        const opener = reload(s, at(10), B)
        refusedReload(s, at(15), B)
        call(s, at(20), B)
        const [runA, runB] = runs(s)
        const reloads = s.epochReloads(runB as ConfigEpochRun, runA)
        expect(reloads.opener?.id).toBe(opener)
        expect(ids(reloads.within)).toEqual([opener])
      } finally {
        s.close()
      }
    })

    it('gives each run of a rollback its own opener', () => {
      const s = createStore()
      try {
        const first = reload(s, at(0), A)
        call(s, at(10), A)
        reload(s, at(20), B)
        call(s, at(30), B)
        const second = reload(s, at(40), A, FIVE)
        call(s, at(50), A)
        const [runA1, runB, runA2] = runs(s)
        expect(s.epochReloads(runA1 as ConfigEpochRun, undefined, runB).opener?.id).toBe(first)
        expect(s.epochReloads(runA2 as ConfigEpochRun, runB).opener?.id).toBe(second)
        expect(ids(s.epochReloads(runA1 as ConfigEpochRun, undefined, runB).within)).toEqual([
          first,
        ])
      } finally {
        s.close()
      }
    })

    it('finds the oldest of 1,001 reloads to the run hash as the opener, uncapped', () => {
      const s = createStore()
      try {
        const opener = reload(s, at(0), B)
        call(s, at(10), B)
        for (let i = 0; i < 1000; i++) reload(s, at(20 + i), B)
        const [runB] = runs(s)
        const reloads = s.epochReloads(runB as ConfigEpochRun)
        expect(reloads.opener?.id).toBe(opener)
        expect(reloads.within).toHaveLength(1001)
        expect(reloads.within[0]?.id).toBe(opener)
      } finally {
        s.close()
      }
    })

    it('gives a null-hash run no opener and no reload', () => {
      const s = createStore()
      try {
        reload(s, at(0), B)
        call(s, at(10), null)
        const [runNull] = runs(s)
        expect(runNull?.config_sha256).toBeNull()
        expect(s.epochReloads(runNull as ConfigEpochRun)).toEqual({ opener: undefined, within: [] })
      } finally {
        s.close()
      }
    })

    it('reads by hash and position, so a filter that left the run first row out changes nothing', () => {
      const s = createStore()
      try {
        const opener = reload(s, at(0), B)
        call(s, at(10), B, at(10), { upstream: 'crm' })
        call(s, at(20), B, at(20), { upstream: 'billing' })
        const [runB] = runs(s, { upstream: 'billing' })
        expect(runB?.first_timestamp).toBe(at(20))
        expect(s.epochReloads(runB as ConfigEpochRun).opener?.id).toBe(opener)
      } finally {
        s.close()
      }
    })

    it('does not mistake a reload the filter hid a genuine predecessor of for the opener', () => {
      const s = createStore()
      try {
        const opener = reload(s, at(0), B)
        call(s, at(10), B, at(10), { upstream: 'crm' })
        const resave = reload(s, at(15), B, FIVE)
        call(s, at(20), B, at(20), { upstream: 'billing' })
        const [runB] = runs(s, { upstream: 'billing' })
        const reloads = s.epochReloads(runB as ConfigEpochRun)
        expect(reloads.opener?.id).toBe(opener)
        expect(ids(reloads.within)).toEqual([opener, resave])
      } finally {
        s.close()
      }
    })
  })

  describe('within', () => {
    it('holds the rollback reload of a run the filter merged, with no opener', () => {
      const s = createStore()
      try {
        call(s, at(0), A, at(0), { upstream: 'billing' })
        reload(s, at(10), B)
        call(s, at(20), B, at(20), { upstream: 'crm' })
        const rollback = reload(s, at(30), A, FIVE)
        call(s, at(40), A, at(40), { upstream: 'billing' })
        const listed = runs(s, { upstream: 'billing' })
        expect(listed).toHaveLength(1)
        const reloads = s.epochReloads(listed[0] as ConfigEpochRun)
        expect(reloads.opener).toBeUndefined()
        expect(ids(reloads.within)).toEqual([rollback])
      } finally {
        s.close()
      }
    })

    it('holds a same-hash reload that landed after the run last call and before the next run', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        call(s, at(10), A)
        const resave = reload(s, at(20), A, FIVE)
        reload(s, at(25), B)
        call(s, at(30), B)
        const [runA, runB] = runs(s)
        const reloads = s.epochReloads(runA as ConfigEpochRun, undefined, runB)
        expect(reloads.opener).toBeUndefined()
        expect(ids(reloads.within)).toEqual([resave])
      } finally {
        s.close()
      }
    })

    it('has no upper bound on the last run', () => {
      const s = createStore()
      try {
        const opener = reload(s, at(0), A)
        call(s, at(10), A)
        const resave = reload(s, at(20), A, FIVE)
        const [runA] = runs(s)
        expect(ids(s.epochReloads(runA as ConfigEpochRun).within)).toEqual([opener, resave])
      } finally {
        s.close()
      }
    })

    it('keeps a resave at the next run first instant with an earlier rowid, through the next run first rowid', () => {
      const s = createStore()
      try {
        for (let i = 1; i <= 9; i++) call(s, at(0), A)
        call(s, at(10), A)
        const resave = reload(s, at(20), A, FIVE)
        call(s, at(20), B)
        const [runA, runB] = runs(s)
        expect(runA?.last_rowid).toBe(10)
        expect(runB?.first_rowid).toBe(12)
        const reloads = s.epochReloads(runA as ConfigEpochRun, undefined, runB)
        expect(ids(reloads.within)).toEqual([resave])
        expect(ids(s.epochReloads(runB as ConfigEpochRun, runA).within)).toEqual([])
      } finally {
        s.close()
      }
    })

    it('leaves out a reload of the run hash at or after the next run first row', () => {
      const s = createStore()
      try {
        call(s, at(0), A)
        reload(s, at(10), B)
        call(s, at(20), B)
        reload(s, at(20), A, FIVE)
        reload(s, at(30), A, FIVE)
        const [runA, runB] = runs(s)
        expect(s.epochReloads(runA as ConfigEpochRun, undefined, runB).within).toEqual([])
      } finally {
        s.close()
      }
    })

    it('is empty for a run with no reload between its neighbors', () => {
      const s = createStore()
      try {
        reload(s, at(0), A)
        call(s, at(10), A)
        reload(s, at(20), B)
        call(s, at(30), B)
        reload(s, at(40), A)
        call(s, at(50), A)
        call(s, at(60), B)
        const listed = runs(s)
        expect(listed).toHaveLength(4)
        expect(s.epochReloads(listed[3] as ConfigEpochRun, listed[2]).within).toEqual([])
        expect(s.epochReloads(listed[3] as ConfigEpochRun, listed[2]).opener).toBeUndefined()
      } finally {
        s.close()
      }
    })

    it('does not list a refused reload inside the span', () => {
      const s = createStore()
      try {
        const opener = reload(s, at(0), A)
        call(s, at(10), A)
        refusedReload(s, at(15), A)
        call(s, at(20), A)
        const [runA] = runs(s)
        expect(ids(s.epochReloads(runA as ConfigEpochRun).within)).toEqual([opener])
      } finally {
        s.close()
      }
    })

    it('lists the reloads oldest first, the opener among them', () => {
      const s = createStore()
      try {
        const opener = reload(s, at(0), A)
        call(s, at(10), A)
        const second = reload(s, at(20), A)
        const third = reload(s, at(30), A)
        const [runA] = runs(s)
        const reloads = s.epochReloads(runA as ConfigEpochRun)
        expect(reloads.opener?.id).toBe(opener)
        expect(ids(reloads.within)).toEqual([opener, second, third])
      } finally {
        s.close()
      }
    })
  })
})
