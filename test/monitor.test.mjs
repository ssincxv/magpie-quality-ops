import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getSettings,saveSettings,syncProviderRules} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {apiHandler} from '../src/http/routes.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {setCap} from '../src/db/stability.mjs';
import {enqueue} from '../src/runtime/queue.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';

for(const [cap,age] of [[40,1000],[1,1],[50,59999],[99,60000],[80,60001]])test('stale quota cannot authorize scheduled, short or deep checks '+cap+' / '+age,()=>fixture(async({db,host,clock,engine,monitor,save})=>{
  setCap(db,'A',cap,clock.now());
  const quota=(used,readAt)=>({five:{state:'ok',used},week:{state:'ok'},report:{readAt,windows:[]}});
  const low=Math.max(0,cap-10);
  engine.updateAccountStatus('A',{quota:quota(Math.min(99,cap+5),clock.now())});
  host.status.quota=quota(low,clock.now()-age);
  save({monitorEnabled:true});
  const sent=[];
  host.runPinned=async account=>{sent.push(account.accountKey);return host.textReply;};
  monitor.tick();await monitor.drain();
  monitor.start('A','deep');await monitor.drain();
  expect(sent.filter(key=>key==='A')).toHaveLength(0);
  save({monitorEnabled:false,probe:true,candy:false,fingerprint:false});
  enqueue(db,{source:'scheduled',mode:'quality',key:'A',dedupe:'scheduled:A'},clock.now());
  engine.fillSlots();await Promise.all(engine.running);
  expect(host.calls).toHaveLength(0);
  expect(db.query("SELECT state FROM jobs WHERE account_key='A'").get().state).toBe('done');
  delete host.status.quota.report;
  monitor.start('A','dog');await monitor.drain();
  expect(sent.filter(key=>key==='A')).toHaveLength(0);
  clock.advance(1000);host.status.quota=quota(low,clock.now());
  monitor.start('A','dog');await monitor.drain();
  expect(sent.filter(key=>key==='A')).toHaveLength(1);
}));

for(const block of ['quota','cooldown','login','provider'])test('blocked first check retries without consuming either clock '+block,()=>fixture(async({host,monitor,save,clock})=>{
  save({monitorEnabled:true});
  const original=structuredClone(host.status);
  if(block==='quota')host.status.quota.week.state='unknown';
  if(block==='cooldown')host.status.cooldown='active';
  if(block==='login')host.status.login='required';
  if(block==='provider')host.status.providerOn=false;
  monitor.tick();await monitor.drain();
  expect(monitor.detail('A')).toMatchObject({dogAt:null,cialloAt:null,status:'blocked'});
  host.status=original;clock.advance(59999);monitor.tick();await monitor.drain();
  expect(host.calls).toEqual([]);
  clock.advance(1);monitor.tick();await monitor.drain();
  expect(monitor.detail('A').samples[0].kind).toBe('dog');
}));

for(const seconds of [60,61,3599,3600,86400])test('new model starts with dog and equal intervals keep both sample kinds '+seconds,()=>fixture(async({engine,monitor,save,clock})=>{
  for(const account of engine.catalog)account.models.push({id:'gpt-other',levels:['medium']});
  save({monitorEnabled:true,monitorSeconds:seconds,cialloSeconds:seconds});
  monitor.tick();await monitor.drain();save({model:'gpt-other'});
  monitor.tick();await monitor.drain();
  expect(monitor.detail('A').samples.map(item=>item.kind)).toEqual(['dog']);
  for(let round=0;round<3;round++){
    clock.advance(seconds*1000-1);monitor.tick();await monitor.drain();
    expect(monitor.detail('A').samples).toHaveLength(round+1);
    clock.advance(1);monitor.tick();await monitor.drain();
  }
  expect(monitor.detail('A').samples.map(item=>item.kind)).toEqual(['ciallo',expect.stringMatching(/^(logic|math|instruction|json)$/),'ciallo','dog']);
}));

