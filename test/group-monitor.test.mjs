import {expect,test} from 'bun:test';
import {chromium} from 'playwright-core';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {browserPath} from '../src/render/capture.mjs';
import {startService} from '../src/http/service.mjs';
import {openStore} from '../src/db/open.mjs';
import {syncAccounts,syncProviderRules,saveSettings,getSettings,getRule,appState} from '../src/db/catalog.mjs';
import {accountPlan,changeGroup} from '../src/db/groups.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {enqueue} from '../src/runtime/queue.mjs';

test('降智检测只测勾选账号，支持跨组，遵守并发并显示进度',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'group-monitor-'));
  const db=openStore(join(directory,'quality.sqlite'));
  const host=new FakeHost();
  const gatewayKey=crypto.randomUUID();
  host.verifyManagementKey=async input=>{if(input!==gatewayKey)throw Error('gateway_key_rejected');};
  host.rows[0].plan='Free';
  host.rows.push({...host.rows[1],accountKey:'C',hostId:'C',user:'c@example.test',label:'ChatGPT C'});
  syncAccounts(db,host.rows,'lab');saveSettings(db,1,{probe:false,candy:true,htmlAuto:false,model:'gpt-test',effort:'medium',restEnabled:true});
  const change=command=>changeGroup(db,{...command,expectedRev:appState(db).config_rev},getSettings(db),Date.now());
  const [group]=change({action:'create',name:'测试池'}).groups;
  change({action:'assign',id:group.id,accountKeys:['A','B']});
  db.query("UPDATE accounts SET rest_until=? WHERE account_key='A'").run(Date.now()+3600000);
  const holds=new Map(['A','B'].map(key=>[key,Promise.withResolvers()]));
  const calls=[];
  host.runPinned=async account=>{calls.push(account.accountKey);await holds.get(account.accountKey).promise;return {outcome:'completed',text:'21'};};
  host.accountConcurrency=async()=>new Map([['A',{used:1,limit:3}],['B',{used:0,limit:0}]]);
  const quotaReadAt=Date.now();
  const quota={...host.status.quota,report:{readAt:quotaReadAt,
    windows:[{label:'周额度',used:17},{label:'5 小时',used:0}],resets:{count:1,until:quotaReadAt+5*86400000,each:[]}}};
  host.quotaSnapshot=async()=>new Map([['A',{login:'ok',quota}]]);
  const eligibility=host.eligibility.bind(host);
  host.eligibility=async account=>{
    const status=await eligibility(account);
    return account.accountKey==='A'?{...status,quota}:status;
  };
  host.recentConversationAccounts=async()=>new Map([['session-A',{key:'A',last:Date.now(),inflight:1}]]);
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const service=startService({port,application:{directory,host,store}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(10000);
    await page.goto(`http://127.0.0.1:${port}`);
    await page.locator('[data-pair-key]').fill(gatewayKey);await page.locator('[data-pair-submit]').click();
    await page.locator('[data-account="A"]').getByText('并发 1 / 3').waitFor();
    const warm=page.locator('[data-account="A"] [data-warmup]');
    expect(await warm.isChecked()).toBe(false);
    for(const enabled of [true,false]){
      const saved=page.waitForResponse(response=>response.url().endsWith('/api/accounts/A/warmup'));
      await warm.setChecked(enabled);
      expect(await (await saved).json()).toEqual({enabled});
      await page.waitForFunction(()=>!document.querySelector('[data-account="A"] [data-warmup]')?.disabled);
      expect(await warm.isChecked()).toBe(enabled);
      expect(await page.locator('[data-account="B"] [data-warmup]').isChecked()).toBe(false);
    }
    const quotaCell=page.locator('[data-account="A"] .qo-cell-quota');
    for(const width of [320,1280]){
      await page.setViewportSize({width,height:780});
      expect(await page.locator('[data-account="A"]').evaluate(row=>{
        const detail=row.querySelector('.qo-route-detail');
        const original=detail.textContent;
        const center=selector=>{const bounds=row.querySelector(selector).getBoundingClientRect();return bounds.top+bounds.height/2;};
        try{
          detail.textContent='';
          const middle=center('.qo-cell-route');
          const emptyOffsets=[center('.qo-cell-quality .qo-status-image'),center('.qo-route-toggle')].map(value=>Math.abs(value-middle));
          detail.textContent='调度说明\n第二行';detail.style.whiteSpace='pre-line';
          return Math.max(...emptyOffsets,Math.abs(center('.qo-cell-quality .qo-status-image')-center('.qo-route-toggle')));
        }finally{detail.textContent=original;detail.style.removeProperty('white-space');}
      }),`routing and quality centers at ${width}px`).toBeLessThan(1);
      expect(await quotaCell.evaluate(cell=>{
        const [five,week]=cell.querySelectorAll('.qo-quota-line');
        if(five?.firstElementChild.textContent!=='5 小时' || week?.firstElementChild.textContent!=='周额度')return false;
        const center=node=>{const bounds=node.getBoundingClientRect();return bounds.top+bounds.height/2;};
        const first=five.querySelector('progress').getBoundingClientRect(),second=week.querySelector('progress').getBoundingClientRect();
        const numberGap=(line,bar)=>{
          const text=document.createRange();text.selectNodeContents(line.querySelector('.qo-number'));
          return text.getBoundingClientRect().left-bar.right;
        };
        const reset=cell.querySelector('[data-refresh-reset]'),use=cell.querySelector('[data-use-reset]');
        return first.x===second.x && first.width===second.width && first.top<second.top && second.top<center(reset) &&
          Math.abs(numberGap(five,first)-4)<1 && Math.abs(numberGap(week,second)-4)<1 &&
          Math.abs(center(reset)-center(use))<1 && use.getBoundingClientRect().right<=cell.getBoundingClientRect().right;
      }),`quota and reset layout at ${width}px`).toBe(true);
    }
    const capButton=page.locator('[data-account="A"]').getByRole('button',{name:/5 小时用量上限：100%/});
    await capButton.click();
    const capEditor=page.locator('[data-account="A"]').getByRole('textbox',{name:/5 小时用量上限/});
    await capEditor.fill('85');
    const capSaved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/accounts/A/usage-cap' && response.request().method()==='PUT');
    await capEditor.press('Enter');
    expect((await (await capSaved).json()).cap).toBe(85);
    await page.locator('[data-account="A"]').getByRole('button',{name:/5 小时用量上限：85%/}).waitFor();
    await page.locator('[data-page=settings]').click();
    for(const name of ['warmFive','warmWeek']){
      const input=page.locator(`[name="${name}"]`);
      expect(await input.isChecked()).toBe(true);
      const toggled=page.waitForResponse(response=>response.url().endsWith('/api/settings') && response.request().postDataJSON().patch[name]===false);
      await input.uncheck();
      expect((await (await toggled).json()).settings[name]).toBe(false);
    }
    expect(await page.locator('[data-setting-panel=qo-usage-cap-panel],[name=autoUsageCap],[data-cap-options]').count()).toBe(0);
    await page.locator('[data-setting-panel=qo-observation-panel]').click();
    expect(await page.getByRole('spinbutton',{name:'质量下降判定阈值（失败时段数）'}).inputValue()).toBe('2');
    const observationSaved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.observationMinutes===2);
    await page.getByRole('spinbutton',{name:'观察期复测间隔（分钟）'}).press('ArrowUp');
    expect((await (await observationSaved).json()).settings.observationMinutes).toBe(2);
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    const saved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.detectionConcurrency===1);
    await page.getByRole('region',{name:'质量检测',exact:true}).getByRole('spinbutton',{name:'质量检测并发上限'}).press('ArrowDown');
    expect((await (await saved).json()).settings.detectionConcurrency).toBe(1);
    await page.locator('[data-page=accounts]').click();
    const groupRow=page.locator('.qo-group-row').filter({hasText:'测试池'});
    const btn=groupRow.getByRole('button',{name:'降智检测',exact:true});
    expect(await btn.isDisabled()).toBe(true);
    const pickGroup=groupRow.getByRole('checkbox',{name:'全选测试池的账号'});
    const pickAccount=key=>page.locator(`[data-account="${key}"] .qo-cell-check input`);
    const search=page.getByRole('searchbox',{name:'搜索账号'});
    await search.fill('ChatGPT A');
    await pickGroup.check();
    expect(await pickAccount('B').count()).toBe(0);
    await search.fill('');
    expect(await pickAccount('A').isChecked()).toBe(true);
    expect(await pickAccount('B').isChecked()).toBe(true);
    expect(await pickAccount('C').isChecked()).toBe(false);
    await pickAccount('B').uncheck();
    expect(await pickGroup.evaluate(node=>node.indeterminate)).toBe(true);
    await pickGroup.check();
    const fold=groupRow.getByRole('button',{name:/测试池 · 2/});
    await fold.click();await pickGroup.uncheck();await fold.click();
    expect(await pickAccount('A').isChecked()).toBe(false);
    expect(await pickAccount('B').isChecked()).toBe(false);
    await pickGroup.check();
    expect(await groupRow.getByText(/质量并发上限/).count()).toBe(0);
    const meter=page.getByRole('progressbar',{name:'检测进度'});
    await btn.click();await page.locator('[data-run-progress][data-state=running]').waitFor();
    await groupRow.getByRole('button',{name:'执行 1 · 排队 1',exact:true}).waitFor();
    expect(db.query("SELECT state FROM jobs WHERE request_id IS NOT NULL ORDER BY rowid").all()).toEqual([{state:'running'},{state:'queued'}]);
    expect(calls).toEqual(['A']);
    expect(await meter.getAttribute('aria-valuenow')).toBe('0');
    await page.locator('[data-page=history]').click();
    const live=page.locator('[data-history-pending]');
    await live.locator('[data-pending-state=running]').filter({hasText:'ChatGPT A'}).getByText('正在检测').waitFor();
    await live.locator('[data-pending-state=queued]').filter({hasText:'ChatGPT B'}).getByText('排队中').waitFor();
    expect(await live.getByRole('checkbox').count()).toBe(0);
    const source=page.getByLabel('按检测来源筛选');
    await source.selectOption('manual');await live.locator('tr').first().waitFor({state:'detached'});
    await source.selectOption('batch');await live.locator('tr').first().waitFor();
    await page.locator('[data-page=accounts]').click();
    holds.get('A').resolve();await page.locator('[data-progress-value]').getByText('50%').waitFor();
    await groupRow.getByRole('button',{name:'执行 1 · 排队 0',exact:true}).waitFor();
    expect(calls).toEqual(['A','B']);
    holds.get('B').resolve();await page.locator('[data-run-progress][data-state=complete]').waitFor();
    expect(await meter.getAttribute('aria-valuenow')).toBe('100');expect(calls.sort()).toEqual(['A','B']);
    expect(db.query('SELECT account_key,category FROM history ORDER BY account_key').all()).toEqual([{account_key:'A',category:'pass'},{account_key:'B',category:'pass'}]);
    await page.locator('[data-page=history]').click();
    await page.locator('[data-history] tr').filter({hasText:'ChatGPT B'}).waitFor();
    expect(await live.locator('tr').count()).toBe(0);
    await page.locator('[data-page=accounts]').click();
    await btn.waitFor();
    await page.locator('[data-run-progress][data-state=idle]').waitFor();
    await page.locator('[data-page=settings]').click();
    const secondSave=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.detectionConcurrency===2);
    await page.getByRole('region',{name:'质量检测',exact:true}).getByRole('spinbutton',{name:'质量检测并发上限'}).press('ArrowUp');
    expect((await (await secondSave).json()).settings.detectionConcurrency).toBe(2);
    await page.locator('[data-page=accounts]').click();
    expect(await groupRow.getByText(/质量并发上限/).count()).toBe(0);
    await pickAccount('B').uncheck();await pickAccount('C').check();
    for(const key of ['A','C'])holds.set(key,Promise.withResolvers());
    await btn.click();
    await groupRow.getByRole('button',{name:'执行 2 · 排队 0',exact:true}).waitFor();
    expect(calls).toHaveLength(4);
    expect(calls.slice(2).sort()).toEqual(['A','C']);
    for(const gate of holds.values())gate.resolve();
    await btn.waitFor();
    host.rows.push({...host.rows[1],accountKey:'D',hostId:'D',label:'ChatGPT D',observedOn:false});
    syncAccounts(db,host.rows,'lab');
    db.query("UPDATE accounts SET quality='healthy' WHERE account_key='D'").run();
    db.query("INSERT INTO quality_cycles(account_key,failures,phase,finished_at) VALUES('D',0,'healthy',?)").run(Date.now());
    change({action:'assign',id:group.id,accountKeys:['D']});
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-dispatch-panel]').click();
    const mode=page.getByRole('combobox',{name:'账号模式',exact:true});
    expect(await mode.inputValue()).toBe('multi');
    expect(await page.locator('[data-single-options]').isVisible()).toBe(false);
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    expect(await page.locator('[data-single-options]').isVisible()).toBe(false);
    await page.locator('[data-setting-panel=qo-dispatch-panel]').click();
    await mode.selectOption('single');
    expect(await page.locator('[data-single-options]').isVisible()).toBe(false);
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    expect(await page.locator('#qo-minimumRestMinutes').isVisible()).toBe(true);
    const order=page.getByRole('combobox',{name:'账号排序规则',exact:true});
    await order.waitFor();
    expect(await order.locator('option').allTextContents()).toEqual(['账号名称（升序）','5 小时剩余额度（降序）','周剩余额度（降序）','自定义顺序']);
    for(const width of [320,390,1280]){
      await page.setViewportSize({width,height:780});
      await order.click();
      expect(await order.evaluate(field=>field.scrollWidth<=field.clientWidth && field.parentElement.scrollWidth<=field.parentElement.clientWidth &&
        [...field.options].every(option=>option.scrollWidth<=option.clientWidth))).toBe(true);
      await page.keyboard.press('Escape');
    }
    await page.locator('[data-page=accounts]').click();
    await page.locator('[data-account="A"] .qo-route-detail').filter({hasText:'使用中'}).waitFor();
    const queued=page.locator('[data-account="B"] .qo-route-queue');
    await queued.filter({hasText:/^排队 1$/}).waitFor();
    await page.locator('[data-account="D"] .qo-route-queue').filter({hasText:/^排队 2$/}).waitFor();
    await page.locator('[data-account="C"] .qo-route-detail').filter({hasText:'使用中'}).waitFor();
    for(const width of [320,390,1280]){
      await page.setViewportSize({width,height:780});
      expect(await page.locator('[data-account="D"]').evaluate(row=>{
        const toggle=row.querySelector('.qo-route-toggle').getBoundingClientRect();
        const queue=row.querySelector('.qo-route-queue')?.getBoundingClientRect();
        const route=row.querySelector('.qo-cell-route').getBoundingClientRect();
        return !!queue && queue.left>=toggle.right+2 && queue.right<=route.right+1 &&
          Math.abs(queue.top+queue.height/2-(toggle.top+toggle.height/2))<1;
      }),`queue beside toggle ${width}px`).toBe(true);
    }
    await queued.click({button:'right'});
    await page.getByText('排队下移',{exact:true}).click();
    await queued.filter({hasText:/^排队 2$/}).waitFor();
    await page.locator('[data-account="D"] .qo-route-queue').filter({hasText:/^排队 1$/}).waitFor();
    expect((await page.locator('.qo-route-detail').allTextContents()).join(' ')).not.toContain('满血待用');
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    expect(await page.locator('[name=detectionConcurrency]').isVisible()).toBe(false);
    const groupSwitch=page.getByRole('group',{name:'测试池',exact:true}).getByRole('switch',{name:'自动检测'});
    expect(await groupSwitch.isChecked()).toBe(true);
    expect(await groupSwitch.evaluate(node=>{
      const name=node.nextElementSibling;
      return name?.hasAttribute('data-group-name-label') && node.getBoundingClientRect().right<name.getBoundingClientRect().left;
    })).toBe(true);
    const switched=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/groups' && response.request().postDataJSON()?.enabled===false);
    await groupSwitch.uncheck();
    expect((await (await switched).json()).groups[0]).toMatchObject({enabled:false,candy:true});
    const fingerprint=page.getByRole('group',{name:'测试池',exact:true}).getByRole('checkbox',{name:'指纹检测'});
    expect(await fingerprint.isChecked()).toBe(false);
    const changed=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/groups' && response.request().postDataJSON()?.fingerprint);
    await fingerprint.check();
    expect((await (await changed).json()).groups[0]).toMatchObject({enabled:false,fingerprint:true});
    const profiles=page.locator('[data-profiles]');
    await profiles.locator('summary').click();
    await profiles.locator('[data-profile-effort]').selectOption('high');
    await profiles.locator('[data-profile-save]').click();
    const origin=profiles.locator('[data-profile-status]');
    await origin.filter({hasText:'全局套餐配置'}).waitFor();
    await profiles.locator('[data-profile-scope]').selectOption(group.id);
    await profiles.locator('[data-profile-effort]').selectOption('medium');
    await profiles.locator('[data-profile-save]').click();
    await origin.filter({hasText:'分组套餐配置'}).waitFor();
    expect(getAccountProfile()).toBe('medium');
    await profiles.locator('[data-profile-clear]').click();
    await origin.filter({hasText:'全局套餐配置'}).waitFor();
    expect(getAccountProfile()).toBe('high');
    expect(await groupSwitch.isChecked()).toBe(false);
    function getAccountProfile(){return accountPlan(db,'A',getSettings(db)).effort;}
    await page.locator('[data-page=settings]').click();
    await page.locator('[data-setting-panel=qo-fingerprints-panel]').click();
    const confidence=page.getByRole('spinbutton',{name:'最低匹配置信度（%）'});
    const bank=page.locator('[data-bank]');
    await bank.locator('[data-bank-list] time').first().waitFor();
    expect(await page.locator('#qo-fingerprints-title').textContent()).toBe('模型指纹检测');
    expect(await bank.locator('[data-bank-title]').textContent()).toMatch(/^Dubias模型指纹库 · [0-9]+ \/ [0-9]+$/);
    expect(await bank.locator('[data-bank-summary]').textContent()).not.toContain('已启用');
    for(const width of [320,1280]){
      await page.setViewportSize({width,height:780});
      expect(await bank.evaluate(panel=>{
        const list=panel.querySelector('[data-bank-list]');
        const row=list.querySelector('li');
        const rect=selector=>panel.querySelector(selector).getBoundingClientRect();
        const center=box=>box.top+box.height/2;
        const title=rect('[data-bank-title]'),update=rect('[data-bank-update]');
        const name=rect('li label span'),date=rect('li time'),action=rect('li button');
        return Math.abs(center(title)-center(update))<1 && title.right<=update.left &&
          name.width>0 && name.right<=date.left && date.right<=action.left && Math.abs(center(name)-center(date))<1 &&
          list.getBoundingClientRect().left+list.clientWidth-action.right>=12 && list.scrollWidth<=list.clientWidth &&
          /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(row.querySelector('time').textContent) &&
          !/份样本|已同步 Dubias|目录版本/.test(panel.textContent);
      }),'fingerprint layout at '+width).toBe(true);
    }
    const searchBank=bank.getByRole('searchbox',{name:'搜索指纹模型'});
    expect(await searchBank.getAttribute('placeholder')).toBeNull();
    expect(await searchBank.evaluate(input=>getComputedStyle(input).backgroundImage)).toBe('none');
    const updateBank=bank.getByRole('button',{name:'更新指纹'});
    expect(await bank.getByRole('combobox').count()).toBe(0);
    expect(await updateBank.isDisabled()).toBe(true);
    await searchBank.fill('gpt');
    expect(await updateBank.isDisabled()).toBe(true);
    const pickModel=bank.getByRole('checkbox',{name:'选择指纹 gpt-6-luna',exact:true});
    await pickModel.check();
    expect(await updateBank.isEnabled()).toBe(true);
    const updates=[];
    await page.route('**/api/fingerprint/update',async route=>{
      updates.push(route.request().postDataJSON().ids);
      await route.fulfill({status:503,json:{error:{code:'fingerprint_update_failed'}}});
    });
    await updateBank.click();
    await bank.getByText(/更新失败/).waitFor();
    expect(updates).toEqual([['gpt-6-luna']]);
    await searchBank.fill('gpt-6-luna');
    expect(await updateBank.isEnabled()).toBe(true);
    const remove=bank.getByRole('button',{name:'移除 gpt-6-luna',exact:true});
    const checkIcon=button=>button.evaluate(node=>[node.title,node.querySelector('svg').getBoundingClientRect().width,node.querySelector('svg path').getAttribute('d')]);
    const icon=await checkIcon(remove);
    expect(icon.slice(0,2)).toEqual(['移除 gpt-6-luna',16]);
    await remove.click();
    const download=bank.getByRole('button',{name:'下载 gpt-6-luna',exact:true});
    const arrow=await checkIcon(download);
    expect(arrow.slice(0,2)).toEqual(['下载 gpt-6-luna',16]);
    expect(arrow[2]).not.toBe(icon[2]);
    expect(await bank.locator('[data-bank-summary]').textContent()).toContain('已移除 gpt-6-luna');
    await download.click();
    await bank.getByText(/下载失败/).waitFor();
    expect(updates).toEqual([['gpt-6-luna'],['gpt-6-luna']]);
    expect(await confidence.inputValue()).toBe('95');
    const limitSaved=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/settings' && response.request().postDataJSON()?.patch?.fingerprintConfidence===96);
    await confidence.press('ArrowUp');await limitSaved;
    await page.locator('[data-page=accounts]').click();
    expect(await groupRow.getByText('自动检测已关闭',{exact:true}).count()).toBe(0);
    await page.locator('[data-account="A"] [data-role]').waitFor({state:'detached'});
    expect(await btn.isEnabled()).toBe(true);
    for(const mode of ['html','probe','candy'])expect(await page.locator(`[data-account="A"] [data-manual-run="${mode}"]`).isEnabled()).toBe(true);
    expect(await page.locator('[data-account="A"] [data-refresh-quota]').isEnabled()).toBe(true);
    const printButton=page.locator('[data-account="A"] [data-manual-run=candy] + [data-manual-run=fingerprint]');
    expect(await printButton.isEnabled()).toBe(true);
    await printButton.click();
    await page.locator('[data-account="A"]').getByText(/目标模型未收录/).waitFor({state:'detached'});
    const due=Date.now()+3600000;
    db.query("UPDATE accounts SET rest_until=? WHERE account_key='C'").run(due);
    enqueue(db,{key:'C',source:'scheduled',mode:'quality',dedupe:'limit:wait-for-rest'},due);
    await page.locator('[data-page=history]').click();
    await source.selectOption('scheduled');
    const waiting=live.locator('[data-pending-state=rest]').filter({hasText:'ChatGPT C'});
    await waiting.getByText('等待静置结束',{exact:true}).waitFor();
    expect(await waiting.getByText('最早可开始',{exact:true}).count()).toBe(1);
    expect(await waiting.getByText(/限流后复测/).count()).toBe(1);
  }finally{for(const gate of holds.values())gate.resolve();await browser?.close();await service.stop();db.close();}
},55000);

