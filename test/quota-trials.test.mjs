import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {quotaEstimates} from '../src/host/quota-estimates.mjs';
import {openStore} from '../src/db/open.mjs';
import {recordTrials,resetTrials,trialReport} from '../src/db/quota-trials.mjs';
import {apiHandler} from '../src/http/routes.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {FakeHost} from './support/fakes.mjs';

const hour=3600000,start=Date.UTC(2026,0,1);
function point(used,overrides={}){
  return {key:'private-key',plan:'private-plan',kind:'five',used,readAt:start+used*60000,resetAt:start+5*hour,
    tokens:used*100,usd:used,input:used*60,output:used*20,cacheRead:used*20,cacheWrite:0,model:'private-model',complete:true,...overrides};
}
test('report keeps inclusive retention boundaries and separates interleaved windows',()=>{
  const db=openStore(':memory:');
  try{
    const since=start-90*24*hour;
    const insert=db.query('INSERT INTO quota_trials(subject,kind,reset_at,observed,state,data) VALUES(?,?,?,?,?,?)');
    for(const kind of ['week','five']){
      for(const observed of [since-1,since,start,start+1]){
        insert.run(String(observed),kind,kind==='week'?start:start+1,observed,'open','{}');
      }
    }
    const {five,week}=trialReport(db,start).windows;
    expect(five.cycles).toEqual({open:2});
    expect(week.cycles).toEqual({incomplete:2});
  }finally{db.close()}
});

const fixture=run=>async()=>{
  const db=openStore(':memory:');
  try{await run(db,sample=>recordTrials(db,[sample],sample.readAt));}finally{db.close();}
};

test('旧库重建报表索引后按窗口保留所有终态和到期记录',()=>{
  const directory=mkdtempSync(join(tmpdir(),'quota-report-'));
  const path=join(directory,'quality.sqlite');
  let db=openStore(path);
  try{
    db.exec('DROP INDEX quota_trial_report');
    const insert=db.query('INSERT INTO quota_trials VALUES(?,?,?,?,?,?)');
    const expected={five:{},week:{}};
    for(const kind of ['five','week']){
      for(const state of ['partial','missing','incomplete','unmatched','plan_changed','reset','other','open']){
        for(const offset of [-90*24*hour-1,-90*24*hour,-1,0,1]){
          const reset=start+(kind==='five'?0:1);
          insert.run(state+offset,kind,reset,start+offset,state,'{}');
          if(offset>0 || offset< -90*24*hour)continue;
          const key=state==='open' && reset<=start?'incomplete':state;
          expected[kind][key]=(expected[kind][key]??0)+1;
        }
      }
    }
    db.close();
    db=openStore(path);
    const {five,week}=trialReport(db,start).windows;
    expect(five.cycles).toEqual(expected.five);
    expect(week.cycles).toEqual(expected.week);
    expect(db.query('SELECT count(*) AS total FROM quota_trials').get().total).toBe(80);
  }finally{db.close();rmSync(directory,{recursive:true,force:true});}
});

