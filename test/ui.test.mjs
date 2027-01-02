import { test,expect } from 'bun:test';
import { chromium } from 'playwright-core';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startService } from '../src/http/service.mjs';
import { browserPath } from '../src/render/capture.mjs';
import { FakeHost } from './support/fakes.mjs';
import {openStore} from '../src/db/open.mjs';
import {saveSettings,syncAccounts} from '../src/db/catalog.mjs';
import {appendHistory} from '../src/db/records.mjs';

test('探针评分图标复用、变分动效、缺测断线及键盘读数',async()=>{
  const host=new FakeHost(),values=new Map();
  host.verifyManagementKey=async()=>{};
  const store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const directory=mkdtempSync(join(tmpdir(),'probe-chart-'));
  const service=startService({port,application:{directory,host,store}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage({reducedMotion:'no-preference',colorScheme:'light',viewport:{width:1440,height:900}});
    page.setDefaultTimeout(5500);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    let value=87;
    const hour=3600000,end=Math.floor(Date.now()/hour)*hour;
    const trend=Array.from({length:168},(_,index)=>({at:end-(167-index)*hour,score:index===90?null:Math.round(78+10*Math.sin(index/8)+6*Math.cos(index/2))}));
    trend[0].score=0;trend[167].score=100;
    const counts={logic:{hits:4,valid:5},math:{hits:5,valid:5},instruction:{hits:5,valid:5},json:{hits:4,valid:5},dog:{hits:0,valid:20},ciallo:{hits:1,valid:1}};
    const data={model:'gpt-test',summary:{score:87,grade:'A',hits:0,valid:20,counts,depth:5,total:42,replies:41,latency:842,ciallo:1},
      trend,samples:Array.from({length:6},(_,index)=>({at:end-index*hour,kind:index%2?'ciallo':'dog',hit:index===2?0:1,ms:780+index*23}))};
    await page.route('**/api/overview',async route=>{
      const response=await route.fetch(),payload=await response.json();
      Object.assign(payload.accounts[0],{quality:'healthy',monitorScore:value,latestEvidence:[
        {item:'fingerprint',outcome:'pass',code:'fingerprint_match',expected:'gpt-test',prediction:'gpt-test',probability:0.991,valid:3}
      ]});
      await route.fulfill({response,json:payload});
    });
    await page.route('**/api/monitor?*',route=>route.fulfill({json:data}));
    await page.goto('http://127.0.0.1:'+port);
    await page.locator('[data-pair-key]').fill(crypto.randomUUID());await page.locator('[data-pair-submit]').click();
    const badge=page.locator('[data-monitor="A"]'),number=badge.locator('.qo-probe-score');
    await number.waitFor();
    expect(await number.textContent()).toBe('87');
    expect(await number.evaluate(node=>getComputedStyle(node,'::before').maskImage)).toContain('probe-score.png');
    const handle=await number.elementHandle();
    await badge.focus();
    await page.keyboard.press('Shift');
    expect(await badge.evaluate(node=>getComputedStyle(node).outlineStyle)).toBe('none');
    expect(await badge.evaluate(node=>getComputedStyle(node).boxShadow)).not.toBe('none');
    const change=async next=>{
      value=next;
      await page.locator('[data-page=accounts]').evaluate(node=>node.click());
      await page.waitForFunction(next=>document.querySelector('[data-monitor="A"] .qo-probe-score')?.dataset.score===String(next),next);
    };
    await change(92);
    expect(await handle.evaluate(node=>node.isConnected && node.parentElement===document.activeElement && node.getAnimations().length>0)).toBe(true);
    await page.emulateMedia({reducedMotion:'reduce'});
    await handle.evaluate(node=>Promise.all(node.getAnimations().map(animation=>animation.finished)));
    await change(87);
    expect(await handle.evaluate(node=>node.getAnimations().length)).toBe(0);
    const preview=process.env.QUALITY_OPS_LAYOUT_PREVIEWS;
    if(preview){mkdirSync(preview,{recursive:true});await page.locator('[data-account="A"]').screenshot({path:join(preview,'probe-row.png')});}
    await badge.click();
    const dialog=page.locator('dialog.qo-monitor'),chart=dialog.getByRole('slider');
    await chart.waitFor();
    expect(await dialog.locator('.qo-monitor-stats').textContent()).toContain('混合探针18 / 40');
    expect(await dialog.textContent()).toContain('叮咚鸡 0/20');
    expect(await dialog.locator('.qo-monitor-chart + div').textContent()).toContain('指纹 匹配 · 目标 gpt-test · 最接近 gpt-test · 99.1% · 3/3');
    expect(await page.locator('[data-account="A"]').textContent()).not.toContain('指纹 匹配');
    expect(await dialog.textContent()).not.toContain('仅供观察');
    expect(await chart.getAttribute('aria-valuemax')).toBe('167');
    for(const path of await chart.locator('path').all())expect((await path.getAttribute('d')).split('M')).toHaveLength(3);
    await chart.press('Home');expect(await chart.getAttribute('aria-valuetext')).toContain('0 分');
    await chart.press('ArrowRight');expect(await chart.getAttribute('aria-valuenow')).toBe('2');
    await chart.press('End');expect(await chart.getAttribute('aria-valuetext')).toContain('100 分');
    for(const width of [1440,320]){
      await page.setViewportSize({width,height:850});await page.emulateMedia({colorScheme:width===320?'dark':'light'});
      await chart.hover({position:{x:80,y:50}});
      expect(await chart.locator('.qo-probe-grid span').evaluateAll(nodes=>nodes.every(node=>node.offsetHeight<24 && node.getBoundingClientRect().left>0))).toBe(true);
      expect(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      if(preview)await dialog.screenshot({path:join(preview,'probe-'+width+'.png')});
    }
    await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});
    data.trend=[];await badge.click();await dialog.locator('.qo-probe-empty').waitFor();
    await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});
    await page.setViewportSize({width:1440,height:900});
    await page.route('**/api/runs',route=>route.fulfill({json:{requestId:'manual-fingerprint'}}));
    let samples=1;
    await page.route('**/api/run-progress*',route=>route.fulfill({json:{start:0,latest:1,total:1,
      running:Number(samples<3),queued:0,finished:Number(samples===3),stage:samples<3?{item:'fingerprint',items:1,completed:0,samples,reserved_at:Date.now()}:null,
      fingerprint:{item:'fingerprint',code:'fingerprint_uncertain',outcome:'unknown',probability:0.8875,threshold:95,valid:3}}}));
    const manual=page.locator('[data-account="A"] [data-manual-run=fingerprint]');
    await manual.click();
    await page.locator('[data-feedback]').filter({hasText:'指纹检测 1/3'}).waitFor();
    samples=2;
    await page.locator('[data-progress-value]').filter({hasText:'66%'}).waitFor();
    samples=3;
    await page.locator('[data-feedback]').filter({hasText:/置信度不足.*88.75%.*判定门槛 95%/}).waitFor();
    await page.locator('[data-account="A"] [data-manual-run=fingerprint]:enabled').waitFor();
    expect(errors).toEqual([]);
  }finally{await browser?.close();await service.stop();rmSync(directory,{recursive:true,force:true})}
},35000);

