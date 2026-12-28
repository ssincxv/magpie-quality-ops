export function recordRecovery(db,key,result,finished){
  if(result.holdsToAdd.some(reason=>reason==='quality' || reason==='baseline')){
    db.query(`INSERT INTO recovery_checks(account_key,failed_at) VALUES(?,?) ON CONFLICT(account_key)
      DO UPDATE SET failed_at=excluded.failed_at,checked_at=NULL
      WHERE ? OR NOT EXISTS(SELECT 1 FROM holds WHERE account_key=excluded.account_key AND reason='quality')`).run(key,finished,Number(result.holdsToAdd.includes('quality')));
  }else if(result.holdsToRelease.includes('quality')){
    db.query('DELETE FROM recovery_checks WHERE account_key=?').run(key);
  }
}
