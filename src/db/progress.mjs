export function readProgress(db,after,requestId=null,controllers=null){
  if(after!==null && (!Number.isSafeInteger(after) || after<0))throw Error('invalid_cursor');
  return db.transaction(()=>{
    const latest=db.query('SELECT coalesce(max(rowid),0) AS id FROM jobs').get().id;
    const start=after??db.query("SELECT min(rowid)-1 AS id FROM jobs WHERE state IN ('queued','running')").get().id??latest;
    const where=requestId?`j.job_id IN (SELECT item.value FROM commands c,json_each(c.reply_json,'$.jobIds') item WHERE c.request_id=?)`:'j.rowid>?';
    const rows=db.query(`SELECT j.state,h.category,json_extract(h.evidence_json,'$[0].code') AS reason,count(*) AS count
      FROM jobs j LEFT JOIN history h ON h.run_id=j.job_id WHERE ${where} GROUP BY j.state,h.category,reason`).all(requestId??start);
    const result={start,latest,total:0,finished:0,queued:0,running:0,stopped:0,skip:0,resting:0};
    for(const {state,category,reason,count} of rows){
      result.total+=count;
      if(state==='queued' || state==='running')result[state]+=count;
      else result.finished+=count;
      if(state==='interrupted' || state==='cancelled')result.stopped+=count;
      if(category==='skip')result.skip+=count;
      if(category==='skip' && reason==='resting')result.resting+=count;
    }
    if(requestId && result.finished===1 && result.total===1 && !result.stopped && !result.skip){
      const missed=db.query(`SELECT 1 FROM commands WHERE request_id=? AND json_extract(reply_json,'$.requestedItem') IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM attempts WHERE job_id=json_extract(reply_json,'$.jobIds[0]')
          AND item=json_extract(reply_json,'$.requestedItem'))`).get(requestId);
      if(missed)result.skip=1;
    }
    if(result.running===1){
      result.stage=db.query(`SELECT j.job_id,a.item,a.reserved_at,json_array_length(j.options_json,'$.items') AS items,
        (SELECT count(*) FROM attempts prior WHERE prior.job_id=j.job_id AND prior.result IS NOT NULL) AS completed
        FROM jobs j JOIN attempts a USING(job_id)
        WHERE ${where} AND j.state='running' AND a.result IS NULL ORDER BY a.reserved_at DESC LIMIT 1`).get(requestId??start);
    }
    if(result.stage){
      if(result.stage.item==='fingerprint'){
        result.stage.samples=0;
        for(const job of controllers?.keys()??[])if(job.job_id===result.stage.job_id)result.stage.samples=job.samples??0;
      }
      delete result.stage.job_id;
    }
    if(requestId && result.total===1 && result.finished && !result.stopped){
      const row=db.query(`SELECT h.evidence_json FROM commands c JOIN history h ON h.run_id=json_extract(c.reply_json,'$.jobIds[0]')
        WHERE c.request_id=? AND json_extract(c.reply_json,'$.requestedItem')='fingerprint' AND h.deleted_by IS NULL`).get(requestId);
      if(row)result.fingerprint=JSON.parse(row.evidence_json).find(sample=>sample.item==='fingerprint');
    }
    return result;
  })();
}