for(const gaps of [false,true])test('稀疏算法按相同周期配对，统计结果与独立排序一致 · 中间缺样 '+gaps,fixture(db=>{
  const insert=db.query('INSERT INTO quota_trials VALUES(?,?,?,?,?,?)');
  const reference=errors=>{
    const sorted=errors.slice().sort((left,right)=>left-right);
    const count=sorted.length;
    return {count,mean:sorted.reduce((sum,value)=>sum+value,0)/count,
      median:(sorted[Math.floor((count-1)/2)]+sorted[Math.floor(count/2)])/2,p90:sorted[Math.ceil(count*0.9)-1]};
  };
  for(const kind of ['five','week']){
    const samples=[];
    for(let index=0;index<137;index++){
      const current=100+(index*13)%37;
      const forecasts={current,previous:100+index%11};
      if(index%3)forecasts.delta=100+index%29;
      if(index<80 || gaps && index===115)forecasts.median=current;
      if(gaps && index===136)delete forecasts.previous;
      if(index>80)forecasts.similar=100+index%43;
      samples.push(forecasts);
      const values={tokens:forecasts,usd:{current:100}};
      const data={last:{tokens:100,usd:100},predictions:[{threshold:25,values}]};
      insert.run(String(index),kind,start+index,start-137+index,'complete',JSON.stringify(data));
    }
    const scores=trialReport(db,start).windows[kind].scores;
    expect(scores.map(row=>row.method)).toEqual(['current','previous','median','current','delta','similar']);
    for(const score of scores.filter(row=>row.metric==='tokens')){
      const paired=samples.filter(row=>Number.isFinite(row[score.method]));
      expect(score.absolutePercentageError).toEqual(reference(paired.map(row=>row[score.method]-100)));
      expect(score.currentOnSameCycles).toEqual(reference(paired.map(row=>row.current-100)));
      if(score.method==='current')continue;
      const wins=paired.filter(row=>row[score.method]<row.current).length;
      const losses=paired.filter(row=>row[score.method]>row.current).length;
      expect(score.paired).toMatchObject({wins,losses,ties:paired.length-wins-losses});
    }
  }
}));

test('零用量滚动窗口只占一行，首次消费固定周期并保留零基线',fixture((db,add)=>{
  for(const kind of ['five','week'])for(const lag of [0,1000,120000]){
    const key=kind+lag,duration=(kind==='five'?5:168)*hour;
    const send=(minute,used,anchor)=>add(point(used,{key,kind,readAt:start+minute*60000,resetAt:anchor+duration}));
    for(let minute=0;minute<360;minute++)send(minute,0,start+minute*60000-lag);
    const anchor=start+359*60000+15000;
    for(const used of [10,25,50,75,100])send(360+used,used,anchor);
  }
  for(const kind of ['five','week']){
    const report=trialReport(db,start+8*hour).windows[kind];
    expect(report.cycles).toEqual({complete:3});
    expect(report.scores.filter(row=>row.method==='current')).toHaveLength(8);
    for(const row of report.scores)expect(row.absolutePercentageError.count).toBe(3);
  }
}));

test('真实重置、固定窗口、旧读数和套餐变化不得合并',fixture((db,add)=>{
  for(const kind of ['five','week'])for(const scenario of ['manual','used','fixed','plan','expired','late']){
    const key=kind+scenario,duration=(kind==='five'?5:168)*hour;
    const first=scenario==='fixed'?start-hour:scenario==='expired'?start-duration+60000:start;
    add(point(scenario==='used'?10:0,{key,kind,readAt:start,resetAt:first+duration}));
    if(scenario==='manual')resetTrials(db,key,start+1);
    const next=start+60000;
    add(point(0,{key,kind,readAt:next,resetAt:next+duration,plan:scenario==='plan'?'new':'private-plan'}));
    if(scenario==='late')add(point(0,{key,kind,readAt:start+1000,resetAt:start+1000+duration}));
  }
  for(const kind of ['five','week'])expect(trialReport(db,start+60000).windows[kind].cycles).toEqual({open:6,reset:4,incomplete:1});
}));

test('对照胜率仅比较相同周期，置信区间排除平局且小样本不建议替换',fixture((db,add)=>{
  for(let index=0;index<31;index++){
    const key='pair'+index;
    for(const used of [0,10,25,100])add(point(used,{key,usd:used+(index && (used===10 || used===25)?5:0)}));
    const score=trialReport(db,start+2*hour).windows.five.scores.find(row=>row.method==='delta' && row.metric==='usd');
    expect(score.paired).toMatchObject({wins:index,losses:0,ties:1,winRate:index?1:null,enoughSamples:index>=30});
    if(index)expect(score.paired.winRate95[1]).toBeCloseTo(1);
    else expect(score.paired.winRate95).toBeNull();
  }
}));

