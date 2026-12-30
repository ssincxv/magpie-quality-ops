import { expect,test } from 'bun:test';
import { openStore,withWrite } from '../src/db/open.mjs';
import { listHistory,listPictures,appendHistory,savePicture,clearKind,hideBatch,undoBatch,expireDeletions,storeAccountSpeeds,prunePictures } from '../src/db/records.mjs';
import { getSettings,saveSettings,selectAccounts } from '../src/db/catalog.mjs';
import { FakeHost,FakeClock } from './support/fakes.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { claim,enqueue,reserveAttempt } from '../src/runtime/queue.mjs';
import { readProgress } from '../src/db/progress.mjs';

const image={bytes:Uint8Array.from([82,73,70,70,0,0,0,0,87,69,66,80]),width:960,height:600};

test('进度计数守恒，已结束不等于有检测记录',async()=>{
  const {db,engine,clock}=await fixture();
  try{
    const states=['queued','running','done','cancelled','interrupted'];
    const setState=db.query('UPDATE jobs SET state=? WHERE job_id=?');
    const first=db.query('SELECT min(rowid) AS cursor FROM jobs');
    for(const stateA of states)for(const stateB of states){
      db.exec('DELETE FROM jobs');
      for(const [key,state] of [['A',stateA],['B',stateB]]){
        const job=enqueue(db,{key,source:'manual',mode:'candy',dedupe:`progress-${key}`},clock.now());
        setState.run(state,job);
        if(state==='done')appendHistory(db,{job_id:job,account_key:key,source:'manual'},
          {ruleId:null,label:key,started:clock.now(),finished:clock.now(),category:'pass',beforeQuality:'pending',afterQuality:'healthy',beforeOn:1,actionStatus:'none',evidence:[]},{items:['candy']});
      }
      const {total,queued,running,finished,stopped}=readProgress(db,first.get().cursor-1);
      expect(total).toBe(2);
      expect(total).toBe(queued+running+finished);
      expect(stopped).toBe([stateA,stateB].filter(state=>state==='cancelled' || state==='interrupted').length);
      expect(finished).toBe(stopped+listHistory(db).total);
      db.exec('DELETE FROM history');
    }
  }finally{await engine.stop();db.close();}
});

async function fixture(){
  const db=openStore(':memory:'),clock=new FakeClock(),host=new FakeHost(),engine=new Engine(db,host,{now:clock.now});
  const accounts=await engine.reload();saveSettings(db,1,{model:'gpt-test',effort:'medium',imageLimit:2});
  selectAccounts(db,2,['A'],accounts,clock.now());
  const options={...getSettings(db),items:['candy']};
  function append(index,category='pass') {
    const job={job_id:`run-${index}`,account_key:'A',source:'manual'};
    appendHistory(db,job,{ruleId:null,label:'A',started:clock.now(),finished:clock.now(),category,beforeQuality:'healthy',afterQuality:'healthy',beforeOn:1,actionStatus:'none',evidence:[]},options);
    clock.advance(1);return job;
  }
  return {db,engine,clock,options,append};
}

