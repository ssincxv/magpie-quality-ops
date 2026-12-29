import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getSettings,saveSettings,syncProviderRules} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {setCap} from '../src/db/stability.mjs';
import {enqueue} from '../src/runtime/queue.mjs';

test('stale quota cannot authorize scheduled, short or deep checks',()=>fixture(async({db,host,clock,engine,monitor,save})=>{
  setCap(db,'A',40,clock.now());
  const quota=(used,readAt)=>({five:{state:'ok',used},week:{state:'ok'},report:{readAt,windows:[]}});
  engine.updateAccountStatus('A',{quota:quota(45,clock.now())});
  host.status.quota=quota(30,clock.now()-1000);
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
  clock.advance(1000);host.status.quota=quota(30,clock.now());
  monitor.start('A','dog');await monitor.drain();
  expect(sent.filter(key=>key==='A')).toHaveLength(1);
}));

test('blocked first check retries without consuming either clock',()=>fixture(async({host,monitor,save,clock})=>{
  save({monitorEnabled:true});host.status.quota.week.state='unknown';
  monitor.tick();await monitor.drain();
  expect(monitor.detail('A')).toMatchObject({dogAt:null,cialloAt:null,status:'blocked'});
  host.status.quota.week.state='ok';clock.advance(60000);monitor.tick();await monitor.drain();
  expect(monitor.detail('A').samples[0].kind).toBe('dog');
}));

test('new model starts with dog and equal intervals keep both sample kinds',()=>fixture(async({engine,monitor,save,clock})=>{
  for(const account of engine.catalog)account.models.push({id:'gpt-other',levels:['medium']});
  save({monitorEnabled:true,monitorSeconds:3600,cialloSeconds:3600});
  monitor.tick();await monitor.drain();save({model:'gpt-other'});
  monitor.tick();await monitor.drain();
  expect(monitor.detail('A').samples.map(item=>item.kind)).toEqual(['dog']);
  for(let round=0;round<3;round++){clock.advance(3600000);monitor.tick();await monitor.drain();}
  expect(monitor.detail('A').samples.map(item=>item.kind)).toEqual(['ciallo','dog','ciallo','dog']);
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
  expect(summarize([good]).score).toBe(100);
  expect(summarize([unknown,good,bad,...Array(18).fill(good),bad,{...bad,kind:'ciallo'}])).toMatchObject({valid:20,hits:19,total:21,score:77});
  expect(new Set(questions().map(item=>item.prompt)).size).toBe(20);
  expect(correct('{"b":2,"a":[1]}',{a:[1],b:2})).toBe(true);
  expect(correct('invalid',[1])).toBe(false);
});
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
test('automatic checks default off, follow groups and never change quality',()=>fixture(async({db,host,clock,engine,save,monitor})=>{
  expect(getSettings(db).monitorEnabled).toBe(false);
  await engine.tick();expect(host.calls).toHaveLength(0);
  const before=appState(db).policy_rev;
  save({monitorEnabled:true,ungroupedEnabled:false});monitor.tick();await monitor.drain();expect(host.calls).toHaveLength(0);
  save({ungroupedEnabled:true});expect(appState(db).policy_rev).toBe(before);
  host.runPinned=async(account,settings,input)=>{host.calls.push(input);return {outcome:'completed',text:'no'}};
  for(let index=0;index<61;index++){monitor.tick();await monitor.drain();clock.advance(60000);}
  expect(host.calls.filter(value=>value==='叮咚鸡')).toHaveLength(120);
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
  expect(calls.slice(2)).toEqual(['ciallo','叮咚鸡','ciallo','ciallo']);
  save({cialloSeconds:120});
  const restarted=new monitor.constructor(engine);
  clock.advance(89000);restarted.tick();await restarted.drain();
  expect(calls.slice(6)).toEqual(['叮咚鸡']);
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
  expect(result.summary.score).toBe(100);expect(monitor.detail('A').samples.length).toBe(0);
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
  expect(monitor.detail('A').summary.score).toBe(100);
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