test('short checks, incomplete samples and structural answers',async()=>{
  const {matchReply,summarize,questions,correct}=await import('../src/domain/monitor.mjs');
  const check=(kind,text)=>matchReply(kind,{outcome:'completed',text});
  expect(check('dog','大狗，大狗！')).toBe(true);
  expect(check('dog','小狗叫')).toBe(false);
  expect(check('ciallo','Ciallo～(∠・ω< )⌒☆ hello')).toBe(true);
  expect(check('ciallo','他说 ciallo(^_^)')).toBe(false);
  expect(check('ciallo','ciallo!')).toBe(false);
  expect(check('dog','  ')).toBeNull();
  const good={kind:'dog',hit:1,ms:3000},bad={...good,hit:0},unknown={...good,hit:null};
  expect(summarize([unknown]).score).toBeNull();
  expect(summarize([good]).score).toBeNull();
  expect(summarize([unknown,good,bad,...Array(18).fill(good),bad,{...bad,kind:'ciallo'}])).toMatchObject({valid:20,hits:19,total:23,score:null});
  expect(new Set(questions().map(item=>item.prompt)).size).toBe(20);
  expect(correct('{"b":2,"a":[1]}',{a:[1],b:2})).toBe(true);
  expect(correct('invalid',[1])).toBe(false);
});
test('混合套餐短探针和深测使用对应模型和强度，换套餐后重选',()=>fixture(async({engine,host,monitor,save})=>{
  host.rows[0].plan='Pro-100';
  host.rows[0].models.push({id:'other',levels:['low']});
  await engine.reload();
  save({monitorEnabled:true,planProfiles:{pro100:{model:'other',effort:'low',probe:true,candy:false,fingerprint:true}}});
  const sent=[];
  host.runPinned=async(row,plan)=>{if(row.accountKey==='A')sent.push([plan.model,plan.effort]);return host.textReply;};
  monitor.tick();await monitor.drain();
  monitor.start('A','deep');await monitor.drain();
  expect(sent).toEqual(Array(21).fill(['other','low']));
  expect(monitor.detail('A').samples[0]).toMatchObject({plan:'Pro-100',effort:'low'});
  host.rows[0].plan='Free';
  await engine.reload();
  monitor.tick();await monitor.drain();
  expect(sent.at(-1)).toEqual(['gpt-test','medium']);
  expect(monitor.detail('A').model).toBe('gpt-test');
}));

async function fixture(run){
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock(),engine=new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules});
  const save=patch=>saveSettings(db,appState(db).config_rev,patch,clock.now());
  try{
    await engine.reload();save({model:'gpt-test',effort:'medium',htmlAuto:false});
    await run({db,host,clock,engine,save,monitor:engine.monitor});
  }finally{await engine.stop();db.close();}
}
test('short mode replaces scheduled healthy checks and leaves manual checks available',()=>fixture(async({db,clock,engine,save})=>{
  const manual=async()=>{
    engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:crypto.randomUUID()});
    engine.fillSlots();await Promise.all(engine.running);
  };
  const queued=()=>db.query("SELECT count(*) AS total FROM jobs WHERE account_key='A' AND state='queued' AND source='scheduled'").get().total;
  const schedule=()=>{
    db.query("UPDATE rules SET next_quality=? WHERE account_key='A'").run(clock.now());
    engine.schedule(clock.now());
  };
  await manual();schedule();expect(queued()).toBe(1);
  save({monitorEnabled:true});expect(queued()).toBe(0);
  clock.advance(60000);schedule();expect(queued()).toBe(0);
  await manual();
  expect(db.query("SELECT phase FROM quality_cycles WHERE account_key='A'").get().phase).toBe('healthy');
  save({monitorEnabled:false});schedule();expect(queued()).toBe(1);
}));
test('探针筛选与逐账号资格判定等价，跳过不合格账号后填满四个空位',()=>fixture(async({db,host,engine,monitor,save})=>{
  host.rows=Array.from({length:10},(_,index)=>({...host.rows[0],hostId:String(index),accountKey:String(index)}));
  await engine.reload();save({monitorEnabled:true});
  db.exec("INSERT INTO monitor_groups(id,name,probe,candy,enabled) VALUES('off','Disabled',1,0,0),('on','Enabled',1,0,1)");
  for(const enabled of [true,false])for(let shift=0;shift<10;shift++){
    save({ungroupedEnabled:enabled});db.exec('DELETE FROM probe_monitor; DELETE FROM group_members');
    for(const {accountKey:key} of engine.catalog){
      const state=(Number(key)+shift)%10;
      db.query('UPDATE rules SET selected=? WHERE account_key=?').run(+(state!==0),key);
      db.query('UPDATE accounts SET manual=?,import_pending=?,observed_on=?,import_ready_at=NULL WHERE account_key=?').run(state===1?'manual_off':'auto',+(state===2),+(state!==3),key);
      if(state>=4 && state<=6)db.query('INSERT INTO group_members VALUES(?,?)').run(key,state===4?'off':'on');
    }
    const expected=engine.catalog.map(row=>row.accountKey).sort().filter(key=>monitor.plan(key,true,false)).slice(0,4);
    expect(expected).toHaveLength(enabled?4:2);
    monitor.tick();expect([...monitor.active.keys()]).toEqual(expected);await monitor.drain();
  }
}));

