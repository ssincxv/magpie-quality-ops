import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import {defaults} from '../domain/settings.mjs';

const baseline=readFileSync(new URL('./001.sql',import.meta.url),'utf8');
const twoShotBudget=readFileSync(new URL('./002.sql',import.meta.url),'utf8');
const groupsSchema=readFileSync(new URL('./003.sql',import.meta.url),'utf8');
const tableNames=db=>db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row=>row.name);
const columns=(db,table)=>db.query(`PRAGMA table_info("${table}")`).all().map(row=>`${row.name}:${row.type}:${row.pk}:${row.notnull}`);
function legacyCompatible(db,tables){
  const reference=new Database(':memory:');
  try {
    reference.exec(baseline);
    const expected=tableNames(reference);
    if(JSON.stringify(tables)!==JSON.stringify(expected))return false;
    return expected.every(table=>{
      const wanted=columns(reference,table).filter(value=>table!=='rules'||!value.startsWith('max401:'));
      return JSON.stringify(columns(db,table).sort())===JSON.stringify(wanted.sort());
    });
  } finally {reference.close();}
}

export function migrate(db,path) {
  const version=db.query('PRAGMA user_version').get().user_version;
  if(version===11)return;
  if(version===10){
    if(path!==':memory:')db.query('VACUUM INTO ?').run(`${path}.pre-v11-${crypto.randomUUID()}.sqlite`);
    db.transaction(()=>addFingerprint(db)).immediate();
    return;
  }
  if(version===9){
    const accountColumns=columns(db,'accounts'),stateColumns=columns(db,'app_state'),actionColumns=columns(db,'route_actions');
    if(path!==':memory:')db.query('VACUUM INTO ?').run(`${path}.pre-v10-${crypto.randomUUID()}.sqlite`);
    db.transaction(()=>{
      if(!accountColumns.some(column=>column.startsWith('import_ready_at:'))){
        db.exec('ALTER TABLE accounts ADD COLUMN import_ready_at INTEGER');
        if(accountColumns.some(column=>column.startsWith('imported_at:')))db.exec('UPDATE accounts SET import_ready_at=imported_at WHERE import_ready_at IS NULL');
      }
      if(!accountColumns.some(column=>column.startsWith('schedule_suspended:')))db.exec('ALTER TABLE accounts ADD COLUMN schedule_suspended INTEGER NOT NULL DEFAULT 0 CHECK(schedule_suspended IN (0,1))');
      if(!accountColumns.some(column=>column.startsWith('schedule_override:')))db.exec('ALTER TABLE accounts ADD COLUMN schedule_override INTEGER NOT NULL DEFAULT 0 CHECK(schedule_override IN (0,1))');
      if(!stateColumns.some(column=>column.startsWith('catalog_seen:')))db.exec('ALTER TABLE app_state ADD COLUMN catalog_seen INTEGER NOT NULL DEFAULT 1 CHECK(catalog_seen IN (0,1))');
      if(!actionColumns.some(column=>column.startsWith('schedule_action:')))db.exec('ALTER TABLE route_actions ADD COLUMN schedule_action INTEGER NOT NULL DEFAULT 0 CHECK(schedule_action IN (0,1))');
      addImportGate(db);
      addFingerprint(db);
    }).immediate();
    return;
  }
  if(![0,1,2,3,4,5,6,7,8].includes(version))throw Error('unknown_schema');
  const tables=tableNames(db);
  if(!tables.length)db.exec(baseline);
  else {
    if(version===0 && !legacyCompatible(db,tables))throw Error('unknown_schema');
    if(path!==':memory:')db.query('VACUUM INTO ?').run(`${path}.pre-v${version+1}-${crypto.randomUUID()}.sqlite`);
  }
  db.transaction(()=>{
    if(tables.length && version===0)db.exec('ALTER TABLE rules ADD COLUMN max401 INTEGER NOT NULL DEFAULT 0 CHECK(max401 BETWEEN 0 AND 100)');
    if(version<2)db.exec(twoShotBudget);
    if(version<3)db.exec(groupsSchema);
    const settings={...defaults,...JSON.parse(db.query('SELECT settings_json FROM app_state').get().settings_json)};
    if(version<4){
      db.query('UPDATE monitor_groups SET model=coalesce(model,?),effort=coalesce(effort,?)').run(settings.model,settings.effort);
      db.query(`UPDATE rules SET next_quality=? WHERE selected=1 AND account_key IN
        (SELECT account_key FROM group_members JOIN monitor_groups ON group_id=id WHERE minutes IS NOT NULL)`).run(
          settings.probe || settings.candy ? Date.now()+settings.qualityMinutes*60000 : null);
      db.exec('ALTER TABLE monitor_groups DROP COLUMN minutes');
    }
    if(version<5){
      db.exec('ALTER TABLE monitor_groups ADD COLUMN probe INTEGER NOT NULL DEFAULT 1 CHECK(probe IN (0,1)); ALTER TABLE monitor_groups ADD COLUMN candy INTEGER NOT NULL DEFAULT 1 CHECK(candy IN (0,1))');
      db.query('UPDATE monitor_groups SET probe=?,candy=?').run(Number(settings.probe),Number(settings.candy));
    }
    if(version<6)db.exec('ALTER TABLE pictures ADD COLUMN animation BLOB CHECK (length(animation) BETWEEN 12 AND 3145728)');
    if(version<7)db.exec('ALTER TABLE monitor_groups ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))');
    if(version<8)db.exec('ALTER TABLE pictures ADD COLUMN preview_html TEXT CHECK (length(CAST(preview_html AS BLOB)) BETWEEN 1 AND 524288)');
    db.exec(`ALTER TABLE app_state ADD COLUMN catalog_seen INTEGER NOT NULL DEFAULT 0 CHECK(catalog_seen IN (0,1));
      UPDATE app_state SET catalog_seen=1 WHERE EXISTS(SELECT 1 FROM accounts);
      ALTER TABLE accounts ADD COLUMN import_ready_at INTEGER;
      ALTER TABLE accounts ADD COLUMN schedule_suspended INTEGER NOT NULL DEFAULT 0 CHECK(schedule_suspended IN (0,1));
      ALTER TABLE accounts ADD COLUMN schedule_override INTEGER NOT NULL DEFAULT 0 CHECK(schedule_override IN (0,1));
      ALTER TABLE route_actions ADD COLUMN schedule_action INTEGER NOT NULL DEFAULT 0 CHECK(schedule_action IN (0,1))`);
    addImportGate(db);
    addFingerprint(db);
    if(db.query('PRAGMA foreign_key_check').all().length)throw Error('migration_integrity');
  }).immediate();
}

