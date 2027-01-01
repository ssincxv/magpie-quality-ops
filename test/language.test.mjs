import {test,expect} from 'bun:test';
import {chromium} from 'playwright-core';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startService} from '../src/http/service.mjs';
import {browserPath} from '../src/render/capture.mjs';
import {FakeHost} from './support/fakes.mjs';
import {openStore} from '../src/db/open.mjs';
import {appState,getSettings,saveSettings,syncAccounts} from '../src/db/catalog.mjs';
import {messages} from '../ui/messages.js';

test('语言偏好只改变显示，不影响检测策略和提示词',()=>{
  const db=openStore(':memory:');
  try{
    const before=getSettings(db),revision=appState(db).policy_rev;
    const routing=appState(db).routing_rev;
    for(const fontFamily of ['宋体','Noto Sans CJK SC','Segoe UI','']){
      saveSettings(db,appState(db).config_rev,{fontFamily});
      expect(getSettings(db).fontFamily).toBe(fontFamily);
      expect(appState(db).policy_rev).toBe(revision);
      expect(appState(db).routing_rev).toBe(routing);
    }
    for(const fontFamily of [null,123,'A; color:red','A'.repeat(101)])
      expect(()=>saveSettings(db,appState(db).config_rev,{fontFamily})).toThrow('invalid_setting:fontFamily');
    expect(before.language).toBe('zh');
    expect(before.tokenUnit).toBe('compact');
    for(const tokenUnit of ['yi','compact']){
      saveSettings(db,appState(db).config_rev,{tokenUnit});
      expect(getSettings(db).tokenUnit).toBe(tokenUnit);
      expect(appState(db).policy_rev).toBe(revision);
    }
    expect(()=>saveSettings(db,appState(db).config_rev,{tokenUnit:'bad'})).toThrow('invalid_setting:tokenUnit');
    for(const language of ['en','ja','zh']){
      saveSettings(db,appState(db).config_rev,{language});
      expect(getSettings(db)).toEqual({...before,language});
      expect(appState(db).policy_rev).toBe(revision);
    }
    for(const language of ['fr',false,null,'',[]]){
      expect(()=>saveSettings(db,appState(db).config_rev,{language})).toThrow('invalid_setting:language');
    }
  }finally{db.close()}
});

test('混合探针统计标题提供英日翻译',()=>{
  expect(messages['混合探针']).toEqual(['Mixed probes','混合プローブ']);
});

test('英日翻译保留所有动态参数',()=>{
  const slots=text=>(text.match(/\{[0-9]+\}/g)??[]).sort();
  for(const [source,values] of Object.entries(messages)){
    expect(values).toHaveLength(2);
    for(const value of values){
      expect(value.trim()).not.toBe('');
      expect(slots(value)).toEqual(slots(source));
    }
  }
});

