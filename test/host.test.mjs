import { expect, test } from 'bun:test';
import { listChatGptAccounts } from '../src/host/accounts.mjs';
import { localGateway, MagpieHost } from '../src/host/magpie.mjs';
import { readHostStatus, readQuota, preflight, requiredWindows } from '../src/host/eligibility.mjs';
import { scoreCandy } from '../src/domain/candy.mjs';
import { editableModels, resolveEffort, validateSettings } from '../src/domain/settings.mjs';
import {detectionHeaders} from '../src/host/detection-session.mjs';
import {quotaEstimates} from '../src/host/quota-estimates.mjs';
import {readHtmlStream} from '../src/host/html-stream.mjs';

test('非法流载荷既不能隐式转文本也不能被已有 delta 掩盖',async()=>{
  const part=text=>({type:'output_text',text});
  const message=content=>({type:'message',role:'assistant',content});
  const frame=event=>'data: '+JSON.stringify(event)+'\n\n';
  const delta=value=>frame({type:'response.output_text.delta',delta:value});
  for(const invalid of [null,{},true,3,[],['ok']]){
    const outputs=[[message([part('ok'),part(invalid)])],[message([invalid])],[invalid]];
    if(!Array.isArray(invalid))outputs.push(invalid,[message(invalid)]);
    for(const type of ['response.completed','response.done']){
      const end=output=>frame({type,response:{status:'completed',output}});
      const cases=[delta(invalid)+end([message([part('ok')])]),...outputs.map(output=>delta('partial')+end(output))];
      for(const stream of cases)expect(await readHtmlStream(new Response(stream).body)).toEqual({outcome:'unknown',code:'incomplete_response'});
    }
  }
});

test('quota snapshot isolates malformed windows from healthy accounts',async()=>{
  const accounts=['one','two'].map(user=>({accountKey:user,provider:'codex',kind:'oauth',user}));
  const now=Date.now();
  for(const invalid of [null,{name:42},{name:'week',resetsAt:{toString:null}}]){
    const data=accounts.map(({user},index)=>({provider:'codex',user,readAt:new Date(now).toISOString(),
      windows:index?[invalid]:[{name:'week',used:10}]}));
    const snapshot=await MagpieHost.prototype.quotaSnapshot.call({now:()=>now,json:async()=>({data})},accounts);
    expect(snapshot.get('one').quota.week.state).toBe('ok');
    expect(snapshot.get('two').quota.week.state).toBe('unknown');
  }
});

const now = Date.UTC(2026,11,3);
const row = {id:'test',provider:'codex',pin:'codex/test',on:false,kind:'account',user:'test@example.test',models:[{id:'codex/demo',reasoning_levels:['high']}]};
const [account] = listChatGptAccounts({data:[row]},'lab');
test('用本机账本按账号和窗口估算总费用，不发模型请求',async()=>{
  const hour=3600000,resetAt=now+2*hour,readAt=now-hour/2;
  const windows=[{label:'5 小时',resetAt,used:25},{label:'周额度',resetAt,used:50}];
  const status=new Map([[account.accountKey,{quota:{report:{readAt,windows}}}]]);
  const usage=(hours,cost,extra={})=>({t:new Date(now+hours*hour).toISOString(),provider:'codex',providerAccount:account.user.toUpperCase(),status:200,priced:true,cost,...extra});
  const requests=[];
  let rows=[usage(-.25,100),usage(-1,2,{in:100,out:40,cache_read:20,cache_write:10,reasoning:30,cache_write_1h:5}),usage(-1.5,50,{providerAccount:'other@example.test'}),usage(-2,50,{status:429}),usage(-4,4,{in:20,out:10,cacheRead:100,cacheWrite:0}),usage(-170,80)];
  let time=now;
  const estimates=quotaEstimates(async(path)=>{requests.push(path);return {rows,offset:0,total:rows.length};},()=>time);
  expect(estimates([account],status).size).toBe(0);
  expect(estimates([account],status).size).toBe(0);
  await Bun.sleep(0);
  expect(requests).toEqual(['/v1/magpie/usage/requests?period=30d&provider=codex&via=through&limit=500&offset=0']);
  expect(estimates([account],status).get(account.accountKey)).toEqual([{...windows[0],readAt,usd:8,tokens:680},{...windows[1],readAt,usd:12,tokens:600}]);
  expect(estimates([account,{...account,accountKey:'other'}],status).size).toBe(0);
  rows=[usage(-1,2,{priced:false}),usage(-4,4)];
  time+=61000;
  const amounts=()=>estimates([account],status).get(account.accountKey)?.map(item=>item.usd);
  expect(amounts()).toEqual([8,12]);
  await Bun.sleep(0);
  expect(amounts()).toEqual([8,12]);
  rows=[usage(-1,3),usage(-4,5)];
  time+=61000;
  expect(amounts()).toEqual([8,12]);
  await Bun.sleep(0);
  expect(amounts()).toEqual([12,16]);
  expect(estimates([account],status).get(account.accountKey).every(item=>item.tokens===undefined)).toBe(true);
  windows[0].used=0;
  expect(amounts()).toEqual([16]);
  windows[0].used=1;
  expect(amounts()).toEqual([16]);
});

test('回拨立即重读账本且旧请求晚到不能污染估算和采样',async()=>{
  let time=now,calls=0;const old=Promise.withResolvers(),observed=[];
  const ledger=cost=>({total:1,offset:0,rows:[{t:new Date(time-1000).toISOString(),provider:'codex',providerAccount:account.user,status:200,priced:true,cost}]});
  const estimates=quotaEstimates(async()=>++calls===1?old.promise:ledger(2),()=>time,(_,at)=>observed.push(at));
  const windows=[{label:'5 小时',resetAt:now+3600000,used:20}];
  const read=()=>estimates([account],new Map([[account.accountKey,{quota:{report:{readAt:time,windows}}}]])).get(account.accountKey);
  read();time-=3600000;read();await Bun.sleep(0);
  expect(read()[0].usd).toBe(10);old.resolve(ledger(9));await Bun.sleep(0);
  expect(observed).toEqual([time]);expect(read()[0].usd).toBe(10);
  expect(calls).toBe(2);time-=1000;read();await Bun.sleep(0);
  expect(calls).toBe(3);expect(read()[0].usd).toBe(10);
});

