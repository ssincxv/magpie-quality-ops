import { appState, getSettings } from './catalog.mjs';
import { accountPlan,qualityAccountKeys } from './groups.mjs';
import { withWrite } from './open.mjs';

const targets={image:{table:'pictures',id:'picture_id',epoch:'image_epoch'},history:{table:'history',id:'run_id',epoch:'history_epoch'}};
const categories=['pass','fail','limit','unknown','skip','html'];
const targetOf = kind => {
  if (!Object.hasOwn(targets,kind)) throw Error('invalid_kind');
  return targets[kind];
};

export function storeAccountSpeeds(db,activity){
  const known=db.query('SELECT measured_at FROM account_speeds WHERE account_key=?');
  const newer=[];
  for(const [key,{measurement}] of activity){
    if(measurement && measurement.at>(known.get(key)?.measured_at??-Infinity))newer.push([key,measurement]);
  }
  if(!newer.length)return;
  withWrite(db,()=>{
    const save=db.query(`INSERT INTO account_speeds(account_key,model,measured_at,tps) VALUES(?,?,?,?)
      ON CONFLICT(account_key) DO UPDATE SET model=excluded.model,measured_at=excluded.measured_at,tps=excluded.tps
      WHERE excluded.measured_at>account_speeds.measured_at`);
    for(const [key,{model,at,tps}] of newer)save.run(key,model,at,tps);
  });
}