test('账号 HTML 小图打开隔离的原生 SVG 轮播，播放暂停不影响截图',async()=>{
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const host=new FakeHost();host.verifyManagementKey=async()=>{};
  let measurement;
  host.accountActivity=async()=>measurement?new Map([['A',{measurement}]]):new Map();
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const origin=`http://127.0.0.1:${port}`;
  host.textReply={outcome:'completed',text:`<!doctype html><html><head><style>
    circle{animation:slide .7s linear infinite alternate}@keyframes slide{to{transform:translateX(80px)}}
    </style></head><body><svg width="200" height="200"><circle cx="55" cy="55" r="20" fill="green"/></svg>
    <img src="${origin}/test-preview-resource" alt="">
    <script>document.body.dataset.scriptRan='yes'</script></body></html>`};
  const service=startService({port,application:{directory:mkdtempSync(join(tmpdir(),'ops-native-gallery-')),host,store}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(8000);
    const externalRequests=[];
    page.on('request',request=>{if(request.url()===`${origin}/test-preview-resource`)externalRequests.push(request.url());});
    await page.goto(origin);
    await page.locator('[data-pair-key]').fill(crypto.randomUUID());
    await page.locator('[data-pair-submit]').click();
    for(const kind of ['dog','ciallo']){
      const shortcut=page.locator('[data-account="A"] [data-manual-run='+kind+']');
      expect(await shortcut.locator('.qo-run-glyph').evaluate(node=>getComputedStyle(node).maskImage)).toContain('monitor-'+kind+'.png');
      const glyph=await shortcut.locator('.qo-run-glyph').elementHandle();
      await shortcut.focus();await page.keyboard.press('Enter');
      await page.locator('dialog.qo-monitor [data-sample='+kind+']').waitFor({timeout:4000});
      const refreshed=page.waitForResponse(response=>response.url().includes('/api/overview'));
      await page.keyboard.press('Escape');
      await refreshed;
      await page.locator('dialog.qo-monitor').waitFor({state:'detached'});
      expect(await glyph.evaluate(node=>node.isConnected && node.closest('button')===document.activeElement)).toBe(true);
      await glyph.dispose();
    }
    await page.locator('[data-account="A"] [data-monitor]').click({timeout:3000});
    const monitor=page.locator('dialog.qo-monitor');
    await monitor.locator('[data-check=dog]').click();
    await monitor.locator('[data-sample=dog]').waitFor({timeout:4000});
    await monitor.locator('[data-sample=dog]').first().click();
    expect(await monitor.locator('details[open] p').first().textContent()).toContain('叮咚鸡');
    expect(await monitor.textContent()).toContain('样本不足');
    await monitor.locator('[data-check=deep]').click();
    await monitor.locator('[data-deep-result]').waitFor({timeout:4000});
    expect(await monitor.locator('[data-deep-result]').textContent()).toContain('回复 20 / JSON 有效 0 / 正确 0');
    await page.keyboard.press('Escape');
    await page.locator('[data-account="A"] [data-manual-run=html]').click();
    const thumbnail=page.locator('[data-account="A"] [data-open-gallery]');
    await thumbnail.waitFor({timeout:18000});
    await thumbnail.scrollIntoViewIfNeeded();
    const nativeThumb=thumbnail.locator('.qo-thumb-native');
    const thumbCircle=thumbnail.frameLocator('.qo-thumb-native').locator('circle');
    await thumbCircle.waitFor();
    expect(await nativeThumb.getAttribute('sandbox')).toBe('');
    expect(await thumbCircle.evaluate(element=>element.getAnimations().some(animation=>animation.playState==='running'))).toBe(true);
    await thumbCircle.evaluate(element=>{element.dataset.existingAnimation='true';});
    const nameSort=page.locator('[data-account-sort=name]');
    for(const tps of [41,43,47]){
      const timeBeforeRefresh=await thumbCircle.evaluate(element=>element.getAnimations()[0].currentTime);
      measurement={model:'gpt-test',at:Date.now(),tps};
      await page.getByText(`TPS：gpt-test · ${tps} TPS`,{exact:true}).waitFor();
      await nameSort.click();await nameSort.click();
      expect(await thumbCircle.getAttribute('data-existing-animation')).toBe('true');
      expect(await thumbCircle.evaluate(element=>element.getAnimations()[0].currentTime)).toBeGreaterThan(timeBeforeRefresh);
    }
    expect(await page.locator('[data-accounts] [data-account]').first().getAttribute('data-account')).toBe('B');
    expect(await thumbCircle.getAttribute('data-existing-animation')).toBe('true');
    await page.emulateMedia({reducedMotion:'reduce'});
    await nativeThumb.waitFor({state:'detached'});
    expect(await thumbnail.locator('img').isVisible()).toBe(true);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await thumbCircle.waitFor();
    await page.locator('[data-page=settings]').click();
    await nativeThumb.waitFor({state:'detached'});
    expect(await page.locator('[data-setting-panel=qo-monitor-panel],#qo-dispatch-panel [data-group-rows]').count()).toBe(0);
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    const modePicker=page.getByRole('combobox',{name:'自动检测模式'});
    expect(await modePicker.inputValue()).toBe('regular');
    await modePicker.click();
    expect(await modePicker.locator('option').evaluateAll(options=>options.every(option=>{
      const range=document.createRange();range.selectNodeContents(option);
      return range.getClientRects().length===1 && option.scrollWidth<=option.clientWidth+1 && getComputedStyle(option,'::checkmark').display==='none';
    }))).toBe(true);
    await page.keyboard.press('Escape');
    expect(await page.locator('[data-group-rows]').isVisible()).toBe(true);
    expect(await page.locator('[name=monitorSeconds]').isVisible()).toBe(false);
    const chooseMode=async value=>{
      const saved=page.waitForResponse(response=>response.url().endsWith('/api/settings') && response.ok() && response.request().postDataJSON()?.patch?.monitorEnabled===(value==='short'));
      await modePicker.selectOption(value);
      expect((await (await saved).json()).settings.monitorEnabled).toBe(value==='short');
      await page.locator('[name=detectionMode]:enabled').waitFor({state:'attached',timeout:5000});
      expect(await modePicker.inputValue()).toBe(value);
    };
    await chooseMode('short');
    expect(await page.locator('[data-group-rows]').isVisible()).toBe(false);
    expect(await page.locator('[name=qualityPeriod]').isVisible()).toBe(false);
    for(const [name,value] of [['monitorSeconds',90],['cialloSeconds',120]]){
      const saved=page.waitForResponse(response=>response.url().endsWith('/api/settings') && response.ok() && response.request().postDataJSON()?.patch?.[name]===value);
      const input=page.locator('[name='+name+']');
      await input.fill(String(value));await input.press('Tab');
      expect((await (await saved).json()).settings[name]).toBe(value);
    }
    expect(await page.locator('[name=monitorSeconds]').inputValue()).toBe('90');
    await chooseMode('regular');
    expect(await page.locator('[data-group-rows]').isVisible()).toBe(true);
    expect(await page.locator('[name=cialloSeconds]').isVisible()).toBe(false);
    await page.locator('[data-page=accounts]').click();
    await thumbnail.scrollIntoViewIfNeeded();
    await thumbCircle.waitFor();
    const pictureId=await thumbnail.getAttribute('data-open-gallery');
    expect((await page.request.get(`${origin}/api/pictures/${pictureId}?preview=html`)).status()).toBe(401);
    await thumbnail.click();
    const deck=page.locator('[data-gallery]'), frame=deck.locator('.qo-gallery-native');
    await frame.waitFor();
    await nativeThumb.waitFor({state:'detached'});
    expect(await frame.getAttribute('sandbox')).toBe('');
    expect(await frame.evaluate(element=>element.contentDocument===null)).toBe(true);
    const circle=deck.frameLocator('.qo-gallery-native').locator('circle');
    await circle.waitFor();
    expect(await circle.evaluate(element=>getComputedStyle(element).animationName)).toBe('slide');
    expect(await circle.evaluate(element=>element.ownerDocument.body.hasAttribute('data-script-ran'))).toBe(false);
    expect(await circle.evaluate(element=>element.getAnimations().some(animation=>animation.playState==='running'))).toBe(true);
    expect(await deck.locator('.qo-gallery-animation').count()).toBe(0);
    await deck.getByRole('button',{name:'暂停动画'}).click();
    await frame.waitFor({state:'detached'});
    expect(await deck.locator('.qo-picture[data-active] img').isVisible()).toBe(true);
    await deck.getByRole('button',{name:'播放动画'}).click();
    await circle.waitFor();
    await deck.locator('[data-close-gallery]').click();
    await frame.waitFor({state:'detached'});
    await thumbCircle.waitFor();
    await thumbCircle.evaluate(element=>{element.dataset.existingAnimation='true';});
    await page.locator('[data-account="A"] [data-manual-run=html]').click();
    await page.waitForFunction(previous=>document.querySelector('[data-account="A"] [data-open-gallery]')?.dataset.openGallery!==previous,pictureId,{timeout:18000});
    await thumbCircle.waitFor();
    expect(await thumbCircle.getAttribute('data-existing-animation')).toBeNull();
    expect(externalRequests).toEqual([]);
  }finally{await browser?.close();await service.stop();}
},45000);

test('待判定筛选中的账号通过单项糖果或门票补测后转入满血并启用',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-pending-recovery-'));
  const host=new FakeHost(),db=openStore(join(directory,'quality.sqlite'));
  host.verifyManagementKey=async()=>{};
  host.probeReply={outcome:'unknown',code:'new_ticket',gatewayRequestCount:2};
  for(const account of host.rows)account.observedOn=false;
  try{
    saveSettings(db,1,{model:'gpt-test',effort:'medium',enabled:false,probe:true,candy:false,htmlAuto:false});
    syncAccounts(db,host.rows,'lab');
    db.exec("INSERT INTO holds VALUES ('A','baseline',NULL,0),('B','baseline',NULL,0)");
  }finally{db.close();}
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const service=startService({port,application:{directory,host,store}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(10000);
    await page.goto('http://127.0.0.1:'+port);
    await page.locator('[data-pair-key]').fill(crypto.randomUUID());await page.locator('[data-pair-submit]').click();
    const pending=page.locator('[data-quality-filter=pending]'),healthy=page.locator('[data-quality-filter=healthy]');
    for(const [key,mode] of [['A','candy'],['B','probe']]){
      const row=page.locator('[data-account="'+key+'"]');
      await pending.click();
      await row.locator('[data-route-toggle][aria-checked=false]').waitFor();
      await row.locator('[data-manual-run='+mode+']').click();
      await row.waitFor({state:'detached'});
      await healthy.click();
      await row.locator('[data-route-toggle][aria-checked=true]').waitFor();
      expect(await row.locator('[data-monitor]').getAttribute('aria-label')).toContain('变为满血');
    }
    expect(await pending.locator('b').textContent()).toBe('0');
    expect(await healthy.locator('b').textContent()).toBe('2');
    expect(host.calls).toEqual([['A','candy'],['B','probe'],['B','candy']]);
    expect(host.writes).toEqual([['A',true],['B',true]]);
  }finally{await browser?.close();await service.stop();rmSync(directory,{recursive:true,force:true});}
},35000);

test('暂停自动检测时，新账号可直接启用、手动单测和清零冷却',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-import-controls-'));
  const host=new FakeHost(),db=openStore(join(directory,'quality.sqlite'));
  host.verifyManagementKey=async()=>{};
  try{
    saveSettings(db,1,{model:'gpt-test',effort:'medium',enabled:false,htmlAuto:false,importCooldownMinutes:120});
    const protectedRow={...host.rows[0],accountKey:'C',hostId:'C',label:'ChatGPT C',pin:'codex/C',observedOn:false};
    host.rows.push(protectedRow);
    host.rows.push({...host.rows[0],kind:'key',user:'',accountKey:'K',hostId:'K',label:'Test Key',pin:'codex/K'});
    syncAccounts(db,[host.rows[0],protectedRow],'lab');
    db.exec("UPDATE accounts SET quality='healthy' WHERE account_key='C'; INSERT INTO holds VALUES ('C','limit',NULL,0),('C','quota',NULL,0)");
  }finally{db.close();}
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const service=startService({port,application:{directory,host,store}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(10000);
    await page.goto(`http://127.0.0.1:${port}`);
    await page.locator('[data-pair-key]').fill(crypto.randomUUID());await page.locator('[data-pair-submit]').click();
    const row=page.locator('[data-account="B"]');
    await row.locator('[data-import-ready-at]').waitFor();
    await row.locator('[data-route-toggle][aria-checked=false]').waitFor();
    const keyRow=page.locator('[data-account="K"]');
    expect(await keyRow.locator('[data-manual-run]').count()).toBe(0);
    expect(await keyRow.locator('[data-route-toggle]').getAttribute('aria-checked')).toBe('true');
    await keyRow.locator('.qo-cell-check input').check();
    expect(await page.locator('[data-panel=accounts] .qo-section-head [data-run=quality]').isDisabled()).toBe(true);
    expect(await page.locator('[data-account="C"] .qo-route-detail').textContent()).toBe('');
    expect(await row.locator('[data-route-toggle]').textContent()).toBe('检测后启用');
    expect(await row.locator('.qo-route-detail').textContent()).toBe('');
    await row.locator('.qo-cell-rest').click({button:'right'});
    await page.locator('[data-group-menu]').getByRole('button',{name:'手动启用'}).click();
    await row.locator('[data-route-toggle][aria-checked=true]').waitFor();
    expect(host.calls).toEqual([]);
    for(const mode of ['probe','candy']){
      const button=row.locator(`[data-manual-run=${mode}]`);
      const submitted=page.waitForResponse(response=>response.url().endsWith('/api/runs') && response.status()===202);
      await button.click();await submitted;
      await row.locator(`[data-manual-run=${mode}]:enabled`).waitFor();
      expect(host.calls).toContainEqual(['B',mode]);
    }
    expect(await row.locator('[data-import-ready-at]').count()).toBe(0);
    await row.locator('.qo-cell-check input').check();
    await page.locator('[data-panel=accounts] .qo-section-head [data-run=quality]').click();
    await row.locator('.qo-cycle-stage').filter({hasText:'满血巡检'}).waitFor();
    await row.locator('[data-import-ready-at]').waitFor({state:'detached'});
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    const input=page.getByLabel('新账号首次检测等待时间（分钟）');
    const saved=page.waitForResponse(response=>response.url().endsWith('/api/settings') && response.ok() && response.request().postDataJSON()?.patch?.importCooldownMinutes===0);
    await input.fill('0');await input.dispatchEvent('change');await saved;
    await page.locator('[data-page=accounts]').click();
    await row.locator('[data-import-ready-at]').waitFor({state:'detached'});
    await row.locator('[data-route-toggle][aria-checked=true]').waitFor();
    expect(host.calls).toEqual([['B','probe'],['B','candy'],['B','probe'],['B','candy']]);
    expect(host.writes).toEqual([['B',false],['B',true]]);
    await row.locator('[data-route-toggle]').click();
    await row.locator('[data-route-toggle][aria-checked=false]').waitFor();
    await row.locator('.qo-cell-rest').click({button:'right'});
    await page.locator('[data-group-menu]').waitFor();
    expect(await page.locator('[data-group-menu]').getByRole('button',{name:'手动启用'}).count()).toBe(0);
    await page.keyboard.press('Escape');
    await keyRow.locator('.qo-cell-check input').uncheck();
    await row.locator('.qo-cell-rest').click({button:'right'});
    await page.locator('[data-group-menu]').getByRole('button',{name:'手动启用'}).click();
    await row.locator('[data-route-toggle][aria-checked=true]').waitFor();
    host.probeReply={outcome:'fail'};
    await row.locator('[data-manual-run=probe]').click();
    await row.locator('.qo-cycle-stage').filter({hasText:'观察期'}).waitFor();
    await row.locator('[data-route-toggle]').filter({hasText:'检测后启用'}).waitFor();
    expect(await row.locator('.qo-route-detail').textContent()).toBe('');
    expect(await row.locator('.qo-cycle-due').count()).toBe(0);
    expect(await row.locator('.qo-cycle-stage').textContent()).not.toContain('满血巡检');
    host.probeReply={outcome:'pass'};
    await row.locator('[data-route-toggle]').click();
    await row.locator('[data-route-toggle][aria-checked=true]').waitFor();
    expect(host.calls.slice(-2)).toEqual([['B','probe'],['B','candy']]);
  }finally{await browser?.close();await service.stop();}
},45000);

test('HTML、探针和糖果题单测在列表重绘和页面重载后仍锁定，结束后恢复',async()=>{
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const host=new FakeHost();host.verifyManagementKey=async()=>{};
  let started,finish,submit;
  async function reply(result){started.resolve();await finish.promise;return result;}
  host.probeOnce=()=>reply({outcome:'pass'});
  host.runPinned=(_account,_settings,_input,instructions)=>reply(instructions.includes('HTML')
    ? {outcome:'unknown',code:'html_stream_failed'}:{outcome:'completed',text:'21'});
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const service=startService({port,application:{directory:mkdtempSync(join(tmpdir(),'ops-manual-buttons-')),host,store,render:async()=>null}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(7000);
    const gatewayKey=crypto.randomUUID(),pair=async()=>{
      await page.locator('[data-pair-key]').fill(gatewayKey);await page.locator('[data-pair-submit]').click();
      await page.locator('[data-account="A"]').waitFor();
    };
    await page.goto(`http://127.0.0.1:${port}/`);await pair();
    for(const mode of ['html','probe','candy']){
      submit=Promise.withResolvers();started=Promise.withResolvers();finish=Promise.withResolvers();
      const received=Promise.withResolvers();
      await page.route('**/api/runs',async route=>{received.resolve();await submit.promise;await route.continue();},{times:1});
      const button=page.locator(`[data-account="A"] [data-manual-run="${mode}"]`);
      const other=page.locator(`[data-account="B"] [data-manual-run="${mode}"]`);
      await button.click();await received.promise;
      expect(await button.isDisabled()).toBe(true);
      const search=page.getByRole('searchbox',{name:'搜索账号',exact:true});
      await search.fill('ChatGPT A');await other.waitFor({state:'detached'});
      expect(await button.isDisabled(),`${mode} during submission after redraw`).toBe(true);
      await search.fill('');await other.waitFor();
      submit.resolve();await started.promise;
      const nameSort=page.locator('[data-account-sort=name]');
      await nameSort.click();await nameSort.click();
      expect(await button.isDisabled(),`${mode} while running after sorting`).toBe(true);
      expect(await other.isEnabled()).toBe(true);
      await page.reload();await pair();
      expect(await button.isDisabled(),`${mode} while running after reload`).toBe(true);
      expect(await button.getAttribute('aria-busy')).toBe('true');
      expect(await button.evaluate(node=>Number(getComputedStyle(node).opacity))).toBeLessThan(1);
      expect(await other.isEnabled()).toBe(true);
      finish.resolve();
      await page.locator(`[data-account="A"] [data-manual-run="${mode}"]:enabled`).waitFor();
    }
  }finally{submit?.resolve();finish?.resolve();await browser?.close();await service.stop();}
},45000);

test('历史日期时间单行、长账号下拉项完整，双额度刷新倒计时自动更新',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-history-layout-'));
  const db=openStore(join(directory,'quality.sqlite')),host=new FakeHost(),now=Date.now();
  const longName=`${'long-account-name-'.repeat(6)}@example.test`;
  host.rows[0].label=longName;
  const quota={...host.status.quota,report:{readAt:now,windows:[
    {label:'5 小时',used:12,resetAt:now+4*3600000+20*60000},{label:'周额度',used:27,resetAt:now+2*86400000+3*3600000+20*60000},
  ]}};
  host.quotaSnapshot=async()=>new Map([['A',{quota}]]);
  host.quotaEstimates=()=>new Map([['A',quota.report.windows.flatMap(window=>[
    {...window,resetAt:now-1,readAt:now-60000,usd:999},
    {...window,readAt:now-60000,used:window.label==='5 小时'?4:5,usd:123.45},
  ])]]);
  host.eligibility=async account=>account.accountKey==='A'?{...host.status,quota}:host.status;
  host.verifyManagementKey=async()=>{};
  syncAccounts(db,host.rows,'lab');
  saveSettings(db,1,{observationFailureBuckets:1},now);
  for(const account of host.rows)appendHistory(db,{job_id:`history-${account.accountKey}`,account_key:account.accountKey,source:'manual'},
    {ruleId:null,label:account.label,started:now,finished:now,category:'pass',beforeQuality:'healthy',afterQuality:'healthy',beforeOn:1,actionStatus:'none',evidence:[]},
    {items:['probe'],model:'gpt-test',effort:'medium'});
  db.close();
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const service=startService({port,application:{directory,host,store,render:async()=>null}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(7000);await page.clock.setFixedTime(now);
    await page.goto(`http://127.0.0.1:${port}`);
    await page.locator('[data-pair-key]').fill(crypto.randomUUID());await page.locator('[data-pair-submit]').click();
    const account=page.locator('[data-account="A"]'),countdowns=account.locator('.qo-quota-countdown'),estimates=account.locator('.qo-quota-estimate');
    for(const width of [320,1280]){
      await page.setViewportSize({width,height:800});
      await countdowns.last().waitFor();
      expect(await countdowns.allTextContents(),`quota countdowns at ${width}px`).toEqual(['4小时20分钟','2天3小时20分钟']);
      expect(await estimates.allTextContents()).toEqual(['约$123.45','约$123.45']);
      expect(await estimates.first().getAttribute('title')).toContain('低可信度');
      expect(await estimates.first().getAttribute('title')).toContain('当时已用 4%');
      expect(await estimates.last().getAttribute('title')).not.toContain('低可信度');
      expect(await estimates.last().getAttribute('aria-label')).toContain('其他设备');
      const layout=await estimates.last().evaluate(node=>{
        const amount=node.getBoundingClientRect(),countdown=node.previousElementSibling.getBoundingClientRect();
        return {amountLeft:amount.left,amountRight:amount.right,countdownRight:countdown.right,cellRight:node.closest('td').getBoundingClientRect().right,aligned:Math.abs(amount.top-countdown.top)<1};
      });
      expect(layout.amountLeft>=layout.countdownRight && layout.amountRight<=layout.cellRight && layout.aligned,`quota columns at ${width}px: ${JSON.stringify(layout)}`).toBe(true);
      await page.locator('[data-page=history]').click();
      const select=page.getByLabel('按账号筛选'),option=select.locator('option[value="A"]');
      await select.click();
      expect(await option.evaluate(node=>{
        const range=document.createRange();range.selectNodeContents(node);
        const bounds=node.getBoundingClientRect(),lines=[...range.getClientRects()];
        return lines.length>0 && lines.every(line=>line.width>0 && line.left>=bounds.left && line.right<=Math.min(bounds.right,innerWidth)+1);
      })).toBe(true);
      const response=page.waitForResponse(reply=>new URL(reply.url()).searchParams.get('accountKey')==='A');
      await option.click();await response;
      const records=page.locator('[data-history] tr');
      await records.first().waitFor();
      await page.waitForFunction(()=>document.querySelectorAll('[data-history] tr').length===1);
      expect(await records.first().getByText(longName,{exact:true}).count()).toBe(1);
      expect(await records.first().locator('time').evaluate(node=>{
        const range=document.createRange();range.selectNodeContents(node);
        const [line,...more]=range.getClientRects(),cell=node.parentElement.getBoundingClientRect();
        return !!line && !more.length && line.right<=cell.right && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(node.textContent);
      })).toBe(true);
      await select.selectOption('');
      await page.locator('[data-page=accounts]').click();
    }
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-display-panel]').click();
    const unit=page.locator('#qo-tokenUnit');
    expect(await unit.inputValue()).toBe('compact');
    const savedUnit=page.waitForResponse(response=>response.url().endsWith('/api/settings') && response.request().postDataJSON()?.patch?.tokenUnit==='yi');
    await unit.selectOption('yi');
    expect((await (await savedUnit).json()).settings.tokenUnit).toBe('yi');
    await page.locator('[data-page=accounts]').click();
    await page.clock.setFixedTime(now+4*3600000);
    await page.locator('[data-page=accounts]').click();
    await countdowns.first().getByText('20分钟',{exact:true}).waitFor();
    expect(await countdowns.last().textContent()).toBe('1天23小时20分钟');
    await page.clock.setFixedTime(now+4*3600000+20*60000-1000);
    await page.locator('[data-page=accounts]').click();
    await countdowns.first().getByText('不足1分钟',{exact:true}).waitFor();
    await page.clock.setFixedTime(now+5*3600000);
    await page.locator('[data-page=accounts]').click();
    await countdowns.first().waitFor({state:'hidden'});
    expect(await estimates.first().isVisible()).toBe(false);
    expect(await countdowns.last().textContent()).toBe('1天22小时20分钟');

    const htmlCountdown=account.locator('[data-next-html-at]');
    const htmlAt=Number(await htmlCountdown.getAttribute('data-next-html-at'));
    for(const [minutes,text] of [[3080,'html：2天3小时20分钟'],[200,'html：3小时20分钟'],[20,'html：20分钟'],[0,'html：等待调度']]){
      await page.clock.setFixedTime(htmlAt-minutes*60000);
      await page.locator('[data-page=accounts]').click();
      await htmlCountdown.getByText(text,{exact:true}).waitFor();
    }
    expect(await htmlCountdown.evaluate(node=>node.previousElementSibling.textContent.startsWith('上次检测时间：'))).toBe(true);
    await page.locator('[data-page=history]').click();
    const matching=page.locator('[data-history] tr').filter({hasText:longName});
    const button=matching.getByRole('button',{name:'删除这条测试记录'}),disc=button.locator('.qo-record-delete-disc');
    await button.hover();
    expect(await button.locator('.qo-record-delete-mark').evaluate(async node=>{
      const style=getComputedStyle(node),source=style.backgroundImage.match(/^url\("([^"]+)"\)/)?.[1];
      if(!source || !style.backgroundBlendMode.includes('darken'))return false;
      const image=new Image();image.src=source;await image.decode();
      return image.naturalWidth===128 && getComputedStyle(node).transform==='none';
    })).toBe(true);
    const normalWidth=(await disc.boundingBox()).width;
    expect(await disc.evaluate(node=>node.getAnimations().length)).toBe(0);
    await page.mouse.down();
    await disc.evaluate(async node=>await Promise.all(node.getAnimations().map(animation=>animation.finished)));
    expect((await disc.boundingBox()).width).toBeLessThan(normalWidth*.90);
    expect(await button.locator('.qo-record-delete-mark').evaluate(node=>getComputedStyle(node).transform)).toBe('none');
    const rebound=page.waitForFunction(()=>[...document.querySelectorAll('.qo-record-delete[data-releasing] .qo-record-delete-disc')]
      .some(node=>node.getAnimations().some(animation=>animation.effect.getKeyframes().some(frame=>frame.transform==='scale(1.045)'))));
    const deleted=page.waitForResponse(reply=>new URL(reply.url()).pathname==='/api/deletions');
    await page.mouse.up();await rebound;
    expect((await deleted).ok()).toBe(true);
    await matching.waitFor({state:'detached'});

    await page.clock.setFixedTime(Date.now());
    await page.locator('[data-page=accounts]').click();
    host.textReply={outcome:'completed',text:'18'};
    await account.locator('[data-manual-run=candy]').click();
    const rest=account.locator('[data-rest-until]'),latest=account.locator('.qo-last-quality time');
    await account.locator('[data-resting]').waitFor();
    await page.clock.setFixedTime(Date.now());
    await page.locator('[data-page=accounts]').click();
    await rest.getByText('自动检测剩余 20 分钟',{exact:true}).waitFor();
    const originalEnd=Number(await rest.getAttribute('data-rest-until'));
    const candyTime=await latest.getAttribute('datetime');
    expect(Date.parse(candyTime)).toBe(originalEnd-20*60000);
    await page.clock.setFixedTime(originalEnd-30000);
    await rest.getByText('自动检测剩余不足 1 分钟',{exact:true}).waitFor();
    await account.locator('[data-manual-run=probe]').click();
    await account.locator('.qo-cycle-stage').filter({hasText:'满血巡检'}).waitFor();
    expect(await rest.getAttribute('data-rest-until')).toBe('0');
    expect(Date.parse(await latest.getAttribute('datetime'))).toBeGreaterThan(Date.parse(candyTime));
    await account.locator('[data-manual-run=candy]').click();
    await page.waitForFunction(previous=>Number(document.querySelector('[data-account="A"] [data-rest-until]')?.dataset.restUntil)>previous,originalEnd);
    const extendedEnd=Number(await rest.getAttribute('data-rest-until'));
    const failureTime=await latest.getAttribute('datetime');
    expect(extendedEnd).toBe(Date.parse(failureTime)+20*60000);
    expect(Number(await rest.getAttribute('data-rest-since'))).toBe(Date.parse(failureTime));
    await page.clock.setFixedTime(new Date(failureTime));
    await rest.getByText('自动检测剩余 20 分钟',{exact:true}).waitFor();
    expect(await account.locator('.qo-cycle-stage').textContent()).toContain('连续降智 1 次');
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-observation-panel]').click();
    const restMinutes=page.locator('#qo-rest-minutes');
    const saved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().method()==='PATCH');
    await restMinutes.fill('35');await restMinutes.blur();
    expect((await saved).ok()).toBe(true);
    await page.waitForFunction(()=>document.querySelector('#qo-second-rest').min==='35');
    const thirdRest=page.locator('#qo-third-rest'),lastRest=page.locator('#qo-last-rest');
    await thirdRest.fill('4400');await thirdRest.blur();
    await page.waitForFunction(()=>document.querySelector('#qo-last-rest').min==='4400');
    expect(await lastRest.inputValue()).toBe('4400');
    for(const invalid of ['4399','10081']){
      await lastRest.fill(invalid);await lastRest.blur();
      expect(await lastRest.inputValue()).toBe('4400');
      expect(await page.locator('[data-feedback]').textContent()).not.toContain('连续第 4 次及以后');
    }
    await page.locator('[data-page=accounts]').click();
    await rest.getByText('自动检测剩余 35 分钟',{exact:true}).waitFor();
    expect(Number(await rest.getAttribute('data-rest-until'))).toBe(extendedEnd+15*60000);
    expect(await latest.getAttribute('datetime')).toBe(failureTime);
    await account.locator('[data-manual-run=html]').click();
    await page.waitForFunction(previous=>Date.parse(document.querySelector('[data-account="A"] .qo-last-quality time')?.dateTime)>Date.parse(previous),failureTime);
    expect(Date.parse(await latest.getAttribute('datetime'))).toBeGreaterThan(Date.parse(failureTime));
    expect(Number(await htmlCountdown.getAttribute('data-next-html-at'))).toBeGreaterThan(htmlAt);
    host.textReply={outcome:'completed',text:'21'};
    expect(await account.locator('.qo-cell-run button').allTextContents()).toEqual(['HTML','探针','糖果题','指纹','叮咚鸡','Ciallo']);
    const fingerprint=account.locator('[data-manual-run=candy] + [data-manual-run=fingerprint]');
    expect(await fingerprint.getAttribute('aria-label')).toContain('手动指纹检测');
    expect(await fingerprint.locator('.qo-run-glyph').evaluate(async icon=>{
      const image=new Image();
      image.src=getComputedStyle(icon).maskImage.slice(5,-2);
      await image.decode();
      return image.naturalWidth>0 && icon.getBoundingClientRect().width>0;
    })).toBe(true);
    await account.locator('.qo-cell-check input').check();
    await page.locator('[data-panel=accounts] .qo-section-head [data-run=quality]').click();
    await account.locator('.qo-cycle-stage').filter({hasText:'满血巡检'}).waitFor();
    expect(await rest.getAttribute('data-rest-until')).toBe('0');
    expect(await account.locator('.qo-cycle-due').textContent()).toContain('下次检测');
  }finally{await browser?.close();await service.stop();}
},45000);