test('两个窗口独立重置，未计价只沿用同一套餐同一窗口的估算',async()=>{
  const hour=3600000;
  let time=now,priced=true;
  const windows=[{label:'5 小时',resetAt:now+hour,used:4},{label:'周额度',resetAt:now+2*hour,used:20}];
  const report={readAt:now,plan:'plus',windows};
  const status=new Map([[account.accountKey,{quota:{report}}]]);
  const estimates=quotaEstimates(async()=>({total:1,offset:0,rows:[{t:new Date(time-1000).toISOString(),provider:'codex',providerAccount:account.user,status:200,priced,cost:2}]}),()=>time);
  const read=()=>estimates([account],status).get(account.accountKey)?.map(item=>item.usd)??[];
  const advance=async()=>{time+=hour;report.readAt=time;read();await Bun.sleep(0);return read();};
  read();await Bun.sleep(0);expect(read()).toEqual([50,10]);
  priced=false;windows[0].resetAt+=5*hour;windows[0].used=1;
  expect(await advance()).toEqual([10]);
  windows[1].resetAt+=168*hour;
  expect(await advance()).toEqual([]);
  priced=true;expect(await advance()).toEqual([200,10]);
  report.plan='pro';expect(read()).toEqual([]);
  priced=false;expect(await advance()).toEqual([]);
});

test('旧账本读取晚于归零返回时不回填旧金额',async()=>{
  const window={label:'5 小时',resetAt:now+3600000,used:10};
  const status=new Map([[account.accountKey,{quota:{report:{readAt:now,windows:[window]}}}]]);
  const pending=Promise.withResolvers();
  const estimates=quotaEstimates(()=>pending.promise,()=>now);
  const read=()=>estimates([account],status).size;
  expect(read()).toBe(0);window.used=0;expect(read()).toBe(0);
  pending.resolve({total:1,offset:0,rows:[{t:new Date(now-1000).toISOString(),provider:'codex',providerAccount:account.user,status:200,priced:true,cost:1}]});
  await Bun.sleep(0);window.used=2;expect(read()).toBe(0);
});

test('多账号周账本超过一万六千条，按账号汇总并在覆盖窗口后停止翻页',async()=>{
  const resetAt=now+168*3600000-16500*1000;
  const windows=[{label:'周额度',resetAt,used:50}];
  const status=new Map([[account.accountKey,{quota:{report:{readAt:now,windows}}}]]);
  let pages=0;
  const estimates=quotaEstimates(async path=>{
    const offset=Number(new URL(path,'http://localhost').searchParams.get('offset'));
    pages++;
    const rows=Array.from({length:500},(_,index)=>({t:new Date(now-(offset+index)*1000).toISOString(),provider:'codex',providerAccount:(offset+index)%2?'other':account.user,status:200,priced:true,cost:1}));
    return {rows,offset,total:40000};
  },()=>now);
  estimates([account],status);await Bun.sleep(0);
  expect(estimates([account],status).get(account.accountKey)?.[0].usd).toBe(16502);
  expect(pages).toBe(34);
});

test('周账本翻页中断仍显示完整的五小时估算',async()=>{
  const minute=60000,resetAt=now+240*minute;
  const windows=[{label:'5 小时',resetAt,used:25},{label:'周额度',resetAt,used:50}];
  const status=new Map([[account.accountKey,{quota:{report:{readAt:now,windows}}}]]);
  const estimates=quotaEstimates(async path=>{
    if(!path.endsWith('offset=0'))throw Error('timeout');
    const rows=Array.from({length:500},(_,index)=>({t:new Date(now-index*minute).toISOString(),provider:'codex',providerAccount:account.user,status:200,priced:true,cost:1}));
    return {offset:0,rows,total:2500};
  },()=>now);
  estimates([account],status);await Bun.sleep(0);
  expect(estimates([account],status).get(account.accountKey)).toEqual([{...windows[0],readAt:now,usd:244}]);
});

test('翻页时新增网关请求不重复计费，周额度覆盖超过两千条记录',async()=>{
  const minute=60000,resetAt=now+5*60*minute;
  const windows=[{label:'5 小时',resetAt:resetAt-60*minute,used:25},{label:'周额度',resetAt,used:50}];
  const status=new Map([[account.accountKey,{quota:{report:{readAt:now,windows}}}]]);
  const estimates=quotaEstimates(async path=>{
    const offset=Number(new URL(path,'http://localhost').searchParams.get('offset'));
    const added=offset?1:0,total=2500+added;
    const rows=Array.from({length:Math.min(500,total-offset)},(_,index)=>({t:new Date(now-(offset+index-added)*minute).toISOString(),provider:'codex',providerAccount:account.user,status:200,priced:true,cost:1}));
    return {offset,rows,total};
  },()=>now);
  estimates([account],status);await Bun.sleep(0);
  expect(estimates([account],status).get(account.accountKey)).toEqual([{...windows[0],readAt:now,usd:244},{...windows[1],readAt:now,usd:5000}]);
});

test('额度估算只计窗口闭区间内已定价的同账号成功请求',async()=>{
  const hour=3600000,start=now-4*hour,readAt=now-1000,resetAt=start+5*hour;
  const window={label:'5 小时',resetAt,used:50};
  for(const edge of [start,readAt])for(const distance of [-1,0,1])for(const variant of ['priced','unpriced','other','429']){
    const at=edge+distance;
    const usage=(time,extra={})=>({t:new Date(time).toISOString(),provider:'codex',providerAccount:account.user.toUpperCase(),status:200,priced:true,cost:2,...extra});
    const extra={cost:4,...(variant==='unpriced'?{priced:false}:variant==='other'?{providerAccount:'other@example.test'}:variant==='429'?{status:429}:{})};
    const rows=[usage(now-hour),usage(at,extra)].sort((first,second)=>Date.parse(second.t)-Date.parse(first.t));
    const estimates=quotaEstimates(async()=>({rows,offset:0,total:rows.length}),()=>now);
    const status=new Map([[account.accountKey,{quota:{report:{readAt,windows:[window]}}}]]);
    estimates([account],status);await Bun.sleep(0);
    const inside=at>=start && at<=readAt;
    const expected=inside && variant==='unpriced'?undefined:[{...window,readAt,usd:inside && variant==='priced'?12:4}];
    expect(estimates([account],status).get(account.accountKey)).toEqual(expected);
  }
});