test('漂移前的时间戳重新出现不覆盖消费中的窗口或终态',fixture((db,add)=>{
  for(const kind of ['five','week']){
    const send=(minute,anchor,used)=>add(point(used,{key:kind,kind,readAt:start+minute*60000,resetAt:start+(kind==='five'?5:168)*hour+anchor*60000}));
    send(0,0,0);send(1,1,0);send(2,2,10);
    const rows=()=>db.query('SELECT * FROM quota_trials').all();
    const frozen=rows();
    send(3,0,0);send(4,1,100);
    expect(rows()).toEqual(frozen);
    send(5,2,100);
    const complete=rows();
    send(6,0,0);
    expect(rows()).toEqual(complete);
    expect(trialReport(db,start+hour).windows[kind].cycles).toEqual({complete:1});
  }
}));

test('配对统计先逐周期比较再排序，不能把两列误差各自排序后比较',fixture((db,add)=>{
  for(const [index,[early,middle]] of [[10,25],[4,25],[18,30],[1,10]].entries()){
    const key='order'+index;
    for(const used of [0,10,25,100])add(point(used,{key,usd:used===10?early:used===25?middle:used}));
  }
  const result=trialReport(db,start+2*hour).windows.five.scores.find(row=>row.method==='delta' && row.metric==='usd');
  expect(result.paired).toMatchObject({wins:1,losses:1,ties:2,winRate:0.5});
}));

test('切换窗口后旧重置时间重现，不得重开终态或覆盖新窗口',fixture((db,add)=>{
  for(const kind of ['five','week'])for(const terminal of ['complete','partial','reset','unmatched','missing','plan_changed']){
    const key=kind+terminal,resetAt=start+(kind==='five'?5:168)*hour;
    let elapsed=0;
    const send=(used,patch={})=>add(point(used,{key,kind,resetAt,readAt:start+(++elapsed)*1000,...patch}));
    send(terminal==='partial'?10:0);send(25);
    if(terminal==='reset')send(5);
    else if(terminal==='unmatched')send(50,{tokens:2500});
    else if(terminal==='plan_changed')send(50,{plan:'next'});
    else send(100,{complete:terminal!=='missing'});
    const rows=()=>db.query('SELECT * FROM quota_trials ORDER BY rowid').all();
    expect(rows().at(-1).state).toBe(terminal);
    send(0,{resetAt:resetAt+1000});
    const frozen=rows();
    for(const used of [0,10,50,100]){
      send(used);
      expect(rows()).toEqual(frozen);
    }
    send(100,{resetAt:resetAt+1000});
    expect(rows().at(-1).state).toBe('complete');
  }
}));

test('各检查点只冻结首次跨越的最高档，重复和乱序样本不改变预测',fixture((db,add)=>{
  for(let mask=0;mask<64;mask++){
    const key='mask-'+mask,expected=[];
    add(point(0,{key}));
    let previous=0;
    for(const [index,used] of [9,10,26,49,50,76].entries())if(mask & (1<<index)){
      const crossed=[75,50,25,10].find(threshold=>previous<threshold && threshold<=used);
      if(crossed)expected.push([crossed,used]);
      add(point(used,{key}));add(point(used,{key,complete:false}));add(point(previous,{key}));
      previous=used;
    }
    add(point(100,{key}));
    const row=db.query('SELECT state,data FROM quota_trials ORDER BY rowid DESC LIMIT 1').get();
    expect(row.state).toBe('complete');
    expect(JSON.parse(row.data).predictions.map(({threshold,point})=>[threshold,point.used])).toEqual(expected);
  }
}));

test('额度到期使用闭区间，九十天淘汰使用开区间，终态不再更新',fixture(db=>{
  const day=24*hour;
  for(const kind of ['five','week'])for(const delta of [-1,0,1]){
    const key=kind+delta;
    recordTrials(db,[point(0,{key,kind,readAt:start,resetAt:start+day+delta})],start);
  }
  const states=()=>db.query('SELECT state FROM quota_trials ORDER BY rowid').all().map(row=>row.state);
  recordTrials(db,[],start+day);
  expect(states()).toEqual(['incomplete','incomplete','open','incomplete','incomplete','open']);
  for(const offset of [-1,0,1]){
    recordTrials(db,[],start+90*day+offset);
    expect(states()).toEqual(offset>0?[]:Array(6).fill('incomplete'));
  }
}));