test('到期重置卡不显示为可用，剩余卡继续倒计时，确认时重新校验',async()=>{
  const values=new Map();
  const store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const tempServer=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=tempServer.port;await tempServer.stop(true);
  const host=new FakeHost(),readAt=Date.now(),first=readAt+30000,last=readAt+2*86400000;
  const resetInfo=(count,until,each)=>({login:'ok',quota:{...host.status.quota,report:{readAt,windows:[],resets:{count,until,each}}}});
  host.quotaSnapshot=async()=>new Map([['A',resetInfo(2,last,[first,last])],['B',resetInfo(1,readAt-1000,[])]]);
  host.verifyManagementKey=async()=>{};
  const used=[];host.useReset=async account=>{used.push(account.accountKey);return {code:'reset'};};
  const service=startService({port,application:{directory:mkdtempSync(join(tmpdir(),'ops-reset-expiry-')),host,store,render:null}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage({reducedMotion:'reduce'});page.setDefaultTimeout(7000);
    await page.clock.setFixedTime(readAt);
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.locator('[data-pair-key]').fill(crypto.randomUUID());await page.locator('[data-pair-submit]').click();
    const firstAccount=page.locator('[data-account="A"]'),secondAccount=page.locator('[data-account="B"]');
    await secondAccount.getByText('重置卡已到期',{exact:true}).waitFor();
    expect(await secondAccount.locator('[data-use-reset]').isDisabled()).toBe(true);
    const use=firstAccount.locator('[data-use-reset]');
    await use.locator('.qo-reset-count').getByText('2',{exact:true}).waitFor();
    for(const instant of [first-1,first,first+1,last-1]){
      const remaining=[first,last].filter(expiry=>expiry>instant);
      await page.clock.setFixedTime(instant);
      await page.locator('[data-page=accounts]').click();
      await use.locator('.qo-reset-count').getByText(String(remaining.length),{exact:true}).waitFor();
      expect(await firstAccount.locator('.qo-reset-info').getAttribute('data-reset-until')).toBe(String(remaining[0]));
    }
    await use.click();
    const confirm=page.locator('[data-reset-submit]');await confirm.waitFor();
    await page.clock.setFixedTime(last);await confirm.click();
    await page.locator('[data-feedback]').getByText(/未使用重置卡/).waitFor();
    expect(used).toEqual([]);
    expect(await use.isDisabled()).toBe(true);
  }finally{await browser?.close();await service.stop();}
},35000);

test('真实浏览器配对、勾选、单项检测、历史和设置',async()=>{
  const values=new Map();
  const store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const tempServer=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=tempServer.port;await tempServer.stop(true);
  const host=new FakeHost();
  host.rows[0].plan='plus';
  let activity={model:'gpt-test',running:true,at:Date.now(),tps:null};
  host.accountActivity=async()=>activity?new Map([['A',{display:activity,measurement:activity.tps?{model:activity.model,at:activity.at,tps:activity.tps}:null}]]):new Map();
  let concurrencyLimit=null,busy=0;
  const concurrencyForAccount=()=>({used:0,limit:concurrencyLimit??0,override:concurrencyLimit});
  host.accountConcurrency=async()=>new Map([['A',concurrencyForAccount()]]);
  host.gatewayLoad=async()=>({A:busy,B:0});
  host.setAccountConcurrency=async(key,limit)=>{expect(key).toBe('A');concurrencyLimit=limit;return concurrencyForAccount();};
  const paidUntil=Date.now()+2*3600000;
  const firstResetExpiry=Date.now()+5*86400000+3*3600000,secondResetExpiry=firstResetExpiry+7*86400000;
  host.quotaSnapshot=async()=>new Map([['A',{quota:{five:{state:'unknown'},week:{state:'unknown'},report:{plan:'plus',readAt:1,paidUntil,windows:[],resets:{count:0,until:null,each:[]}}}}]]);
  let passthroughEnabled=false;
  host.ticketStatus=async()=>({state:passthroughEnabled?'enabled':'missing'});
  host.configureTicketHeader=async enabled=>{passthroughEnabled=enabled;return host.ticketStatus();};
  const quotaCalls=[];
  const quotaReply=Promise.withResolvers();
  let signedOut=false,resetCount=1;
  host.refreshQuotaForDisplay=async account=>{
    quotaCalls.push(account.accountKey);
    if(signedOut)return {login:'required'};
    const quota=await quotaReply.promise;
    return {login:'ok',quota:{...quota,report:{...quota.report,readAt:Date.now(),resets:{...quota.report.resets,count:resetCount}}}};
  };
  const service=startService({port,application:{directory:mkdtempSync(join(tmpdir(),'ops-ui-')),host,store}});
  let browser;
  try {
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true,timeout:7000});
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    if(errors.length)throw Error(errors.join('\n'));
    const pairingField=page.locator('[data-pair-key]');
    const dialog=page.getByRole('dialog',{name:'连接本机插件'});
    await dialog.getByText('配对码连接',{exact:true}).waitFor();
    expect(await dialog.getByText('或在Magpie网关中开启局域网共享并粘贴网关密钥',{exact:true}).isVisible()).toBe(true);
    expect(await dialog.getByText(/配对脚本|一次性配对码|scripts\/pair/).count()).toBe(0);
    const gatewayKey=crypto.randomUUID();
    const managedKeys=new Set([gatewayKey]);
    host.verifyManagementKey=async input=>{if(!managedKeys.has(input))throw Error('gateway_management_required');};
    await pairingField.fill('wrong-management-key-for-test');
    await page.getByLabel('网关密钥',{exact:true}).waitFor();
    await page.locator('[data-pair-submit]').click();
    await page.locator('[data-pair-error]').filter({hasText:'管理 API'}).waitFor();
    await pairingField.fill(gatewayKey);await pairingField.press('Enter');
    await page.locator('[data-account="A"]').waitFor();
    expect(await page.locator('[data-account="A"] .qo-reset-info').isVisible()).toBe(false);
    expect(await page.locator('[data-account="A"] [data-use-reset]').isDisabled()).toBe(true);
    const unlimited=page.getByRole('button',{name:'ChatGPT A 网关并发上限：不限'});
    const pill=page.locator('[data-account="A"] [data-gateway-load]');
    await page.locator('[data-account="A"] .qo-subscription-term').waitFor();
    const usageModel=page.locator('[data-account="A"] .qo-model-activity');
    expect(await usageModel.count()).toBe(0);
    activity={...activity,running:false,tps:64.2};
    await page.locator('[data-page=accounts]').click();
    await usageModel.getByText('TPS：gpt-test · 64.2 TPS',{exact:true}).waitFor();
    activity={...activity,model:'gpt-other',running:true,tps:null};
    const runningOverview=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/overview' && response.ok());
    await page.locator('[data-page=accounts]').click();
    expect((await (await runningOverview).json()).accounts.find(account=>account.accountKey==='A').activity).toMatchObject({model:'gpt-other',running:true});
    await usageModel.getByText('TPS：gpt-test · 64.2 TPS',{exact:true}).waitFor();
    expect(await usageModel.count()).toBe(1);
    activity={...activity,at:activity.at+1000,running:false,tps:48.3};
    await page.locator('[data-page=accounts]').click();
    await usageModel.getByText('TPS：gpt-other · 48.3 TPS',{exact:true}).waitFor();
    activity=null;
    const idleOverview=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/overview' && response.ok());
    await page.locator('[data-page=accounts]').click();
    expect((await (await idleOverview).json()).accounts.find(account=>account.accountKey==='A').activity).toBeNull();
    await usageModel.getByText('TPS：gpt-other · 48.3 TPS',{exact:true}).waitFor();
    await page.waitForFunction(()=>{
      const row=document.querySelector('[data-account="A"]');
      const rect=selector=>row?.querySelector(selector)?.getBoundingClientRect();
      const badge=rect('.qo-account-plan'),name=rect('.qo-account-link'),term=rect('.qo-subscription-term'),model=rect('.qo-model-activity'),seats=rect('.qo-seat-load');
      return !!(badge && name && term && model && seats && badge.right<name.left && Math.abs(name.left-term.left)<1 &&
        Math.abs(name.left-model.left)<1 && Math.abs(name.left-seats.left)<1 && name.top<term.top && term.top<model.top && model.top<seats.top);
    });
    const displayWidth=(await unlimited.boundingBox()).width;
    expect(await pill.evaluate(async node=>{
      const icon=getComputedStyle(node,'::before').maskImage.match(/^url\("(.+\/seat-tune\.png)"\)$/)?.[1];
      if(!icon)return false;
      const asset=new Image();asset.src=icon;await asset.decode();return asset.naturalWidth>0;
    })).toBe(true);
    await unlimited.click();
    const seatLimit=page.getByRole('textbox',{name:'ChatGPT A 网关并发上限'});
    expect(await seatLimit.evaluate(node=>node.closest('.qo-seat-load')!==null)).toBe(true);
    expect((await seatLimit.boundingBox()).width).toBe(displayWidth);
    expect(await seatLimit.evaluate(node=>getComputedStyle(node).borderWidth)).toBe('0px');
    await seatLimit.fill('3');
    for(const value of [2,null,0]){
      busy=value;
      await pill.filter({hasText:`网关并发 ${value??'—'} /`}).waitFor({timeout:3000});
      expect(await seatLimit.inputValue()).toBe('3');
      expect(await seatLimit.evaluate(node=>node===document.activeElement)).toBe(true);
    }
    expect(concurrencyLimit).toBeNull();
    await page.getByRole('searchbox',{name:'搜索账号'}).click();
    const updatedLimit=page.getByRole('button',{name:'ChatGPT A 网关并发上限：3'});
    await updatedLimit.waitFor();expect(concurrencyLimit).toBe(3);
    await updatedLimit.click();
    await seatLimit.fill('7');await seatLimit.press('Escape');
    await updatedLimit.waitFor();expect(concurrencyLimit).toBe(3);
    await updatedLimit.click();
    await seatLimit.fill('');await seatLimit.press('Enter');
    await page.getByRole('button',{name:'ChatGPT A 网关并发上限：不限'}).waitFor();expect(concurrencyLimit).toBeNull();
    const refreshQuota=page.locator('[data-refresh-quota="A"]');
    const accountsPanel=page.locator('[data-panel=accounts]');
    expect(await accountsPanel.locator('thead input[type=checkbox]').count()).toBe(0);
    const names=accountsPanel.locator('tbody tr[data-account]');
    const order=()=>names.evaluateAll(rows=>rows.map(row=>row.dataset.account));
    const nameSort=page.locator('[data-account-sort=name]');
    await nameSort.click();expect(await order()).toEqual(['A','B']);
    await nameSort.click();expect(await order()).toEqual(['B','A']);
    await accountsPanel.getByRole('button',{name:'新建分组'}).click();
    await page.getByRole('textbox',{name:'新分组名称'}).fill('Free');
    await page.getByRole('button',{name:'创建',exact:true}).click();
    await accountsPanel.locator('[data-group-dialog]').waitFor({state:'hidden'});
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    const testImportCooldown=page.getByLabel('新账号首次检测等待时间（分钟）');
    const initialCooldownSaved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.ok() && response.request().postDataJSON()?.patch?.importCooldownMinutes===10080);
    await testImportCooldown.fill('10080');
    await testImportCooldown.dispatchEvent('change');
    await initialCooldownSaved;
    await page.locator('[data-page=accounts]').click();
    const originalAccounts=host.rows;
    host.rows=[...originalAccounts,...Array.from({length:36},(_,index)=>{
      const key=`scroll-${index}`;
      return {...originalAccounts[0],accountKey:key,hostId:key,pin:`codex/${key}`,label:index===4?`${key}-${'very-long-account-name-'.repeat(6)}@example.test`:key,user:`${key}@example.test`};
    })];
    await page.locator('[data-page=accounts]').click();
    const deepBox=page.locator('[data-account="scroll-4"] .qo-cell-check input[type=checkbox]');
    for(const width of [390,1280]){
      await page.setViewportSize({width,height:720});
      await deepBox.evaluate(node=>node.scrollIntoView({block:'center'}));
      const position=await page.evaluate(()=>scrollY);
      expect(position).toBeGreaterThan(720);
      await deepBox.check();
      expect(await deepBox.evaluate(node=>node===document.activeElement)).toBe(true);
      expect(await page.evaluate(()=>scrollY)).toBe(position);
      await page.keyboard.press('Space');
      expect(await deepBox.isChecked()).toBe(false);
      expect(await page.evaluate(()=>scrollY)).toBe(position);
      await deepBox.check();
      await deepBox.click({button:'right'});
      await page.getByRole('button',{name:'移动到Free',exact:true}).waitFor();
      expect(await page.evaluate(()=>scrollY)).toBe(position);
      await page.keyboard.press('Escape');
      expect(await page.evaluate(()=>scrollY)).toBe(position);
      await deepBox.uncheck();
      await page.route('**/api/accounts/scroll-4/quota',route=>route.fulfill({json:{quota:null,resetCredits:null,login:'ok',resetRead:true,plan:'plus'}}));
      const deepRow=page.locator('[data-account="scroll-4"]');
      for(const [control,message] of [['data-refresh-quota','Magpie 暂无有效额度读数'],['data-refresh-reset','重置卡已刷新']]){
        const button=deepRow.locator(`[${control}]`);
        await button.evaluate(node=>node.scrollIntoView({block:'center'}));
        const before=await page.evaluate(()=>scrollY);
        expect(before).toBeGreaterThan(720);
        await button.click();
        expect(await page.evaluate(()=>scrollY)).toBe(before);
        await deepRow.getByRole('status').filter({hasText:message}).waitFor();
        expect(Math.abs(await page.evaluate(()=>scrollY)-before)).toBeLessThan(24);
      }
      await page.unroute('**/api/accounts/scroll-4/quota');
      const deepAccount=deepRow.locator('[data-open-account]');
      expect(await deepAccount.evaluate(node=>{
        const range=document.createRange();range.selectNodeContents(node);
        const box=node.getBoundingClientRect(),lines=[...range.getClientRects()];
        return node.textContent.endsWith('@example.test') && node.title===node.textContent && node.scrollWidth>node.clientWidth &&
          getComputedStyle(node).textOverflow==='ellipsis' && lines.length>0 && lines.every(line=>line.top===lines[0].top && line.bottom<=box.bottom+1);
      })).toBe(true);
      await deepAccount.evaluate(node=>node.scrollIntoView({block:'center'}));
      const listOffset=await page.evaluate(()=>scrollY);
      const fullName=await deepAccount.textContent();
      await deepAccount.click();
      await page.locator('[data-detail-title]').filter({hasText:fullName}).waitFor();
      expect(await page.locator('[data-detail-title]').textContent()).toBe(fullName);
      await page.locator('[data-close-account]').click();
      expect(await page.evaluate(()=>scrollY)).toBe(listOffset);
      expect(await deepAccount.evaluate(node=>node===document.activeElement)).toBe(true);
    }
    expect(await accountsPanel.getByRole('button',{name:'Free 分组操作'}).count()).toBe(0);
    host.rows=originalAccounts;
    await page.locator('[data-page=accounts]').click();
    await deepBox.waitFor({state:'detached'});
    await page.getByRole('checkbox',{name:'选择 ChatGPT A 用于批量检测'}).check();
    await page.getByRole('checkbox',{name:'选择 ChatGPT B 用于批量检测'}).check();
    await page.locator('[data-account="B"]').click({button:'right'});
    await page.getByRole('button',{name:'移动到Free',exact:true}).click();
    await accountsPanel.getByRole('button',{name:/Free · 2/}).waitFor();
    await page.locator('[data-account="A"]').click({button:'right'});
    await page.getByRole('button',{name:'移动到未分组',exact:true}).click();
    const fold=accountsPanel.getByRole('button',{name:/Free · 1/});
    await fold.click();expect(await order()).toEqual(['A']);
    const search=page.getByRole('searchbox',{name:'搜索账号'});
    await search.fill('b@example.test');expect(await order()).toEqual(['B']);
    await search.fill('');expect(await order()).toEqual(['A']);
    await fold.click();expect(await order()).toEqual(['B','A']);
    await accountsPanel.getByRole('button',{name:'新建分组'}).click();
    await page.getByRole('textbox',{name:'新分组名称'}).fill('Plus');
    await page.getByRole('button',{name:'创建',exact:true}).click();
    await accountsPanel.locator('[data-group-dialog]').waitFor({state:'hidden'});
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    const groupRow=page.getByRole('group',{name:'Free',exact:true});
    const groupModel=groupRow.getByLabel('检测模型',{exact:true});
    await groupModel.dblclick();await groupModel.fill('gpt-test-group');await groupModel.press('Tab');
    await page.waitForFunction(()=>document.querySelector('[aria-label="Free"] [name=modelChoice]')?.value==='gpt-test-group');
    expect(await page.getByRole('group',{name:'Plus',exact:true}).getByLabel('检测模型',{exact:true}).inputValue()).toBe('gpt-test');
    expect(await page.getByRole('group',{name:'未分组',exact:true}).getByLabel('检测模型',{exact:true}).inputValue()).toBe('gpt-test');
    await groupRow.getByLabel('糖果题检测').uncheck();
    await page.waitForFunction(()=>!document.querySelector('[aria-label="Free"]').inert);
    expect(await page.getByRole('group',{name:'Plus',exact:true}).getByLabel('糖果题检测').isChecked()).toBe(true);
    await page.locator('[data-page=accounts]').click();
    await fold.click({button:'right'});await accountsPanel.getByRole('button',{name:'删除分组',exact:true}).click();
    await accountsPanel.getByRole('dialog').getByRole('button',{name:'删除分组',exact:true}).click();
    await fold.waitFor({state:'detached'});expect(await order()).toEqual(['B','A']);
    await page.emulateMedia({reducedMotion:'no-preference'});
    expect(await page.locator('[data-account="A"] .qo-account-plan').textContent()).toBe('plus');
    await page.locator('[data-account="A"] time[data-paid-until]').filter({hasText:'剩 2 小时'}).waitFor();
    await refreshQuota.hover();
    expect(await refreshQuota.getAttribute('data-motion')).toBeNull();
    await page.mouse.down();
    expect(await refreshQuota.locator('.qo-refresh-glyph').evaluate(node=>getComputedStyle(node).scale)).toBe('0.9');
    expect(quotaCalls).toHaveLength(0);
    await page.mouse.up();
    expect(await refreshQuota.locator('.qo-refresh-glyph').evaluate(glyph=>glyph.getAnimations()[0]?.effect.getKeyframes().some(frame=>frame.transform==='rotate(370deg)'))).toBe(true);
    const quotaCell=page.locator('[data-account="A"] .qo-cell-quota');
    await quotaCell.getByRole('status').filter({hasText:'正在查询'}).waitFor();
    const readAt=await page.evaluate(()=>new Date(2026,11,3,16,27,30).getTime());
    quotaReply.resolve({five:{state:'unknown'},week:{state:'unknown'},report:{plan:'free',readAt,windows:[{label:'30 天',used:0},{label:'图像生成',text:'Unknown'}],resets:{count:1,until:secondResetExpiry,each:[secondResetExpiry,firstResetExpiry]}}});
    await quotaCell.getByRole('progressbar',{name:'30 天额度已用 0%'}).waitFor();
    await quotaCell.getByRole('status').filter({hasText:'查询完成'}).waitFor();
    expect(await page.locator('[data-account="A"] .qo-account-plan').textContent()).toBe('free');
    expect(await page.locator('[data-account="A"] [data-paid-until]').count()).toBe(0);
    await search.fill('plus');expect(await order()).toEqual([]);
    await search.fill('free');expect(await order()).toEqual(['A']);
    await search.fill('');
    expect(await quotaCell.getByText(/图像生成/).count()).toBe(0);
    expect(await quotaCell.getByRole('status').textContent()).toBe('查询完成');
    expect(await quotaCell.locator('.qo-quota-readout time').count()).toBe(0);
    expect(await quotaCell.getByText('16:27',{exact:true}).count()).toBe(0);
    expect(quotaCalls).toEqual(['A']);
    signedOut=true;
    await refreshQuota.click();
    await quotaCell.getByRole('status').filter({hasText:'此账号需要在 Magpie 重新登录'}).waitFor();
    expect(await quotaCell.getByRole('progressbar').count()).toBe(0);
    signedOut=false;
    await refreshQuota.click();
    await quotaCell.getByRole('status').filter({hasText:'查询完成'}).waitFor();
    const resetRefresh=quotaCell.getByRole('button',{name:'刷新 ChatGPT A 的重置卡'});
    const resetRoutes=[];
    const recordReset=request=>{if(request.method()==='POST')resetRoutes.push(new URL(request.url()).pathname);};
    page.on('request',recordReset);
    await resetRefresh.click();
    await quotaCell.getByRole('status').filter({hasText:'重置卡已刷新'}).waitFor();
    expect(resetRoutes.filter(path=>path.startsWith('/api/accounts/'))).toEqual(['/api/accounts/A/quota']);
    const expiry=quotaCell.locator('.qo-reset-info');
    expect(await expiry.textContent()).toBe('重置卡剩 5 天到期');
    expect(await expiry.getAttribute('title')).toBeNull();
    const useReset=quotaCell.getByRole('button',{name:'使用重置卡'});
    for(const width of [320,768,1120,1200,1440]){
      await page.setViewportSize({width,height:750});
      const alignment=await page.evaluate(()=>{
        const cell=document.querySelector('[data-account="A"] .qo-cell-quota');
        const rect=selector=>cell.querySelector(selector).getBoundingClientRect();
        const center=box=>box.top+box.height/2;
        const quota=rect('.qo-quota-readout'),expiry=rect('.qo-reset-info');
        const quotaRefresh=rect('[data-refresh-quota]'),resetRefresh=rect('[data-refresh-reset]'),use=rect('[data-use-reset]');
        const expiryText=document.createRange();expiryText.selectNodeContents(cell.querySelector('.qo-reset-info'));
        return {
          refreshX:Math.abs(quotaRefresh.left-resetRefresh.left),textX:Math.abs(quota.left-expiry.left),
          quotaY:Math.abs(center(quotaRefresh)-center(quota)),expiryY:Math.abs(center(resetRefresh)-center(expiry)),
          cardY:Math.abs(center(use)-center(expiry)),
          cardGap:use.left-expiryText.getBoundingClientRect().right,
        };
      });
      for(const offset of ['refreshX','textX','quotaY','expiryY','cardY'])expect(alignment[offset],`${offset} at ${width}px`).toBeLessThan(2);
      expect(alignment.cardGap,`card clearance at ${width}px`).toBeGreaterThan(1);
    }
    await page.setViewportSize({width:1280,height:720});
    const stack=useReset.locator('.qo-reset-stack');
    const card=stack.locator('.qo-reset-card-front');
    const particles=stack.locator('.qo-reset-foil');
    const resetDialog=page.locator('[data-reset-dialog]');
    expect(await useReset.isEnabled()).toBe(true);
    expect(await stack.getAttribute('aria-hidden')).toBe('true');
    expect(await stack.locator('.qo-reset-card').count()).toBe(1);
    expect(await card.evaluate(async node=>{
      const background=getComputedStyle(node).backgroundImage;
      const url=background.match(/^url\("(.+\/reset-card-foil\.png)"\)$/)?.[1];
      if(!url)return false;
      const asset=new Image();asset.src=url;await asset.decode();
      return asset.naturalWidth>asset.naturalHeight;
    })).toBe(true);
    for(const count of [2,8]){
      resetCount=count;
      await resetRefresh.click();
      await page.locator(`[data-account="A"] .qo-reset-stack[data-cards="${Math.min(5,count)}"]`).waitFor();
      expect(await stack.locator('.qo-reset-card').count()).toBe(Math.min(5,count));
      expect(await useReset.locator('.qo-reset-count').textContent()).toBe(String(count));
      expect(await expiry.getAttribute('data-reset-until')).toBe(String(firstResetExpiry));
      expect(await expiry.textContent()).toBe('重置卡剩 5 天到期');
    }
    await useReset.hover();
    expect(await card.evaluate(node=>node.getAnimations().length)).toBe(0);
    expect(await particles.isVisible()).toBe(false);
    await page.mouse.down();
    expect(await useReset.getAttribute('data-reset-motion')).toBe('pressed');
    expect(await resetDialog.isVisible()).toBe(false);
    await page.mouse.up();
    expect(await useReset.getAttribute('data-reset-motion')).toBe('dispersing');
    expect(await resetDialog.isVisible()).toBe(false);
    const particleCanvas=await particles.elementHandle();
    await page.waitForFunction(canvas=>{
      const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      return pixels.some((value,index)=>index%4===3 && value>0);
    },particleCanvas);
    await page.waitForFunction(canvas=>{
      const target=canvas.closest('tr').querySelector('[data-open-account]').getBoundingClientRect();
      const box=canvas.getBoundingClientRect(),scale=canvas.width/box.width;
      const left=Math.round((target.left+target.width/2-box.left-8)*scale);
      const top=Math.round((target.top+target.height/2-box.top-8)*scale);
      const pixels=canvas.getContext('2d').getImageData(left,top,16*scale,16*scale).data;
      return pixels.some((value,index)=>index%4===3 && value>0);
    },particleCanvas);
    await particleCanvas.dispose();
    await resetDialog.waitFor();
    expect(await card.evaluate(node=>getComputedStyle(node).opacity)).toBe('0');
    expect(await particles.isVisible()).toBe(false);
    expect(await stack.locator('.qo-reset-landing').count()).toBe(0);
    await resetDialog.getByRole('button',{name:'取消'}).click();
    await quotaCell.locator('[data-reset-motion="rewinding"]').waitFor();
    await page.waitForFunction(()=>document.querySelector('[data-account="A"] [data-reset-motion="rewinding"] .qo-reset-card-front')
      ?.getAnimations().some(animation=>!animation.pending && animation.playbackRate<0 &&
        animation.currentTime>0 && animation.currentTime<animation.effect.getComputedTiming().endTime));
    await quotaCell.locator('[data-reset-motion]').waitFor({state:'detached'});
    expect(await card.evaluate(node=>getComputedStyle(node).opacity)).toBe('1');
    expect(await particles.isVisible()).toBe(false);
    expect(await useReset.locator('.qo-reset-count').textContent()).toBe('8');
    expect(resetRoutes.some(path=>path.endsWith('/reset'))).toBe(false);
    await page.emulateMedia({reducedMotion:'reduce'});
    await useReset.press('Enter');
    expect(await resetDialog.isVisible()).toBe(true);
    await resetDialog.getByRole('button',{name:'取消'}).click();
    await page.emulateMedia({reducedMotion:'no-preference'});
    expect(resetRoutes.filter(path=>path.startsWith('/api/accounts/'))).toEqual(Array(3).fill('/api/accounts/A/quota'));
    const spent=[];
    host.useReset=async account=>{spent.push(account.accountKey);resetCount--;return {code:'reset'};};
    await useReset.click();await resetDialog.waitFor();
    expect(spent).toEqual([]);
    const receipt=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/accounts/A/reset');
    await resetDialog.getByRole('button',{name:'确认使用'}).click();
    expect(await (await receipt).json()).toEqual({code:'reset',refreshed:true});
    expect(spent).toEqual(['A']);
    await useReset.locator('.qo-reset-count').filter({hasText:/^7$/}).waitFor();
    await page.locator('[data-feedback]').filter({hasText:'已使用重置卡'}).waitFor();
    page.off('request',recordReset);
    expect(resetRoutes.filter(path=>path.endsWith('/reset'))).toEqual(['/api/accounts/A/reset']);
    expect(values.get('shared-gateway')).toBe(gatewayKey);
    await page.reload();
    await pairingField.fill(gatewayKey);await page.locator('[data-pair-submit]').click();
    await page.locator('[data-account="A"]').waitFor();
    expect(await page.locator('[data-account="A"] .qo-account-plan').textContent()).toBe('free');
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-dispatch-panel]').click();
    await page.getByText('门票透传待配置',{exact:true}).waitFor();
    expect(await page.locator('#qo-dispatch-panel .qo-ticket-setup + .qo-mode-row').isVisible()).toBe(true);
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    const concurrency=page.getByRole('region',{name:'质量检测',exact:true}).getByRole('spinbutton',{name:'质量检测并发上限'});
    expect(await concurrency.inputValue()).toBe('2');
    const savedLimit=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.detectionConcurrency===3);
    await concurrency.press('ArrowUp');
    expect((await (await savedLimit).json()).settings.detectionConcurrency).toBe(3);
    await page.locator('[data-setting-panel=qo-html-panel]').click();
    const htmlWheel=page.getByRole('region',{name:'HTML 检测',exact:true}).getByRole('spinbutton',{name:'HTML 检测并发上限'});
    expect(await htmlWheel.inputValue()).toBe('2');
    const htmlSave=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.htmlConcurrency===1);
    await htmlWheel.press('ArrowDown');
    expect((await (await htmlSave).json()).settings).toMatchObject({detectionConcurrency:3,htmlConcurrency:1});
    expect(passthroughEnabled).toBe(false);
    await page.locator('[data-setting-panel=qo-dispatch-panel]').click();
    const enableTicket=page.getByRole('button',{name:'配置门票透传',exact:true});
    const restoreTicket=page.getByRole('button',{name:'还原门票透传配置'});
    expect(await restoreTicket.isVisible()).toBe(true);
    expect(await restoreTicket.isDisabled()).toBe(true);
    await enableTicket.click();
    await page.getByText('门票透传已就绪',{exact:true}).waitFor();
    const ticketGlyph=page.locator('[data-ticket-glyph]');
    await ticketGlyph.waitFor();
    expect(await ticketGlyph.evaluate(node=>getComputedStyle(node).animationName)).toBe('qo-ticket-in');
    await page.emulateMedia({reducedMotion:'reduce'});
    expect(await ticketGlyph.evaluate(node=>getComputedStyle(node).animationName)).toBe('none');
    await page.emulateMedia({reducedMotion:'no-preference'});
    expect(passthroughEnabled).toBe(true);
    expect(await enableTicket.isVisible()).toBe(true);
    expect(await enableTicket.isDisabled()).toBe(true);
    await restoreTicket.click();
    await page.getByText('门票透传待配置',{exact:true}).waitFor();
    expect(passthroughEnabled).toBe(false);
    expect(await enableTicket.isEnabled()).toBe(true);
    expect(await page.locator('#qo-settings').getByText(/上次质量检测|下次质量检测|需要重新登录或处于 429/).count()).toBe(0);
    const master=page.getByRole('switch',{name:'质量运维总开关'});
    expect(await master.isChecked()).toBe(true);
    await master.uncheck();await page.locator('[data-master-label]').filter({hasText:'已暂停'}).waitFor();
    await page.locator('[data-page=accounts]').click();
    const pausedRow=page.locator('[data-account="A"]');
    expect(await pausedRow.locator('[data-manual-run=probe]').isEnabled()).toBe(true);
    expect(await pausedRow.locator('[data-manual-run=candy]').isEnabled()).toBe(true);
    expect(await pausedRow.locator('[data-manual-run=html]').isEnabled()).toBe(true);
    expect(await pausedRow.locator('[data-refresh-quota]').isEnabled()).toBe(true);
    await pausedRow.locator('[data-refresh-reset]').click();
    await pausedRow.getByRole('status').filter({hasText:'重置卡已刷新'}).waitFor();
    expect(await pausedRow.locator('[data-use-reset]').isEnabled()).toBe(true);
    await master.check();
    await page.locator('[data-master-label]').filter({hasText:'已开启'}).waitFor();
    await page.locator('[data-page=accounts]').click();
    await page.locator('[data-selected]').filter({hasText:/上次质量检测.*下次质量检测/}).waitFor();
    expect(await page.locator('.qo-overview-footer').count()).toBe(0);
    host.status.quota.report={readAt:Date.now(),windows:[]};
    await page.locator('[data-account="A"] [data-manual-run=candy]').click();
    await page.locator('[data-account="A"] .qo-last-quality time').waitFor();
    expect(await page.locator('[data-account="A"] .qo-cell-quality small').count()).toBe(0);
    await page.locator('[data-page=history]').click();
    const historyRequest=page.waitForRequest(request=>new URL(request.url()).pathname==='/api/history');
    await page.getByRole('button',{name:'刷新测试历史'}).click();await historyRequest;
    await page.locator('[data-history] input[data-record]').waitFor();
    expect(await page.locator('[data-history-range]').textContent()).toContain('共 1 条');
    const historySearch=page.getByRole('searchbox',{name:'搜索历史账号'});
    await historySearch.fill('B@EXAMPLE.TEST');await page.locator('[data-history-range]').getByText('共 0 条').waitFor();
    await historySearch.fill('A@EXAMPLE.TEST');await page.locator('[data-history-range]').filter({hasText:'共 1 条'}).waitFor();
    await historySearch.fill('');
    await page.locator('[data-page=accounts]').click();
    const readEligibility=host.eligibility.bind(host);
    host.eligibility=async account=>account.accountKey==='B'?{...host.status,login:'required'}:readEligibility(account);
    await page.locator('[data-account="B"] [data-manual-run=probe]').click();
    await page.locator('[data-account="B"] [data-open-account]').click();
    const detailRows=page.locator('[data-detail-rows]');
    await detailRows.locator('.qo-log-name').getByText('探针',{exact:true}).waitFor();
    await detailRows.getByText('探针 需要重新登录',{exact:false}).waitFor();
    await page.locator('[data-close-account]').click();
    await page.locator('[data-page=history]').click();
    await page.getByLabel('按检测来源筛选').selectOption('manual');
    const skippedProbe=page.locator('[data-history] tr').filter({hasText:'ChatGPT B'});
    await skippedProbe.getByText('探针 需要重新登录',{exact:false}).waitFor();
    expect(await skippedProbe.getByText('手动单测',{exact:true}).count()).toBe(1);
    await page.getByLabel('按检测来源筛选').selectOption('scheduled');
    await skippedProbe.waitFor({state:'detached'});
    await page.getByLabel('按检测来源筛选').selectOption('');
    host.eligibility=readEligibility;
    const previewDirectory=process.env.QUALITY_OPS_LAYOUT_PREVIEWS;
    if(previewDirectory)mkdirSync(previewDirectory,{recursive:true});
    for(const width of [320,768,1024,1200,1280,1440]){
      await page.setViewportSize({width,height:850});
      for(const section of ['accounts','history','settings']){
        await page.locator(`[data-page=${section}]`).click();
        await page.locator(`[data-panel=${section}]`).waitFor();
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
        expect(overflow,`${section} at ${width}px`).toBeLessThanOrEqual(1);
        if(section==='accounts'){
          const buttons=await page.locator('[data-account="A"] .qo-run-option').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().top));
          expect(new Set(buttons).size,`manual buttons at ${width}px`).toBe(1);
        }
        if(section==='accounts' && width===1440){
          const allAccounts=page.locator('[data-quality-filter=""]');
          const total=await names.count();
          expect(await allAccounts.locator('b').textContent()).toBe(String(total));
          const healthy=page.locator('[data-quality-filter=healthy]');
          await healthy.focus();
          await page.keyboard.press('Enter');
          expect(await healthy.getAttribute('aria-pressed')).toBe('true');
          expect(await names.count()).toBe(Number(await healthy.locator('b').textContent()));
          await allAccounts.click();
          expect(await names.count()).toBe(total);
          const accountRow=page.locator('[data-account="A"]');
          const columns=await accountRow.evaluate(row=>({
            account:row.querySelector('.qo-cell-name').getBoundingClientRect().width,
            routeInset:row.querySelector('.qo-route-toggle').getBoundingClientRect().left-row.querySelector('.qo-cell-route').getBoundingClientRect().left,
          }));
          expect(columns.account).toBeGreaterThan(210);
          expect(columns.routeInset).toBeLessThan(15);
          const spacing=await accountRow.evaluate(row=>{
            const content=cell=>{
              const {left,right}=cell.getBoundingClientRect(),style=getComputedStyle(cell);
              return {left:left+parseFloat(style.paddingLeft),right:right-parseFloat(style.paddingRight)};
            };
            const cells=[...row.cells].slice(1).map(content);
            const headers=[...row.closest('table').tHead.rows[0].cells].slice(1).map(content);
            const bounds=row.getBoundingClientRect();
            return {gaps:cells.slice(1).map((cell,index)=>cell.left-cells[index].right),
              headerAligned:headers.every((header,index)=>Math.abs(header.left-cells[index].left)<1),
              right:cells.at(-1).right-row.querySelector('.qo-run-group').getBoundingClientRect().right,
              sample:{x:Math.round((cells[0].right+cells[1].left)/2-bounds.left),y:Math.floor(bounds.height)-6}};
          });
          expect(spacing.gaps.every(gap=>Math.abs(gap-10)<1)).toBe(true);
          expect(spacing.headerAligned).toBe(true);
          expect(spacing.right).toBeLessThan(32);
          const sampleGutter=async()=>page.evaluate(async({png,x,y})=>{
            const image=new Image();image.src=`data:image/png;base64,${png}`;await image.decode();
            const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
            const context=canvas.getContext('2d');context.drawImage(image,x,y,1,1,0,0,1,1);
            return [...context.getImageData(0,0,1,1).data].slice(0,3);
          },{png:(await accountRow.screenshot({scale:'css'})).toString('base64'),...spacing.sample});
          await page.mouse.move(1,1);
          await page.waitForFunction(()=>getComputedStyle(document.querySelector('[data-account="A"]')).backgroundSize==='0% 100%');
          const idle=await sampleGutter();
          await accountRow.locator('.qo-cell-name').hover();
          await page.waitForFunction(()=>getComputedStyle(document.querySelector('[data-account="A"]')).backgroundSize==='100% 100%');
          const hovered=await sampleGutter();
          expect(Math.max(...hovered.map((channel,index)=>Math.abs(channel-idle[index])))).toBeGreaterThan(2);
        }
        if(section==='settings'){
          expect(await page.locator('.qo-settings-panel:visible').count()).toBe(1);
          expect(await page.locator('[data-setting-links] button').count()).toBe(9);
          expect(await page.locator('[data-setting-links] [aria-current=page]').getAttribute('aria-controls')).toBe(await page.locator('.qo-settings-panel:visible').getAttribute('id'));
        }
        if(section==='history' && width===1440){
          const links=page.locator('[data-source-links] button');
          await links.nth(1).click();
          expect(await page.locator('[data-history-source]').inputValue()).toBe('manual');
          await links.first().click();
        }
        if(section==='settings' && width===1440){
          await page.locator('[data-setting-links] button').last().click();
          expect(await page.locator('#qo-about-title').isVisible()).toBe(true);
          await page.evaluate(()=>window.scrollTo(0,0));
        }
        if(previewDirectory && width===1280 && section==='accounts'){
          await page.screenshot({path:join(previewDirectory,'compact.png'),animations:'disabled'});
        }
        if(previewDirectory && width===1440){
          await page.screenshot({path:join(previewDirectory,`${section}.png`),animations:'disabled'});
        }
      }
    }
    await page.setViewportSize({width:1280,height:720});
    await page.locator('[data-page=settings]').click();
    expect(await page.locator('#qo-settings').getByLabel('Magpie 网关密钥',{exact:true}).count()).toBe(0);
    expect(await page.locator('#qo-settings').getByText('密钥强度').count()).toBe(0);
    expect(await page.getByRole('button',{name:'保存设置',exact:true}).count()).toBe(0);
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    const qualityChange=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().method()==='PATCH' && response.ok());
    await page.locator('select[name=qualityPeriod]').selectOption('10');
    expect((await (await qualityChange).json()).settings.qualityMinutes).toBe(10);
    const importCooldown=page.getByLabel('新账号首次检测等待时间（分钟）');
    expect(await importCooldown.inputValue()).toBe('10080');
    expect(await page.locator('[name=qualityPeriod],[name=importCooldownMinutes],[name=detectionConcurrency]').evaluateAll(fields=>fields.map(field=>field.name))).toEqual(['qualityPeriod','importCooldownMinutes','detectionConcurrency']);
    expect(await page.getByText('从发现新账号开始计时。',{exact:false}).count()).toBe(0);
    expect(await page.locator('[data-rest-field] input').evaluateAll(fields=>fields.map(field=>Number(field.value)))).toEqual([20,180,720,1440]);
    expect(await page.locator('[name=unknownRetryMinutes]').inputValue()).toBe('5');
    const cooldownChange=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.ok() && response.request().postDataJSON()?.patch?.importCooldownMinutes===1);
    await importCooldown.fill('1');
    await importCooldown.dispatchEvent('change');
    expect((await (await cooldownChange).json()).settings.importCooldownMinutes).toBe(1);
    await page.locator('[data-setting-panel=qo-dispatch-panel]').click();
    expect(await page.getByRole('switch',{name:'账号启用时段'}).isChecked()).toBe(false);
    expect(await page.getByLabel('启用时间',{exact:true}).isVisible()).toBe(false);
    await page.route('**/api/updates',route=>route.fulfill({json:{status:'up_to_date',installed:'0.1.37'}}),{times:1});
    await page.locator('[data-setting-panel=qo-about-panel]').click();
    await page.getByRole('button',{name:'检查更新'}).click();
    await page.locator('[data-update-status]').filter({hasText:'当前版本 0.1.37 已是最新。'}).waitFor();
    const project=page.getByRole('link',{name:'打开仓库'});
    expect(await project.getAttribute('href')).toBe('https://github.com/ssincxv/magpie-quality-ops');
    expect(await page.locator('[data-repository-name]').textContent()).toBe('ssincxv/magpie-quality-ops');
    expect(await page.locator('.qo-about input,[data-repository-edit]').count()).toBe(0);
    await project.evaluate(link=>link.addEventListener('click',event=>event.preventDefault(),{once:true}));
    await project.click({modifiers:['Shift']});
    expect(await page.locator('.qo-about input').count()).toBe(0);
    const sampleKey=crypto.randomUUID();
    managedKeys.add(sampleKey);
    managedKeys.delete(gatewayKey);
    const listAccounts=host.listAccounts.bind(host);
    host.listAccounts=async()=>{
      if(!managedKeys.has(values.get('shared-gateway')))throw Error('gateway_http_401');
      return listAccounts();
    };
    await dialog.waitFor();
    expect(await pairingField.inputValue()).toBe('');
    expect(values.get('shared-gateway')).toBe(gatewayKey);
    await pairingField.fill(sampleKey);await page.locator('[data-pair-submit]').click();
    await page.locator('[data-pair]').waitFor({state:'hidden'});
    expect(await pairingField.inputValue()).toBe('');
    expect(values.get('shared-gateway')).toBe(sampleKey);
    expect(await page.locator('[data-feedback]').textContent()).not.toContain('请重新配对');
    await page.locator('[data-setting-panel=qo-html-panel]').click();
    await page.locator('#qo-html-prompt').fill('制作一张测试图');await page.locator('#qo-settings-title').click();
    await page.locator('[data-page=accounts]').click();
    for(let index=0;index<3;index++){
      const motion=index===2?"document.querySelector('circle').animate([{transform:'translateX(0)'},{transform:'translateX(80px)'}],{duration:700,direction:'alternate',iterations:Infinity})":'void 0';
      host.textReply={outcome:'completed',text:`<svg width="200" height="200"><circle cx="80" cy="80" r="60" fill="green"/></svg><script>${motion}</script>`};
      const sample=page.locator('[data-account="A"] [data-open-gallery]');
      const previous=await sample.count()?await sample.getAttribute('data-open-gallery'):null;
      await page.locator('[data-account="A"] [data-manual-run=html]').click();
      await page.waitForFunction(last=>{const id=document.querySelector('[data-account="A"] [data-open-gallery]')?.dataset.openGallery;return id && id!==last;},previous,{timeout:16000});
    }
    const thumbnail=page.locator('[data-account="A"] [data-open-gallery]');
    await thumbnail.scrollIntoViewIfNeeded();
    await thumbnail.locator('.qo-thumb-animation').waitFor();
    const pictureId=await thumbnail.getAttribute('data-open-gallery');
    let animationBytes;
    await page.route(url=>url.pathname===`/api/pictures/${pictureId}` && url.searchParams.get('animation')==='1',async route=>{
      const response=await route.fetch();
      animationBytes=await response.body();
      await route.fulfill({response,body:animationBytes});
    },{times:1});
    await thumbnail.click();
    const deck=page.locator('[data-gallery]');
    await deck.waitFor();
    expect(await deck.locator('.qo-gallery-dot').count()).toBe(3);
    const animated=deck.locator('.qo-gallery-animation');
    await animated.waitFor();
    expect(animationBytes?.length).toBeGreaterThan(0);
    const frames=await page.evaluate(async bytes=>{
      const decoder=new ImageDecoder({data:new Uint8Array(bytes),type:'image/webp'});
      try{await decoder.tracks.ready;return decoder.tracks.selectedTrack.frameCount;}
      finally{decoder.close();}
    },[...animationBytes]);
    expect(frames).toBeGreaterThan(1);
    await deck.getByRole('button',{name:'暂停动画'}).click();
    await animated.waitFor({state:'detached'});
    await deck.getByRole('button',{name:'播放动画'}).click();
    await animated.waitFor();
    await deck.locator('[data-gallery-next]').click();
    await page.waitForFunction(()=>document.querySelector('[data-gallery-caption]').textContent.includes('第 2 张'));
    expect(await deck.locator('.qo-gallery-playback').count()).toBe(0);
    await deck.locator('.qo-picture[data-active] [data-remove-picture]').click();
    await page.waitForFunction(()=>document.querySelectorAll('[data-gallery] .qo-gallery-dot').length===2);
    await deck.getByRole('button',{name:'撤回'}).click();
    await page.waitForFunction(()=>document.querySelectorAll('[data-gallery] .qo-gallery-dot').length===3);
    await deck.locator('[data-close-gallery]').click();
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.locator('[data-account="A"] [data-open-gallery]').click();
    await deck.getByRole('button',{name:'播放动画'}).waitFor();
    expect(await animated.count()).toBe(0);
    await deck.locator('[data-close-gallery]').click();
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.locator('[data-page=history]').click();
    const historyHtml=page.locator('#qo-history').getByRole('checkbox',{name:'HTML',exact:true});
    expect(await historyHtml.isChecked()).toBe(true);
    const captured=page.locator('[data-history] tr').filter({hasText:'已保存截图'});
    await captured.first().waitFor();expect(await captured.count()).toBe(3);
    await historyHtml.uncheck();await captured.first().waitFor({state:'detached'});
    await historyHtml.check();await captured.first().waitFor();expect(await captured.count()).toBe(3);
    const clean=async kind=>{
      await page.locator('[data-page=settings]').click();
      await page.locator('[data-setting-panel=qo-storage-panel]').click();
      await page.locator(`[data-clean=${kind}]`).click();
      await page.locator('[data-confirm] [value=confirm]').click();await page.getByText('清理完成。',{exact:true}).waitFor();
    };
    await clean('cache');await page.locator('[data-page=accounts]').click();
    await page.locator('[data-account="A"] [data-open-gallery]').click();await deck.waitFor();
    expect(await deck.locator('.qo-gallery-dot').count()).toBe(3);await deck.locator('[data-close-gallery]').click();
    await clean('image');await page.locator('[data-page=accounts]').click();
    await page.locator('[data-account="A"] [data-open-gallery]').waitFor({state:'detached'});
    await page.locator('[data-page=history]').click();await captured.first().waitFor();expect(await captured.count()).toBe(3);
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-observation-panel]').click();
    const confirmationSaved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.observationFailureBuckets===1);
    await page.getByRole('spinbutton',{name:'质量下降判定阈值（失败时段数）'}).press('ArrowDown');
    expect((await confirmationSaved).ok()).toBe(true);
    await page.locator('[data-page=accounts]').click();
    host.textReply={outcome:'completed',text:'18'};
    await page.locator('[data-account="A"] [data-manual-run=candy]').click();
    const rest=page.locator('[data-account="A"] [data-rest-until]');
    await page.getByRole('columnheader',{name:'静置时间',exact:true}).waitFor();
    await rest.getByText('自动检测剩余 20 分钟',{exact:true}).waitFor();
    expect(await rest.locator('time').count()).toBe(0);
    const otherRest=page.locator('[data-account="B"] [data-rest-until]');
    expect(await otherRest.textContent()).toBe('未静置');
    await rest.getByText('已静置不足 1 分钟',{exact:true}).waitFor();
    const latest=page.locator('[data-account="A"] .qo-last-quality time');
    await latest.waitFor();
    expect(await page.locator('[data-account="B"] .qo-last-quality:not([data-next-html-at])').textContent()).toBe('上次检测时间：暂无');
    const firstEnd=Number(await rest.getAttribute('data-rest-until'));
    expect(Date.parse(await latest.getAttribute('datetime'))).toBe(firstEnd-20*60000);
    await page.locator('[data-account="A"] [data-manual-run=candy]').click();
    await page.waitForFunction(previous=>Number(document.querySelector('[data-account="A"] [data-rest-until]')?.dataset.restUntil)>previous,firstEnd);
    const secondEnd=Number(await rest.getAttribute('data-rest-until'));
    expect(Date.parse(await latest.getAttribute('datetime'))).toBe(secondEnd-180*60000);
    await page.locator('[data-account="A"] .qo-cycle-stage').filter({hasText:'连续降智 2 次 · 第 2 档'}).waitFor();
    await page.getByRole('checkbox',{name:'选择 ChatGPT A 用于批量检测'}).check();
    await accountsPanel.locator('.qo-section-head [data-run="quality"]').click();
    await page.waitForFunction(previous=>Number(document.querySelector('[data-account="A"] [data-rest-until]')?.dataset.restUntil)>previous,secondEnd);
    const restUntil=Number(await rest.getAttribute('data-rest-until'));
    expect(Date.parse(await latest.getAttribute('datetime'))).toBe(restUntil-720*60000);
    await page.locator('[data-account="A"] [data-open-account]').click();
    await detailRows.locator('.qo-log-name').getByText('探针+糖果题',{exact:true}).waitFor();
    await page.locator('[data-close-account]').click();
    const restSort=page.getByRole('button',{name:'静置时间',exact:true});
    await restSort.click();expect(await restSort.locator('..').getAttribute('aria-sort')).toBe('ascending');
    await restSort.click();expect(await restSort.locator('..').getAttribute('aria-sort')).toBe('descending');
    await master.uncheck();
    await page.locator('[data-master-label]').filter({hasText:'已暂停'}).waitFor();
    const lastBeforePause=await latest.getAttribute('datetime');
    await page.setViewportSize({width:390,height:720});
    await page.locator('[data-account="A"] .qo-cell-rest .qo-mobile-label').waitFor();
    await page.clock.setFixedTime(new Date(restUntil-30000));
    await rest.getByText('自动检测剩余不足 1 分钟',{exact:true}).waitFor();
    await rest.getByText('已静置 11 小时 59 分钟',{exact:true}).waitFor();
    expect(await latest.evaluate(time=>{
      const label=time.parentElement,resting=label.previousElementSibling;
      const [remaining,elapsed]=resting.children;
      const tops=[remaining,elapsed,label].map(node=>node.getBoundingClientRect().top);
      return tops[0]<tops[1] && Math.abs((tops[1]-tops[0])-(tops[2]-tops[1]))<1 && getComputedStyle(label).whiteSpace==='nowrap' &&
        time.getBoundingClientRect().left>label.getBoundingClientRect().left && label.scrollWidth<=label.clientWidth;
    })).toBe(true);
    await page.clock.setFixedTime(new Date(restUntil+1000));
    await rest.getByText('未静置',{exact:true}).waitFor();
    expect(await rest.locator('time').count()).toBe(0);
    expect(await latest.getAttribute('datetime')).toBe(lastBeforePause);
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-display-panel]').click();
    const regionZone=page.getByRole('combobox',{name:'显示时区'});
    expect(await regionZone.evaluate(node=>node.closest('section')?.getAttribute('aria-labelledby')==='qo-display-title' &&
      !!node.closest('section').querySelector('#qo-language') && !node.closest('section').querySelector('[data-clean]'))).toBe(true);
    const zoneOptions=page.getByRole('listbox',{name:'可选时区'});
    await regionZone.fill('sg');
    expect(await zoneOptions.getByRole('option',{name:/Asia\/Singapore/}).count()).toBe(1);
    expect(await zoneOptions.getByRole('option').count()).toBe(1);
    await regionZone.fill('US');
    expect(await zoneOptions.getByRole('option',{name:/America\/New_York/}).count()).toBe(1);
    expect(await zoneOptions.getByRole('option',{name:/America\/Los_Angeles/}).count()).toBe(1);
    await regionZone.press('ArrowDown');
    expect(await regionZone.getAttribute('aria-activedescendant')).not.toBeNull();
    await regionZone.press('Escape');
    expect(await regionZone.inputValue()).toBe('跟随系统');
    await regionZone.click();await regionZone.fill('US');
    const zoneSaved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.timeZone==='America/New_York');
    await zoneOptions.getByRole('option',{name:/America\/New_York/}).click();
    expect((await (await zoneSaved).json()).settings.timeZone).toBe('America/New_York');
    await page.locator('[data-page=accounts]').click();
    await page.waitForFunction(()=>{
      const node=document.querySelector('[data-account="A"] .qo-last-quality time');
      if(!node)return false;
      const actual=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York',dateStyle:'short',timeStyle:'short'}).format(Date.parse(node.dateTime));
      return node.textContent===actual;
    });
    for(const [now,text] of [[firstResetExpiry-3*3600000,'重置卡剩 3 小时到期'],[firstResetExpiry-23*60000,'重置卡剩 23 分钟到期'],[firstResetExpiry+1,'重置卡剩 6 天到期']]){
      await page.clock.setFixedTime(new Date(now));
      await page.locator('[data-page=accounts]').click();
      await expiry.filter({hasText:text}).waitFor();
    }
    expect(await useReset.locator('.qo-reset-count').textContent()).toBe('6');
    expect(await useReset.isEnabled()).toBe(true);
    expect(errors).toEqual([]);
  } finally {await browser?.close();await service.stop();}
},90000);
