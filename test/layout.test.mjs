import {expect,test} from 'bun:test';
import {chromium} from 'playwright-core';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startService} from '../src/http/service.mjs';
import {browserPath} from '../src/render/capture.mjs';
import {FakeHost} from './support/fakes.mjs';
import {openStore} from '../src/db/open.mjs';
import {saveSettings,syncAccounts} from '../src/db/catalog.mjs';
import {appendHistory} from '../src/db/records.mjs';

const longName='MonitoringAccountNorthwestProductionBatchReplicaSeries2026-023@example.test';
const sizes=[320,360,390,440,660,677,678,707,768,980,1007,1008,1024,1146,1152,1200,1240,1241,1242,1250,1280,1320,1440,1536,1728,1920,2560];

function checkAccounts(){
  const issues=[];
  const table=document.querySelector('.qo-accounts-table');
  const desktop=getComputedStyle(table).display==='table';
  const estimates=[...table.querySelectorAll('.qo-quota-estimate:not([hidden])')];
  const track=table.querySelector('.qo-cell-quota progress');
  const width=track.getBoundingClientRect().width;
  for(const estimate of estimates)estimate.hidden=true;
  const emptyWidth=track.getBoundingClientRect().width;
  for(const estimate of estimates)estimate.hidden=false;
  for(const estimate of estimates){
    const countdown=estimate.closest('.qo-quota-line').querySelector('.qo-quota-countdown').getBoundingClientRect();
    const amount=document.createRange();
    amount.selectNodeContents(estimate.firstChild);
    const usd=amount.getBoundingClientRect();
    if(usd.left<countdown.right || usd.top>=countdown.bottom || usd.bottom<=countdown.top)
      issues.push('USD must follow its reset countdown on the same line');
  }
  if(Math.abs(width-emptyWidth)>1)issues.push('quota width with/without estimates '+width+'/'+emptyWidth);
  for(const selector of ['progress','.qo-quota-countdown','.qo-quota-estimate']){
    const boxes=[...table.querySelectorAll('.qo-cell-quota '+selector)].map(node=>node.getBoundingClientRect()).filter(box=>box.width);
    if(boxes.some(box=>Math.abs(box.left-boxes[0].left)>1 || (selector==='progress' && Math.abs(box.width-boxes[0].width)>1)))
      issues.push(selector+' alignment '+boxes.map(box=>[box.left,box.width].join('/')).join(', '));
  }
  if(innerWidth>=1280 && (!desktop || table.tHead.rows[0].offsetWidth<10))issues.push('hidden desktop headings');
  if(document.documentElement.scrollWidth>innerWidth+1)issues.push('horizontal scroll');
  const frame=document.querySelector('#quality-ops-plugin').getBoundingClientRect();
  if(frame.left>1 || frame.right<document.documentElement.clientWidth-1)issues.push('unused width');
  for(const row of table.querySelectorAll('[data-account]')){
    const rect=selector=>row.querySelector(selector).getBoundingClientRect();
    const center=selector=>{const box=rect(selector);return box.top+box.height/2;};
    if(innerWidth>=707){
      const identity=rect('.qo-account-identity'),quota=rect('.qo-quota-controls');
      if(identity.right>quota.left || quota.bottom<identity.top || quota.top>identity.bottom)issues.push('account and quota alignment');
      if(innerWidth>=1024 && !desktop && row.offsetHeight>260)issues.push('unnecessarily tall account');
    }
    if(desktop){
      const headings=table.tHead.rows[0].cells;
      for(const [index,cell] of [...row.cells].entries()){
        if(Math.abs(headings[index].getBoundingClientRect().left-cell.getBoundingClientRect().left)>1)issues.push('misaligned column');
      }
    }
    if(Math.abs(center('.qo-account-plan')-center('.qo-cell-name'))>1)issues.push('plan center');
    const middle=center('.qo-cell-quality');
    const trend=row.querySelector('[data-monitor] span');
    if(trend && trend.getBoundingClientRect().bottom>rect('.qo-cell-quality').bottom+1)issues.push('monitor score overflow');
    if(trend){
      const badge=rect('.qo-cell-quality .qo-status-image'),score=trend.getBoundingClientRect();
      if(score.left<badge.right+2 || score.right>rect('.qo-cell-quality').right+1 || Math.abs(score.top+score.height/2-(badge.top+badge.height/2))>1)issues.push(`monitor score placement ${row.dataset.account} cell=${rect('.qo-cell-quality').width.toFixed(1)} badge=${badge.width.toFixed(1)} score=${score.width.toFixed(1)}`);
    }
    const queue=row.querySelector('.qo-route-queue');
    if(queue){
      const toggle=rect('.qo-route-toggle'),box=queue.getBoundingClientRect();
      if(box.left<toggle.right+2 || box.right>rect('.qo-cell-route').right+1 || Math.abs(box.top+box.height/2-(toggle.top+toggle.height/2))>1)issues.push('route queue placement');
    }
    const note=rect('.qo-route-detail');
    if(note.height && (note.top<rect('.qo-route-toggle').bottom || note.bottom>rect('.qo-cell-route').bottom+1))issues.push('route note');
    const stacked=rect('.qo-cell-route').top>=rect('.qo-cell-quality').bottom-1;
    const toggleCenter=center('.qo-route-toggle');
    if(Math.abs(center('.qo-cell-quality .qo-status-image')-middle)>1 ||
      (!stacked && Math.abs(toggleCenter-middle)>1) ||
      (stacked && !note.height && Math.abs(toggleCenter-center('.qo-cell-route'))>1))issues.push('route center');
    const link=row.querySelector('[data-open-account]');
    const text=document.createRange();text.selectNodeContents(link);
    if(new Set([...text.getClientRects()].map(line=>line.top)).size!==1 || link.title!==link.textContent ||
      link.getBoundingClientRect().right>rect('.qo-cell-name').right+1)issues.push('account label');
    if(innerWidth>=1920 && link.scrollWidth>link.clientWidth+1)issues.push('wide account label');
    const metrics=row.querySelectorAll('.qo-seat-load');
    if(metrics.length!==2)issues.push('missing metric');
    for(const metric of metrics){
      const button=metric.querySelector('.qo-seat-limit');
      if(!button)continue;
      const text=document.createRange();text.selectNodeContents(metric.firstChild);
      const gap=button.getBoundingClientRect().left-text.getBoundingClientRect().right;
      if(gap<0 || gap>10)issues.push('metric gap');
    }
  }
  const controls='.qo-seat-load,.qo-seat-limit,.qo-subscription-term,.qo-last-quality,.qo-cycle-due,.qo-reset-count,.qo-quota-estimate,.qo-token-estimate,.qo-monitor-link,.qo-route-action,.qo-route-queue,[data-manual-run],.qo-run-label,[data-route-toggle]';
  for(const node of table.querySelectorAll(controls+(desktop?',.qo-column-sort':''))){
    if(!node.getClientRects().length)continue;
    const bounds=node.getBoundingClientRect(),cell=node.closest('td,th').getBoundingClientRect();
    if(bounds.left<cell.left-1 || bounds.right>cell.right+1 || (node.clientWidth && node.scrollWidth>node.clientWidth+1))issues.push(`${node.className} w=${bounds.width.toFixed(1)} cell=${cell.width.toFixed(1)} sw=${node.scrollWidth}/${node.clientWidth}`);
    if(node.matches('[data-manual-run]') && matchMedia('(pointer:coarse)').matches && bounds.height<44)issues.push('touch target');
  }
  return issues;
}