test('restart keeps frozen samples without backfilling skipped checkpoints',()=>{
  const directory=mkdtempSync(join(tmpdir(),'quota-trials-'));
  const path=join(directory,'trial.sqlite');
  let db=openStore(path);
  try{
    recordTrials(db,[point(0),point(28)],start+hour);
    db.close();db=openStore(path);
    recordTrials(db,[point(79),point(100)],start+2*hour);
    const report=trialReport(db,start+2*hour);
    expect([...new Set(report.windows.five.scores.map(row=>row.threshold))]).toEqual([25,75]);
    expect(report.windows.five.cycles).toEqual({complete:1});
  }finally{db.close();rmSync(directory,{recursive:true,force:true});}
});

test('failed comparison storage leaves the existing estimates intact',fixture(async db=>{
  const gateway=new MagpieHost({detectionStore:db,now:()=>start});
  const account={accountKey:'A',provider:'codex',kind:'oauth',user:'test'};
  const windows=[{label:'5 小时',resetAt:start+hour,used:25}];
  const statuses=new Map([['A',{quota:{report:{windows,readAt:start}}}]]);
  gateway.json=async()=>({offset:0,total:1,rows:[{provider:'codex',providerAccount:'test',status:200,t:new Date(start-1).toISOString(),
    cost:2,priced:true,in:100,out:40,cache_read:20,cache_write:10}]});
  const baseline=quotaEstimates(gateway.json,()=>start);
  db.exec('DROP TABLE quota_trials');
  for(const read of [baseline,gateway.quotaEstimates])read([account],statuses);
  await Bun.sleep(1);
  const display=gateway.quotaEstimates([account],statuses);
  expect(display).toEqual(baseline([account],statuses));
  expect(display.get('A')[0]).toMatchObject({usd:8,tokens:680});
  expect(gateway.trialError).toBe(true);
}));

test('回拨后独立周期可完成且不覆盖未来记录',fixture((db,add)=>{
  add(point(0,{readAt:start+3*hour,resetAt:start+8*hour}));
  for(const used of [0,50,100])add(point(used));
  expect(trialReport(db,start+2*hour).windows.five.cycles).toEqual({complete:1});
  expect(trialReport(db,start+3*hour).windows.five.cycles).toEqual({complete:1,open:1});
}));

test('freeze checkpoints, reject stale data and score against local exhaustion only',fixture((db,add)=>{
  add(point(0));add(point(10,{tokens:1200,usd:9}));add(point(13));add(point(4));
  for(const used of [25,50,75])add(point(used));
  expect(trialReport(db,start+hour).windows.five.scores).toEqual([]);
  add(point(100));add(point(100));
  const report=trialReport(db,start+2*hour);
  const find=metric=>report.windows.five.scores.find(row=>row.threshold===10 && row.metric===metric && row.method==='current');
  expect(find('usd').absolutePercentageError).toEqual({count:1,mean:10,median:10,p90:10});
  expect(find('tokens').absolutePercentageError.mean).toBe(20);
  const delta=report.windows.five.scores.find(row=>row.threshold===25 && row.metric==='tokens' && row.method==='delta');
  expect(delta.absolutePercentageError.mean).toBeCloseTo(13.333333,4);
  expect(delta.currentOnSameCycles.mean).toBe(0);
  expect(report.windows.week.status).toBe('insufficient_data');
  const record=db.query('SELECT * FROM quota_trials').get();
  expect(JSON.stringify(record)).not.toContain('private-');
  expect(JSON.parse(record.data).predictions.map(item=>item.threshold)).toEqual([10,25,50,75]);
}));

