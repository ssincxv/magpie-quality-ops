import { expect,test } from 'bun:test';
import { makeRenderer } from '../src/render/capture.mjs';

test('本机 Chromium 在独立进程渲染 WebP，外部图片没有网络请求',async()=>{
  let hits=0;
  const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){hits++;return new Response('blocked');}});
  try {
    const capture=makeRenderer(); expect(typeof capture).toBe('function');
    const image=await capture(`<html><style>body{background:#25af51}</style><img src="http://127.0.0.1:${server.port}/external"><svg width="90" height="90"><circle r="30" cx="42" cy="42" fill="red"/></svg></html>`);
    expect([image.width,image.height]).toEqual([960,600]);
    expect(Buffer.from(image.bytes.subarray(8,12)).toString()).toBe('WEBP');
    expect(image.bytes.length).toBeGreaterThan(100);
    expect(image.animation).toBeNull();
    expect(image.previewHtml).toContain('<svg');
    expect(image.previewHtml).toContain("script-src 'none'");
    const moving=await capture(`<div style="width:100px;height:100px;background:red"></div><script>document.querySelector('div').animate([{transform:'translateX(0)'},{transform:'translateX(480px)'}],{duration:1500,direction:'alternate',iterations:Infinity})</script><img src="http://127.0.0.1:${server.port}/external">`);
    const bytes=Buffer.from(moving.animation), durations=[];
    expect(bytes.subarray(8,16).toString()).toBe('WEBPVP8X');
    expect(bytes.includes('ANIM')).toBe(true);
    for(let offset=12;offset+8<=bytes.length;){
      const size=bytes.readUInt32LE(offset+4);
      if(bytes.toString('ascii',offset,offset+4)==='ANMF')durations.push(bytes.readUIntLE(offset+20,3));
      offset+=8+size+(size%2);
    }
    expect(durations.length).toBeGreaterThan(20);
    expect(durations.length).toBeLessThanOrEqual(180);
    expect(durations.some(duration=>duration===16 || duration===17)).toBe(true);
    expect(durations.reduce((total,duration)=>total+duration,0)).toBe(3000);
    expect(moving.previewHtml).toBeNull();
    expect(hits).toBe(0);
  } finally {await server.stop(true);}
},30000);
