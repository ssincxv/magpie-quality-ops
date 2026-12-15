function writeChunkHeader(buffer,offset,type,length) {
  buffer.write(type,offset,4,'ascii');
  buffer.writeUInt32LE(length,offset+4);
}

function copyFrame(image,output,position=0) {
  const start=position;
  for(let offset=12;offset+8<=image.length;){
    const type=image.toString('ascii',offset,offset+4);
    const length=image.readUInt32LE(offset+4);
    const end=offset+8+length+(length%2);
    if(end>image.length)throw Error('invalid_frame');
    if(type==='VP8 ' || type==='VP8L' || type==='ALPH'){
      if(output)image.copy(output,position,offset,end);
      position+=end-offset;
    }
    offset=end;
  }
  if(position===start)throw Error('invalid_frame');
  return position-start;
}

export function animatedWebp(images,width,height,durations,maxBytes=Infinity) {
  const headerSize=44;
  let size=headerSize;
  for(const image of images){
    size+=24+copyFrame(image);
    if(size>maxBytes)return null;
  }
  if(size>maxBytes)return null;
  const output=Buffer.alloc(size);
  writeChunkHeader(output,0,'RIFF',size-8);
  output.write('WEBP',8);
  writeChunkHeader(output,12,'VP8X',10);
  output[20]=2;
  output.writeUIntLE(width-1,24,3);
  output.writeUIntLE(height-1,27,3);
  writeChunkHeader(output,30,'ANIM',6);
  let offset=headerSize;
  for(const [index,image] of images.entries()){
    const length=copyFrame(image,output,offset+24);
    writeChunkHeader(output,offset,'ANMF',16+length);
    output.writeUIntLE(width-1,offset+14,3);
    output.writeUIntLE(height-1,offset+17,3);
    output.writeUIntLE(durations[index],offset+20,3);
    output[offset+23]=2;
    offset+=24+length;
  }
  return output;
}