export function listHistory(db, {key=null, source=null, search='', aliasKeys=[], from=null, to=null, types=categories, includeHtml=false,pending=false,page=1,size=10,now=Date.now()}={}) {
  if (![10,20,50].includes(size) || !Number.isSafeInteger(page) || page<1 || !Array.isArray(types) || types.some(type => !categories.includes(type))) throw Error('invalid_page');
  const visible=[...new Set(includeHtml ? [...types,'html'] : types)];
  const conditions=['deleted_by IS NULL'];
  const params=[];
  if (key) {conditions.push('account_key=?');params.push(key);}
  if (source) {
    if(!['manual','batch','scheduled','event'].includes(source))throw Error('invalid_source');
    conditions.push('source=?');params.push(source);
  }
  if(search.trim()) {
    conditions.push('(instr(lower(label),lower(?))>0 OR account_key IN (SELECT value FROM json_each(?)))');
    params.push(search.trim(),JSON.stringify(aliasKeys));
  }
  const activeConditions=conditions.slice(1),activeParams=[...params];
  for(const [bound,comparison] of [[from,'>='],[to,'<']]) {
    if(bound === null) continue;
    if(!Number.isSafeInteger(bound)) throw Error('invalid_date');
    conditions.push(`finished_at${comparison}?`); params.push(bound);
    activeConditions.push(`run_at${comparison}?`);activeParams.push(bound);
  }
  const allHistory=conditions.length===1 && categories.every(category=>visible.includes(category));
  if (!visible.length) conditions.push('0');
  else { conditions.push(`category IN (${visible.map(() => '?').join(',')})`); params.push(...visible); }
  const where=conditions.join(' AND ');
  const timeline=includeHtml && key ? `WITH timeline AS (
    SELECT h.*,NULL AS standalone_picture FROM history h
    UNION ALL
    SELECT p.picture_id,p.account_key,NULL,a.label,p.captured_at,p.captured_at,p.source,'html',p.model,p.effort,'html',
      NULL,NULL,NULL,NULL,'none','[]',NULL,p.picture_id FROM pictures p JOIN accounts a USING(account_key)
      WHERE p.account_key=? AND p.deleted_by IS NULL AND NOT EXISTS
      (SELECT 1 FROM history h WHERE h.run_id=p.run_id AND h.deleted_by IS NULL))` : '';
  const table=timeline ? 'timeline':'history';
  const bindings=timeline ? [key,...params]:params;
  return db.transaction(() => {
    const total=allHistory
      ? db.query('SELECT (SELECT count(*) FROM history)-(SELECT count(*) FROM history WHERE deleted_by IS NOT NULL) AS total').get().total
      : db.query(`${timeline} SELECT COUNT(*) AS total FROM ${table} WHERE ${where}`).get(...bindings).total;
    const current=Math.min(page,Math.max(1,Math.ceil(total/size)));
    const offset=(current-1)*size;
    const count=Math.min(size,total-offset),remaining=total-offset-count;
    const reverse=!timeline && remaining<offset;
    const order=reverse?'finished_at,run_id':'finished_at DESC,run_id DESC';
    const items=db.query(`${timeline} SELECT *, (SELECT plan FROM history_plans hp WHERE hp.run_id=${table}.run_id) AS plan FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...bindings,count,reverse?remaining:offset)
      .map(({evidence_json,...row}) => ({...row,evidence:JSON.parse(evidence_json)}));
    if(reverse)items.reverse();
    const result={items,total,page:current,pageSize:size,first:total ? offset+1:0,last:total ? offset+items.length:0};
    if(!pending)return result;
    if(!visible.includes('html'))activeConditions.push("mode<>'html'");
    const activeWhere=activeConditions.length?'WHERE '+activeConditions.join(' AND '):'';
    const active=db.query(`WITH active AS (
      SELECT j.job_id,j.account_key,a.label,j.source,j.mode,j.state,j.due_at,a.rest_until,
        j.dedupe_key GLOB 'limit:*' AS limit_recheck,
        coalesce((SELECT min(reserved_at) FROM attempts WHERE job_id=j.job_id),j.due_at) AS run_at,
        (SELECT item FROM attempts WHERE job_id=j.job_id AND result IS NULL ORDER BY reserved_at DESC LIMIT 1) AS item,
        json_extract(j.options_json,'$.items') AS methods
      FROM jobs j JOIN accounts a USING(account_key) WHERE j.state IN ('queued','running') AND a.present=1
    ) SELECT *,count(*) OVER () AS total_active FROM active ${activeWhere}
      ORDER BY state='running' DESC,due_at,job_id LIMIT 50`).all(...activeParams);
    const settings=getSettings(db);
    const jobs=active.map(({total_active,methods,rest_until,limit_recheck,...job})=>({
      ...job,methods:JSON.parse(methods??'[]'),limitRecheck:!!limit_recheck,
      wait:job.state==='queued' && job.due_at>now ? settings.restEnabled && job.mode==='quality' && rest_until===job.due_at?'rest':'scheduled':null,
    }));
    const waiting=settings.enabled && !appState(db).paused && (!source || source==='scheduled') ? db.query(`WITH waiting AS (
      SELECT a.account_key,a.label,'scheduled' AS source,'quality' AS mode,
        CASE WHEN ? THEN a.rest_until END AS rest_until,coalesce(CASE WHEN ? THEN a.rest_until END,h.since_at) AS run_at
      FROM holds h JOIN accounts a USING(account_key)
      WHERE h.reason='limit' AND a.account_key IN (SELECT value FROM json_each(?)) AND NOT EXISTS
        (SELECT 1 FROM jobs j WHERE j.account_key=a.account_key AND j.mode='quality' AND j.state IN ('queued','running'))
    ) SELECT *,count(*) OVER () AS total_waiting FROM waiting ${activeWhere} ORDER BY run_at,account_key LIMIT 50`)
      .all(+settings.restEnabled,+settings.restEnabled,JSON.stringify([...qualityAccountKeys(db,settings)]),...activeParams) : [];
    const waitingRechecks=waiting.map(({total_waiting,rest_until,...row})=>{
      const plan=accountPlan(db,row.account_key,settings);
      return {...row,resting:rest_until>now,restUntil:rest_until,methods:['probe','candy','fingerprint'].filter(item=>plan[item])};
    });
    return {...result,pendingTotal:active[0]?.total_active??0,pending:jobs,waitingRecheckTotal:waiting[0]?.total_waiting??0,waitingRechecks};
  })();
}

export function listPictures(db,key) {
  return db.query(`SELECT picture_id,account_key,run_id,captured_at,source,model,effort,width,height,animation IS NOT NULL AS animated,preview_html IS NOT NULL AS native FROM pictures
    WHERE account_key=? AND deleted_by IS NULL ORDER BY captured_at DESC,picture_id DESC`).all(key);
}
export function prunePictures(db, now) {
  return withWrite(db,()=>{
    const {imageDays,imageLimit}=getSettings(db);
    db.query('DELETE FROM pictures WHERE captured_at<?').run(now-imageDays*86400000);
    const {data_version}=db.query('PRAGMA main.data_version').get();
    const checked=db.query('SELECT cap,version FROM picture_checked').get();
    if(!checked || checked.cap!==imageLimit || checked.version!==data_version){
      db.exec('INSERT OR IGNORE INTO picture_dirty SELECT DISTINCT account_key FROM pictures WHERE deleted_by IS NULL; DELETE FROM picture_checked');
      db.query('INSERT INTO picture_checked VALUES(?,?)').run(imageLimit,data_version);
    }
    const trim=db.query(`DELETE FROM pictures WHERE picture_id IN (SELECT picture_id FROM pictures
      WHERE account_key=? AND deleted_by IS NULL ORDER BY captured_at DESC,picture_id DESC LIMIT -1 OFFSET ?)`);
    for(const {account_key} of db.query('SELECT account_key FROM picture_dirty').iterate())trim.run(account_key,imageLimit);
    db.exec('DELETE FROM picture_dirty');
  });
}

export function appendHistory(db,job,record,options) {
  db.query(`INSERT INTO history(run_id,account_key,rule_id,label,started_at,finished_at,source,mode,model,effort,category,before_quality,after_quality,before_on,after_on,action_status,evidence_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(job.job_id,job.account_key,record.ruleId,record.label,record.started,record.finished,job.source,options.items.join('+'),options.model ?? '',options.effort ?? '',record.category,
      record.beforeQuality,record.afterQuality,record.beforeOn,record.beforeOn,record.actionStatus,JSON.stringify(record.evidence));
  if(options.plan)db.query('INSERT INTO history_plans VALUES(?,?)').run(job.job_id,options.plan);
}

export function savePicture(db,job,image,options,finished,runId) {
  if (!image || !(image.bytes instanceof Uint8Array) || image.bytes.length<12 || image.bytes.length>1048576
    || Buffer.from(image.bytes.subarray(0,4)).toString()!=='RIFF' || Buffer.from(image.bytes.subarray(8,12)).toString()!=='WEBP') throw Error('invalid_image');
  db.query(`INSERT INTO pictures(picture_id,account_key,run_id,captured_at,source,model,effort,width,height,webp,animation,preview_html)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(),job.account_key,runId,finished,job.source,options.model,options.effort,image.width,image.height,image.bytes,image.animation??null,image.previewHtml??null);
  prunePictures(db,finished);
}

export function expireDeletions(db,now) {
  if(!db.query('SELECT 1 FROM deletions WHERE expires_at<=? LIMIT 1').get(now))return;
  return withWrite(db, () => {
    for (const {table} of Object.values(targets)) db.query(`DELETE FROM ${table} WHERE deleted_by IN (SELECT batch_id FROM deletions WHERE expires_at<=?)`).run(now);
    db.query('DELETE FROM deletions WHERE expires_at<=?').run(now);
  });
}

export function hideBatch(db,kind,ids,accountKey,now) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.length)) throw Error('invalid_ids');
  const {table,id,epoch}=targetOf(kind), selection=[...new Set(ids)], batchId=crypto.randomUUID();
  return withWrite(db, () => {
    db.query('INSERT INTO deletions VALUES (?,?,?,?,?)').run(batchId,kind,appState(db)[epoch],selection.length,now+3000);
    const update=db.query(`UPDATE ${table} SET deleted_by=? WHERE ${id}=? AND deleted_by IS NULL AND (? IS NULL OR account_key=?)`);
    for(const selected of selection) if(update.run(batchId,selected,accountKey,accountKey).changes!==1) throw Error('selection_conflict');
    return {batchId,count:selection.length,expiresAt:now+3000,serverNow:now};
  });
}

export function undoBatch(db,batchId,now) {
  return withWrite(db, () => {
    const batch=db.query('SELECT * FROM deletions WHERE batch_id=?').get(batchId);
    if(!batch || now>=batch.expires_at) throw Error('undo_expired');
    const {table,epoch}=targetOf(batch.target);
    if(appState(db)[epoch]!==batch.epoch) throw Error('undo_expired');
    const update=`UPDATE ${table} SET deleted_by=NULL WHERE deleted_by=?`;
    let restored;
    if(batch.target==='history'){
      restored=db.query(update).run(batchId).changes;
      if(restored!==batch.item_count)throw Error('undo_expired');
    }else{
      const hidden=db.query(update+' RETURNING picture_id').all(batchId);
      prunePictures(db,now);
      const present=db.query('SELECT 1 FROM pictures WHERE picture_id=?');
      restored=hidden.filter(row=>present.get(row.picture_id)).length;
    }
    db.query('DELETE FROM deletions WHERE batch_id=?').run(batchId);
    return {restored,retentionExcluded:batch.item_count-restored,serverNow:now};
  });
}

export function clearKind(db,kind) {
  const {table,epoch}=targetOf(kind);
  return withWrite(db, () => {
    const affected=db.query(`DELETE FROM ${table}`).run().changes;
    db.query('DELETE FROM deletions WHERE target=?').run(kind);
    db.exec(`UPDATE app_state SET ${epoch}=${epoch}+1 WHERE singleton=1`);
    return {affected,epoch:appState(db)[epoch]};
  });
}
