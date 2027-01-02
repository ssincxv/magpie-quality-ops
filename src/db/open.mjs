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
    withWrite(db,()=>{
      if(!db.query('PRAGMA table_info(app_state)').all().some(column=>column.name==='routing_rev')){
        db.exec(`ALTER TABLE app_state ADD COLUMN routing_rev INTEGER NOT NULL DEFAULT 1;
          UPDATE app_state SET routing_rev=config_rev;
          ALTER TABLE route_actions ADD COLUMN routing_rev INTEGER;
          ALTER TABLE route_actions ADD COLUMN dispatch_reason TEXT;`);
      }
    });
    if(!db.query('PRAGMA table_info(accounts)').all().some(column=>column.name==='override_until'))db.exec('ALTER TABLE accounts ADD COLUMN override_until INTEGER');
    db.exec(`CREATE TABLE IF NOT EXISTS single_standbys(scope TEXT PRIMARY KEY REFERENCES single_scope_state(scope) ON DELETE CASCADE, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS quota_rejections(account_key TEXT PRIMARY KEY,until_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS reset_boundaries(account_key TEXT PRIMARY KEY,used_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS warmups(
      account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 0, five_at INTEGER, week_at INTEGER, checked_at INTEGER, sent_at INTEGER, result TEXT
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS probe_monitor(
      account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      model TEXT NOT NULL, last_at INTEGER, score INTEGER, data TEXT NOT NULL CHECK(json_valid(data))
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS single_scope_state(scope TEXT PRIMARY KEY,current_key TEXT,initial INTEGER NOT NULL DEFAULT 1) STRICT;
      CREATE TABLE IF NOT EXISTS single_quota_retries(
        scope TEXT NOT NULL REFERENCES single_scope_state(scope) ON DELETE CASCADE,
        source_key TEXT NOT NULL,account_key TEXT NOT NULL,preparing INTEGER NOT NULL,
        PRIMARY KEY(scope,account_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS single_failovers(
        scope TEXT PRIMARY KEY REFERENCES single_scope_state(scope) ON DELETE CASCADE,
        source_key TEXT NOT NULL, started INTEGER NOT NULL, verified_key TEXT, config_rev INTEGER, intent_rev INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS single_exhausted(singleton INTEGER PRIMARY KEY CHECK(singleton=1),checked_at INTEGER NOT NULL,revision INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS quota_trials(
        subject TEXT NOT NULL,kind TEXT NOT NULL,reset_at INTEGER NOT NULL,observed INTEGER NOT NULL,
        state TEXT NOT NULL,data TEXT NOT NULL CHECK(json_valid(data)),PRIMARY KEY(subject,kind,reset_at)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS quota_trial_observed ON quota_trials(observed);
      CREATE INDEX IF NOT EXISTS quota_trial_report ON quota_trials(state,kind,observed) WHERE state!='open';
      CREATE INDEX IF NOT EXISTS quota_trial_open ON quota_trials(reset_at) WHERE state='open';
      CREATE INDEX IF NOT EXISTS quota_trial_latest ON quota_trials(subject,kind,observed DESC);
      CREATE TABLE IF NOT EXISTS single_scope_parked(scope TEXT NOT NULL,account_key TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
        PRIMARY KEY(scope,account_key)) STRICT;`);
    withWrite(db,()=>{
      const failoverColumns=new Set(db.query('PRAGMA table_info(single_failovers)').all().map(column=>column.name));
      if(!failoverColumns.has('verified_at'))db.exec('ALTER TABLE single_failovers ADD COLUMN verified_at INTEGER');
      const columns=new Set(db.query('PRAGMA table_info(probe_monitor)').all().map(column=>column.name));
      if(!columns.has('sample_at')){
        db.exec(`ALTER TABLE probe_monitor ADD COLUMN sample_at INTEGER;
          UPDATE probe_monitor SET sample_at=(SELECT max(json_extract(value,'$.at')) FROM json_each(probe_monitor.data,'$.samples'))`);
      }
      if(!columns.has('dog_at')){
        db.exec(`ALTER TABLE probe_monitor ADD COLUMN dog_at INTEGER;
          ALTER TABLE probe_monitor ADD COLUMN ciallo_at INTEGER;
          UPDATE probe_monitor SET dog_at=last_at,
            ciallo_at=coalesce(json_extract(data,'$.lastCiallo'),json_extract(data,'$.firstAt'),last_at)`);
      }
      db.exec("UPDATE probe_monitor SET score=NULL WHERE score IS NOT NULL AND json_extract(data,'$.scoring') IS NOT 2");
      const tables=new Set(db.query("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row=>row.name));
      if(tables.has('single_state')){
        const legacy=db.query('SELECT current_key,initial FROM single_state WHERE id=1').get();
        if(legacy?.current_key){
          const scope=db.query('SELECT CAST(group_id AS TEXT) AS scope FROM group_members WHERE account_key=?').get(legacy.current_key)?.scope??'';
          db.query('INSERT OR IGNORE INTO single_scope_state(scope,current_key,initial) VALUES(?,?,?)').run(scope,legacy.current_key,legacy.initial);
        }
      }
      if(tables.has('single_parked')){
        db.exec(`INSERT OR IGNORE INTO single_scope_parked(scope,account_key)
          SELECT coalesce((SELECT CAST(group_id AS TEXT) FROM group_members WHERE account_key=p.account_key),''),p.account_key FROM single_parked p`);
      }
      if(tables.has('single_state'))db.exec('DROP TABLE single_state');
      if(tables.has('single_parked'))db.exec('DROP TABLE single_parked');
    });
    db.exec(`CREATE TABLE IF NOT EXISTS single_switch_stops(
      stop_id TEXT PRIMARY KEY REFERENCES route_actions(action_id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES route_actions(action_id) ON DELETE CASCADE,
      scope TEXT NOT NULL
    ) STRICT`);
    db.exec('CREATE TABLE IF NOT EXISTS detection_sessions(session TEXT PRIMARY KEY,expires_at INTEGER NOT NULL) STRICT');
    db.exec(`CREATE TABLE IF NOT EXISTS gateway_refs(
      account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,plan TEXT,ref TEXT
    ) STRICT`);
    withWrite(db,()=>{
      if(!db.query('PRAGMA table_info(monitor_groups)').all().some(column=>column.name==='profiles')){
        db.exec("ALTER TABLE monitor_groups ADD COLUMN profiles TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(profiles))");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS subscriptions(
        account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
        plan TEXT NOT NULL,tier TEXT NOT NULL,previous TEXT,pending INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS history_plans(
        run_id TEXT PRIMARY KEY REFERENCES history(run_id) ON DELETE CASCADE,plan TEXT NOT NULL
      ) STRICT`);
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
    db.exec("CREATE INDEX IF NOT EXISTS jobs_active_account ON jobs(account_key,mode,state) WHERE state='queued' OR state='running'");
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
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS quality_cycles(
      account_key TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
      failures INTEGER NOT NULL CHECK(failures>=0), phase TEXT NOT NULL CHECK(phase IN ('healthy','degraded','retry','pending')),
      finished_at INTEGER NOT NULL,blocker TEXT CHECK(blocker IN ('login','quota','limit')),rest_started_at INTEGER
    ) STRICT`);
    if(!db.query('PRAGMA table_info(quality_cycles)').all().some(column=>column.name==='rest_started_at')){
      db.exec('ALTER TABLE quality_cycles ADD COLUMN rest_started_at INTEGER');
    }
    if(!db.query('PRAGMA table_info(quality_cycles)').all().some(column=>column.name==='activated_at')){
      db.exec('ALTER TABLE quality_cycles ADD COLUMN activated_at INTEGER');
    }
    db.exec(`INSERT OR IGNORE INTO quality_cycles(account_key,failures,phase,finished_at)
      SELECT c.account_key,1,'degraded',c.failed_at FROM recovery_checks c JOIN holds h USING(account_key) WHERE h.reason='quality'`);
    db.exec("DROP INDEX IF EXISTS quality_jobs_completed; CREATE INDEX IF NOT EXISTS jobs_completed ON jobs(account_key,finished_at DESC) WHERE state='done'");
    db.exec("CREATE INDEX IF NOT EXISTS recovery_jobs_pending ON jobs(dedupe_key) WHERE state IN ('queued','running') AND dedupe_key GLOB 'recovery:*'");
    db.exec(`CREATE INDEX IF NOT EXISTS action_latest_enable ON route_actions(account_key,intent_rev,created_at) WHERE desired_on=1;
      CREATE INDEX IF NOT EXISTS action_pending ON route_actions(account_key) WHERE status IN ('queued','prepared','sent','uncertain');
      CREATE INDEX IF NOT EXISTS action_retry ON route_actions(account_key,created_at) WHERE status IN ('refused','conflict');
      CREATE INDEX IF NOT EXISTS action_inflight ON route_actions(status) WHERE status='prepared' OR status='sent' OR status='uncertain';
      CREATE INDEX IF NOT EXISTS history_hidden ON history(deleted_by) WHERE deleted_by IS NOT NULL;
      CREATE INDEX IF NOT EXISTS picture_hidden ON pictures(deleted_by) WHERE deleted_by IS NOT NULL;
      CREATE INDEX IF NOT EXISTS picture_age ON pictures(captured_at);
      CREATE TEMP TABLE picture_checked(cap INTEGER,version INTEGER);
      CREATE TEMP TABLE picture_dirty(account_key TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TRIGGER picture_added AFTER INSERT ON main.pictures WHEN NEW.deleted_by IS NULL BEGIN
        INSERT OR IGNORE INTO picture_dirty VALUES(NEW.account_key);
      END;
      CREATE TEMP TRIGGER picture_restored AFTER UPDATE OF deleted_by,account_key ON main.pictures WHEN NEW.deleted_by IS NULL BEGIN
        INSERT OR IGNORE INTO picture_dirty VALUES(NEW.account_key);
      END;
      CREATE INDEX IF NOT EXISTS picture_run ON pictures(run_id) WHERE run_id IS NOT NULL;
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