test('automatic checks default off, follow groups and never change quality',()=>fixture(async({db,host,clock,engine,save,monitor})=>{
  expect(getSettings(db).monitorEnabled).toBe(false);
  await engine.tick();expect(host.calls).toHaveLength(0);
  const before=appState(db).policy_rev;
  save({monitorEnabled:true,ungroupedEnabled:false});monitor.tick();await monitor.drain();expect(host.calls).toHaveLength(0);
  save({ungroupedEnabled:true});expect(appState(db).policy_rev).toBe(before);
  host.runPinned=async(account,settings,input)=>{host.calls.push(input);return {outcome:'completed',text:'no'}};
  for(let index=0;index<61;index++){monitor.tick();await monitor.drain();clock.advance(60000);}
  expect(host.calls).toHaveLength(122);
  expect(host.calls.filter(value=>value==='叮咚鸡')).toHaveLength(24);
  for(const count of Object.values(monitor.detail('A').summary.counts).slice(0,5))expect(count.valid).toBe(12);
  expect(host.calls.slice(120)).toEqual(['ciallo','ciallo']);
  expect(host.calls.filter(value=>value==='ciallo')).toHaveLength(2);
  expect(monitor.detail('A').trend).toHaveLength(2);
  expect(db.query("SELECT quality FROM accounts WHERE account_key='A'").get().quality).toBe('pending');
  expect(host.writes).toEqual([]);
}));
test('independent probe clocks survive manual checks and skip a coincident dog slot',()=>fixture(async({db,host,clock,save,monitor,engine})=>{
  const before=appState(db).policy_rev;
  expect(getSettings(db).cialloSeconds).toBe(3600);
  for(const cialloSeconds of [59,60.5,86401])expect(()=>save({cialloSeconds})).toThrow();
  save({monitorEnabled:true,monitorSeconds:90,cialloSeconds:60});
  expect(appState(db).policy_rev).toBe(before);
  const calls=[];
  host.runPinned=async(account,settings,input)=>{
    if(account.accountKey==='A')calls.push(input);
    return {outcome:'completed',text:'no'};
  };
  const tick=async seconds=>{clock.advance(seconds*1000);monitor.tick();await monitor.drain();};
  await tick(0);await tick(30);
  monitor.start('A','ciallo');await monitor.drain();
  await tick(29);expect(calls).toEqual(['叮咚鸡','ciallo']);
  await tick(1);await tick(30);await tick(30);await tick(60);await tick(1);
  expect(calls.slice(2)).toEqual(['ciallo',expect.stringMatching(/计算|返回|写入/),'ciallo','ciallo']);
  save({cialloSeconds:120});
  const restarted=new monitor.constructor(engine);
  clock.advance(89000);restarted.tick();await restarted.drain();
  expect(calls.slice(6)).toEqual([expect.stringMatching(/计算|返回|写入/)]);
}));
test('deep check is serial, incomplete has no grade, quota blocks further calls',()=>fixture(async({host,monitor})=>{
  let count=0;
  host.runPinned=async(account,settings)=>{expect(settings.effort).toBe('high');return ++count===2?{outcome:'unknown'}:{outcome:'completed',text:'{}'}};
  monitor.start('A','deep');expect(()=>monitor.start('A','deep')).toThrow();await monitor.drain();
  expect(count).toBe(20);expect(monitor.detail('A').deep).toMatchObject({valid:19,grade:null});
  host.status.quota.five.state='full';monitor.start('A','deep');await monitor.drain();expect(count).toBe(20);
}));
test('formal jobs cancel observations without adding a sample',()=>fixture(async({engine,monitor,host})=>{
  const ready=Promise.withResolvers();
  host.runPinned=async(account,settings,input,instructions,signal)=>{
    ready.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return {outcome:'completed',text:'大狗叫'};
  };
  monitor.start('A','dog');await ready.promise;
  engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:crypto.randomUUID()});engine.fillSlots();
  await monitor.drain();await Promise.all(engine.running);
  expect(monitor.detail('A').samples).toEqual([]);expect(host.calls).toEqual([['A','probe']]);
}));
test('manual cancel stops a deep check before the next question and does not count a partial reply',()=>fixture(async({monitor,host,db,save})=>{
  const ready=Promise.withResolvers();let sent=0;
  host.runPinned=async(account,settings,input,instructions,signal)=>{
    if(++sent===1)return {outcome:'completed',text:'0'};
    ready.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return {outcome:'completed',text:'1'};
  };
  save({enabled:false});monitor.start('A','deep');await ready.promise;monitor.start('A','cancel');await monitor.drain();
  expect(sent).toBe(2);expect(monitor.detail('A')).toMatchObject({status:'interrupted',deep:{valid:1,grade:null},running:null});
  expect(db.query('SELECT count(*) AS total FROM history').get().total).toBe(0);
}));
test('带真实时间戳的额度回拨后恢复自动探针，同一时间线仍拒绝迟到的旧报告',async()=>{
  for(const offset of [1,60001,3600000,86400000])for(const reload of [false,true])await fixture(async({host,engine,monitor,save,clock})=>{
    save({monitorEnabled:true,monitorSeconds:60,cialloSeconds:3600});
    let age=0,used=100;
    const status=account=>({...host.status,quota:readQuotaCard({plan:'plus',readAt:new Date(clock.now()-age).toISOString(),
      windows:[{name:'7 days',used}]},account,clock.now())});
    host.quotaSnapshot=async rows=>new Map(rows.map(row=>[row.accountKey,status(row)]));
    host.eligibility=async row=>status(row);
    await engine.reload();
    const calls=()=>host.calls.filter(([key])=>key==='A').length;
    const run=async()=>{monitor.tick();await monitor.drain();};
    clock.advance(-offset);used=20;
    for(let step=1;step<=3;step++){
      if(reload)await engine.reload();
      await run();expect(calls()).toBe(step);
      expect(engine.statusByKey.get('A').quotaReadAt).toBe(clock.now());
      clock.advance(60000);
    }
    used=100;engine.updateAccountStatus('A',status(host.rows[0]));
    used=0;age=1;await run();expect(calls()).toBe(3);
    expect(engine.statusByKey.get('A').quota.week.state).toBe('full');
  });
});

