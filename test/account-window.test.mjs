import {expect,test} from 'bun:test';
import {chromium} from 'playwright-core';
import {browserPath} from '../src/render/capture.mjs';
import {openStore} from '../src/db/open.mjs';
import {syncAccounts} from '../src/db/catalog.mjs';
import {apiHandler} from '../src/http/routes.mjs';
import {FakeHost} from './support/fakes.mjs';

async function overview(){
  const db=openStore(':memory:'),host=new FakeHost();
  const catalog=[host.rows[0]];
  try{
    syncAccounts(db,catalog,'test');
    const engine={catalog,reload:async()=>catalog,statusByKey:new Map(),window:{waiters:new Set()}};
    const request=apiHandler({db,host,now:Date.now,sessions:{has:()=>true},engine},3468);
    const url=new URL('http://127.0.0.1:3468/api/overview');
    const data=await (await request(new Request(url),url)).json();
    data.groups=[{id:'pool',name:'Pool',enabled:true,probe:true}];
    data.capabilities={accountConcurrencyMax:12};
    data.accounts=Array.from({length:300},(_,index)=>({...data.accounts[0],groupId:'pool',
      accountKey:'id-'+index,label:'Account '+index,quality:index%2?'pending':'healthy',
      concurrency:{used:0,limit:4},quota:index%3?null:{five:{state:'ok',used:23},week:{state:'ok',used:55}}}));
    return data;
  }finally{db.close();}
}

test('大列表只挂载视口附近的行，保留焦点、跨屏选择、排序和屏外更新',async()=>{
  const browser=await chromium.launch({executablePath:browserPath(),headless:true,chromiumSandbox:true});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const origin='https://accounts.test';
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url()),name=url.pathname.slice(1)||'index.html';
      if(url.origin!==origin || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name))return route.abort();
      const file=Bun.file(new URL('../ui/'+name,import.meta.url));
      if(!await file.exists())return route.abort();
      if(name==='app.js')return route.fulfill({contentType:'application/javascript',body:await file.text()+'\nexport {refresh};'});
      await route.fulfill({body:Buffer.from(await file.arrayBuffer()),contentType:file.type});
    });
    await page.goto(origin);
    await page.evaluate(async data=>{
      const {api}=await import('./api.js');
      const {refresh}=await import('./app.js');
      document.querySelector('[data-pair]').close();
      window.snapshot=data;
      api.get=async path=>{
        if(path==='overview')return structuredClone(window.snapshot);
        if(path.startsWith('history?') || path.startsWith('pictures?'))return {items:[],page:1,pageSize:20,total:0};
        throw Error(path);
      };
      window.reloadList=refresh;
      window.settle=async()=>{for(let frame=0;frame<4;frame++)await new Promise(requestAnimationFrame);};
      await refresh();
      await document.fonts.ready;
    },await overview());
    const rows=page.locator('tr[data-account]'),first=page.locator('[data-account="id-0"]'),last=page.locator('[data-account="id-299"]');
    const check='.qo-cell-check input';
    expect(await rows.count()).toBeLessThan(40);
    expect(await page.locator('.qo-accounts-table').getAttribute('aria-rowcount')).toBe('302');
    expect(await page.evaluate(async()=>{
      await window.settle();
      const changes=[];
      const observer=new MutationObserver(records=>changes.push(...records.map(record=>record.attributeName??record.type)));
      observer.observe(document.querySelector('#quality-ops-plugin'),{attributes:true,childList:true,subtree:true,characterData:true});
      await window.reloadList();
      observer.disconnect();
      return [...new Set(changes)];
    })).toEqual([]);
    const end=await rows.last().getAttribute('data-account');
    const next='id-'+(Number(end.slice(3))+1);
    await rows.last().locator('[data-manual-run]').last().focus();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(()=>document.activeElement.closest('tr')?.dataset.account)).toBe(next);
    await page.waitForFunction(()=>{
      const rect=document.activeElement.getBoundingClientRect();
      return rect.top>=0 && rect.bottom<=innerHeight;
    });
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(()=>document.activeElement.closest('tr')?.dataset.account)).toBe(end);
    await page.locator('[data-account-search]').focus();
    await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
    await page.locator('.qo-group-pick input').check();
    expect(await page.locator('[data-selected]').textContent()).toContain('已选 300');
    await first.locator(check).focus();
    expect(await first.evaluate(async row=>{
      const focused=document.activeElement,other=row.nextElementSibling.querySelector('[data-open-account]');
      window.snapshot.accounts[0].lastSpeed={model:'test',at:Date.now(),tps:31};
      window.snapshot.accounts[0].activity={model:'test'};
      window.snapshot.accounts[299].lastSpeed={model:'test',at:Date.now(),tps:51};
      await window.reloadList();
      return document.activeElement===focused && other.isConnected && row.textContent.includes('31 TPS');
    })).toBe(true);
    const bottom=async()=>{
      await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
      await last.waitFor();
      await page.waitForFunction(()=>document.querySelector('[data-account="id-299"]')?.getBoundingClientRect().top<innerHeight);
    };
    await bottom();
    expect(await last.getAttribute('aria-rowindex')).toBe('302');
    expect(await last.locator(check).isChecked()).toBe(true);
    expect(await last.textContent()).toContain('51 TPS');
    expect(await first.locator(check).evaluate(node=>document.activeElement===node)).toBe(true);
    await last.locator(check).uncheck();
    await last.locator('[data-open-account]').click();
    await page.locator('[data-detail-title]').filter({hasText:'Account 299'}).waitFor();
    await page.evaluate(async()=>{window.snapshot.accounts[299].lastSpeed=null;await window.reloadList();});
    await page.locator('[data-close-account]').click();
    expect(await last.locator('[data-open-account]').evaluate(node=>document.activeElement===node)).toBe(true);
    expect(await last.locator('.qo-model-activity').count()).toBe(0);
    await page.setViewportSize({width:390,height:720});
    await bottom();
    expect(await last.locator(check).isChecked()).toBe(false);
    expect(await rows.count()).toBeLessThan(40);
    const anchor=await page.evaluate(async()=>{
      window.scrollTo(0,document.documentElement.scrollHeight/2);
      await window.settle();
      const center=()=>document.elementFromPoint(innerWidth/2,innerHeight/2)?.closest('tr')?.dataset.account;
      const before=center(),top=scrollY;
      window.snapshot.accounts[1].quality='degraded';
      await window.reloadList();
      await window.settle();
      return {before,after:center(),delta:scrollY-top};
    });
    expect(anchor.before).toBeDefined();
    expect(anchor.after).toBe(anchor.before);
    expect(Math.abs(anchor.delta)).toBeLessThan(2);
    await page.evaluate(()=>window.scrollTo(0,0));
    const search=page.locator('[data-account-search]');
    await search.fill('Account 299');
    expect(await rows.count()).toBe(1);
    expect(await last.locator(check).isChecked()).toBe(false);
    expect(await page.locator('.qo-group-pick input').evaluate(box=>box.indeterminate)).toBe(true);
    await search.fill('');
    await page.locator('.qo-group-fold').click();
    expect(await rows.count()).toBe(0);
    await page.locator('.qo-group-fold').click();
    await page.locator('[data-mobile-sort]').selectOption('-name');
    expect(await rows.first().getAttribute('data-account')).toBe('id-299');
    await page.evaluate(async()=>{window.snapshot.accounts.pop();await window.reloadList();});
    expect(await rows.first().getAttribute('data-account')).toBe('id-298');
    expect(await page.locator('.qo-group-pick input').isChecked()).toBe(true);
    expect(errors).toEqual([]);
  }finally{await browser.close();}
},30000);
