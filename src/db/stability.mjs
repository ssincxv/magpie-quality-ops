export const readCap=(db,key)=>db.query('SELECT * FROM stability_caps WHERE account_key=?').get(key);

export function capReached(db,key,quota){
  const five=quota?.five;
  return five?.state==='ok' && Number.isFinite(five.used) && five.used>=(readCap(db,key)?.cap??100);
}

export function withinCap(db,key,quota){
  const five=quota?.five;
  if(five?.state==='not_applicable' || five?.state==='unlimited')return true;
  const cap=readCap(db,key)?.cap??100;
  return five?.state==='ok' && (Number.isFinite(five.used)?five.used<cap:cap===100);
}

export function setCap(db,key,cap,now){
  if(!Number.isInteger(cap) || cap<1 || cap>100)throw Error('invalid_usage_cap');
  if(!db.query('SELECT 1 FROM accounts WHERE account_key=? AND present=1').get(key))throw Error('account_unavailable');
  db.query(`INSERT INTO stability_caps VALUES (?,?,'manual',?,NULL,'manual') ON CONFLICT(account_key) DO UPDATE SET
    cap=excluded.cap,source='manual',manual_at=excluded.manual_at,adjusted_window=NULL,reason='manual'`).run(key,cap,now);
  db.query('UPDATE accounts SET quota_check_at=NULL WHERE account_key=?').run(key);
  return readCap(db,key);
}
