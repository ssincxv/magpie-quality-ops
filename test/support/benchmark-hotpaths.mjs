import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {FakeClock,FakeHost} from './fakes.mjs';

const [name,count,root]=process.argv.slice(2);
const source=root?pathToFileURL(resolve(root,'src')+'/'):new URL('../../src/',import.meta.url);
const {MagpieHost}=await import(new URL('host/magpie.mjs',source).href);
const {openStore}=await import(new URL('db/open.mjs',source).href);
const {expireDeletions,hideBatch,listHistory,storeAccountSpeeds,undoBatch}=await import(new URL('db/records.mjs',source).href);
const {Engine}=await import(new URL('runtime/engine.mjs',source).href);
const size=Number(count);
if(!Number.isSafeInteger(size) || size<1)throw Error('expected positive fixture size');
const clock=new FakeClock(),host=new FakeHost(),now=clock.now();
const db=openStore(':memory:');
const engine=new Engine(db,host,{now:clock.now});
async function measure(operation,read=value=>value){
  const times=[];
  let digest,maxRss=0;
  for(let iteration=0;iteration<10;iteration++){
    Bun.gc(true);
    const start=performance.now();
    const value=await operation(iteration);
    const elapsed=performance.now()-start;
    const memory=process.memoryUsage();
    const hash=createHash('sha256').update(JSON.stringify(read(value))).digest('hex');
    if(iteration>=1){
      if(hash!==digest)throw Error('unstable result');
      times.push(elapsed);
      maxRss=Math.max(maxRss,memory.rss);
    }
    digest=hash;
  }
  const median=values=>values.sort((left,right)=>left-right)[4];
  console.log(JSON.stringify({name,size,p50Ms:median(times),maxRss,digest}));
}
try{
  await engine.reload();
  if(name==='sync' || name==='reload'){
    host.rows=Array.from({length:size},(_,index)=>({...host.rows[0],accountKey:'item'+index,hostId:'item'+index,observedOn:index===0}));
    const {syncAccounts}=await import(new URL('db/catalog.mjs',source).href);
    await engine.reload();
    const changes=()=>db.query('SELECT total_changes() AS writes').get().writes;
    const before=changes();
    await measure(()=>name==='reload'?engine.reload():syncAccounts(db,host.rows,host.instance??'lab',new Set(),now));
    console.log(JSON.stringify({name,size,writesPerCall:(changes()-before)/10}));
  }else if(name==='trace'){
    const accounts=Array.from({length:size},(_,index)=>({...host.rows[0],accountKey:String(index),user:'Fixture-'+index}));
    const routes=accounts.map(({user},index)=>({session:'session-'+index,time:new Date(now).toISOString(),
      tries:[{id:index,done:false}],order:[{id:index,kind:'account',provider:'codex',user:user.toLowerCase()}]}));
    const gateway=new MagpieHost({now:clock.now});
    gateway.json=async()=>({routes});
    await measure(()=>gateway.recentConversationAccounts(accounts,now),rows=>[...rows]);
  }else if(name==='stream'){
    const {readHtmlStream}=await import(new URL('host/html-stream.mjs',source).href);
    const html='x'.repeat(size),end=String.fromCharCode(13,10,13,10);
    const bytes=new TextEncoder().encode('data: '+JSON.stringify({type:'response.output_text.delta',delta:html})+end+'data: {"type":"response.completed"}'+end);
    await measure(()=>readHtmlStream(new ReadableStream({start(controller){
      for(let offset=0;offset<bytes.length;offset+=128)controller.enqueue(bytes.subarray(offset,offset+128));
      controller.close();
    }})),result=>{
      if(result.text!==html)throw Error('incomplete output');
      return result;
    });
  }else if(name==='selection' || name==='single'){
    const {syncAccounts,appState,selectAccounts,getSettings}=await import(new URL('db/catalog.mjs',source).href);
    const catalog=Array.from({length:size},(_,index)=>({...host.rows[0],accountKey:'item'+index,hostId:'item'+index}));
    const keys=catalog.map(account=>account.accountKey);
    syncAccounts(db,catalog,'lab');
    let revision=selectAccounts(db,appState(db).config_rev,keys,catalog,now).configRev;
    if(name==='single'){
      const settings={...getSettings(db),singleAccount:true,singleOrder:'five'};
      await measure(()=>engine.single.overview(settings,now),value=>({...value,accounts:[...value.accounts]}));
    }else await measure(()=>{
      const result=selectAccounts(db,revision,keys,catalog,now);
      revision=result.configRev;
      return result.selectedKeys;
    });
  }else if(name==='monitor'){
    const {syncAccounts,appState,saveSettings}=await import(new URL('db/catalog.mjs',source).href);
    const catalog=Array.from({length:size},(_,index)=>({...host.rows[0],accountKey:'item'+index,hostId:'item'+index}));
    syncAccounts(db,catalog,'lab');engine.catalog=catalog;
    saveSettings(db,appState(db).config_rev,{monitorEnabled:true,model:'gpt-test',effort:'medium'},clock.now());
    await measure(()=>engine.monitor.tick(),()=>{
      if(engine.monitor.active.size || host.calls.length)throw Error('unselected account scheduled');
      return {active:engine.monitor.active.size,calls:host.calls};
    });
  }else if(name==='snapshot'){
    const accounts=Array.from({length:size},(_,index)=>({...host.rows[0],accountKey:String(index),user:'Fixture-'+index}));
    const data=accounts.map(({user})=>({provider:'codex',user:user.toLowerCase(),readAt:new Date(now).toISOString(),windows:[{name:'5h',used:20},{name:'week',used:10}]}));
    const gateway=new MagpieHost({now:clock.now});
    gateway.json=async()=>({data});
    await measure(()=>gateway.quotaSnapshot(accounts),rows=>[...rows]);
  }else if(name==='speeds'){
    db.exec(`WITH RECURSIVE nums(num) AS (VALUES(1) UNION ALL SELECT num+1 FROM nums WHERE num<${size})
      INSERT INTO accounts(account_key,host_instance,provider,host_id,kind,label,present)
      SELECT 'old'||num,'lab','codex','old'||num,'oauth','old',0 FROM nums;
      INSERT INTO account_speeds SELECT account_key,'test',0,10 FROM accounts;`);
    const activity=new Map([['A',{measurement:{model:'test',at:now,tps:22}}]]);
    await measure(()=>storeAccountSpeeds(db,activity),()=>db.query("SELECT * FROM account_speeds WHERE account_key='A'").get());
    let returned=0;
    const instrumented={query(sql){
      if(!sql.startsWith('SELECT'))throw Error('unexpected write on identical measurement');
      const statement=db.query(sql);
      return {
        all(...params){const rows=statement.all(...params);returned+=rows.length;return rows},
        get(...params){const row=statement.get(...params);if(row)returned++;return row},
      };
    }};
    storeAccountSpeeds(instrumented,activity);
    console.log(JSON.stringify({name,size,rowsReturnedToJS:returned}));
  }else if(name==='pictures'){
    const {prunePictures}=await import(new URL('db/records.mjs',source).href);
    db.exec(`WITH RECURSIVE nums(num) AS (VALUES(0) UNION ALL SELECT num+1 FROM nums WHERE num+1<${size})
      INSERT INTO accounts(account_key,host_instance,provider,host_id,kind,label)
      SELECT 'p'||num,'lab','codex','p'||num,'oauth','fixture' FROM nums;
      WITH RECURSIVE slots(num) AS (VALUES(0) UNION ALL SELECT num+1 FROM slots WHERE num<9)
      INSERT INTO pictures(picture_id,account_key,captured_at,source,model,effort,width,height,webp)
      SELECT account_key||':'||num,account_key,${now}-num,'manual','test','high',1,1,X'ff'
      FROM accounts CROSS JOIN slots WHERE account_key GLOB 'p*'`);
    const prune=db.transaction(()=>prunePictures(db,now));
    await measure(()=>prune.immediate(),()=>db.query('SELECT picture_id FROM pictures ORDER BY picture_id').all());
  }else if(['report','report-empty','report-mixed','report-open'].includes(name)){
    const {trialReport}=await import(new URL('db/quota-trials.mjs',source).href);
    const insert=db.query('INSERT INTO quota_trials(subject,kind,reset_at,observed,state,data) VALUES(?,?,?,?,?,?)');
    const mixed=name==='report-mixed';
    db.transaction(()=>{
      for(let index=0;index<size;index++){
        const observed=now-index;
        const state=mixed?['complete','partial','open','reset','missing'][index%5]
          :name==='report'?'complete':name==='report-open'?'open':'reset';
        const reset=state==='open' && index%4<2?now+index+1:observed;
        const last=mixed?{tokens:10000+index%4093,usd:100+index/3217}:{tokens:10000,usd:100};
        const point=mixed?{...last,readAt:observed,model:'a'.repeat(64),input:8000,output:1000,cacheRead:1000}:undefined;
        const predictions=state!=='complete'?[]:[10,25,50,75].map(threshold=>{
          const values={};
          for(const metric of ['tokens','usd']){
            const scale=metric==='tokens'?100:1;
            values[metric]={current:(90+index%23)*scale,previous:98*scale,median:102*scale,similar:99*scale};
            if(threshold>10)values[metric].delta=(85+index%31)*scale;
          }
          return {threshold,values,point};
        });
        insert.run('s'+index,index%2?'week':'five',reset,observed,state,
          JSON.stringify({last,predictions}));
      }
    })();
    await measure(()=>trialReport(db,now));
  }else if(name==='trials'){
    const {recordTrials}=await import(new URL('db/quota-trials.mjs',source).href);
    db.exec(`WITH RECURSIVE nums(num) AS (VALUES(0) UNION ALL SELECT num+1 FROM nums WHERE num+1<${size})
      INSERT INTO quota_trials SELECT 's'||(num/400),'five',${now}-num,${now}-num,'partial','{}' FROM nums`);
    const sample={key:'fixture',kind:'five',resetAt:now+3600000,readAt:now,used:0,complete:true,tokens:0,usd:0};
    await measure(()=>recordTrials(db,[sample],now),()=>db.query('SELECT state,count(*) AS total FROM quota_trials GROUP BY state ORDER BY state').all());
  }else if(name==='tick'){
    db.exec(`WITH RECURSIVE nums(num) AS (VALUES(1) UNION ALL SELECT num+1 FROM nums WHERE num<${size})
      INSERT INTO route_actions(action_id,account_key,origin,desired_on,intent_rev,worker_epoch,before_on,status,created_at)
      SELECT 'r'||num,'A','auto',num%2,0,1,0,'confirmed',num FROM nums`);
    await measure(()=>engine.tick(),()=>[host.calls,host.writes,db.query('SELECT account_key,observed_on FROM accounts ORDER BY account_key').all()]);
  }else if(['history','last','undo','expire'].includes(name)){
    db.exec(`WITH RECURSIVE nums(num) AS (VALUES(1) UNION ALL SELECT num+1 FROM nums WHERE num<${size})
      INSERT INTO history(run_id,account_key,label,started_at,finished_at,source,mode,model,effort,category,before_quality,after_quality,action_status,evidence_json)
      SELECT 'r'||num,'A','lab',num,num,'manual','probe','model','high',CASE WHEN num%5=0 THEN 'fail' ELSE 'pass' END,'pending','healthy','none','[]' FROM nums`);
    if(name==='history' || name==='last')await measure(()=>listHistory(db,{page:name==='last'?size:1}));
    else if(name==='undo'){
      const batch=hideBatch(db,'history',Array.from({length:size},(_,index)=>'r'+(index+1)),null,now);
      await measure(()=>{
        db.exec('SAVEPOINT bench');
        try{return undoBatch(db,batch.batchId,now)}finally{db.exec('ROLLBACK TO bench; RELEASE bench')}
      });
    }
    else{
      hideBatch(db,'history',['r1'],null,now);
      const expire=db.transaction(()=>{expireDeletions(db,now+3000);return db.query("SELECT 1 FROM history WHERE run_id='r1'").get()});
      await measure(()=>{
        db.exec('SAVEPOINT bench');
        try{return {removed:!expire()}}finally{db.exec('ROLLBACK TO bench; RELEASE bench')}
      });
    }
  }else throw Error('unknown benchmark: '+name);
}finally{await engine.stop();db.close()}
