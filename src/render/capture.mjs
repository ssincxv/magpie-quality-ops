import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const existing=path=>path && existsSync(path)?path:undefined;
const override=()=>existing(process.env.QUALITY_OPS_CHROMIUM);

function systemBrowser() {
  const candidates=[];
  if(process.platform==='win32') {
    for(const base of [process.env.ProgramFiles,process.env['ProgramFiles(x86)']].filter(Boolean)) {
      candidates.push(join(base,'Microsoft','Edge','Application','msedge.exe'),join(base,'Google','Chrome','Application','chrome.exe'));
    }
  } else if(process.platform==='darwin') candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  else candidates.push('/usr/bin/chromium','/usr/bin/google-chrome');
  return candidates.find(existing);
}

export function browserPath(fallback=systemBrowser()) {
  return override() ?? existing(require('playwright-core').chromium.executablePath()) ?? fallback ?? null;
}

export function makeRenderer(executable=override()) {
  const fallback=executable===undefined && systemBrowser();
  if(executable===undefined)executable=fallback ?? browserPath();
  if(!executable)return null;
  const worker=fileURLToPath(new URL('./worker.mjs',import.meta.url));
  const command=[process.execPath,worker,executable];
  if(fallback)command.push('managed-first');
  return async function capture(text,signal) {
    if(typeof text!=='string' || !text.trim() || Buffer.byteLength(text)>524288) throw Error('invalid_html');
    signal?.throwIfAborted();
    const env={};
    for(const key of ['SystemRoot','WINDIR','TEMP','TMP','TMPDIR','PATH','LOCALAPPDATA','USERPROFILE','HOME','LANG','XDG_RUNTIME_DIR']) if(process.env[key]) env[key]=process.env[key];
    if(fallback)for(const key of ['PLAYWRIGHT_BROWSERS_PATH','INIT_CWD','XDG_CACHE_HOME','npm_config_playwright_browsers_path','npm_package_config_playwright_browsers_path','npm_config_init_cwd','npm_package_config_init_cwd']){
      if(process.env[key]!==undefined)env[key]=process.env[key];
    }
    const child=Bun.spawn(command,{stdin:'pipe',stdout:'pipe',stderr:'ignore',env,windowsHide:true});
    const abort=()=>child.kill();
    const timeout=setTimeout(abort,18000);
    signal?.addEventListener('abort',abort,{once:true});
    try {
      child.stdin.write(text);child.stdin.end();
      const [status,buffer]=await Promise.all([child.exited,new Response(child.stdout).arrayBuffer()]);
      if(status!==0 || buffer.byteLength<20 || buffer.byteLength>8+4*1048576+524288)throw Error('render_failed');
      const size=new DataView(buffer).getUint32(0,true);
      const animationSize=new DataView(buffer).getUint32(4,true);
      const previewOffset=8+size+animationSize;
      if(size<12 || size>1048576 || animationSize>3*1048576 || previewOffset>buffer.byteLength || buffer.byteLength-previewOffset>524288)throw Error('render_failed');
      const previewHtml=previewOffset<buffer.byteLength?new TextDecoder().decode(new Uint8Array(buffer,previewOffset)):null;
      return {bytes:new Uint8Array(buffer,8,size),animation:animationSize?new Uint8Array(buffer,8+size,animationSize):null,previewHtml,width:960,height:600};
    } finally {clearTimeout(timeout);signal?.removeEventListener('abort',abort);}
  };
}