function addImportGate(db){
  db.exec(`ALTER TABLE accounts ADD COLUMN import_pending INTEGER NOT NULL DEFAULT 0 CHECK(import_pending IN (0,1));
    PRAGMA user_version=10`);
}

function addFingerprint(db){
  if(!columns(db,'monitor_groups').some(column=>column.startsWith('fingerprint:'))){
    db.exec('ALTER TABLE monitor_groups ADD COLUMN fingerprint INTEGER NOT NULL DEFAULT 0 CHECK(fingerprint IN (0,1))');
  }
  db.exec(`CREATE TABLE attempts_v11 (
    job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
    item TEXT NOT NULL CHECK(item IN ('probe','candy','html','fingerprint')),
    reserved_at INTEGER NOT NULL,
    result TEXT,
    wire_request_count INTEGER CHECK(wire_request_count>=0),
    CHECK(wire_request_count IS NULL OR wire_request_count <= CASE item WHEN 'probe' THEN 2 WHEN 'fingerprint' THEN 3 ELSE 1 END OR result IS 'budget_violation'),
    PRIMARY KEY(job_id,item)
  ) STRICT;
  INSERT INTO attempts_v11 SELECT job_id,item,reserved_at,result,wire_request_count FROM attempts;
  DROP TABLE attempts;
  ALTER TABLE attempts_v11 RENAME TO attempts;
  PRAGMA user_version=11`);
}