test('单账号网关并发使用宿主管理 API，空闲时也能回读覆盖值和继承设置',async()=>{
  let override=null;
  const writes=[];
  const host=new MagpieHost({instance:'lab',key:async role=>role==='admin'?'management-fixture':null,fetcher:async(url,options)=>{
    const path=new URL(url).pathname;
    if(path==='/v1/magpie/accounts')return Response.json({data:[row]});
    if(path==='/v1/magpie/concurrency')return Response.json({data:{}});
    expect(options.headers.get('authorization')).toBe('Bearer management-fixture');
    if(path==='/v1/magpie/admin/providers')return Response.json({providers:[{id:'codex',maxConcurrency:4,
      accountConcurrency:override===null?{}:{[row.user]:override}}]});
    expect(path).toBe('/v1/magpie/admin/provider/accountconcurrency');
    expect(options.method).toBe('POST');
    const command=JSON.parse(options.body);
    writes.push(command);override=command.limit;
    return Response.json({providers:[{id:'codex'}]});
  }});
  for(const [limit,result] of [[3,3],[0,0],[null,4]]){
    expect(await host.setAccountConcurrency(account.accountKey,limit)).toEqual({used:0,limit:result,override:limit});
    expect(writes.at(-1)).toEqual({id:'codex',account:row.user,limit});
  }
  await expect(host.setAccountConcurrency(account.accountKey,1001)).rejects.toThrow('invalid_account_concurrency');
  await expect(host.setAccountConcurrency('unknown',3)).rejects.toThrow('account_unavailable');
  expect(writes).toHaveLength(3);
});
test('仅接受宿主 codex 账号、校验 pin、忽略 Gemini', () => {
  expect(listChatGptAccounts({data:[row,{...row,provider:'gemini'},{...row,id:'wrong'}]},'lab')).toEqual([account]);
  expect(() => localGateway('https://example.org')).toThrow();
  expect(account.observedOn).toBe(false);
  for(const plan of ['plus','free','pro100','pro']) {
    expect(listChatGptAccounts({data:[{...row,plan}]},'lab')[0].plan).toBe(plan);
  }
  expect(account.plan).toBeNull();
});
test('额度不能由过期读数或同名远端卡推断', () => {
  const card = {provider:'codex',user:row.user,readAt:new Date(now).toISOString(),windows:[{name:'5 hours',used:100},{name:'7 days',used:15}]};
  const snapshot = readQuota({data:[card,{...card,from:'remote'}]},account,now);
  expect(preflight({login:'ok',cooldown:'clear',quota:snapshot})).toBe('quota5h_full');
  expect(readQuota({data:[card]},account,now+61_000).five.state).toBe('unknown');
  expect(readQuota({data:[card,card]},account,now).week.state).toBe('unknown');
});
test('Free 主月额度保留倒计时，附加窗口不显示',()=>{
  const reset=now+86400000;
  const primary={name:'30 days',used:52,resetsAt:new Date(reset).toISOString()};
  const card={provider:'codex',user:row.user,plan:'free',readAt:new Date(now).toISOString(),windows:[primary,{...primary,aside:true}]};
  const quota=readQuota({data:[card]},account,now);
  expect(quota.month.resetAt).toBe(reset);
  const expired=readQuota({data:[{...card,plan:'Plus'}]},{...account,plan:'Free'},now);
  expect(expired.month).toEqual(quota.month);
  expect(quota.report.windows.map(item=>item.resetAt)).toEqual([reset,undefined]);
});

test('两种主额度只显示宿主明确返回的刷新时刻',()=>{
  const fiveReset=now+4*3600000,weekReset=now+36*3600000;
  const quota=readQuota({data:[{provider:'codex',user:row.user,readAt:new Date(now).toISOString(),windows:[
    {name:'5 hours',used:11,resetsAt:new Date(fiveReset).toISOString()},
    {name:'weekly',used:22,resetsAt:new Date(weekReset).toISOString()},
    {name:'7 days',used:37,pool:'remote',resetsAt:new Date(weekReset).toISOString()},
    {name:'30 days',used:17,resetsAt:new Date(weekReset).toISOString()},
  ]}]},account,now);
  expect(quota.report.windows).toEqual([
    {label:'5 小时',used:11,resetAt:fiveReset},{label:'周额度',used:22,resetAt:weekReset},
    {label:'周额度',used:37},{label:'30 天',used:17},
  ]);
});
test('仅周额度账号按周窗口检测及恢复，已有 5 小时窗口缺读数仍跳过', () => {
  const week={name:'7 days',used:33};
  const image={name:'Image generation',text:true,lane:'images',aside:true};
  const quota=(windows,readAt=now,since=null)=>readQuota({data:[{provider:'codex',user:account.user,plan:'plus',windows,readAt:new Date(readAt).toISOString()}]},account,now,since);
  const reason=value=>preflight({login:'ok',cooldown:'clear',quota:value});
  const weekly=quota([week,image]);
  expect(reason(weekly)).toBeNull();
  expect(requiredWindows(weekly)).toEqual([weekly.week]);
  expect(reason(quota([{...week,used:100}]))).toBe('quota_week_full');
  expect(reason(quota([week],now-61000))).toBe('quota_unknown');
  expect(reason(quota([week],now-1,now-1))).toBe('quota_unknown');
  expect(reason(quota([week],now,now-1))).toBeNull();
  for(const windows of [[image],[{name:'7 days'}],[week,week],[week,{name:'5 hours'}],[week,{name:'5 hours',text:true}]]){
    expect(reason(quota(windows))).toBe('quota_unknown');
  }
});

