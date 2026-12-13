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

async function openQualityOps() {
  const retry = document.querySelector('button');
  const manual = document.querySelector('[data-manual]');
  const status = document.querySelector('[role=status]');
  retry.hidden = true;
  manual.hidden = true;
  status.textContent = '正在连接插件服务…';
  try {
    const theme = await window.magpie.ready;
    const options = await window.magpie.options.get();
    const port = Number(options.port ?? 3468);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口无效');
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
      if(!target.hash && !window.magpie.service){
        status.textContent=`未收到本机插件的启动凭证。请确认插件已启用、端口 ${port} 未被占用，再重新连接。安装目录只读时可手动连接。`;
        manual.href=target.href;
        manual.hidden=false;
        retry.hidden=false;
        return;
      }
    }
    location.replace(target.href);
  } catch {
    status.textContent = '无法连接质量运维，请检查插件是否已启用。';
    retry.hidden = false;
  }
}
document.querySelector('button').addEventListener('click', openQualityOps);
void openQualityOps();