test('Language 即时切换中文、英文和日文，重新加载后保留',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-language-'));
  const db=openStore(join(directory,'quality.sqlite'));
  const prompt='保留原文 {0}';
  const host=new FakeHost();
  host.verifyManagementKey=async()=>{};
  host.rows[0].label='插件设置';
  host.rows[1].observedOn=false;
  try{
    saveSettings(db,1,{model:'gpt-test',effort:'medium',htmlPrompt:prompt,htmlAuto:false,enabled:false,observationFailureBuckets:1});
    syncAccounts(db,host.rows,'lab');
    db.query("UPDATE accounts SET import_pending=1,import_ready_at=? WHERE account_key='B'").run(Date.now()+120*60000);
  }finally{db.close()}
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const temp=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});
  const port=temp.port;
  await temp.stop(true);
  const service=startService({port,application:{directory,host,store}});
  let browser;
  try{
    browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/api/fingerprint/models?sync=1',route=>route.fulfill({status:503,json:{}}));
    await page.goto('http://127.0.0.1:'+port);
    await page.locator('[data-pair-key]').fill(crypto.randomUUID());
    await page.locator('[data-pair-submit]').click();
    const account=page.locator('[data-account="A"]');
    const box=account.locator('.qo-cell-check input');
    await account.locator('[data-gateway-load]').click({position:{x:2,y:4}});
    expect(await box.isChecked()).toBe(true);
    await account.locator('.qo-cell-rest').click();
    expect(await box.isChecked()).toBe(false);
    await box.click();
    expect(await box.isChecked()).toBe(true);
    await account.locator('[data-manual-run=candy]').click();
    await account.locator('[data-manual-run=candy]:enabled').waitFor();
    expect(await box.isChecked()).toBe(true);
    await account.locator('[data-open-account]').click();
    await page.locator('[data-close-account]').click();
    expect(await box.isChecked()).toBe(true);
    const settings=page.locator('[data-page=settings]');
    const picker=page.locator('#qo-language');
    await settings.click();
    await page.locator('[data-setting-panel=qo-display-panel]').click();
    expect(await page.getByRole('combobox',{name:'界面语言',exact:true}).count()).toBe(1);
    await page.locator('[data-setting-panel=qo-detection-panel]').click();
    for(const name of ['modelChoice','reasoningEffort']){
      const control=page.locator('[name='+name+']').first();
      await control.evaluate(element=>element.scrollIntoView({block:'center',behavior:'instant'}));
      const bounds=await control.boundingBox();
      await page.mouse.move(bounds.x+bounds.width-17,bounds.y+bounds.height/2);
      const colors=()=>control.evaluate(element=>[
        getComputedStyle(element).backgroundColor,getComputedStyle(element).borderColor,
        getComputedStyle(element.closest('.qo-settings-panel')).borderColor
      ]);
      const before=await colors();
      await page.mouse.down();
      const arrowScale=scale=>page.waitForFunction(({name,scale})=>
        getComputedStyle(document.querySelector('[name='+name+']'),'::picker-icon').scale===scale,{name,scale});
      await arrowScale('0.75');
      await page.mouse.up();
      await arrowScale('none');
      expect(await control.evaluate(element=>element.matches(':open') &&
        element.options[0].getBoundingClientRect().top>=element.getBoundingClientRect().bottom)).toBe(true);
      await page.mouse.click(bounds.x+bounds.width-17,bounds.y+bounds.height/2);
      expect(await control.evaluate(element=>element.matches(':open'))).toBe(false);
      expect(await colors()).toEqual(before);
    }
    expect(await page.locator('[data-setting-panel=qo-usage-cap-panel]').count()).toBe(0);
    const typography=await page.evaluate(async()=>{
      await document.fonts.ready;
      const style=element=>getComputedStyle(element);
      return {
        loaded:[...document.fonts].some(font=>font.family.replace(/['"]/g,'')==='Geist'&&font.status==='loaded'),
        family:style(document.querySelector('#qo-settings')).fontFamily,
        heading:[style(document.querySelector('#qo-settings .qo-section-head h2')).fontSize,style(document.querySelector('#qo-settings .qo-section-head h2')).fontWeight],
        label:[style(document.querySelector('#qo-settings .qo-setting-line b')).fontSize,style(document.querySelector('#qo-settings .qo-setting-line b')).fontWeight],
        lead:[style(document.querySelector('.qo-settings-lead')).fontSize,style(document.querySelector('.qo-settings-lead')).fontWeight],
        numeric:[style(document.querySelector('.qo-round-input')).fontSize,style(document.querySelector('.qo-round-input')).fontWeight]
      };
    });
    expect(typography).toMatchObject({loaded:true,heading:['24px','600'],label:['13px','500'],lead:['14px','400'],numeric:['12px','400']});
    expect(typography.family).toContain('Geist');
    expect(await picker.locator('option').allTextContents()).toEqual(['Chinese','English','Japanese']);
    await page.locator('[data-setting-panel=qo-display-panel]').click();
    const font=page.locator('#qo-fontFamily');
    for(const family of ['Segoe UI','']){
      await font.fill(family);
      await font.press('Enter');
      await page.waitForFunction(value=>['#quality-ops-plugin','#qo-settings'].every(selector=>
        getComputedStyle(document.querySelector(selector)).fontFamily.startsWith(value?'"Segoe UI"':'Geist')),family,{timeout:4000});
      if(family){
        await page.reload();
        await page.locator('[data-pair-key]').fill(crypto.randomUUID());
        await page.locator('[data-pair-submit]').click();
        await settings.click();
        await page.locator('[data-setting-panel=qo-display-panel]').click();
        expect(await font.inputValue()).toBe(family);
        expect(await font.evaluate(node=>getComputedStyle(node).fontFamily)).toContain(family);
      }
    }
    expect(await picker.inputValue()).toBe('zh');
    for(const [language,tab,group,history,origin] of [
      ['en','Settings','Ungrouped','Test history','Manual test'],
      ['ja','プラグイン設定','未分類','テスト履歴','手動テスト'],
      ['zh','插件设置','未分组','测试历史','手动单测']
    ]){
    await page.locator('[data-setting-panel=qo-display-panel]').click();
      await picker.selectOption(language);
      await settings.filter({hasText:tab}).waitFor();
      await page.locator('[data-setting-panel=qo-detection-panel]').click();
      await page.locator('[data-group-name-label]').filter({hasText:group}).waitFor();
      await page.locator('[data-setting-panel=qo-display-panel]').click();
      for(const width of [320,390,768,1024,1152,1280,1440]){
        await page.setViewportSize({width,height:820});
        const layout=await page.locator('#qo-region-zone').evaluate(input=>{
          const field=input.getBoundingClientRect(),label=input.labels[0].getBoundingClientRect();
          const language=document.querySelector('#qo-language').getBoundingClientRect();
          return {offset:Math.abs(field.y+field.height/2-label.y-label.height/2),width:field.width,right:Math.abs(field.right-language.right)};
        });
        expect(layout.offset,language+' '+width).toBeLessThan(1);
        expect(layout.width).toBeLessThanOrEqual(272);
        await page.locator('[data-setting-panel=qo-detection-panel]').click();
        const geometry=await page.locator('.qo-model-fields').first().evaluate(fields=>{
          const model=fields.querySelector('.qo-model-control').getBoundingClientRect();
          const effort=fields.querySelector('[name=reasoningEffort]').getBoundingClientRect();
          const form=fields.closest('form').getBoundingClientRect();
          const layout=fields.closest('.qo-settings-layout').getBoundingClientRect();
          const start=innerWidth>900?document.querySelector('[data-setting-links]').getBoundingClientRect().right+parseFloat(getComputedStyle(fields.closest('.qo-settings-layout')).columnGap):layout.left;
          const left=innerWidth>900?start:(layout.left+layout.right-form.width)/2;
          return [model.height,effort.height,Math.round(Math.abs(model.top-effort.top)),Math.round(Math.abs(form.left-left))];
        });
        expect(geometry,language+' '+width).toEqual([28,28,0,0]);
        await page.locator('[data-setting-panel=qo-about-panel]').click();
        const about=await page.locator('.qo-about').evaluate(panel=>{
          const version=panel.querySelector('.qo-version').getBoundingClientRect();
          const repository=panel.querySelector('[data-repository-name]').getBoundingClientRect();
          const update=panel.querySelector('[data-update]').getBoundingClientRect();
          const project=panel.querySelector('[data-repository]').getBoundingClientRect();
          return {aligned:Math.abs(update.left-project.left)<1,separate:update.bottom<repository.top,
            fits:innerWidth<=480 ? update.top>=version.bottom && project.top>=repository.bottom : update.left>version.right && project.left>repository.right};
        });
        expect(about,language+' '+width).toEqual({aligned:true,separate:true,fits:true});
        const checks=await page.locator('[data-setting-links]').evaluate(menu=>{
          const overflow=[],sizes=new Set(),weights=new Set(),buttonWeights=new Set();
          for(const button of menu.children){
            button.click();
            const panel=document.getElementById(button.getAttribute('aria-controls'));
            if(!panel.clientWidth || panel.scrollWidth>panel.clientWidth+1)overflow.push(panel.id);
            for(const control of panel.querySelectorAll('.qo-input:not(.qo-model-picker,textarea),.qo-button,.qo-text-button,.qo-round-wheel,.qo-bank-action')){
              if(!control.offsetWidth)continue;
              const style=getComputedStyle(control);
              sizes.add(control.offsetHeight+'x'+style.fontSize);
              (control.matches('.qo-button,.qo-text-button')?buttonWeights:weights).add(style.fontWeight);
            }
          }
          menu.querySelector('[data-setting-panel=qo-display-panel]').click();
          return {overflow,sizes:[...sizes],weights:[...weights],buttonWeights:[...buttonWeights]};
        });
        expect(checks,language+' '+width).toEqual({overflow:[],sizes:['28x12px'],weights:['400'],buttonWeights:['500']});
      }
      expect(await page.locator('[name=htmlPrompt]').inputValue()).toBe(prompt);
      if(language==='en'){
        const untranslated=await page.locator('[data-setting-links]').evaluate(menu=>{
          const found=[];
          for(const button of menu.children){
            button.click();
            const panel=document.getElementById(button.getAttribute('aria-controls'));
            found.push(...panel.innerText.split('\n').filter(line=>/[一-龥]/.test(line)));
          }
          menu.querySelector('[data-setting-panel=qo-display-panel]').click();
          return found;
        });
        expect(untranslated).toEqual([]);
      }
      await page.locator('[data-page=history]').filter({hasText:history}).click();
      await page.locator('[data-history] tr').filter({hasText:origin}).waitFor();
      if(language==='ja'){
        await page.reload();
        await page.locator('[data-pair-submit]').filter({hasText:'接続'}).waitFor();
        await page.evaluate(()=>localStorage.removeItem('quality-ops-language'));
        await page.reload();
        await page.locator('[data-pair-key]').fill(crypto.randomUUID());
        await page.locator('[data-pair-submit]').click();
        await settings.filter({hasText:tab}).waitFor();
      }
      await page.locator('[data-page=accounts]').click();
      const gated=page.locator('[data-account="B"]');
      expect(await gated.locator('.qo-route-detail').textContent()).toBe('');
      expect(await gated.locator('[data-route-toggle]').textContent()).toBe({zh:'检测后启用',en:'Check to enable',ja:'検査後に有効化'}[language]);
      for(const width of [320,390,768,1152,1280,1440]){
        await page.setViewportSize({width,height:820});
        const issues=await page.evaluate(()=>{
          const buttons=[...document.querySelectorAll('[data-account] [data-manual-run],[data-account] [data-route-toggle]')];
          return buttons.flatMap(button=>{
            const rect=button.getBoundingClientRect(),cell=button.closest('td').getBoundingClientRect();
            const label=button.lastElementChild.getBoundingClientRect();
            return rect.right>cell.right+1 || rect.left<cell.left-1 || label.right>rect.right+1 || !rect.height
              ? [button.textContent] : [];
          });
        });
        expect(issues,language+' '+width).toEqual([]);
      }
      const fingerprint=account.locator('[data-manual-run=fingerprint]');
      expect(await fingerprint.textContent()).toBe({zh:'指纹',en:'Fingerprint',ja:'指紋'}[language]);
      expect(await fingerprint.evaluate(button=>{
        const icon=button.querySelector('.qo-run-icon').getBoundingClientRect();
        const label=button.querySelector('.qo-run-label').getBoundingClientRect();
        return label.top>=icon.bottom && Math.abs(label.left+label.width/2-icon.left-icon.width/2)<1 && label.right<=button.closest('td').getBoundingClientRect().right;
      })).toBe(true);
      expect(await account.locator('[data-open-account]').textContent()).toContain('插件设置');
      if(language==='en'){
        expect(await account.locator('.qo-thumb-empty').textContent()).toBe('No capture');
        expect(await account.locator('[data-manual-run=candy]').getAttribute('aria-label')).toBe('插件设置 manual Candy');
      }
      await settings.click();
      expect(await picker.inputValue()).toBe(language);
    }
    await page.locator('[data-page=accounts]').click();
    host.probeReply={outcome:'fail'};
    const manual=page.locator('[data-account="B"] [data-manual-run=probe]');
    await manual.click();
    await page.locator('[data-account="B"] .qo-cycle-stage').filter({hasText:'连续降智'}).waitFor();
    const toggle=page.locator('[data-account="B"] [data-route-toggle]');
    expect(await toggle.textContent()).toBe('禁用');
    expect(await toggle.getAttribute('aria-checked')).toBe('false');
    host.probeReply={outcome:'pass'};
    await page.locator('[data-account="B"] .qo-cell-check input').check();
    await page.locator('[data-panel=accounts] .qo-section-head [data-run=quality]').click();
    await page.locator('[data-account="B"] [data-route-toggle][aria-checked=true]').filter({hasText:'启用'}).waitFor();
    expect(errors).toEqual([]);
  }finally{
    await browser?.close();await service.stop();rmSync(directory,{recursive:true,force:true});
  }
},45000);
