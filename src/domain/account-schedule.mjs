const clockFormatters=new Map();

export function inAccountHours(settings,now){
  if(!settings.accountHoursEnabled || settings.accountHoursStart===settings.accountHoursEnd)return true;
  const zone=settings.timeZone||'';
  if(!clockFormatters.has(zone))clockFormatters.set(zone,new Intl.DateTimeFormat('en-GB',{
    timeZone:zone||undefined,hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  }));
  const clock=clockFormatters.get(zone).format(now);
  const {accountHoursStart:start,accountHoursEnd:end}=settings;
  return start<end ? clock>=start && clock<end : clock>=start || clock<end;
}

export function detectionAllowed(account,settings,now,manual=false){
  return (inAccountHours(settings,now) || !!account?.schedule_override)
    && (!account?.import_pending || account.observed_on===0)
    && (manual || (!account?.host_reserve || settings.singleAccount && account.import_pending) && !(account?.import_ready_at>now));
}