test('按实际路由显示账号的运行中模型和最近完成请求的 TPS',async()=>{
  const seat={id:'account-final',provider:'codex',kind:'account',user:account.user.toUpperCase()};
  const completed={time:new Date(now-10000).toISOString(),done:true,status:200,ms:6000,ttft:1000,out:321,
    model:'group/alias',served:'codex/gpt-actual',tries:[{id:'other',done:true,status:503},{id:seat.id,done:true,status:200}],
    order:[{...seat,id:'other',user:'other@example.test'},seat]};
  const active={...completed,time:new Date(now-2000).toISOString(),done:false,tries:[{id:seat.id,done:false,model:'codex/gpt-running'}]};
  let routes=[completed,active];
  const host=new MagpieHost({now:()=>now,key:async role=>role==='admin'?'fixture':null,fetcher:async(url,options)=>{
    expect(new URL(url).pathname).toBe('/v1/magpie/trace');
    expect(options.headers.get('authorization')).toBe('Bearer fixture');
    return Response.json({routes});
  }});
  const other={...account,user:'other@example.test',accountKey:'other'};
  const measurement={model:'gpt-actual',at:now-4000,tps:64.2};
  expect([...(await host.accountActivity([account,other])).entries()]).toEqual([[account.accountKey,{
    display:{model:'gpt-running',running:true,at:now-2000,tps:null},measurement}]]);
  routes=[completed,{...completed,time:new Date(now-4000).toISOString(),ms:2000,status:503}];
  expect([...(await host.accountActivity([account,other])).entries()]).toEqual([[account.accountKey,{display:{...measurement,running:false},measurement}]]);
  routes=[completed,{...completed,time:new Date(now-8000).toISOString(),reasoningHidden:true}];
  expect((await host.accountActivity([account])).get(account.accountKey)).toMatchObject({display:{model:'gpt-actual',at:now-2000,tps:null},measurement});
  expect((await host.accountActivity([account,{...account,accountKey:'duplicate'}])).size).toBe(0);
});

test('会话匹配只接受唯一用户名，忽略大小写、账号顺序和无效席位',async()=>{
  const host=new MagpieHost({now:()=>now});
  const routes=['alpha','BETA',null,42,''].map((user,index)=>({session:'test-'+index,time:new Date(now).toISOString(),
    tries:[{id:index}],order:[{id:index,provider:'codex',kind:'account',who:user}]}));
  host.json=async()=>({routes});
  const catalog=['ALPHA','Alpha','alpha','beta','',null].map((user,index)=>({accountKey:String(index),user}));
  for(let mask=0;mask<64;mask++){
    const selected=catalog.filter((row,index)=>mask & (1<<index));
    const expected=['alpha','beta'].flatMap(name=>{
      const matches=selected.filter(row=>row.user?.toLowerCase()===name);
      return matches.length===1?[matches[0].accountKey]:[];
    });
    for(const rows of [selected,selected.toReversed()]){
      const seen=await host.recentConversationAccounts(rows,now);
      expect([...seen.values()].map(item=>item.key)).toEqual(expected);
    }
  }
});

test('动态窗口忽略插件检测会话，只保留真实用户会话', async()=>{
  const headers=detectionHeaders();
  const host=new MagpieHost({now:()=>now,key:async()=>'fixture',fetcher:async(url)=>{
    if(new URL(url).pathname==='/v1/magpie/trace')return Response.json({routes:[
      {session:headers.session_id,agent:'Bun',time:new Date(now-1000).toISOString(),done:true,ms:200,tries:[{id:'check',done:true,status:200}],order:[{id:'check',provider:'codex',kind:'account',user:account.user}]},
      {session:'real-user-session',agent:'Codex',time:new Date(now-1000).toISOString(),done:false,tries:[{id:'real',done:false}],order:[{id:'real',provider:'codex',kind:'account',user:account.user}]},
    ]});
    return Response.json({});
  },key:async()=> 'fixture'});
  const observations=await host.recentConversationAccounts([account],now-60000);
  expect(observations.size).toBe(1);
  expect([...observations.values()][0]).toMatchObject({key:account.accountKey,inflight:1});
});

test('仅付费 OAuth 订阅卡的 until 提供到期时间，Free 和额度重置时间不提供日期',()=>{
  const until='2026-12-15T09:30:00+08:00';
  const card={provider:'codex',user:account.user,kind:'subscription',plan:'plus',readAt:new Date(now).toISOString(),
    expires_at:until,windows:[{name:'7 days',used:14,resetsAt:until}]};
  const report=patch=>readQuota({data:[{...card,...patch}]},account,now).report;
  expect(report({until}).paidUntil).toBe(Date.parse(until));
  for(const patch of [{},{until:'invalid'},{until,kind:'balance'},{until,plan:' Free '}])expect(report(patch).paidUntil).toBeUndefined();
});

test('额度卡保留 Codex 重置次数、总到期时间和逐张到期时间',()=>{
  const first='2026-12-03T12:00:00.000Z',second='2026-12-05T12:00:00.000Z';
  const card={provider:'codex',user:account.user,kind:'subscription',plan:'plus',readAt:new Date(now).toISOString(),
    resets:{count:2,until:second,each:[{until:first},{until:second}]},windows:[{name:'5 hours',used:20},{name:'7 days',used:30}]};
  expect(readQuota({data:[card]},account,now).report.resets).toEqual({count:2,until:Date.parse(second),each:[Date.parse(first),Date.parse(second)]});
});

test('有效 Codex 额度未包含重置字段时显示零张，读数缺失或错误保持待查询',()=>{
  const card={provider:'codex',user:account.user,readAt:new Date(now).toISOString(),windows:[{name:'7 days',used:30}]};
  expect(readQuota({data:[card]},account,now).report.resets).toEqual({count:0,until:null,each:[]});
  expect(readQuota({data:[{...card,error:'unavailable'}]},account,now).report).toBeUndefined();
  expect(readQuota({data:[{...card,resets:{count:-1}}]},account,now).report.resets).toBeUndefined();
  expect(readQuota({data:[]},account,now).report).toBeUndefined();
});

test('管理接口映射重登和账号或模型的 429', () => {
  const provider = {id:'codex',off:false,account:{agent:'codex',logins:[{agent:'codex',user:row.user,lapsed:'expired'}]},
    accountRests:{[row.user]:[{status:429,model:'demo',until:new Date(now+60000).toISOString()}]}};
  expect(readHostStatus({providers:[provider]},account,'demo',now)).toEqual({login:'required',cooldown:'active',until:now+60000,providerOn:true,ticketHeaderConfigured:false});
  expect(readHostStatus({providers:[provider]},account,'other',now).cooldown).toBe('clear');
  expect(readHostStatus({providers:[{...provider,replyHeaders:['X-Codex-Turn-State']}]},account,'demo',now).ticketHeaderConfigured).toBe(true);
  expect(readHostStatus(null,account,'demo',now).ticketHeaderConfigured).toBeUndefined();
});

