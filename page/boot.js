function readPageAccess(path){
  const script=document.createElement('script');
  return new Promise(resolve=>{
    const finish=value=>{clearTimeout(timer);script.remove();resolve(value);};
    const timer=setTimeout(()=>finish(''),1500);
    script.onload=()=>{
      const access=globalThis.qualityPageAccess;
      delete globalThis.qualityPageAccess;
      finish(typeof access==='string' && /^[0-9a-f]{64}$/.test(access)?access:'');
    };
    script.onerror=()=>finish('');
    script.setAttribute('src',path);document.head.appendChild(script);
  });
}

async function waitForHost(result,stage){
  let timer;
  const timeout=new Promise((resolve,reject)=>{
    timer=setTimeout(()=>reject(Error(stage+'超时')),5000);
  });
  try{return await Promise.race([result,timeout]);}
  finally{clearTimeout(timer);}
}

async function configureGatewayWait(bridge,options,status){
  if(typeof bridge.set!=='function' || (options.gatewayTimeoutMs!=null && ![30000,60000].includes(options.gatewayTimeoutMs)))return;
  status.textContent='正在设置 2 分钟换号等待…';
  try{
    const saved=await waitForHost(bridge.set({...options,gatewayTimeoutMs:120000}),'保存插件设置');
    if(saved?.gatewayTimeoutMs!==120000)throw Error('not_saved');
  }catch{
    status.textContent='未能确认保存，暂用原等待时间。';
    await new Promise(resolve=>setTimeout(resolve,1200));
  }
}

async function openQualityOps() {
  const retry = document.querySelector('button');
  const manual = document.querySelector('[data-manual]');
  const status = document.querySelector('[role=status]');
  retry.hidden = true;
  manual.hidden = true;
  status.textContent = '正在连接插件服务…';
  let stage='连接 Magpie 宿主';
  try {
    if(!window.magpie)throw Error('bridge_missing');
    const theme = await waitForHost(window.magpie.ready,stage);
    stage='读取插件设置';
    const options = await waitForHost(window.magpie.options.get(),stage);
    const port = Number(options.port ?? 3468);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口无效');
    await configureGatewayWait(window.magpie.options,options,status);
    stage='连接质量运维后台';
    status.textContent='正在等待质量运维后台启动…';
    const entry=new URL(document.baseURI);
    const target = window.magpie.service
      ? new URL(window.magpie.service, entry)
      : new URL(`http://127.0.0.1:${port}/`);
    if (!target.pathname.endsWith('/')) target.pathname += '/';
    target.searchParams.set('theme', theme?.dark ? 'dark' : 'light');
    const folder=new URL('./',entry);
    const proxied=['http:','https:'].includes(folder.protocol) && target.href.startsWith(new URL('_magpie/service/',folder).href);
    if(/^\/_magpie\/plugin\/[0-9a-f]{32}\/$/.test(folder.pathname) && (!window.magpie.service || proxied)){
      const started=Date.now();
      for(const offset of [0,350,1150,2750,5750,8750,12250]){
        const delay=started+offset-Date.now();
        if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
        const asset=new URL('.quality-ops/quality-page-access.js',folder);
        asset.search=entry.search;
        asset.searchParams.set('load',String(Date.now()));
        const access=await readPageAccess(`./.quality-ops/quality-page-access.js${asset.search}`);
        if(access){target.hash=`access=${access}`;break;}
      }
      if(!target.hash){
        status.textContent=`等待后台启动凭证超时。请检查插件是否已启用、依赖是否安装成功，以及端口 ${port} 是否被占用。安装目录只读时可手动连接。`;
        manual.href=target.href;
        manual.hidden=false;
        retry.hidden=false;
        return;
      }
    }
    location.replace(target.href);
  } catch(error) {
    const reason=error.message===stage+'超时'?'超时':'失败';
    status.textContent=error.message==='端口无效'?'插件端口无效，请设置为 1 至 65535 的整数。':
      stage+reason+'。请在 Magpie 插件列表检查加载状态。若依赖安装失败，请检查网络或 npm 镜像后重新安装。';
    retry.hidden = false;
  }
}
document.querySelector('button').addEventListener('click', openQualityOps);
void openQualityOps();
