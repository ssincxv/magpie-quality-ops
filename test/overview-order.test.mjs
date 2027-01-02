import {chromium} from '../node_modules/playwright-core/index.mjs';
import {browserPath} from '../src/render/capture.mjs';
import {startService} from '../src/http/service.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';
import {FakeHost,FakeClock} from './support/fakes.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test,expect} from 'bun:test';
const iso=value=>new Date(value).toISOString();
const hour=3600000;
const raw=(account,time,used=0,count=1,start=time)=>({provider:'codex',user:account.user,readAt:iso(time),plan:'plus',resets:{count,until:iso(time+24*hour)},windows:[{name:'5 hours',used,resetsAt:iso(start+5*hour)},{name:'7 days',used:3,resetsAt:iso(start+168*hour)}]});

test('人工刷新后拒绝旧总览',async()=>{
const browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
try{
  for(const mode of ['control','same','changed']){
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
    const directory=mkdtempSync(join(tmpdir(),'overview-order-'));
    const service=startService({port,application:{directory,host,store,now:clock.now}});
    const page=await browser.newPage({reducedMotion:'reduce'});page.setDefaultTimeout(8000);
    const origin='http://127.0.0.1:'+port,errors=[];
    const parked=Promise.withResolvers(),resume=Promise.withResolvers();
    try{
      page.on('pageerror',error=>errors.push(error.message));
      await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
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
      clock.advance(18000);state=snapshot(mode==='changed'?21:20,1);
      await page.route('**/api/overview',async route=>{
        const response=await route.fetch();
        const old=(await response.json()).accounts.find(item=>item.accountKey==='A');
        parked.resolve([old.resetCredits.count,old.quota.five.used]);
        await resume.promise;
        await route.fulfill({response});
      },{times:1});
      const pending=poll();const original=await parked.promise;
      if(!delayed){resume.resolve();await pending;}
      clock.advance(3000);state=snapshot(36,0);
      await row.locator('[data-refresh-reset]').click();await status.waitFor();
      const fresh=await read();resume.resolve();await pending;
      const resumed=await read();
      let canConfirm=false;
      if(await use.isEnabled()){
        await use.click();await page.waitForTimeout(650);
        canConfirm=await page.locator('[data-reset-submit]').isVisible();
        if(canConfirm){
          await page.locator('[data-reset-submit]').click();
          await page.waitForTimeout(200);
        }
      }
      expect(fresh.enabled).toBe(false);expect(resumed).toEqual(fresh);expect(attempts).toBe(0);expect(errors).toEqual([]);
    }finally{resume.resolve();await page.close();await service.stop();rmSync(directory,{recursive:true,force:true});}
  }
}finally{await browser.close();}
},60000);