test('测试历史将静置中的待复测与到期后真正入队区分开',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'limit-recheck-'));
  const db=openStore(join(directory,'quality.sqlite'));
  const host=new FakeHost(),clock=new FakeClock(Date.now()),manualGate=Promise.withResolvers();
  const gatewayKey=crypto.randomUUID();
  host.verifyManagementKey=async input=>{if(input!==gatewayKey)throw Error('gateway_key_rejected');};
  host.runPinned=async account=>{
    if(account.accountKey==='B')await manualGate.promise;
    return {outcome:'completed',text:'21'};
  };
  syncAccounts(db,host.rows,'lab');
  saveSettings(db,1,{model:'gpt-test',effort:'medium',probe:false,htmlAuto:false,detectionConcurrency:1},clock.now());
  syncProviderRules(db,host.rows,clock.now());
  db.query("UPDATE accounts SET rest_until=?,limit_check_at=? WHERE account_key='A'").run(clock.now()+45000,clock.now());
  db.query("INSERT INTO holds VALUES ('A','limit',?,?)").run(getRule(db,'A').rule_id,clock.now());
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=temp.port;await temp.stop(true);
  const service=startService({port,application:{directory,host,store,now:clock.now}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(8000);
    await page.goto(`http://127.0.0.1:${port}`);
    await page.locator('[data-pair-key]').fill(gatewayKey);await page.locator('[data-pair-submit]').click();
    await page.locator('[data-account="B"] [data-manual-run=candy]').click();
    await page.locator('[data-page=history]').click();
    const live=page.locator('[data-history-pending]'),summary=page.locator('[data-history-pending-summary]');
    const waiting=live.locator('[data-pending-state=recheck]').filter({hasText:'ChatGPT A'});
    await waiting.getByText('待复测',{exact:true}).waitFor();
    expect(await waiting.getByText('静置结束时间',{exact:true}).count()).toBe(1);
    expect(await waiting.getByRole('checkbox').count()).toBe(0);
    await summary.getByText('未完成 1 项 · 待复测 1 项',{exact:true}).waitFor();
    expect(db.query("SELECT 1 FROM jobs WHERE account_key='A'").get()).toBeNull();
    clock.advance(45000);
    const queued=live.locator('[data-pending-state=queued]').filter({hasText:'ChatGPT A'});
    await queued.getByText('排队中',{exact:true}).waitFor();
    expect(await waiting.count()).toBe(0);
    expect(await summary.textContent()).toBe('未完成 2 项');
    manualGate.resolve();
    await page.locator('[data-history] tr').filter({hasText:'ChatGPT A'}).waitFor();
    expect(await queued.count()).toBe(0);
  }finally{manualGate.resolve();await browser?.close();await service.stop();db.close();}
},45000);

test('账号并发匹配供应商和账号，区分最大值、无限制和查询失败',async()=>{
  const host=new MagpieHost();
  const accounts=new FakeHost().rows;
  let available=true;
  host.json=async path=>{
    if(path.includes('/admin/'))return {providers:[{id:'codex',maxConcurrency:5}]};
    if(!available)throw Error('unavailable');
    return {data:{'codex@a@example.test':{busy:2,limit:0},'other@b@example.test':{busy:7,limit:8}}};
  };
  const values=await host.accountConcurrency(accounts);
  expect(values.get('A')).toEqual({used:2,limit:0,override:null});expect(values.get('B')).toEqual({used:0,limit:5,override:null});
  const paths=[];
  const request=host.json;
  host.json=async path=>{paths.push(path);return request(path);};
  expect(await host.gatewayLoad(accounts)).toEqual({A:2,B:0});
  expect(paths).toEqual(['/v1/magpie/concurrency']);
  available=false;
  expect(await host.gatewayLoad(accounts)).toEqual({A:null,B:null});
  expect((await host.accountConcurrency(accounts)).get('A')).toEqual({used:null,limit:5,override:null});
});
