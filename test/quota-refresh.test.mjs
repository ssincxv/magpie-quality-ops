import {test,expect} from 'bun:test';
import {chromium} from 'playwright-core';
import {browserPath} from '../src/render/capture.mjs';
import {startService} from '../src/http/service.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';
import {FakeHost,FakeClock} from './support/fakes.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const iso=time=>new Date(time).toISOString(),hour=3600000;
const raw=(account,time,used=0,count=1,start=time)=>({provider:'codex',user:account.user,readAt:iso(time),plan:'plus',resets:{count,until:iso(time+24*hour)},windows:[{name:'5 hours',used,resetsAt:iso(start+5*hour)},{name:'7 days',used:3,resetsAt:iso(start+168*hour)}]});
test('重置卡与额度不被迟到的手动刷新覆盖',async()=>{
const browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
try{
  for(const mode of ['control','delayed','immediate']){
    const delayed=mode!=='control';
    const clock=new FakeClock(Date.now()-36000),host=new FakeHost();
    const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value)};
    const snapshot=(percent,count)=>({login:'ok',quota:readQuotaCard(raw(host.rows[0],clock.now(),percent,count),host.rows[0],clock.now())});
    let state=snapshot(20,1);
    let attempts=0;
    host.useReset=async()=>{attempts++;throw Error('no_credit');};
    host.verifyManagementKey=async()=>{};
    host.quotaSnapshot=async()=>new Map([['A',structuredClone(state)]]);
    host.refreshQuotaForDisplay=async()=>structuredClone(state);
    host.eligibility=async()=>({...host.status,...structuredClone(state)});
    const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});
    const port=probe.port;await probe.stop(true);
    const directory=mkdtempSync(join(tmpdir(),'quota-refresh-'));
    const service=startService({port,application:{directory,host,store,now:clock.now}});
    const page=await browser.newPage({reducedMotion:'reduce'});page.setDefaultTimeout(8000);
    const origin='http://127.0.0.1:'+port,errors=[];
    const parked=Promise.withResolvers(),resume=Promise.withResolvers();
    try{
      page.on('pageerror',error=>errors.push(error.message));
      await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
      await page.route('**/api/accounts/A/quota',async route=>{
        const response=await route.fetch();
        parked.resolve((await response.json()).resetCredits.count);
        if(delayed)await resume.promise;
        await route.fulfill({response});
      });
      await page.goto(origin);
      await page.locator('[data-pair-key]').fill(crypto.randomUUID());await page.locator('[data-pair-submit]').click();
      const row=page.locator('[data-account="A"]'),use=row.locator('[data-use-reset]');
      const status=row.locator('.qo-quota-status').filter({hasText:/重置卡已刷新/});
      const read=async()=>({enabled:await use.isEnabled(),count:await use.locator('.qo-reset-count').textContent(),value:await row.locator('.qo-quota-line').first().innerText()});
      const poll=async()=>{
        const reply=page.waitForResponse('**/api/overview');
        await page.locator('[data-page="accounts"]').first().click();
        const current=(await (await reply).json()).accounts.find(item=>item.accountKey==='A');
        await page.waitForTimeout(120);
        return {server:[current.resetCredits?.count,current.quota?.five.used],ui:await read()};
      };
      await use.locator('.qo-reset-count').getByText('1',{exact:true}).waitFor();
      await row.locator('[data-refresh-reset]').click();
      const original=await parked.promise;
      if(!delayed)await status.waitFor();
      clock.advance(18000);state=snapshot(36,0);
      const fresh=await poll();
      resume.resolve();await status.waitFor();
      const resumed=await read();
      const next=mode==='immediate'?null:await poll(),again=mode==='immediate'?null:await poll();
      let canConfirm=false;
      if(await use.isEnabled()){
        await use.click();await page.waitForTimeout(650);
        canConfirm=await page.locator('[data-reset-submit]').isVisible();
        if(canConfirm){
          await page.locator('[data-reset-submit]').click();
          await page.waitForTimeout(200);
        }
      }
      expect(original).toBe(1);
      expect(fresh.server).toEqual([0,36]);
      for(const state of [resumed,next?.ui,again?.ui].filter(Boolean)){
        expect(state.enabled).toBe(false);
        expect(state.value).toContain('36%');
      }
      expect(canConfirm).toBe(false);
      expect(attempts).toBe(0);
      expect(errors).toEqual([]);
    }finally{resume.resolve();await page.close();await service.stop();rmSync(directory,{recursive:true,force:true});}
  }
}finally{await browser.close();}
},60000);