test('partial, reset, missing and unmatched samples cannot train or score',fixture((db,add)=>{
  add(point(40));add(point(50,{tokens:9000}));add(point(100));
  const data=JSON.parse(db.query('SELECT data FROM quota_trials').get().data);
  expect(data.predictions.at(-1).values.tokens.delta).toBe(50000);
  for(const key of ['reset','missing','unmatched','drop','rollback'])add(point(0,{key}));
  add(point(10,{key:'rollback',tokens:1200}));add(point(11,{key:'rollback'}));
  resetTrials(db,'reset',start+1);add(point(100,{key:'reset'}));
  add(point(25,{key:'missing',complete:false}));add(point(25,{key:'unmatched',tokens:0}));
  add(point(60,{key:'drop'}));add(point(5,{key:'drop',readAt:start+hour*2}));
  const report=trialReport(db,start+3*hour).windows.five;
  expect(report.cycles).toEqual({partial:1,reset:2,missing:2,unmatched:1});expect(report.scores).toEqual([]);
  recordTrials(db,[],start+91*24*hour);expect(db.query('SELECT count(*) total FROM quota_trials').get().total).toBe(0);
}));

test('compare historical predictions on matched cycles without future leakage',fixture((db,add)=>{
  for(let index=0;index<4;index++)for(const used of [0,10,100]){
    const offset=index*5*hour;
    add(point(used,{resetAt:start+offset+5*hour,readAt:start+offset+used*60000,usd:used*(index+1)}));
  }
  const rows=trialReport(db,start+20*hour).windows.five.scores.filter(row=>row.metric==='usd');
  for(const method of ['median','similar']){
    const result=rows.find(row=>row.method===method);
    expect(result.absolutePercentageError).toEqual({count:1,mean:50,median:50,p90:50});
    expect(result.currentOnSameCycles.mean).toBe(0);
  }
  expect(rows.find(row=>row.method==='previous').absolutePercentageError.count).toBe(3);
}));

test('background reload samples both windows with one shared ledger read per sample including zero',fixture(async db=>{
  let time=start,used=0,reads=0;
  const host=new FakeHost();host.rows=host.rows.slice(0,1);
  const gateway=new MagpieHost({detectionStore:db,now:()=>time});
  gateway.json=async()=>{
    reads++;
    return {offset:0,total:1,rows:[{provider:'codex',providerAccount:host.rows[0].user,status:200,t:new Date(time-1).toISOString(),
      cost:used,priced:true,in:used*60,out:used*20,cache_read:used*20,model:'test'}]};
  };
  host.sampleQuota=gateway.sampleQuota;
  host.quotaSnapshot=async()=>new Map([['A',{quota:{report:{readAt:time,windows:[{label:'5 小时',resetAt:start+5*hour,used},{label:'周额度',resetAt:start+168*hour,used}]}}}]]);
  const engine=new Engine(db,host,{now:()=>time});
  try{
    for(used of [0,10,25,50,75,100]){
      time+=60000;await engine.reload();await Bun.sleep(1);
      const display=gateway.quotaEstimates(engine.catalog,engine.statusByKey);
      if(used)expect(display.get('A').map(item=>[item.usd,item.tokens])).toEqual([[100,10000],[100,10000]]);
    }
    expect(reads).toBe(6);
    const url=new URL('http://127.0.0.1:3468/api/quota-comparison');
    const route=apiHandler({db,host:gateway,now:()=>time,sessions:{has:value=>value==='allowed'}},3468);
    expect((await route(new Request(url),url)).status).toBe(401);
    const response=await route(new Request(url,{headers:{'x-quality-session':'allowed'}}),url);
    const report=await response.json();
    for(const kind of ['five','week'])expect(report.windows[kind].cycles.complete).toBe(1);
    expect(JSON.stringify(report)).not.toContain(host.rows[0].user);
    expect(report.storageError).toBe(false);
  }finally{await engine.stop();}
}));
