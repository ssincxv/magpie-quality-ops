import {test,expect} from 'bun:test';
import {existsSync,mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';
import {startService} from '../src/http/service.mjs';
import {FakeHost} from './support/fakes.mjs';

test('自动配置换号等待，保留自定义值和端口，失败不阻止进入',async()=>{
  const boot=readFileSync(new URL('../page/boot.js',import.meta.url),'utf8');
  for(const timeout of [undefined,30000,15000,60000,300000]){
    let options={port:4567,extra:true,gatewayTimeoutMs:timeout};
    const writes=[],navigations=[];
    const bridge={get:async()=>options,set:async value=>{writes.push(value);return options=value;}};
    const sandbox={URL,setTimeout,clearTimeout,window:{magpie:{ready:Promise.resolve({}),options:bridge}},
      document:{baseURI:'https://example.test/',querySelector:()=>({addEventListener(){}})},
      location:{replace:href=>navigations.push(href)}};
    runInNewContext(boot,sandbox);await Bun.sleep(10);
    await sandbox.openQualityOps();
    const upgrade=timeout==null || timeout===30000 || timeout===60000;
    expect(writes.length).toBe(upgrade?1:0);
    expect(options).toEqual({port:4567,extra:true,gatewayTimeoutMs:upgrade?120000:timeout});
    expect(navigations).toHaveLength(2);
    if(timeout==null){
      options.gatewayTimeoutMs=30000;bridge.set=async()=>{throw Error('busy');};
      await sandbox.openQualityOps();expect(navigations).toHaveLength(3);
    }
  }
});

for(const stage of ['宿主','设置'])test(stage+'无响应时提示超时，重连后忽略迟到的结果',async()=>{
  const boot=readFileSync(new URL('../page/boot.js',import.meta.url),'utf8');
  const stalled=Promise.withResolvers(),navigations=[];
  const status={},manual={},retry={addEventListener(type,listener){this.click=listener;}};
  const magpie={ready:stage==='宿主'?stalled.promise:Promise.resolve({}),options:{get:()=>stalled.promise}};
  const sandbox={URL,window:{magpie},location:{replace:href=>navigations.push(href)},
    document:{baseURI:'https://example.test/index.html',querySelector:selector=>selector==='button'?retry:selector==='[role=status]'?status:manual},
    setTimeout:callback=>setTimeout(callback,1),clearTimeout};
  runInNewContext(boot,sandbox);
  await Bun.sleep(20);
  expect(status.textContent).toContain(stage);
  expect(status.textContent).toContain('超时');
  expect(retry.hidden).toBe(false);
  magpie.ready=Promise.resolve({});magpie.options.get=async()=>({port:4567});
  await retry.click();
  stalled.resolve({port:4568});await Bun.sleep(5);
  expect(navigations).toHaveLength(1);
  expect(new URL(navigations[0]).port).toBe('4567');
});

test('桌面服务启动较慢时等待，仍未就绪不跳转，重连只使用本次凭证',async()=>{
  const boot=readFileSync(new URL('../page/boot.js',import.meta.url),'utf8');
  const ready=Promise.withResolvers(),navigations=[];
  let reconnect,elapsed=0,available=false;
  const retry={addEventListener(type,listener){reconnect=listener;},set hidden(value){if(!value)ready.resolve();}};
  const status={},manual={};
  const sandbox={URL,Date:{now:()=>elapsed},clearTimeout:timer=>{timer.cancelled=true;},setTimeout:(callback,delay)=>{
    const timer={cancelled:false};
    setTimeout(()=>{if(!timer.cancelled){elapsed+=delay;callback();}},0);
    return timer;
  },window:{magpie:{ready:Promise.resolve({}),options:{get:async()=>({port:4567})}}},
  location:{replace:href=>{navigations.push(href);ready.resolve();}}};
  sandbox.document={baseURI:`https://wails.localhost/_magpie/plugin/${'b'.repeat(32)}/index.html`,
    querySelector:selector=>selector==='button'?retry:selector==='[role=status]'?status:manual,
    createElement:()=>({remove(){},setAttribute(){}}),head:{appendChild(script){
      if(!available)return script.onerror();
      sandbox.qualityPageAccess='f'.repeat(64);script.onload();
    }}};
  runInNewContext(boot,sandbox);
  await ready.promise;
  expect(navigations).toEqual([]);expect(elapsed).toBeGreaterThanOrEqual(12000);
  expect(status.textContent).toContain('4567');expect(manual.hidden).toBe(false);
  expect(new URL(manual.href).hash).toBe('');
  available=true;await reconnect();
  expect(navigations).toHaveLength(1);expect(new URL(navigations[0]).hash).toBe(`#access=${'f'.repeat(64)}`);
  expect(manual.hidden).toBe(true);
});

test('桌面引导只读宿主资源，服务重启后沿用已保存密钥且不公开令牌',async()=>{
  const values=new Map();
  const store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value),remove:async key=>values.delete(key)};
  const host=new FakeHost();
  let acceptedKey='saved-gateway-key';
  host.verifyManagementKey=async key=>{if(key!==acceptedKey)throw Error('gateway_key_rejected');};
  const directory=mkdtempSync(join(tmpdir(),'quality-page-access-'));
  const pageAccessFile=pathToFileURL(join(directory,'.quality-ops','quality-page-access.js'));
  const reservation=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});
  const port=reservation.port;await reservation.stop(true);
  const origin=`http://127.0.0.1:${port}`;
  const boot=readFileSync(new URL('../page/boot.js',import.meta.url),'utf8');
  const post=(path,body)=>fetch(`${origin}/api/${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  async function openPage(){
    const folder=`https://wails.localhost/_magpie/plugin/${'a'.repeat(32)}/`;
    const navigation=Promise.withResolvers();
    const sandbox={URL,Date,setTimeout,clearTimeout,window:{magpie:{ready:Promise.resolve({dark:true}),options:{get:async()=>({port})}}},
      location:{replace:navigation.resolve}};
    sandbox.document={baseURI:folder+'index.html',querySelector:()=>({addEventListener(){}}),
      createElement:()=>({remove(){},setAttribute(name,value){this[name]=value;}}),head:{appendChild(script){
      expect(script.src.startsWith('./')).toBe(true);
      const resource=new URL(script.src,folder);
      expect(resource.origin+resource.pathname).toBe(folder+'.quality-ops/quality-page-access.js');
      runInNewContext(readFileSync(pageAccessFile,'utf8'),sandbox);
      script.onload();
    }}};
    runInNewContext(boot,sandbox);
    const target=new URL(await navigation.promise);
    expect(target.origin).toBe(origin);
    return new URLSearchParams(target.hash.slice(1)).get('access');
  }
  const start=()=>startService({port,pageAccessFile,application:{directory,host,store}});
  let service=start();
  try {
    expect((await fetch(`${origin}/quality-page-access.js`,{headers:{origin:'null'}})).status).toBe(404);
    const previous=await openPage();
    expect(previous).toMatch(/^[0-9a-f]{64}$/);
    expect((await post('connect',{pageAccess:previous})).status).toBe(401);
    expect((await post('pair',{gatewayKey:'saved-gateway-key'})).status).toBe(200);
    await service.stop();service=null;
    expect(existsSync(pageAccessFile)).toBe(false);
    service=start();
    expect((await post('connect',{pageAccess:previous})).status).toBe(401);
    const access=await openPage();
    expect(access).not.toBe(previous);
    const connection=await post('connect',{pageAccess:access});
    expect(connection.status).toBe(200);
    expect((await connection.json()).token).toMatch(/^[0-9a-f]{64}$/);
    for(const key of ['replacement-gateway-key','third-gateway-key','saved-gateway-key']){
      const oldKey=acceptedKey;
      acceptedKey=key;
      for(const pageAccess of [previous,access]){
        const denied=await post('connect',{pageAccess});
        expect(denied.status).toBe(401);
        if(pageAccess===access)expect(await denied.json()).toMatchObject({error:{code:'gateway_key_rejected'}});
      }
      expect((await post('pair',{gatewayKey:oldKey})).status).toBe(401);
      expect((await post('pair',{gatewayKey:acceptedKey})).status).toBe(200);
      expect((await post('connect',{pageAccess:access})).status).toBe(200);
      expect((await post('connect',{pageAccess:previous})).status).toBe(401);
    }
    values.delete('shared-gateway');
    expect((await post('connect',{pageAccess:access})).status).toBe(401);
  } finally {await service?.stop();}
});

test('没有页面令牌时连接接口仍要求配对',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'quality-page-access-missing-'));
  const reservation=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});
  const port=reservation.port;await reservation.stop(true);
  const service=startService({port,application:{directory,host:new FakeHost(),store:{get:async()=>undefined,set:async()=>{},remove:async()=>{}}}});
  try {
    const response=await fetch(`http://127.0.0.1:${port}/api/connect`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    expect(response.status).toBe(401);
  }
  finally {await service.stop();}
});