function checkHistory(row){
  const time=row.querySelector('.qo-log-time').getBoundingClientRect();
  const action=row.querySelector('.qo-log-delete').getBoundingClientRect();
  const button=row.querySelector('.qo-record-delete').getBoundingClientRect();
  const range=document.createRange();range.selectNodeContents(row.querySelector('.qo-log-stamp'));
  const label=row.querySelector('.qo-log-name');
  return time.right<=action.left && range.getBoundingClientRect().right<button.left &&
    label.scrollWidth<=label.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1 &&
    (!matchMedia('(pointer:coarse)').matches || button.width>=44 && button.height>=44);
}

for(const language of ['zh','en','ja'])test('账号列、触控操作与历史卡片不越界 '+language,async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-layout-'));
  const db=openStore(join(directory,'quality.sqlite')),host=new FakeHost(),now=Date.now();
  host.verifyManagementKey=async()=>{};
  host.rows[0].label=longName;host.rows[1].label='regional-ops-01@example.test';host.rows[1].observedOn=false;
  host.accountConcurrency=async()=>new Map([['A',{used:1,limit:3}],['B',{used:10,limit:1000}]]);
  host.accountActivity=async()=>new Map([['B',{measurement:{model:'test-model-'.repeat(9),tps:100,at:now}}]]);
  host.setAccountConcurrency=async()=>{};
  const windows=[{label:'5 小时',used:64,resetAt:now+15600000},{label:'周额度',used:100,resetAt:now+552120000}];
  const quota={...host.status.quota,report:{readAt:now,windows,plan:'Plus',paidUntil:now+19*86400000,resets:{count:3,until:now+93600000,each:[]}}};
  host.quotaSnapshot=async()=>new Map(host.rows.map(row=>[row.accountKey,{quota:{...quota,five:{state:'ok',used:row.accountKey==='B'?100:64}}}]));
  host.quotaEstimates=()=>new Map([['A',windows.map(window=>({...window,readAt:now,usd:window.used===64?18.26:123.45,tokens:1234567890}))]]);
  try{
    saveSettings(db,1,{language,model:'gpt-test',effort:'medium',htmlAuto:false,enabled:false,importCooldownMinutes:60},now);
    syncAccounts(db,host.rows,'lab');
    db.exec("UPDATE accounts SET quality='healthy'");
    db.exec("UPDATE accounts SET host_reserve=1 WHERE account_key='B'");
    db.query("INSERT INTO quality_observations(account_key,started_at,bucket_ms,last_bucket,failures,next_at) VALUES('B',?,1800000,0,1,?)").run(now,now+600000);
    appendHistory(db,{job_id:'layout',account_key:'A',source:'manual'},
      {ruleId:null,label:longName,started:now,finished:now,category:'pass',beforeQuality:'healthy',afterQuality:'healthy',beforeOn:1,actionStatus:'none',evidence:[]},
      {items:['probe','candy','fingerprint'],model:'gpt-test',effort:'medium'});
  }finally{db.close()}
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const service=startService({port,application:{directory,host,store}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    for(const hasTouch of [false,true]){
      const page=await browser.newPage({hasTouch,reducedMotion:'reduce'});page.setDefaultTimeout(8000);
      await page.goto('http://127.0.0.1:'+port);
      const logo=page.locator('.qo-location img');
      expect(await logo.getAttribute('src')).toBe('q-short-tail.png');
      expect(await logo.evaluate(image=>[image.naturalWidth,image.naturalHeight])).toEqual([256,256]);
      await page.locator('[data-pair-key]').fill(crypto.randomUUID());await page.locator('[data-pair-submit]').click();
      const account=page.locator('[data-account="A"]');
      await page.locator('[data-account="B"] [data-check-required]').waitFor();
      const detail=page.locator('[data-account="B"] .qo-route-detail');
      expect(await detail.textContent()).toBe('');
      expect(await detail.isVisible()).toBe(false);
      expect(await page.locator('[data-account="B"] .qo-seat-load').last().textContent()).toContain('100% / 100%');
      await account.locator('.qo-subscription-term').waitFor();
      expect(await page.evaluate(()=>matchMedia('(pointer:coarse)').matches)).toBe(hasTouch);
      expect(await page.evaluate(()=>document.documentElement.lang.split('-')[0])).toBe(language);
      expect(await account.locator('.qo-quota-estimate').count()).toBe(2);
      expect(await account.locator('.qo-token-estimate').allTextContents()).toEqual(Array(2).fill(hasTouch?{zh:'12.35亿',ja:'12.35億',en:'12.35 × 100M'}[language]:'1.23B'));
      expect(await account.locator('[data-manual-run]:visible').count()).toBe(6);
      const mode=hasTouch?'touch':'mouse';
      const original=host.rows[1].label;
      const routing=await account.locator('[data-route-toggle]').elementHandle();
      for(const [index,method] of ['html','probe','candy','fingerprint','dog','ciallo'].entries()){
        await page.setViewportSize({width:[360,707,1008,1242,1440,1920][index],height:820});
        const button=await account.locator('[data-manual-run="'+method+'"]').elementHandle();
        await button.focus();
        const label=index===5?original:'refresh-'+index;
        host.rows[1].label=label;
        await page.locator('[data-page=accounts]').evaluate(node=>node.click());
        await page.locator('[data-account="B"] [data-open-account]').filter({hasText:label}).waitFor();
        expect(await button.evaluate(node=>node.isConnected && document.activeElement===node && node.getBoundingClientRect().width>0),method).toBe(true);
        await button.dispose();
        expect(await routing.evaluate(node=>node.isConnected && node===node.closest('tr').querySelector('[data-route-toggle]'))).toBe(true);
      }
      await routing.dispose();
      for(const width of sizes){
        await page.setViewportSize({width,height:820});
        expect(await page.evaluate(checkAccounts),mode+' accounts '+width).toEqual([]);
      }
      await page.locator('[data-page=settings]').click();
      await page.locator('[data-setting-panel=qo-dispatch-panel]').click();
      const imbalance=await page.locator('#qo-accountMode').evaluate(select=>{
        const row=select.closest('label'),box=select.getBoundingClientRect();
        return Math.abs((box.top-row.previousElementSibling.getBoundingClientRect().bottom)-(row.nextElementSibling.getBoundingClientRect().top-box.bottom));
      });
      expect(imbalance).toBeLessThan(2);
      await page.locator('[data-setting-panel=qo-display-panel]').click();
      const tokenUnit=page.locator('#qo-tokenUnit');
      const nextUnit=hasTouch?'compact':'yi';
      const saved=page.waitForResponse(response=>response.url().endsWith('/api/settings') && response.request().postDataJSON()?.patch?.tokenUnit===nextUnit);
      await tokenUnit.selectOption(nextUnit);
      expect((await (await saved).json()).settings.tokenUnit).toBe(nextUnit);
      await page.locator('[data-page=accounts]').click();
      const expected=hasTouch?'1.23B':{zh:'12.35亿',ja:'12.35億',en:'12.35 × 100M'}[language];
      await account.locator('.qo-token-estimate').filter({hasText:expected}).first().waitFor();
      const search=page.locator('[data-account-search]');
      await search.fill('no-matching-account');
      await page.locator('.qo-accounts-table .qo-empty').waitFor();
      expect(await page.locator('[data-account-sort=name]').evaluate(node=>node.offsetHeight)).toBeLessThan(36);
      await search.fill('regional-ops-01');
      const regular=page.locator('[data-account="B"]');
      for(const width of [1440,1920,2560]){
        await page.setViewportSize({width,height:820});
        const spacing=await regular.evaluate(row=>{
          const link=row.querySelector('[data-open-account]');
          const quota=row.querySelector('.qo-quota-controls').getBoundingClientRect();
          const end=Math.max(...[...row.querySelectorAll('.qo-seat-load,[data-open-account]')].map(node=>node.getBoundingClientRect().right));
          return {gap:quota.left-end,bar:row.querySelector('progress').getBoundingClientRect().width,full:link.scrollWidth<=link.clientWidth+1};
        });
        expect(spacing.full).toBe(true);
        expect(spacing.gap,mode+' account gap '+width).toBeGreaterThanOrEqual(8);
        expect(spacing.gap,mode+' account gap '+width).toBeLessThanOrEqual(80);
        if(width>=1920)expect(spacing.bar).toBeGreaterThan(135);
      }
      await search.fill('');
      const metric=account.locator('[data-gateway-load]');
      const before=await metric.boundingBox();
      await metric.locator('button').click();
      const editor=metric.locator('input');
      await editor.fill('1000');
      expect((await metric.boundingBox()).width).toBe(before.width);
      await editor.press('Escape');
      expect(await metric.locator('input').count()).toBe(0);
      expect(await metric.evaluate(node=>node.style.inlineSize)).toBe('');
      await account.locator('[data-open-account]').click();
      for(const panel of ['detail','history']){
        if(panel==='history')await page.locator('[data-page=history]').click();
        const record=page.locator(panel==='history'?'[data-history] tr':'[data-detail-rows] tr').first();
        await record.waitFor();
        for(const width of [320,360,375,390,412,440,707,1280]){
          await page.setViewportSize({width,height:820});
          if(panel==='detail')expect(await page.locator('[data-detail-title]').evaluate((title,name)=>{
            const bounds=title.getBoundingClientRect();
            return title.textContent===name && bounds.left>=0 && bounds.right<=innerWidth &&
              title.scrollWidth<=title.clientWidth+1 && title.scrollHeight<=title.clientHeight+1;
          },longName),mode+' title '+width).toBe(true);
          expect(await record.evaluate(checkHistory),mode+' '+panel+' '+width).toBe(true);
        }
      }
      await page.close();
    }
  }finally{await browser?.close();await service.stop();rmSync(directory,{recursive:true,force:true});}
},45000);