test('图片按年龄及账号截断，隐藏、撤回、改限和回滚均遵循同一参考模型',async()=>{
  const {db,engine,clock}=await fixture();
  const now=clock.now(),cutoff=now-7*86400000;
  const add=db.query(`INSERT INTO pictures(picture_id,account_key,captured_at,source,model,effort,width,height,webp)
    VALUES(?,?,?,'manual','test','high',1,1,X'ff')`);
  const read=()=>db.query('SELECT picture_id FROM pictures ORDER BY picture_id').all().map(row=>row.picture_id);
  const change=count=>saveSettings(db,db.query('SELECT config_rev FROM app_state').get().config_rev,{imageLimit:count},now);
  const ids=items=>items.map(row=>row.id).sort();
  const top=(items,count)=>['A','B'].flatMap(key=>items.filter(row=>row.key===key)
    .sort((left,right)=>right.time-left.time || right.id.localeCompare(left.id)).slice(0,count));
  try{
    for(let mask=0;mask<32;mask++)for(const limit of [1,2,4]){
      clearKind(db,'image');
      const rows=['A','B'].flatMap(key=>[cutoff-1,cutoff,now,now,now-1].map((time,index)=>({key,time,id:key+index,hidden:!!(mask & (1<<index))})));
      for(const row of rows)add.run(row.id,row.key,row.time);
      const hidden=rows.filter(row=>row.hidden).map(row=>row.id);
      const batch=hidden.length && hideBatch(db,'image',hidden,null,now);
      const retained=rows.filter(row=>row.time>=cutoff);
      const visible=top(retained.filter(row=>!row.hidden),2);
      const masked=retained.filter(row=>row.hidden);
      expect(()=>withWrite(db,()=>{prunePictures(db,now);throw Error('rollback')})).toThrow('rollback');
      expect(read()).toEqual(ids(rows));
      withWrite(db,()=>prunePictures(db,now));
      expect(read()).toEqual(ids([...masked,...visible]));
      change(limit);
      if(batch){
        const restored=undoBatch(db,batch.batchId,now);
        expect(restored.restored).toBe(top([...masked,...visible],limit).filter(row=>row.hidden).length);
      }
      withWrite(db,()=>prunePictures(db,now));
      expect(read()).toEqual(ids(top([...masked,...visible],limit)));
      change(2);
    }
  }finally{await engine.stop();db.close()}
});

test('稀疏 TPS 更新只接受严格更新的时间，迟到、重复及空值不覆盖',async()=>{
  const {db,engine}=await fixture();
  try{
    const expected=new Map();
    for(let step=0;step<256;step++){
      const key=step%3?'A':'B',at=step*19%71;
      const measurement=step%5?{at,model:'test-'+step,tps:step+1}:null;
      storeAccountSpeeds(db,new Map([[key,{measurement}]]));
      if(measurement && (!expected.has(key) || at>expected.get(key).at))expected.set(key,measurement);
      for(const account of ['A','B']){
        expect(db.query('SELECT measured_at AS at,model,tps FROM account_speeds WHERE account_key=?').get(account)).toEqual(expected.get(account)??null);
      }
    }
  }finally{await engine.stop();db.close()}
});

test('撤回与到期互斥，清理不提前删除其他批次且不连带删除截图',async()=>{
  const {db,engine,clock,append,options}=await fixture();
  try{
    for(const offset of [-1,0,1])for(const undo of [true,false]){
      const job=append(1);append(2);
      const now=clock.now();
      savePicture(db,job,image,options,now,job.job_id);
      const first=hideBatch(db,'history',['run-1','run-1'],'A',now);
      const second=hideBatch(db,'history',['run-2'],'A',now+2);
      const time=first.expiresAt+offset;
      if(undo && offset<0)expect(undoBatch(db,first.batchId,time).restored).toBe(1);
      if(undo && offset>=0)expect(()=>undoBatch(db,first.batchId,time)).toThrow('undo_expired');
      expireDeletions(db,time);expireDeletions(db,time);
      expect(undoBatch(db,second.batchId,time).restored).toBe(1);
      expect(listHistory(db).total).toBe(undo && offset<0?2:1);
      expect(listPictures(db,'A')).toHaveLength(1);
      expect(listPictures(db,'A')[0].run_id).toBe(offset<0?'run-1':null);
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
      clearKind(db,'image');clearKind(db,'history');
    }
  }finally{await engine.stop();db.close()}
});

test('取消和中断只可回写同一历史代次，清理图片独立',async()=>{
  for(const reason of ['job_cancelled','fixture_interruption'])for(const source of ['manual','batch'])for(let mask=0;mask<8;mask++){
    const {db,engine}=await fixture();
    try{
      const gate=Promise.withResolvers();
      engine.run=()=>gate.promise;
      engine.submit({source,mode:'quality',accountKey:source==='manual'?'A':undefined,requestId:'fixture'});
      engine.fillSlots();expect(engine.running.size).toBe(1);
      for(const [bit,kind] of ['history','image','history'].entries())if(mask & (1<<bit))clearKind(db,kind);
      gate.reject(Error(reason));await Promise.all(engine.running);
      expect(db.query('SELECT state FROM jobs').get().state).toBe(reason==='job_cancelled'?'cancelled':'interrupted');
      expect(listHistory(db).total).toBe(mask & 5?0:1);
    }finally{await engine.stop();db.close()}
  }
});