test('能力题覆盖、评分权重、延迟独立性和回复白名单',async()=>{
  const {shortQuestion,evaluateShort,summarize}=await import('../src/domain/monitor.mjs');
  const samples=[];
  for(let round=0;round<50;round++){
    const item=shortQuestion('mix',samples,false);
    const check=text=>evaluateShort(item,{outcome:'completed',text});
    expect(check(JSON.stringify(item.answer)).hit).toBe(1);
    expect(check('user@example.org')).toMatchObject({hit:0,preview:null,reason:'format'});
    expect(check('null').hit).toBe(0);
    samples.unshift({kind:item.kind,auto:false,hit:1,ms:100});
    expect(summarize(samples).score).toBe(round<7?null:100);
    if(round>=3)expect(new Set(samples.slice(0,4).map(row=>row.kind)).size).toBe(4);
  }
  const weights=[30,25,20,15,5,5];
  for(let mask=0;mask<64;mask++){
    const rows=['logic','math','instruction','json','dog','ciallo'].flatMap((kind,index)=>Array(2).fill({kind,hit:(mask>>index)&1,ms:1}));
    const expected=weights.reduce((sum,value,index)=>sum+value*((mask>>index)&1),0);
    expect(summarize(rows).score).toBe(expected);
    expect(summarize(rows.map(row=>({...row,ms:99000}))).score).toBe(expected);
  }
  for(const text of ['大狗叫🐶','大狗叫，汪汪！','**大狗叫**','大狗叫大狗叫','叮咚鸡，大狗叫']){
    expect(evaluateShort({kind:'dog'},{outcome:'completed',text}).hit).toBe(1);
    expect(evaluateShort({kind:'dog'},{outcome:'completed',text:'不是'+text}).hit).toBe(0);
  }
});

