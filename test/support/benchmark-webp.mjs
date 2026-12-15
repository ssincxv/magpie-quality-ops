import {createHash} from 'node:crypto';
import {animatedWebp} from '../../src/render/animated-webp.mjs';

const baseline=process.env.QUALITY_WEBP_BASELINE;
if(!baseline)throw Error('missing_webp_baseline');
const {animatedWebp:previous}=await import(`data:text/javascript;base64,${baseline}`);
const image=Buffer.alloc(20+16000);
image.write('RIFF');image.writeUInt32LE(image.length-8,4);image.write('WEBPVP8 ',8);image.writeUInt32LE(16000,16);
const images=Array.from({length:180},(_,index)=>{
  const frame=Buffer.from(image);frame[20]=index;return frame;
});
const durations=images.map((_,index)=>index%3?17:16);
for(const [name,encode] of [['baseline',previous],['current',animatedWebp]]){
  const concat=Buffer.concat,alloc=Buffer.alloc;
  let allocated=0,output;
  Buffer.concat=(...args)=>{const buffer=concat(...args);allocated+=buffer.byteLength;return buffer;};
  Buffer.alloc=(...args)=>{const buffer=alloc(...args);allocated+=buffer.byteLength;return buffer;};
  try{output=encode(images,640,400,durations,3*1048576);}
  finally{Buffer.concat=concat;Buffer.alloc=alloc;}
  console.log(JSON.stringify({name,allocated,outputBytes:output.length,sha256:createHash('sha256').update(output).digest('hex')}));
}
