import { chromium } from 'playwright-core';
import { browserPath } from './capture.mjs';
import { animatedWebp } from './animated-webp.mjs';

const source=(await Bun.stdin.text()).trim().replace(/^```(?:html)?\s*\n?([\s\S]+?)\n?```$/i,'$1');
if(!source || Buffer.byteLength(source)>524288) throw Error('invalid_html');
let browser;
const timeout=setTimeout(()=>{void browser?.close();},15000);
try {
  const executablePath=process.argv[3]==='managed-first'?browserPath(process.argv[2]):process.argv[2];
  browser=await chromium.launch({executablePath,headless:true,chromiumSandbox:true,timeout:6000,
    args:['--disable-background-networking','--disable-extensions','--disable-sync','--disable-breakpad','--disable-crash-reporter','--no-pings','--disable-quic','--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--disk-cache-size=1','--media-cache-size=1']});
  const context=await browser.newContext({viewport:{width:960,height:600},deviceScaleFactor:1,offline:true,acceptDownloads:false,serviceWorkers:'block',permissions:[]});
  await context.route('**/*',route=>route.abort());
  await context.routeWebSocket('**/*',socket=>socket.close());
  const page=await context.newPage();
  const frameHost='https://quality-render.invalid/';
  await page.route(frameHost,route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><body style="margin:0"><iframe title="检测内容" sandbox="allow-scripts" style="display:block;border:0;width:960px;height:600px"></iframe></body></html>'}),{times:1});
  await page.goto(frameHost,{waitUntil:'domcontentloaded'});
  const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";
  await page.locator('iframe').evaluate((frame,{source,policy})=>{frame.srcdoc=`<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${source}`;},{source,policy});
  await page.waitForTimeout(800);
  const pixels=await page.screenshot({type:'png',timeout:3000});
  const width=640,height=400,fps=60,seconds=3;
  const frames=[];
  let firstAt,size=0;
  try {
    const session=await context.newCDPSession(page);
    session.on('Page.screencastFrame',({data,metadata,sessionId})=>{
      void session.send('Page.screencastFrameAck',{sessionId}).catch(()=>{});
      if(!Number.isFinite(metadata.timestamp))return;
      firstAt??=metadata.timestamp;
      const tick=Math.round((metadata.timestamp-firstAt)*fps);
      if(tick<=(frames.at(-1)?.tick??-1) || tick>=fps*seconds || size+data.length>16*1024*1024)return;
      size+=data.length;frames.push({tick,data});
    });
    await session.send('Page.startScreencast',{format:'jpeg',quality:82,maxWidth:width,maxHeight:height,everyNthFrame:1});
    await Bun.sleep(seconds*1000);
    await session.send('Page.stopScreencast');
    await session.detach();
  } catch {}
  await context.close();
  const trusted=await browser.newContext({offline:true,serviceWorkers:'block'});
  await trusted.route('**/*',route=>route.abort());
  const encoder=await trusted.newPage();
  const nativePreview=await encoder.evaluate(({source,policy})=>{
    const document=new DOMParser().parseFromString(source,'text/html');
    const elements=[...document.querySelectorAll('*')];
    const executable=elements.some(element=>element.localName.toLowerCase()==='script' ||
      [...element.attributes].some(attribute=>attribute.localName.startsWith('on')));
    const declarative=elements.some(element=>['animate','animatetransform','animatemotion'].includes(element.localName.toLowerCase()) ||
      element.localName==='style' && /@(?:-webkit-)?keyframes\b/i.test(element.textContent));
    if(executable && !declarative)return '';
    for(const element of elements){
      if(['script','iframe','frame','frameset','object','embed','portal','fencedframe','meta','link','base','template','noscript'].includes(element.localName.toLowerCase())){
        element.remove();continue;
      }
      for(const attribute of [...element.attributes]){
        const {localName,value}=attribute;
        const name=localName.toLowerCase();
        if(name.startsWith('on') || ['action','formaction','ping','srcdoc','srcset','target','download'].includes(name) ||
          ['src','poster','background'].includes(name) && !value.startsWith('data:image/') ||
          name==='href' && (element.localName.toLowerCase()==='a' || !value.startsWith('#') && !value.startsWith('data:image/')))element.removeAttributeNode(attribute);
      }
    }
    const restriction=document.createElement('meta');
    restriction.httpEquiv='Content-Security-Policy';restriction.content=policy;
    document.head?.prepend(restriction);
    return document.head && document.body ? '<!doctype html>'+document.documentElement.outerHTML : '';
  },{source,policy:"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"}).catch(()=>'');
  const preview=Buffer.byteLength(nativePreview)<=524288?Buffer.from(nativePreview):Buffer.alloc(0);
  const encode=async (images,width,height,qualities)=>{
    const encoded=await encoder.evaluate(async ({images,width,height,qualities})=>{
      const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
      const context=canvas.getContext('2d',{alpha:false});
      const results=[];
      for(const source of images){
        const image=new Image();image.src=source;await image.decode();
        context.drawImage(image,0,0,width,height);
        for(const quality of qualities){
          const data=canvas.toDataURL('image/webp',quality);
          if(data.startsWith('data:image/webp;base64,') && data.length<1398128){results.push(data.split(',')[1]);break;}
        }
      }
      return results;
    },{images,width,height,qualities});
    return encoded.map(image=>Buffer.from(image,'base64'));
  };
  const [thumbnail]=await encode([`data:image/png;base64,${pixels.toString('base64')}`],960,600,[.76,.60]);
  if(!thumbnail)throw Error('image_too_large');
  let animation=Buffer.alloc(0);
  if(frames.length>1 && frames.some(frame=>frame.data!==frames[0].data)){
    try {
      const images=frames.map(frame=>`data:image/jpeg;base64,${frame.data}`);
      const durations=frames.map(({tick},index)=>Math.round((frames[index+1]?.tick??seconds*fps)*1000/fps)-Math.round(tick*1000/fps));
      for(const [outputWidth,outputHeight,quality] of [[width,height,.68],[480,300,.62]]){
        const encoded=await encode(images,outputWidth,outputHeight,[quality]);
        if(encoded.length!==frames.length)continue;
        const candidate=animatedWebp(encoded,outputWidth,outputHeight,durations,3*1024*1024);
        if(!candidate)continue;
        animation=candidate;break;
      }
    } catch {}
  }
  const sizeHeader=Buffer.alloc(8);
  sizeHeader.writeUInt32LE(thumbnail.length);
  sizeHeader.writeUInt32LE(animation.length,4);
  for(const part of [sizeHeader,thumbnail,animation,preview]){
    if(part.length)await new Promise((resolve,reject)=>process.stdout.write(part,error=>error?reject(error):resolve()));
  }
} finally {clearTimeout(timeout);await browser?.close();}