test('手动查额度只刷新指定的 Codex 额度卡，再读取两个窗口',async()=>{
  const calls=[];
  const host=new MagpieHost({now:()=>now,fetcher:async(url,options)=>{
    const target=new URL(url);
    calls.push([options.method,target.pathname,target.searchParams.get('provider'),target.searchParams.get('user')]);
    if(options.method==='POST')return Response.json({});
    return Response.json({data:[{provider:'codex',user:account.user,readAt:new Date(now).toISOString(),windows:[{name:'5 hours',used:35},{name:'7 days',used:80}]}]});
  }});
  const quota=await host.refreshAccountQuota(account);
  expect([quota.five.used,quota.week.used]).toEqual([35,80]);
  expect(calls).toEqual([['POST','/v1/magpie/quotas/refresh','codex',account.user],['GET','/v1/magpie/quotas',null,null]]);
  await expect(host.refreshAccountQuota({...account,user:''})).rejects.toThrow('quota_reference_unavailable');
  expect(calls).toHaveLength(2);
});

test('使用重置卡按账号调用 Magpie 并返回重置结果',async()=>{
  const calls=[];const host=new MagpieHost({instance:'lab',now:()=>now,fetcher:async(url,options)=>{
    const target=new URL(url);calls.push([options.method,target.pathname,target.search]);
    if(target.pathname.endsWith('/accounts'))return Response.json({data:[{provider:'codex',kind:'account',id:'test',pin:'codex/test',user:account.user,on:true,models:[]}]});
    if(target.pathname.endsWith('/codex-reset'))return Response.json({code:'reset',windows:2});
    if(target.pathname.endsWith('/quotas/refresh'))return Response.json({data:[{provider:'codex',user:account.user,readAt:new Date(now).toISOString(),windows:[{name:'5 hours',used:0},{name:'7 days',used:0}]}]});
    return Response.json({data:[]});
  },key:async()=> 'fixture'});
  await expect(host.useReset(account)).resolves.toEqual({code:'reset'});
  expect(calls.find(call=>call[1].endsWith('/codex-reset'))).toEqual(['POST','/v1/magpie/quotas/codex-reset',`?user=${encodeURIComponent(account.user)}`]);
});

test('刷新额度后以指定账号的登录状态区分重新登录和缺少读数',async()=>{
  const login={agent:'codex',user:account.user};
  const other={agent:'codex',user:'other@example.test',lapsed:'expired'};
  const states=[];
  let lapsed=false, refreshFailed=false;
  const host=new MagpieHost({now:()=>now,key:async()=>'fixture',fetcher:async(url,options)=>{
    if(new URL(url).pathname.endsWith('/admin/providers')){
      states.push(lapsed);
      return Response.json({providers:[{id:'codex',account:{agent:'codex',logins:[{...login,lapsed},other]}}]});
    }
    if(options.method==='POST' && refreshFailed){lapsed=true;return new Response(null,{status:503});}
    return Response.json({data:[]});
  }});
  expect(await host.refreshQuotaForDisplay(account)).toMatchObject({login:'ok',quota:{week:{state:'unknown'}}});
  refreshFailed=true;
  expect(await host.refreshQuotaForDisplay(account)).toEqual({login:'required'});
  refreshFailed=false;lapsed=false;
  expect(await host.refreshQuotaForDisplay(account)).toMatchObject({login:'ok'});
  expect(states).toEqual([false,true,false]);
});

test('批量快照与单账号逐条解析等价，重名、异源、无效卡互不干扰',async()=>{
  const accounts=['alpha','Beta','missing','',null].map((user,index)=>({...account,user,accountKey:String(index)}));
  const card={provider:'codex',user:'ALPHA',readAt:new Date(now).toISOString(),windows:[{name:'week',used:17}]};
  const variants=[null,card,{...card,user:'beta'},{...card,from:'remote'},{...card,provider:'other'},
    {...card,user:'alpha',windows:[null]},{...card,user:5},{...card,user:'BETA',readError:true}];
  for(let mask=0;mask<256;mask++){
    const data=variants.filter((_,index)=>mask & (1<<index));
    const snapshot=await MagpieHost.prototype.quotaSnapshot.call({now:()=>now,json:async()=>({data})},accounts);
    expect([...snapshot]).toEqual(accounts.map(row=>[row.accountKey,{quota:readQuota({data},row,now)}]));
  }
});

test('Free 月窗在附属额度的任意子集和前后顺序下保持独立',()=>{
  const extras=[{lane:'image'},{pool:'remote'},{aside:true},{lane:'aux'}].map((extra,index)=>({name:['5h','week','30 days','7 days'][index],used:100,...extra}));
  for(const used of [0,1,99,100,101])for(let mask=0;mask<16;mask++)for(const reverse of [false,true]){
    const windows=[{name:'30 days',used},...extras.filter((_,index)=>mask & (1<<index))];
    if(reverse)windows.reverse();
    const card={provider:'codex',user:account.user,readAt:new Date(now).toISOString(),plan:'Free',windows};
    expect(requiredWindows(readQuota({data:[card]},account,now))).toEqual([{state:used<100?'ok':'full',used,resetAt:null}]);
  }
});