test('历史分页等价于可见记录的分类过滤、排序和切片',async()=>{
  const {db,engine,clock,append}=await fixture();
  const kinds=['pass','fail','limit','unknown','skip','html'];
  try{
    const model=Array.from({length:37},(_,index)=>{
      const category=kinds[index%kinds.length];
      return {id:append(index,category).job_id,category};
    }).reverse();
    const hidden=model.filter((_,index)=>index%3===0).map(row=>row.id);
    const batch=hideBatch(db,'history',hidden,null,clock.now());
    for(const restored of [false,true]){
      if(restored)undoBatch(db,batch.batchId,clock.now());
      for(let mask=0;mask<64;mask++){
        const types=kinds.filter((_,bit)=>mask & (1<<bit)).reverse();
        const expected=model.filter(row=>types.includes(row.category) && (restored || !hidden.includes(row.id)));
        for(const page of [1,2,99]){
          const result=listHistory(db,{types:types.concat(types),page});
          const current=Math.min(page,Math.max(1,Math.ceil(expected.length/10)));
          expect([result.total,result.page]).toEqual([expected.length,current]);
          expect(result.items.map(row=>row.run_id)).toEqual(expected.slice((current-1)*10,current*10).map(row=>row.id));
        }
      }
      expect(listHistory(db,{key:'B'}).total).toBe(0);
      expect(listHistory(db,{source:'event'}).total).toBe(0);
      expect(listHistory(db,{from:clock.now()}).total).toBe(0);
    }
  }finally{await engine.stop();db.close()}
});

test('同毫秒历史正反翻页等价，缺项撤回必须整体回滚',async()=>{
  const {db,engine,clock,append}=await fixture();
  try{
    const ids=Array.from({length:103},(_,index)=>append(index).job_id).sort().reverse();
    db.exec('UPDATE history SET finished_at=1');
    for(const size of [10,20,50])for(let offset=0;offset<ids.length;offset+=size){
      const result=listHistory(db,{size,page:1+offset/size});
      expect(result.items.map(row=>row.run_id)).toEqual(ids.slice(offset,offset+size));
    }
    for(const count of [2,5,20]){
      const selected=ids.splice(0,count);
      const batch=hideBatch(db,'history',selected,null,clock.now());
      db.query('DELETE FROM history WHERE run_id=?').run(selected[0]);
      expect(()=>undoBatch(db,batch.batchId,clock.now())).toThrow('undo_expired');
      expect(listHistory(db).total).toBe(ids.length);
      expect(db.query('SELECT count(*) AS hidden FROM history WHERE deleted_by=?').get(batch.batchId).hidden).toBe(count-1);
    }
  }finally{await engine.stop();db.close()}
});

test('51 条历史按日期、账号和结果分页，跨页删除一次撤回',async()=>{
  const {db,engine,clock,append}=await fixture();
  try {
    for(let index=0;index<51;index++)append(index,index%10===0?'fail':'skip');
    const all=listHistory(db,{key:'A',types:['fail','skip'],size:10,page:6});
    expect([all.total,all.first,all.last,all.page]).toEqual([51,51,51,6]);
    const matching=listHistory(db,{search:'a',types:['skip'],page:4,size:10});
    expect([matching.total,matching.first,matching.last]).toEqual([45,31,40]);
    expect(listHistory(db,{search:'%'}).total).toBe(0);
    expect(listHistory(db,{key:'A',types:['fail'],size:20}).total).toBe(6);
    expect(listHistory(db,{types:[],size:50}).total).toBe(0);
    const deletion=hideBatch(db,'history',['run-0','run-50'],'A',clock.now());
    expect(listHistory(db,{page:6,types:['fail','skip']}).page).toBe(5);
    expect(undoBatch(db,deletion.batchId,clock.now()+2999).restored).toBe(2);
    expect(listHistory(db,{key:'B'}).total).toBe(0);
    expect(listHistory(db,{from:clock.now()-1,to:clock.now(),types:['fail','skip']}).items[0].run_id).toBe('run-50');
  } finally {await engine.stop();db.close();}
});