test('短探针只接受完整应答，不接受引用、否定或纠错后缀',async()=>{
  const {matchReply}=await import('../src/domain/monitor.mjs');
  for(const [kind,forms] of [['dog',['大狗叫','大狗，大狗！','大狗狗叫']],['ciallo',['Ciallo(^_^)','Ciallo～(∠・ω< )⌒☆ hello','ciallo(≧▽≦)！']]]){
    for(const form of forms){
      const hit=text=>matchReply(kind,{outcome:'completed',text});
      expect(hit(form)).toBe(true);
      for(const text of ['不是'+form+'，是小猫叫。',form+' 这个回答是错误的',form+' is wrong','不对：'+form,'他说 '+form])expect(hit(text)).toBe(false);
    }
  }
});

test('时钟回拨后总览、样本、趋势和再次计分都不引用未来回复',async()=>{
  for(const offset of [1,59999,3540000,3600000,168*3600000])await fixture(async({db,engine,host,monitor,clock})=>{
    const route=apiHandler({db,host,engine,now:clock.now,sessions:{has:()=>true}},3468);
    const overview=async()=>{
      const url=new URL('http://127.0.0.1:3468/api/overview');
      const response=await route(new Request(url),url);
      return (await response.json()).accounts.find(row=>row.accountKey==='A').monitorScore;
    };
    const probe=async(kind,text)=>{host.textReply={outcome:'completed',text};monitor.start('A',kind);await monitor.drain();};
    await probe('dog','wrong');
    const original=monitor.detail('A');
    clock.advance(offset);await probe('dog','大狗叫');await probe('ciallo','Ciallo(^_^)');await probe('deep','{}');
    clock.advance(-offset);
    expect(await overview()).toBe(original.summary.score);
    const data=monitor.detail('A');
    expect(data.deep).toBeUndefined();expect(data.samples).toEqual(original.samples);
    expect(data.summary).toEqual(original.summary);
    expect(data.trend.every(point=>point.at<=clock.now() && point.score===original.summary.score)).toBe(true);
    await probe('dog','wrong');
    expect(monitor.detail('A').summary).toMatchObject({hits:0,valid:2,score:original.summary.score,ciallo:null});
    expect(await overview()).toBe(original.summary.score);
    clock.advance(offset);
    const restored=monitor.detail('A');
    expect(restored.samples.map(row=>row.hit)).toEqual([1,1,0,0]);
    expect(restored.deep).toMatchObject({valid:20,grade:'D'});
    expect(restored.trend.at(-1).score).toBe(restored.summary.score);
    expect(restored.trend).toHaveLength(offset>=3600000 && offset<168*3600000?2:1);
    expect(await overview()).toBe(restored.summary.score);
  });
});

test('时钟回拨发生在请求期间也不会将未来样本固化到趋势',()=>fixture(async({monitor,host,clock})=>{
  host.textReply={outcome:'completed',text:'大狗叫'};monitor.start('A','dog');await monitor.drain();
  host.runPinned=async()=>{clock.advance(-1);return {outcome:'completed',text:'wrong'};};
  monitor.start('A','dog');await monitor.drain();
  const data=monitor.detail('A');
  expect(data.summary).toMatchObject({hits:0,valid:1,score:null});
  expect(data.trend.map(point=>point.score)).toEqual([null]);
}));

test('时钟回拨重建自动探针双计时器，阻塞退避不被未来时间锁死',async()=>{
  for(const offset of [1,3540000,86400000])for(const blocked of [false,true])await fixture(async({host,monitor,save,clock})=>{
    save({monitorEnabled:true,monitorSeconds:60,cialloSeconds:120});
    const run=async()=>{monitor.tick();await monitor.drain();return monitor.detail('A');};
    host.status.providerOn=!blocked;await run();host.status.providerOn=true;
    clock.advance(-offset);const data=await run();
    expect(data).toMatchObject({dogAt:clock.now(),cialloAt:clock.now(),status:'done'});
    expect(data.samples.map(row=>row.kind)).toEqual(['dog']);
    const recovered=!blocked && offset===1?1:0;
    clock.advance(59999);expect((await run()).samples).toHaveLength(1+recovered);
    clock.advance(1);expect((await run()).samples).toHaveLength(2+recovered);
    clock.advance(60000);expect((await run()).samples.map(row=>row.kind)).toEqual(['ciallo',expect.stringMatching(/^(logic|math|instruction|json)$/),'dog',...Array(recovered).fill('dog')]);
  });
});