test('账本跨页增加和到期记录等量，无唯一锚点时不拼接',async()=>{
  const windows=[{label:'周额度',resetAt:now+3600000,used:50}];
  const status=new Map([[account.accountKey,{quota:{report:{readAt:now,windows}}}]]);
  for(const shift of [0,1,2,7,17,31])for(const boundary of ['unique','missing','ambiguous']){
    const ledger=Array.from({length:600},(_,index)=>({t:new Date(now-index*1000).toISOString(),provider:'codex',providerAccount:account.user,status:200,priced:true,cost:1,in:8,out:2}));
    const done=Promise.withResolvers();
    const estimates=quotaEstimates(async path=>{
      const offset=Number(new URL(path,'http://localhost').searchParams.get('offset'));
      if(offset){
        ledger.splice(ledger.length-shift,shift);
        ledger.unshift(...Array(shift).fill({...ledger[0],t:new Date(now+1).toISOString()}));
        if(boundary==='missing')ledger[499+shift]={...ledger[499+shift],cost:2};
        if(boundary==='ambiguous')ledger[500+shift]=ledger[499+shift];
      }
      return {offset,total:ledger.length,rows:ledger.slice(offset,offset+500)};
    },()=>now,done.resolve);
    estimates([account],status);
    const [sample]=await done.promise;
    expect(sample.complete).toBe(boundary==='unique');
    const displayed=estimates([account],status).get(account.accountKey)?.[0];
    if(boundary==='unique')expect(displayed).toMatchObject({usd:(600-shift)*2,tokens:(600-shift)*20});
    else expect(displayed).toBeUndefined();
  }
});

test('Free 主月窗不受图像和远程附属窗口影响',()=>{
  for(const used of [29,100]){
    const windows=[{name:' 30 days ',used},{name:'5h',lane:'image',used:100},{name:'week',pool:'remote',used:100}];
    const quota=readQuota({data:[{provider:'codex',user:account.user,plan:'Free',readAt:new Date(now).toISOString(),windows}]},account,now);
    expect(requiredWindows(quota)).toEqual([{state:used===100?'full':'ok',used,resetAt:null}]);
  }
});

test('账本总数不变但首尾同时增删时不重复计算费用和用量',async()=>{
  const windows=[{label:'周额度',resetAt:now+3600000,used:50}];
  const status=new Map([[account.accountKey,{quota:{report:{readAt:now,windows}}}]]);
  const ledger=Array.from({length:501},(_,index)=>({t:new Date(now-index*1000).toISOString(),provider:'codex',providerAccount:index===499?account.user:'other',status:200,priced:true,cost:4,in:800,out:200}));
  const estimates=quotaEstimates(async path=>{
    const offset=Number(new URL(path,'http://localhost').searchParams.get('offset'));
    if(offset){ledger.pop();ledger.unshift({...ledger[0],t:new Date(now+1).toISOString()});}
    return {offset,total:ledger.length,rows:ledger.slice(offset,offset+500)};
  },()=>now);
  estimates([account],status);await Bun.sleep(0);
  expect(estimates([account],status).get(account.accountKey)?.[0]).toMatchObject({usd:8,tokens:2000});
});

test('手动和列表均排除图像额度，保留 30 天零用量，检测资格按双窗核实',async()=>{
  const windows=[{name:'30 days',used:0},{name:'Image generation',used:0,text:true,aside:true,lane:'image',display:'Available'}];
  const card={provider:'codex',user:account.user,readAt:new Date(now).toISOString(),windows};
  const payload={data:[{...card,user:'other@example.test',windows:[]},card]};
  const methods=[];
  const host=new MagpieHost({now:()=>now,fetcher:async(url,options)=>{
    methods.push(options.method);return Response.json(payload);
  }});
  const quota=await host.refreshAccountQuota(account);
  expect(methods).toEqual(['POST']);
  expect(quota.report).toEqual({readAt:now,windows:[{label:'30 天',used:0}],resets:{count:0,until:null,each:[]}});
  expect((await host.quotaSnapshot([account])).get(account.accountKey).quota).toEqual(quota);
  expect(preflight({login:'ok',cooldown:'clear',quota})).toBe('quota_unknown');
  expect(readQuota(payload,account,now+120000).report.readAt).toBe(now);
});

test('早于或等于隔离时刻的额度不能解封，较新且两窗有效的读数才可恢复',()=>{
  const since=now-1000;
  const flags=(readAt,five,weekly)=>{
    const card={provider:'codex',user:account.user,readAt:new Date(readAt).toISOString(),windows:[{name:'5 hours',...five},{name:'7 days',...weekly}]};
    const quota=readQuota({data:[card]},account,now,since);
    return [quota.five.state,quota.week.state];
  };
  expect(flags(since-1,{used:20},{unlimited:true})).toEqual(['unknown','unknown']);
  expect(flags(since,{used:100},{used:5})).toEqual(['full','unknown']);
  expect(flags(since+1,{used:20},{unlimited:true})).toEqual(['ok','unlimited']);
  expect(flags(now+1,{used:20},{used:10})).toEqual(['unknown','unknown']);
});

test('同轮两发：每轮裸发，续接固定账号，只带本轮票与路由 Cookie',async()=>{
  const calls=[];
  const tickets=['one','one','two','changed','three',null];
  const host=new MagpieHost({fetcher:async(url,options)=>{
    const headers=options.headers;
    expect(headers.get('x-magpie-account')).toBe('codex%2Ftest');
    calls.push([headers.get('x-codex-turn-state'),headers.get('cookie'),headers.get('session_id')]);
    const response=Response.json({status:'completed',output:[]});
    const ticket=tickets.shift();if(ticket)response.headers.set('x-codex-turn-state',ticket);
    for(const cookie of ['__cflb=cf; Path=/','__oailb=oa; HttpOnly','other=ignored'])response.headers.append('set-cookie',cookie);
    return response;
  }});
  const probeAccount={accountKey:'probe-account',pin:'codex/test'};
  const settings={model:'demo',effort:'medium'};
  for(const [outcome,code] of [['pass','same_ticket'],['unknown','new_ticket'],['unknown','probe_no_second_ticket']]){
    await expect(host.probeOnce(probeAccount,settings)).resolves.toEqual({outcome,code,gatewayRequestCount:2});
  }
  expect(calls.map(([ticket])=>ticket)).toEqual([null,'one',null,'two',null,'three']);
  expect(new Set(calls.map(call=>call[2])).size).toBe(3);
  for(let index=0;index<6;index+=2){
    expect(calls[index][1]).toBeNull();expect(calls[index+1][1]).toBe('__cflb=cf; __oailb=oa');
    expect(calls[index][2]).toBe(calls[index+1][2]);
  }
});

