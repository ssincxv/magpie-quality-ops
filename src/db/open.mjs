import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { migrate } from './migrate.mjs';

export function withWrite(db, operation) {
  return db.transaction(() => {
    const result = operation();
    if (result && typeof result.then === 'function') throw Error('async_db_transaction');
    return result;
  }).immediate();
}

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), {recursive:true, mode:0o700});
  const db = new Database(path, {create:true, strict:true});
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
    migrate(db,path);
    db.exec('CREATE TABLE IF NOT EXISTS detection_sessions(session TEXT PRIMARY KEY,expires_at INTEGER NOT NULL) STRICT');
    withWrite(db,()=>{
      if(!db.query('PRAGMA table_info(accounts)').all().some(column=>column.name==='host_reserve')){
        db.exec('ALTER TABLE accounts ADD COLUMN host_reserve INTEGER NOT NULL DEFAULT 0 CHECK(host_reserve IN (0,1))');
      }
    });
    db.exec(`CREATE TABLE IF NOT EXISTS recovery_checks(account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      failed_at INTEGER NOT NULL, checked_at INTEGER) STRICT;
      INSERT INTO recovery_checks(account_key,failed_at)
      SELECT h.account_key,coalesce((SELECT max(finished_at) FROM history WHERE account_key=h.account_key AND category='fail' AND mode<>'html' AND finished_at>=h.since_at),h.since_at)
      FROM holds h WHERE h.reason='quality' AND NOT EXISTS (SELECT 1 FROM recovery_checks c WHERE c.account_key=h.account_key);
      INSERT OR IGNORE INTO recovery_checks(account_key,failed_at)
      SELECT account_key,since_at FROM holds WHERE reason='baseline';`);
    db.exec('CREATE INDEX IF NOT EXISTS jobs_by_request ON jobs(request_id)');
    db.exec(`CREATE TABLE IF NOT EXISTS quality_observations(
      account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      started_at INTEGER NOT NULL, bucket_ms INTEGER NOT NULL CHECK(bucket_ms>0),
      last_bucket INTEGER NOT NULL, failures INTEGER NOT NULL CHECK(failures>0), next_at INTEGER NOT NULL,
      bucket_state TEXT CHECK(json_valid(bucket_state))
    ) STRICT`);
    withWrite(db,()=>{
      if(!db.query('PRAGMA table_info(quality_observations)').all().some(column=>column.name==='bucket_state')){
        db.exec('ALTER TABLE quality_observations ADD COLUMN bucket_state TEXT CHECK(json_valid(bucket_state))');
      }
    });
    db.exec(`CREATE TABLE IF NOT EXISTS stability_caps(
      account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      cap INTEGER NOT NULL CHECK(cap BETWEEN 1 AND 100), source TEXT NOT NULL CHECK(source IN ('manual','auto')),
      manual_at INTEGER NOT NULL, adjusted_window INTEGER, reason TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS stability_samples(
      account_key TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
      observed_at INTEGER NOT NULL, window_end INTEGER, used REAL, outcome TEXT NOT NULL,
      context_json TEXT NOT NULL CHECK(json_valid(context_json))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS stability_exposure(
      account_key TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
      window_end INTEGER NOT NULL, last_at INTEGER NOT NULL, requests INTEGER NOT NULL,
      PRIMARY KEY(account_key,window_end)
    ) STRICT`);
    withWrite(db,()=>{
      if(db.query('PRAGMA table_info(stability_samples)').all().some(column=>column.pk)){
        db.exec(`ALTER TABLE stability_samples RENAME TO stability_samples_old;
          CREATE TABLE stability_samples(
            account_key TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
            observed_at INTEGER NOT NULL, window_end INTEGER, used REAL, outcome TEXT NOT NULL,
            context_json TEXT NOT NULL CHECK(json_valid(context_json))
          ) STRICT;
          INSERT INTO stability_samples SELECT * FROM stability_samples_old ORDER BY rowid;
          DROP TABLE stability_samples_old;`);
      }
      db.exec('CREATE INDEX IF NOT EXISTS stability_by_time ON stability_samples(account_key,observed_at)');
    });
    db.exec(`CREATE TABLE IF NOT EXISTS quality_cycles(
      account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      failures INTEGER NOT NULL CHECK(failures>=0), phase TEXT NOT NULL CHECK(phase IN ('healthy','degraded','retry','pending')),
      finished_at INTEGER NOT NULL,blocker TEXT CHECK(blocker IN ('login','quota','limit')),rest_started_at INTEGER
    ) STRICT`);
    if(!db.query('PRAGMA table_info(quality_cycles)').all().some(column=>column.name==='rest_started_at')){
      db.exec('ALTER TABLE quality_cycles ADD COLUMN rest_started_at INTEGER');
    }
    db.exec(`INSERT OR IGNORE INTO quality_cycles(account_key,failures,phase,finished_at)
      SELECT c.account_key,1,'degraded',c.failed_at FROM recovery_checks c JOIN holds h USING(account_key) WHERE h.reason='quality'`);
    db.exec("DROP INDEX IF EXISTS quality_jobs_completed; CREATE INDEX IF NOT EXISTS jobs_completed ON jobs(account_key,finished_at DESC) WHERE state='done'");
    db.exec("CREATE INDEX IF NOT EXISTS recovery_jobs_pending ON jobs(dedupe_key) WHERE state IN ('queued','running') AND dedupe_key GLOB 'recovery:*'");
    db.exec(`CREATE INDEX IF NOT EXISTS action_latest_enable ON route_actions(account_key,intent_rev,created_at) WHERE desired_on=1;
      CREATE INDEX IF NOT EXISTS history_latest_scheduled ON history(finished_at DESC) WHERE source='scheduled' AND mode<>'html' AND deleted_by IS NULL;`);
    db.exec('CREATE TABLE IF NOT EXISTS retired_provider_rules(account_key TEXT PRIMARY KEY REFERENCES accounts(account_key)) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS fingerprint_exclusions(model TEXT PRIMARY KEY) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS fingerprint_bank(id INTEGER PRIMARY KEY CHECK(id=1),metadata TEXT NOT NULL,compressed BLOB NOT NULL) STRICT');
    db.exec(`CREATE TABLE IF NOT EXISTS fingerprint_versions(hash TEXT PRIMARY KEY,metadata TEXT NOT NULL,compressed BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS fingerprint_bindings(model TEXT PRIMARY KEY,hash TEXT NOT NULL REFERENCES fingerprint_versions(hash)) STRICT;
      CREATE TABLE IF NOT EXISTS fingerprint_catalog(id INTEGER PRIMARY KEY CHECK(id=1),metadata TEXT NOT NULL) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS account_speeds(account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      model TEXT NOT NULL,measured_at INTEGER NOT NULL,tps REAL NOT NULL CHECK(tps>0)) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS resting_events(account_key TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
      channel TEXT NOT NULL CHECK(channel IN ('direct','bps')),rule_rev INTEGER NOT NULL,policy_rev INTEGER NOT NULL,
      PRIMARY KEY(account_key,channel)) STRICT`);
    if (!db.query('SELECT config_rev, policy_rev FROM app_state WHERE singleton=1').get()) throw Error('invalid_schema');
    if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
