import {createHash,randomUUID} from 'node:crypto';

const prefix='d37ec701-9ac0-';
const agent='Magpie-Quality-Ops-Check';

export function detectionHeaders(){
  const session=prefix+randomUUID().slice(prefix.length);
  return {session_id:session,'x-magpie-session':session,'user-agent':agent};
}

export function isDetectionRoute(route){
  return route.session.startsWith(prefix) || route.agent===agent;
}

export function detectionTag(session){
  return createHash('sha256').update(session).digest('hex');
}

export function rememberGatewayRef(db,account,headers,payload){
  const marker=payload?.magpie_quality_probe;
  if(!db || account.kind!=='oauth' || !marker || marker.tag!==detectionTag(headers.session_id) ||
    typeof marker.ref!=='string' || !/^[a-f0-9]{32}$/.test(marker.ref))return;
  db.query('UPDATE gateway_refs SET ref=? WHERE account_key=? AND plan IS ? AND ref IS NOT ?')
    .run(marker.ref,account.accountKey,account.plan??null,marker.ref);
}
