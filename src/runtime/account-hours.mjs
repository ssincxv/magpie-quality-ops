import { withWrite } from '../db/open.mjs';
import { inAccountHours } from '../domain/account-schedule.mjs';
import { queueAction } from './actions.mjs';

export function applyAccountHours(db,settings,now,epoch){
  const open=inAccountHours(settings,now);
  withWrite(db,()=>{
    db.query('UPDATE accounts SET schedule_override=0,override_until=NULL WHERE schedule_override=1 AND (? OR override_until IS NULL OR override_until<=?)').run(+open,now);
    if(open && settings.singleAccount)return;
    const accounts=db.query(`SELECT a.account_key,a.intent_rev FROM accounts a LEFT JOIN rules r USING(account_key)
      WHERE a.present=1 AND a.host_reserve=0 AND a.schedule_override=0 AND (
        (? AND a.import_pending=0 AND a.schedule_suspended=1 AND a.observed_on=0 AND a.manual<>'manual_off'
          AND NOT EXISTS(SELECT 1 FROM holds h WHERE h.account_key=a.account_key))
          OR (NOT ? AND r.selected=1 AND a.observed_on=1))
      AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key AND x.status IN ('queued','prepared','sent','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key AND x.schedule_action=1
        AND x.intent_rev=a.intent_rev AND x.desired_on=? AND x.status IN ('refused','conflict') AND x.created_at>?)`)
      .all(+open,+open,+open,now-60000);
    for(const account of accounts)queueAction(db,{key:account.account_key,origin:'auto',enabled:open,
      revision:account.intent_rev,epoch,schedule:true},now);
  });
}