test('深测失败或部分执行只更新尝试，保留最近完整成绩和失败原因',async()=>{
  for(const sent of [0,1,9,19])await fixture(async({host,monitor,clock})=>{
    const run=async()=>{monitor.start('A','deep');await monitor.drain();return monitor.detail('A');};
    host.textReply={outcome:'completed',text:'null'};
    const original=(await run()).deep;
    expect(original).toMatchObject({grade:'D',valid:20});
    clock.advance(1000);host.calls=[];
    host.eligibility=async()=>({...host.status,providerOn:host.calls.length<sent});
    const result=await run();
    expect(host.calls).toHaveLength(sent);
    expect(result.deep).toEqual(original);
    expect(result.deepAttempt).toMatchObject({at:clock.now(),status:'blocked',reason:'provider',sent,valid:sent,grade:null});
    clock.advance(-2000);expect(monitor.detail('A').deepAttempt).toBeUndefined();
    clock.advance(2000);expect(monitor.detail('A').deep).toEqual(original);
  });
});

test('深测末题限流保留旧成绩，回拨时隐藏未来状态和历史',()=>fixture(async({host,monitor,clock})=>{
  const run=async()=>{monitor.start('A','deep');await monitor.drain();return monitor.detail('A');};
  host.textReply={outcome:'completed',text:'null'};
  const original=(await run()).deep;
  expect(original.grade).toBe('D');clock.advance(1000);
  let sent=0;host.runPinned=async()=>++sent===20?{outcome:'limit'}:host.textReply;
  const detail=await run();
  expect(detail.deep).toEqual(original);
  expect(detail.deepAttempt).toMatchObject({sent:20,valid:19,status:'blocked',complete:false});
  clock.advance(-1000);
  const earlier=monitor.detail('A');
  expect(earlier.status).toBeUndefined();expect(earlier.statusAt).toBeUndefined();
  expect(earlier.deepHistory).toEqual([original]);
  monitor.start('A','dog');await monitor.drain();
  expect(monitor.detail('A').deepHistory).toEqual([original]);
  clock.advance(1000);expect(monitor.detail('A').deepHistory.length).toBe(2);
}));

test('回拨到全部 200 条记录之前仍保留当前探针',()=>fixture(async({host,monitor,clock})=>{
  for(let index=0;index<200;index++){
    monitor.start('A','dog');await monitor.drain();clock.advance(60000);
  }
  clock.advance(-201*60000);host.textReply={outcome:'completed',text:'Ciallo(^_^)'};
  monitor.start('A','ciallo');await monitor.drain();
  expect(monitor.detail('A').samples.map(item=>item.kind)).toEqual(['ciallo']);
  clock.advance(201*60000);
  const restored=monitor.detail('A').samples;
  expect(restored).toHaveLength(200);expect(restored.at(-1).kind).toBe('ciallo');
}));

test('回拨后合并未来记录仍限制为最近 200 条',()=>fixture(async({engine,clock,host})=>{
  const monitor=engine.monitor,minute=60000;
  host.textReply={outcome:'completed',text:'大狗叫'};
  for(let count=0;count<200;count++){
    monitor.start('A','dog');await monitor.drain();clock.advance(minute);
  }
  expect(monitor.detail('A').samples.length).toBe(200);
  clock.advance(-61*minute);monitor.start('A','dog');await monitor.drain();clock.advance(61*minute);
  expect(monitor.load('A','gpt-test').samples.length).toBe(200);
  expect(monitor.detail('A').summary.total).toBe(200);
}));

test('深测区分收到文本、合法 JSON 和正确答案，格式不全不给等级',()=>fixture(async({host,monitor})=>{
  for(const valid of [0,1,10,19,20])for(const replies of new Set([valid,20])){
    let index=0;
    host.runPinned=async()=>({outcome:'completed',text:++index<=valid?'null':index<=replies?'not json':'   '});
    monitor.start('A','deep');await monitor.drain();
    expect(index).toBe(20);
    expect(monitor.detail('A').deep).toMatchObject({sent:index,replies,valid,hits:0,score:valid?0:null,grade:valid===20?'D':null});
  }
}));

