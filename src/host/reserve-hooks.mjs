import {Database} from 'bun:sqlite';
import {join} from 'node:path';
import {dataDirectory} from '../runtime/paths.mjs';

export async function onRequest(body,ctx){
  const path=join(dataDirectory(),'quality.sqlite');
  if(!await Bun.file(path).exists())return;
  const db=new Database(path,{readonly:true});
  try{
    const blocked=db.query(`SELECT 1 FROM accounts WHERE present=1 AND provider='codex' AND (host_reserve=1 OR (import_pending=1 AND observed_on=1) OR
      NOT EXISTS(SELECT 1 FROM accounts a WHERE a.present=1 AND a.provider='codex' AND a.observed_on=1
        AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key AND x.desired_on=0 AND x.status='sent')))
      LIMIT 1`).get();
    if(!blocked)return;
    if(ctx.session && db.query('SELECT 1 FROM detection_sessions WHERE session=? AND expires_at>?').get(ctx.session,Date.now()))return;
    return {...body,magpie_quality_reserve:true};
  }finally{db.close()}
}
