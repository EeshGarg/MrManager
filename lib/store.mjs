// SQLite store with ordered, versioned migrations. A backup is taken before any schema change.
import {DatabaseSync} from 'node:sqlite'
import {copyFileSync, existsSync, mkdirSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {SCHEMA_VERSION} from './paths.mjs'
import {MIGRATION_SQL as FORECAST_SQL} from './forecast.mjs'
import {MIGRATION_SQL as MRLAN_SQL, MIGRATION_SQL_V5 as MRLAN_V5_SQL, MIGRATION_SQL_EXCEPTIONS as MRLAN_EXCEPTIONS_SQL, MIGRATION_SQL_PROJECT_SCOPED as MRLAN_SCOPED_SQL} from './mrlan.mjs'
import {MIGRATION_SQL as LEASES_SQL, MIGRATION_SQL_V3 as LEASES_V3_SQL, MIGRATION_SQL_V4 as LEASES_V4_SQL, MIGRATION_SQL_V5 as LEASES_V5_SQL} from './leases.mjs'
import {MIGRATION_SQL as WORKQUEUE_SQL} from './workqueue.mjs'
import {MIGRATION_SQL as LEGISLATURE_SQL} from './legislature.mjs'
import {MIGRATION_SQL as COMPUTE_QUEUE_SQL} from './computesched.mjs'
import {MIGRATION_SQL_ASSIGNMENTS, MIGRATION_SQL_PAID_FLAGS} from './assignments.mjs'

export const MIGRATIONS = [
  null,
  `CREATE TABLE projects(id TEXT PRIMARY KEY, root TEXT NOT NULL, remote TEXT, status TEXT NOT NULL,
     weight INTEGER NOT NULL DEFAULT 10, floor INTEGER NOT NULL DEFAULT 0, key_hash TEXT, created INTEGER, updated INTEGER, last_active INTEGER);
   CREATE TABLE memberships(project TEXT, pool TEXT, joined INTEGER, PRIMARY KEY(project,pool));
   CREATE TABLE sessions(project TEXT, id TEXT, pool TEXT, worktree TEXT, client TEXT, started INTEGER, seen INTEGER, ended INTEGER, PRIMARY KEY(project,id));
   CREATE TABLE councils(pool TEXT, epoch INTEGER, state TEXT NOT NULL, PRIMARY KEY(pool,epoch));
   CREATE TABLE events(project TEXT, id TEXT, t INTEGER, pool TEXT, kind TEXT, tokens INTEGER, tasks INTEGER,
     input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_write INTEGER, code TEXT, source TEXT, PRIMARY KEY(project,id));
   CREATE TABLE telemetry(pool TEXT, win TEXT, used REAL, captured INTEGER, resets INTEGER, PRIMARY KEY(pool,win,captured));
   CREATE TABLE checkpoints(project TEXT, id TEXT, t INTEGER, label TEXT, summary TEXT, next TEXT, PRIMARY KEY(project,id));
   CREATE TABLE idempotency(token TEXT, key TEXT, op TEXT, response TEXT, t INTEGER, PRIMARY KEY(token,key));
   CREATE TABLE audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, actor TEXT, op TEXT, request_id TEXT, detail TEXT);
   CREATE TABLE ops_stats(epoch INTEGER, pool TEXT, op TEXT, n INTEGER, bytes INTEGER, PRIMARY KEY(epoch,pool,op));`,
  // v2: forecast accuracy, MrLAN compute pool, local execution leases, and session kind (NULL = AI session; 'keeper' = enrollment keeper).
  [FORECAST_SQL, MRLAN_SQL, LEASES_SQL, WORKQUEUE_SQL, `ALTER TABLE sessions ADD COLUMN kind TEXT;
   UPDATE sessions SET kind='keeper' WHERE client='keeper' OR id LIKE 'keeper-%';`].join('\n'),
  // v3: lease observation layer (records every admission decision; advisory evidence only).
  LEASES_V3_SQL,
  // v4: browser-automation hold (default ON) and lease class (P0 Windows account-lockout incident).
  LEASES_V4_SQL,
  // v5: remote job evidence ledger (MrLAN dispatch measurements).
  MRLAN_V5_SQL,
  // v6: compartment-safe council deliberation: per-project authorization of which structured basis fields other projects may see (default none).
  `CREATE TABLE IF NOT EXISTS council_metadata_policy(project TEXT PRIMARY KEY, fields TEXT NOT NULL, updated INTEGER);`,
  // v7: dated one-time worker availability exceptions (owner-set; never widen the permanent schedule outside their window).
  MRLAN_EXCEPTIONS_SQL,
  // v8 (mrlan_project_scoped_job_key): active-lease uniqueness per (project, job_key), closing the cross-project job_key existence oracle.
  MRLAN_SCOPED_SQL,
  // v9: 15-minute legislature: append-only, hash-chained leg_records (UPDATE/DELETE refused by triggers) and the durable leg_inbox.
  LEGISLATURE_SQL,
  // v10: deterministic compute queue and scheduler settings (automatic dispatch; owner switch default off).
  COMPUTE_QUEUE_SQL,
  // v11: remote-engineering providers and the durable assignment registry (lib/assignments.mjs). Self-contained.
  MIGRATION_SQL_ASSIGNMENTS,
  // v12: per-assignment paid-usage flags (project-reported evidence; owner review), replacing the unauthenticated provider-wide flip.
  MIGRATION_SQL_PAID_FLAGS,
  // v13: per-project, expiring, owner-set exemptions from the global browser hold (revoked whenever the hold is switched on).
  LEASES_V5_SQL,
]

export function schemaVersion(db) { return db.prepare('PRAGMA user_version').get().user_version }

export function open(paths, {migrate = true} = {}) {
  mkdirSync(paths.data, {recursive: true})
  const fresh = !existsSync(paths.db)
  // Fail closed: a 0-byte file (crash or disk-full artefact) must never be silently re-initialised.
  if (!fresh && statSync(paths.db).size === 0) throw Object.assign(Error('database file is empty (possible corruption); restore a backup from the data folder or move it aside'), {code: 'E_CONFLICT'})
  const db = new DatabaseSync(paths.db)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
  const v = schemaVersion(db)
  if (!fresh && v === 0 && db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n > 0) {
    db.close(); throw Object.assign(Error('database has tables but no Mr. Manager schema version; refusing to migrate over it'), {code: 'E_CONFLICT'})
  }
  if (v > SCHEMA_VERSION) { db.close(); throw Object.assign(Error(`database schema ${v} is newer than this build (${SCHEMA_VERSION}); use mr rollback or upgrade`), {code: 'E_CONFLICT'}) }
  if (migrate && v < SCHEMA_VERSION) {
    if (!fresh) backup(paths, db, `pre-v${SCHEMA_VERSION}`)
    for (let i = v + 1; i <= SCHEMA_VERSION; i++) {
      db.exec('BEGIN IMMEDIATE')
      try { db.exec(MIGRATIONS[i]); db.exec(`PRAGMA user_version=${i}`); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e }
    }
  }
  return db
}

export function backup(paths, db, tag) {
  mkdirSync(paths.backups, {recursive: true})
  const file = join(paths.backups, `manager-${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}.sqlite`)
  // VACUUM INTO captures committed WAL content; a raw file copy would not.
  const own = !db && existsSync(paths.db)
  if (own) db = new DatabaseSync(paths.db)
  try { if (db) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`) } finally { if (own) db.close() }
  return file
}