test('套餐模型下架时门票保留模型错误，429 优先',async()=>{
  for(const status of [200,404,429]){
    const host=new MagpieHost({fetcher:async()=>Response.json({error:{code:'model_not_found'}},{status})});
    host.eligibility=async()=>{throw Error('offline');};
    const result=await host.probeOnce(account,{model:'demo',effort:'medium'});
    expect(result.code).toBe(status===429?'probe_http_429':'model_unavailable');
    expect(result.gatewayRequestCount).toBe(1);
  }
});

test('门票请求已收到 429 时复核异常也保留限流信号',async()=>{
  const host=new MagpieHost({fetcher:async()=>new Response(null,{status:429})});
  host.eligibility=async()=>{throw Error('offline');};
  expect(await host.probeOnce(account,{model:'demo',effort:'medium'})).toEqual({outcome:'unknown',code:'probe_http_429',gatewayRequestCount:1});
});

test('首发缺票或失败停止，续接响应不完整或限流无法判定',async()=>{
  const good=()=>Response.json({status:'completed',output:[]},{headers:{'x-codex-turn-state':'one'}});
  for(const [replies,code] of [
    [[Response.json({status:'completed',output:[]})],'probe_no_first_ticket'],
    [[new Response(null,{status:503})],'gateway_http_503'],
    [[good(),new Response('malformed')],'incomplete_response'],
    [[good(),new Response(null,{status:429})],'probe_http_429'],
  ]){
    const count=replies.length;
    const host=new MagpieHost({fetcher:async()=>replies.shift()});
    expect(await host.probeOnce(account,{model:'demo',effort:'medium'})).toEqual({outcome:'unknown',code,gatewayRequestCount:count});
    expect(replies).toHaveLength(0);
  }
});

test('额度重查复用进行中的宿主请求，过期才主动刷新，失败继续保持未知',async()=>{
  const requests=[];
  const lastRead={cached:now,live:now};
  const host=new MagpieHost({now:()=>now,key:async()=>'fixture',fetcher:async(url,options)=>{
    const target=new URL(url);
    if(target.pathname.includes('/admin/'))return Response.json({providers:[]});
    const source=target.searchParams.has('kept')?'cached':'live';requests.push(source);
    if(source==='live'){
      expect(options.method).toBe('POST');expect(target.pathname).toBe('/v1/magpie/quotas/refresh');
      expect(target.searchParams.get('user')).toBe(account.user);
    }
    await Bun.sleep(5);
    if(lastRead[source]===null)return new Response(null,{status:503});
    return Response.json({data:[{provider:'codex',user:account.user,readAt:new Date(lastRead[source]).toISOString(),windows:[{name:'7 days',used:33}]}]});
  }});
  const read=()=>host.eligibility(account,'demo',{refresh:true,quotaSince:now-1000});
  expect((await read()).quota.week.state).toBe('ok');
  expect(requests.splice(0)).toEqual(['cached']);
  lastRead.cached=now-120000;
  const concurrent=await Promise.all([read(),read()]);
  expect(concurrent.map(result=>result.quota.week.state)).toEqual(['ok','ok']);
  expect(requests.splice(0)).toEqual(['cached','live']);
  lastRead.live=now-1000;
  expect((await read()).quota.week.state).toBe('unknown');
  expect(requests.splice(0)).toEqual(['cached','live']);
  lastRead.live=null;
  expect((await read()).quota.week.state).toBe('unknown');
  expect(requests).toEqual(['cached','live']);
});
test('关闭的账号固定到原 pin，不更换模型或重试 HTTP 403', async () => {
  const seen=[];
  const host = new MagpieHost({address:'127.0.0.1:3425',fetcher:async (url,opts) => {seen.push([url,opts]); return Response.json({}, {status:403});}});
  expect((await host.runPinned(account,{model:'demo',effort:'high'},'test','test')).outcome).toBe('unknown');
  expect(seen).toHaveLength(1);
  expect(seen[0][1].headers.get('X-Magpie-Account')).toBe('codex%2Ftest');
  expect(JSON.parse(seen[0][1].body)).toMatchObject({model:'codex/demo',store:false,reasoning:{effort:'high'}});
});
test('HTML 使用单次固定账号流式请求和独立上限，只接受完整输出',async()=>{
  const settings={model:'demo',effort:'high'},requests=[];
  const host=new MagpieHost();
  const events=(...records)=>records.map(record=>`data: ${JSON.stringify(record)}\r\n\r\n`).join('');
  const deltas=events({type:'response.output_text.delta',delta:'<html>鹈鹕'},{type:'response.output_text.delta',delta:'</html>'});
  let stream=deltas+events({type:'response.completed',response:{status:'completed'}});
  let cancelled=0;
  host.request=async(path,options)=>{
    requests.push({path,pin:options.pin,timeout:options.timeout,body:options.body});
    if(!options.body.stream)return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'21'}]}]});
    const bytes=new TextEncoder().encode(stream);
    return new Response(new ReadableStream({
      start(controller){for(let offset=0;offset<bytes.length;offset+=9)controller.enqueue(bytes.subarray(offset,offset+9));if(!stream.includes('response.completed'))controller.close();},
      cancel(){cancelled++;},
    }),{headers:{'content-type':'text/event-stream'}});
  };
  const html=()=>host.runPinned(account,settings,'test','HTML',undefined,{mode:'html'});
  expect(await html()).toEqual({outcome:'completed',text:'<html>鹈鹕</html>'});
  expect(cancelled).toBe(1);
  expect(requests).toEqual([expect.objectContaining({path:'/v1/responses',pin:account.pin,timeout:600000,body:expect.objectContaining({stream:true,model:'codex/demo',store:false})})]);
  for(const suffix of ['data: [DONE]\n\n',events({type:'response.incomplete'}),'']){
    stream=deltas+suffix;
    expect(await html()).toMatchObject({outcome:'unknown',code:'incomplete_response'});
  }
  stream=events({type:'response.completed',response:{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'<html>完整输出</html>'}]}]}});
  expect(await html()).toEqual({outcome:'completed',text:'<html>完整输出</html>'});
  stream=deltas+events({type:'response.failed'});
  expect(await html()).toMatchObject({outcome:'unknown',code:'html_stream_failed'});
  expect((await host.runPinned(account,settings,'test','candy')).text).toBe('21');
  expect(requests.at(-1)).toMatchObject({timeout:90000,body:{stream:false}});
});
test('HTML 流开始后取消会终止读取，不返回已收到的片段',async()=>{
  const host=new MagpieHost({fetcher:async(url,options)=>new Response(new ReadableStream({start(controller){
    controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"<html>"}\n\n'));
    options.signal.addEventListener('abort',()=>controller.error(options.signal.reason),{once:true});
  }}),{headers:{'content-type':'text/event-stream'}})});
  const controller=new AbortController();
  const pending=host.runPinned(account,{model:'demo',effort:'high'},'test','HTML',controller.signal,{mode:'html'});
  await Bun.sleep(5);controller.abort(new Error('fixture_cancelled'));
  await expect(pending).rejects.toThrow('fixture_cancelled');
});
test('HTML 流在任意单一字节切分处等价，未收到完整终止帧不提交',async()=>{
  const text='<html>鹈鹕🪶</html>';
  for(const line of ['\n','\r\n','\r']){
    const event=value=>`data: ${JSON.stringify(value)}${line}${line}`;
    const bytes=new TextEncoder().encode(event({type:'response.output_text.delta',delta:text})+
      event({type:'response.completed',response:{status:'completed'}}));
    const stream=(...chunks)=>new ReadableStream({start(controller){
      for(const chunk of chunks)controller.enqueue(chunk);
      controller.close();
    }});
    for(let offset=0;offset<bytes.length;offset++){
      const prefix=bytes.subarray(0,offset);
      expect(await readHtmlStream(stream(prefix,bytes.subarray(offset)))).toEqual({outcome:'completed',text});
      const endedOnCR=line==='\r\n' && offset===bytes.length-1;
      expect(await readHtmlStream(stream(prefix))).toEqual(endedOnCR?{outcome:'completed',text}:{outcome:'unknown',code:'incomplete_response'});
    }
  }
});
test('SSE 任意 CR、LF、CRLF 组合及逐字节分片保持同一事件边界',async()=>{
  const lines=[String.fromCharCode(10),String.fromCharCode(13),String.fromCharCode(13,10)];
  for(const first of lines)for(const second of lines)for(const field of lines){
    const end=first+second;
    const text='data: {"type":"response.output_text.delta",'+field+'data: "delta":"🪶"}'+end+'data: {"type":"response.completed"}'+end;
    const bytes=new TextEncoder().encode(text);
    for(const width of [1,2,7,bytes.length]){
      const result=await readHtmlStream(new ReadableStream({start(controller){
        for(let pos=0;pos<bytes.length;pos+=width)controller.enqueue(bytes.subarray(pos,pos+width));
        controller.close();
      }}));
      expect(result).toEqual(end===lines[2]?{outcome:'unknown',code:'incomplete_response'}:{outcome:'completed',text:'🪶'});
    }
  }
});

