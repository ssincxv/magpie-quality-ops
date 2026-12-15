import {expect,test} from 'bun:test';
import {animatedWebp} from '../src/render/animated-webp.mjs';

function chunk(type,data){
  const result=Buffer.alloc(8+data.length+data.length%2);
  result.write(type);result.writeUInt32LE(data.length,4);data.copy(result,8);
  return result;
}

function chunks(buffer,start=12){
  const result=[];
  for(let offset=start;offset<buffer.length;){
    const size=buffer.readUInt32LE(offset+4);
    result.push([buffer.toString('ascii',offset,offset+4),buffer.subarray(offset+8,offset+8+size)]);
    offset+=8+size+size%2;
  }
  return result;
}

test('WebP 封装保留帧顺序、字节和时长，只在超出字节预算时拒绝',()=>{
  for(const dimensions of [[640,400],[480,300]])for(const count of [1,2,5])for(const parity of [0,1]){
    const [width,height]=dimensions;
    const payloads=Array.from({length:count},(_,index)=>[['ALPH',Buffer.alloc(2+parity,index)],['VP8 ',Buffer.alloc(3+index,255-index)]]);
    const images=payloads.map(parts=>chunk('RIFF',Buffer.concat([Buffer.from('WEBP'),chunk('ICCP',Buffer.from('ignored')),...parts.map(([type,data])=>chunk(type,data))])));
    const durations=images.map((_,index)=>17+index*269);
    const output=animatedWebp(images,width,height,durations);
    expect(output.toString('ascii',0,4)).toBe('RIFF');
    expect(output.readUInt32LE(4)).toBe(output.length-8);
    expect(output.toString('ascii',8,12)).toBe('WEBP');
    const [[canvasType,canvas],[loopType,loop],...frames]=chunks(output);
    expect([canvasType,canvas[0],canvas.readUIntLE(4,3)+1,canvas.readUIntLE(7,3)+1]).toEqual(['VP8X',2,width,height]);
    expect([loopType,loop.readUInt16LE(4)]).toEqual(['ANIM',0]);
    expect(frames).toHaveLength(count);
    for(const [index,[type,data]] of frames.entries()){
      expect([type,data.readUIntLE(6,3)+1,data.readUIntLE(9,3)+1,data.readUIntLE(12,3),data[15]])
        .toEqual(['ANMF',width,height,durations[index],2]);
      expect(chunks(data,16)).toEqual(payloads[index]);
    }
    expect(animatedWebp(images,width,height,durations,output.length)).toEqual(output);
    expect(animatedWebp(images,width,height,durations,output.length-1)).toBeNull();
  }
});