test('测试历史将排队和执行中的任务单独列出，过滤后不占用完成分页',async()=>{
  const {db,engine,clock,append}=await fixture();
  try{
    append(1);
    const finishedAt=clock.now();
    engine.submit({source:'manual',accountKey:'A',mode:'probe',requestId:'history-probe'});
    const ongoing=claim(db,engine.epoch,clock.now());
    expect(reserveAttempt(db,ongoing,'probe',clock.now())).toBe(true);
    engine.submit({source:'manual',accountKey:'B',mode:'candy',requestId:'history-candy'});
    engine.submit({source:'manual',accountKey:'B',mode:'html',requestId:'history-html'});
    const all=listHistory(db,{pending:true});
    expect(all.total).toBe(1);
    expect(all.pendingTotal).toBe(3);
    expect(all.pending[0]).toMatchObject({account_key:'A',state:'running',item:'probe',run_at:finishedAt});
    expect(listHistory(db,{pending:true,types:['pass'],search:'B'}).pending).toMatchObject([{account_key:'B',state:'queued',methods:['candy']}]);
    expect(listHistory(db,{pending:true,from:finishedAt+1}).pendingTotal).toBe(0);
    expect(listHistory(db,{pending:true,source:'batch'}).pendingTotal).toBe(0);
    const restUntil=clock.now()+3600000;
    db.query("UPDATE accounts SET rest_until=? WHERE account_key='A'").run(restUntil);
    enqueue(db,{key:'A',source:'scheduled',mode:'quality',dedupe:'limit:rest-history'},restUntil);
    const recheck=now=>listHistory(db,{pending:true,source:'scheduled',now}).pending[0];
    expect(recheck(clock.now())).toMatchObject({due_at:restUntil,state:'queued',wait:'rest',limitRecheck:true});
    expect(recheck(restUntil).wait).toBeNull();
  }finally{await engine.stop();db.close();}
});
test('删 A 图期间新增 C 图，撤回遵守两张上限',async()=>{
  const {db,engine,clock,options,append}=await fixture();
  try {
    const capture=index=>{const job=append(index,'html');savePicture(db,job,image,options,clock.now(),job.job_id);return listPictures(db,'A')[0].picture_id;};
    const first=capture(1),second=capture(2);
    const hidden=hideBatch(db,'image',[first],'A',clock.now());
    const third=capture(3);
    expect(undoBatch(db,hidden.batchId,clock.now()+2998)).toMatchObject({restored:0,retentionExcluded:1});
    expect(listPictures(db,'A').map(row=>row.picture_id)).toEqual([third,second]);
  } finally {await engine.stop();db.close();}
});
for(const clear of [true,false])test('取消中的手动检测遵守历史清理边界 '+clear,async()=>{
  const {db,engine}=await fixture();
  try{
    engine.submit({source:'manual',mode:'html',accountKey:'A',requestId:'cancel'});
    engine.fillSlots();
    if(clear)withWrite(db,()=>clearKind(db,'history'));
    for(const controller of engine.jobControllers.values())controller.abort();
    await Promise.all(engine.running);
    expect(db.query("SELECT state FROM jobs WHERE source='manual'").get().state).toBe('cancelled');
    expect(db.query('SELECT count(*) AS total FROM history').get().total).toBe(clear?0:1);
  }finally{await engine.stop();db.close();}
});

for(const kind of ['history','image'])test(`清理${kind}期间完成 HTML 轮只写允许的那一类`,async()=>{
  const {db,engine,clock}=await fixture();
  try {
    let release,entered;
    const rendering=new Promise(resolve=>{entered=resolve;});
    engine.render=()=>{entered();return new Promise(resolve=>{release=()=>resolve(image);});};
    engine.submit({source:'manual',mode:'html',accountKey:'A',requestId:'html'});
    await engine.tick();await rendering;withWrite(db,()=>clearKind(db,kind));clock.advance(100);
    release();await Promise.all(engine.running);
    const pictures=listPictures(db,'A');
    expect(pictures.length).toBe(kind==='history'?1:0);
    if(pictures.length)expect(pictures[0].run_id).toBeNull();
    expect(db.query('SELECT count(*) AS total FROM history').get().total).toBe(kind==='image'?1:0);
  } finally {await engine.stop();db.close();}
});