test('SSE 帧长边界不受空行分块位置影响',async()=>{
  const end=String.fromCharCode(13,10,13,10);
  const delta='data: {"type":"response.output_text.delta","delta":"ok"}';
  for(const extra of [-1,0,1]){
    const length=4194304+extra;
    const bytes=new TextEncoder().encode(delta.padEnd(length)+end+'data: {"type":"response.completed"}'+end);
    for(let split=length;split<=length+4;split++){
      const result=await readHtmlStream(new ReadableStream({start(controller){
        controller.enqueue(bytes.subarray(0,split));controller.enqueue(bytes.subarray(split));controller.close();
      }}));
      expect(result).toEqual(extra>0?{outcome:'unknown',code:'incomplete_response'}:{outcome:'completed',text:'ok'});
    }
  }
});

test('糖果题可包装完整答案，不能拼接数字或生成错误证据',()=>{
  const wrappers=[['',''],['"','"'],["'","'"],['“','”'],['*','*'],['__','__'],['**','**'],['`','`']];
  for(const [left,right] of wrappers)for(const number of ['21','２１','二十一']){
    expect(scoreCandy('答案：'+left+number+right+'。').outcome).toBe('pass');
    for(const separator of [' ','_','**','" "','” “','`','“','”',String.fromCharCode(10)]){
      const split=left+number.slice(0,1)+separator+number.slice(1)+right;
      expect(scoreCandy(split)).toMatchObject({outcome:'fail',answer:null});
    }
  }
});

test('糖果题只认完整最终答案', () => {
  for (const answer of ['21','最终答案：二十一颗糖果。','The answer is ２１ candies.']) expect(scoreCandy(answer).outcome).toBe('pass');
  for (const answer of ['18','121','21.0','2 1','21 或 18']) expect(scoreCandy(answer).outcome).toBe('fail');
  expect(scoreCandy('').outcome).toBe('unknown');
});

test('固定到 Codex 的上游 usage_limit_reached 才判限流，来源未知的 429 保持未知',async()=>{
  const run=async(payload)=>{
    const host=new MagpieHost({fetcher:async()=>Response.json(payload,{status:429})});
    host.eligibility=async()=>({cooldown:'clear'});
    return host.runPinned(account,{model:'demo',effort:'high'},'test','test');
  };
  expect(await run({error:{type:'usage_limit_reached'}})).toMatchObject({outcome:'limit'});
  expect(await run({error:{type:'rate_limit_error'}})).toMatchObject({outcome:'unknown'});
});
test('模型完整交集和用户自定义候选单选，非法设置拒绝', () => {
  const other={models:[{id:'demo',levels:['medium','high']},{id:'other',levels:[]}]};
  expect(editableModels([account,other],['custom','demo'])).toEqual(['demo','custom']);
  expect(resolveEffort('demo',[account,other])).toEqual(['high']);
  for (const patch of [{probe:1},{arbitrary:5},{newRule401:101},{imageLimit:0},{model:'../id'}]) expect(() => validateSettings(patch)).toThrow();
});

test('登录名相同而身份不同的账号不能通过 agent/user 指向唯一写目标',async()=>{
  const calls=[];
  const data=[row,{...row,id:'second',pin:'codex/second'}];
  const host=new MagpieHost({instance:'lab',key:async()=>'fixture',fetcher:async(url,options)=>{
    calls.push(options.method);return Response.json({data});
  }});
  await expect(host.setRouting(account.accountKey,false)).rejects.toThrow('routing_reference_unavailable');
  expect(calls).toEqual(['GET']);
});