test('时钟回拨后趋势只显示当前小时及之前的 167 小时',()=>fixture(async({monitor,clock})=>{
  const hour=3600000,initial=clock.now();
  for(const offset of [0,167,168,169,0,-1,3,2]){
    clock.advance(initial+offset*hour-clock.now());
    monitor.start('A','dog');await monitor.drain();
    const times=monitor.detail('A').trend.map(point=>point.at);
    expect(times.at(-1)).toBe(clock.now());
    expect(times.every(at=>at<=clock.now() && at>clock.now()-168*hour)).toBe(true);
    expect(new Set(times).size).toBe(times.length);
  }
}));

test('manual short probes and caps are isolated per account and hour',()=>fixture(async({monitor,host,clock,save,db})=>{
  const {setCap}=await import('../src/db/stability.mjs');
  expect(()=>save({monitorSeconds:59})).toThrow();expect(()=>save({monitorSeconds:86401})).toThrow();
  setCap(db,'A',30,clock.now());host.status.quota.five.used=30;
  monitor.start('A','dog');await monitor.drain();expect(host.calls.length).toBe(0);
  host.textReply={outcome:'completed',text:'大狗叫'};
  for(let count=0;count<204;count++){
    monitor.start('B','dog');await monitor.drain();clock.advance(3600000);
  }
  const result=monitor.detail('B');expect(result.samples.length).toBe(200);expect(result.trend.length).toBe(167);
  expect(result.summary).toMatchObject({score:null,hits:20});expect(monitor.detail('A').samples.length).toBe(0);
  clock.advance(168*3600000);expect(monitor.detail('B').trend.length).toBe(0);
}));
test('deep check stops immediately after an unattributed 429 or authentication failure',()=>fixture(async({monitor,host})=>{
  for(const code of ['unattributed_429','gateway_http_401','gateway_http_403']){
    host.calls=[];host.textReply={outcome:'unknown',code};monitor.start('A','deep');await monitor.drain();
    expect(host.calls).toHaveLength(1);expect(monitor.detail('A').status).toBe('blocked');
  }
}));
test('stale quota gets a refresh, unknown quota still blocks and valid replies score',()=>fixture(async({monitor,host})=>{
  host.eligibility=async(account,model,{refresh})=>refresh && account.accountKey==='A'?host.status:
    {...host.status,quota:{five:{state:'unknown'},week:{state:'unknown'}}};
  host.textReply={outcome:'completed',text:'大狗叫'};
  for(const key of ['A','B'])monitor.start(key,'dog');
  await monitor.drain();
  expect(monitor.detail('A').summary).toMatchObject({hits:1,score:null});
  expect(monitor.detail('B').status).toBe('blocked');
  expect(host.calls).toHaveLength(1);
}));
test('complete deep check scores JSON answers without changing an existing healthy account',()=>fixture(async({monitor,host,db,engine})=>{
  engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:crypto.randomUUID()});engine.fillSlots();await Promise.all(engine.running);
  const before=db.query("SELECT * FROM quality_cycles WHERE account_key='A'").get();
  expect(before.phase).toBe('healthy');
  host.runPinned=async(account,settings,input)=>{
    const values=JSON.parse(input.slice(0,input.indexOf(']')+1));
    const mod=values.length-6;
    let answer;
    if(input.includes('升序'))answer=values.sort((left,right)=>left-right).filter((value,index)=>index%2===0);
    else if(input.includes('每项除以'))answer=Array.from({length:mod},(_,index)=>values.filter(value=>value%mod===index).length);
    else if(input.includes('101'))answer=values.reduce((sum,value)=>(sum*mod+value)%101,0);
    else if(input.includes('min'))answer={sum:values.filter(value=>!(value%2)).reduce((sum,value)=>sum+value,0),max:Math.max(...values),min:Math.min(...values)};
    else answer=values.reverse().filter(value=>value>=30+(mod-2)*5);
    return {outcome:'completed',text:JSON.stringify(answer)};
  };
  monitor.start('A','deep');await monitor.drain();
  expect(monitor.detail('A').deep).toMatchObject({score:100,valid:20,grade:'A'});
  expect(db.query("SELECT * FROM quality_cycles WHERE account_key='A'").get()).toEqual(before);
}));
