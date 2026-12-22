import {test,expect} from 'bun:test';
import {chromium} from 'playwright-core';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startService} from '../src/http/service.mjs';
import {browserPath} from '../src/render/capture.mjs';
import {FakeHost} from './support/fakes.mjs';
import {openStore} from '../src/db/open.mjs';
import {appState,getSettings,saveSettings} from '../src/db/catalog.mjs';
import {messages} from '../ui/messages.js';

test('语言偏好只改变显示，不影响检测策略和提示词',()=>{
  const db=openStore(':memory:');
  try{
    const before=getSettings(db),revision=appState(db).policy_rev;
    expect(before.language).toBe('zh');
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
  try{saveSettings(db,1,{model:'gpt-test',effort:'medium',htmlPrompt:prompt,htmlAuto:false})}finally{db.close()}
  const host=new FakeHost();
  host.verifyManagementKey=async()=>{};
  host.rows[0].label='插件设置';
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
    const picker=page.getByRole('combobox',{name:'Language',exact:true});
    await settings.click();
    expect(await picker.locator('option').allTextContents()).toEqual(['Chinese','English','Japanese']);
    expect(await picker.inputValue()).toBe('zh');
    for(const [language,tab,group,history,origin] of [
      ['en','Settings','Ungrouped','Test history','Manual test'],
      ['ja','プラグイン設定','未分類','テスト履歴','手動テスト'],
      ['zh','插件设置','未分组','测试历史','手动单测']
    ]){
      await picker.selectOption(language);
      await settings.filter({hasText:tab}).waitFor();
      await page.locator('[data-group-name-label]').filter({hasText:group}).waitFor();
      for(const width of [320,768,1280]){
        await page.setViewportSize({width,height:820});
        const layout=await page.locator('#qo-region-zone').evaluate(input=>{
          const field=input.getBoundingClientRect(),label=input.labels[0].getBoundingClientRect();
          const language=document.querySelector('#qo-language').getBoundingClientRect();
          return {offset:Math.abs(field.y+field.height/2-label.y-label.height/2),width:field.width,right:Math.abs(field.right-language.right)};
        });
        expect(layout.offset,language+' '+width).toBeLessThan(1);
        expect(layout.width).toBeLessThanOrEqual(272);
        expect(layout.right).toBeLessThan(1);
      }
      expect(await page.locator('[name=htmlPrompt]').inputValue()).toBe(prompt);
      if(language==='en'){
        const untranslated=await page.locator('#qo-settings').evaluate(node=>node.innerText.split('\n').filter(line=>/[一-龥]/.test(line)));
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
      const fingerprint=account.locator('[data-manual-run=fingerprint]');
      expect(await fingerprint.textContent()).toBe({zh:'指纹',en:'Fingerprint',ja:'指紋'}[language]);
      expect(await fingerprint.evaluate(button=>{
        const icon=button.querySelector('.qo-run-icon').getBoundingClientRect();
        const label=button.querySelector('.qo-run-label').getBoundingClientRect();
        return label.left>icon.right && label.right<=button.closest('td').getBoundingClientRect().right;
      })).toBe(true);
      expect(await account.locator('[data-open-account]').textContent()).toContain('插件设置');
      if(language==='en'){
        expect(await account.locator('.qo-thumb-empty').textContent()).toBe('No capture');
        expect(await account.locator('[data-manual-run=candy]').getAttribute('aria-label')).toBe('插件设置 manual Candy');
      }
      await settings.click();
      expect(await picker.inputValue()).toBe(language);
    }
    expect(errors).toEqual([]);
  }finally{
    await browser?.close();await service.stop();rmSync(directory,{recursive:true,force:true});
  }
},45000);
