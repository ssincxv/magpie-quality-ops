import {Database} from 'bun:sqlite';
import {join} from 'node:path';
import {dataDirectory} from '../runtime/paths.mjs';
import {pendingQualityJob} from '../runtime/queue.mjs';
import {detectionTag} from './detection-session.mjs';

export async function onRequest(body,ctx){
  let cleaned;
  for(const key of ['magpie_quality_probe','magpie_quality_reserve','magpie_quality_excluded','magpie_quality_allowed']){
    if(!Object.hasOwn(body,key))continue;
    cleaned??={...body};
    delete cleaned[key];
  }
  body=cleaned??body;
  const requestedAt=Date.now();
  const started=performance.now();
  const path=join(dataDirectory(),'quality.sqlite');
  if(!await Bun.file(path).exists())return cleaned;
  const db=new Database(path,{readonly:true});
  try{
    const blocked=db.query(`SELECT 1 FROM accounts WHERE present=1 AND provider='codex' AND (host_reserve=1 OR (import_pending=1 AND observed_on=1) OR
      NOT EXISTS(SELECT 1 FROM accounts a WHERE a.present=1 AND a.provider='codex' AND a.observed_on=1
        AND NOT EXISTS(SELECT 1 FROM single_failovers f JOIN app_state s ON s.paused=0
          WHERE f.source_key=a.account_key AND f.started=1 AND json_extract(s.settings_json,'$.singleAccount')=1
          AND json_extract(s.settings_json,'$.enabled')=1)
        AND NOT EXISTS(SELECT 1 FROM holds h WHERE h.account_key=a.account_key AND h.reason IN ('quota','limit','quality','baseline')
          AND EXISTS(SELECT 1 FROM app_state WHERE paused=0 AND json_extract(settings_json,'$.singleAccount')=1 AND json_extract(settings_json,'$.enabled')=1))
        AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key AND x.desired_on=0 AND x.status='sent')))
      LIMIT 1`);
    const exclusions=()=>{
      const rows=db.query(`SELECT DISTINCT r.ref FROM accounts a JOIN holds h USING(account_key)
        LEFT JOIN gateway_refs r USING(account_key)
        JOIN app_state s ON s.paused=0 WHERE a.present=1 AND a.provider='codex' AND a.observed_on=1
        AND json_extract(s.settings_json,'$.singleAccount')=1 AND json_extract(s.settings_json,'$.enabled')=1
        AND h.reason IN ('quota','limit','quality','baseline')`).all();
      if(!rows.length)return cleaned;
      const excluded=rows.map(row=>row.ref).filter(Boolean);
      if(excluded.length===rows.length)return {...body,magpie_quality_excluded:excluded};
      const allowed=db.query(`SELECT r.ref FROM gateway_refs r JOIN accounts a USING(account_key)
        WHERE a.present=1 AND a.observed_on=1 AND a.kind='oauth' AND a.provider='codex' AND r.ref IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM holds h WHERE h.account_key=a.account_key AND h.reason IN ('quota','limit','quality','baseline'))`).all();
      return {...body,magpie_quality_excluded:excluded,magpie_quality_allowed:allowed.map(row=>row.ref)};
    };
    if(ctx.session && db.query('SELECT 1 FROM detection_sessions WHERE session=? AND expires_at>?').get(ctx.session,Date.now())){
      return body.stream===false?{...body,magpie_quality_probe:detectionTag(ctx.session)}:cleaned;
    }
    if(!blocked.get())return exclusions();
    const timeout=ctx.options?.gatewayTimeoutMs??30000;
    if(Number.isInteger(timeout) && timeout>500 && /^(?:group[/])?(codex[/]|gpt-|o[134](?:-|$))/.test(body.model??ctx.model??'')){
      const deadline=started+Math.min(timeout,300000)-500;
      const enabled=db.query(`SELECT settings_json FROM app_state WHERE paused=0 AND json_extract(settings_json,'$.singleAccount')=1`);
      const switching=db.query(`SELECT 1 FROM route_actions WHERE desired_on=1 AND status IN ('queued','prepared','sent') LIMIT 1`);
      const exhausted=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='single_exhausted'").get()
        ?db.query(`SELECT 1 FROM single_exhausted e JOIN app_state s ON s.routing_rev=e.revision WHERE e.checked_at>? AND e.checked_at<=?`):null;
      while(!ctx.signal?.aborted && performance.now()+100<deadline){
        const state=enabled.get();
        if(!state)break;
        const settings=JSON.parse(state.settings_json);
        if(settings.enabled===false)break;
        if(exhausted?.get(requestedAt,Date.now()) && !switching.get() && !pendingQualityJob(db,settings,Date.now()))break;
        await Bun.sleep(100);
        if(!blocked.get())return exclusions();
      }
    }
    return {...body,magpie_quality_reserve:true};
  }finally{db.close()}
}
