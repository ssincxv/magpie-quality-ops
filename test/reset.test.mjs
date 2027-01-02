import {test,expect} from 'bun:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openApplication} from '../src/http/application.mjs';
import {apiHandler} from '../src/http/routes.mjs';
import {onceWithState} from '../src/runtime/queue.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';

test('重置卡请求按请求键幂等，重启遗留的 pending 不会再次消费',async()=>{
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const clock=new FakeClock(),host=new FakeHost(),app=openApplication({directory:mkdtempSync(join(tmpdir(),'quality-reset-')),store,host,now:clock.now});
  let uses=0;
  host.useReset=async()=>{uses++;return {code:'reset'};};
  host.refreshQuotaForDisplay=async()=>{clock.advance(1);return ({login:'ok',quota:{report:{readAt:clock.now(),windows:[],resets:{count:0,each:[]}}}});};
  try {
    const route=apiHandler(app,3468),session=app.sessions.issue().token;
    const key=(await app.host.listAccounts())[0].accountKey;
    await route(new Request('http://127.0.0.1:3468/api/overview',{headers:{'x-quality-session':session}}),new URL('http://127.0.0.1:3468/api/overview'));
    const path=`/api/accounts/${key}/reset`,body={requestId:'reset-once',confirmed:true};
    const call=()=>route(new Request(`http://127.0.0.1:3468${path}`,{method:'POST',headers:{'content-type':'application/json','x-quality-session':session},body:JSON.stringify(body)}),new URL(`http://127.0.0.1:3468${path}`));
    const result=async()=>{const response=await call();return [response.status,await response.json()];};
    expect(await result()).toEqual([200,{code:'reset',refreshed:true}]);
    expect(await result()).toEqual([200,{code:'reset',refreshed:true}]);expect(uses).toBe(1);
    app.engine.updateAccountStatus(key,{quota:{report:{readAt:clock.now(),resets:{count:1}}}});
    host.refreshQuotaForDisplay=async()=>({quota:{report:{readAt:clock.now(),windows:[]}}});
    body.requestId='reset-missing-count';
    expect(await result()).toEqual([200,{code:'reset',refreshed:false}]);
    expect(app.engine.statusByKey.get(key).resetCredits).toBeNull();
    const pending={requestId:'reset-pending',confirmed:true};
    onceWithState(app.db,pending.requestId,{path:`/api/accounts/${key}/reset`,body:pending},clock.now(),()=>({code:'quota_reset_pending'}));
    const pendingPath=`/api/accounts/${key}/reset`;
    const response=await route(new Request(`http://127.0.0.1:3468${pendingPath}`,{method:'POST',headers:{'content-type':'application/json','x-quality-session':session},body:JSON.stringify(pending)}),new URL(`http://127.0.0.1:3468${pendingPath}`));
    expect(response.status).toBe(409);expect(uses).toBe(2);
    const stale={quota:{report:{readAt:clock.now(),windows:[],resets:{count:1}}}};
    app.engine.updateAccountStatus(key,stale);
    clock.advance(10000);
    host.refreshQuotaForDisplay=async()=>structuredClone(stale);
    body.requestId='reset-stale-count';
    expect(await result()).toEqual([200,{code:'reset',refreshed:false}]);
    expect(await result()).toEqual([200,{code:'reset',refreshed:false}]);
    expect(uses).toBe(3);
    expect(app.engine.statusByKey.get(key).resetCredits).toBeNull();
    app.engine.updateAccountStatus(key,{quota:{report:{readAt:clock.now(),resets:{count:1}}}});
    expect(app.engine.statusByKey.get(key).resetCredits).toBeNull();
    clock.advance(1);
    const fresh={quota:{report:{readAt:clock.now(),windows:[],resets:{count:0}}}};
    app.engine.updateAccountStatus(key,fresh);
    app.engine.updateAccountStatus(key,stale);
    expect(app.engine.statusByKey.get(key).resetCredits.count).toBe(0);
    for(const [reason,status] of [['refresh_failed',200],['no_credit',503],['nothing_to_reset',503],['quota_reset_unauthorized',403],['account_unavailable',404],['lost',503]]){
      body.requestId='reset-'+reason;
      host.useReset=async()=>{uses++;if(reason!=='refresh_failed')throw Error(reason);};
      host.refreshQuotaForDisplay=async()=>{throw Error('offline');};
      const before=uses,first=await result();expect(first[0]).toBe(status);
      if(status===200)expect(first[1]).toEqual({code:'reset',refreshed:false});
      for(let repeat=0;repeat<3;repeat++)expect(await result()).toEqual(first);
      expect(uses).toBe(before+1);
    }
  } finally {await app.close();}
});
