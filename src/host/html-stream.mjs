const incomplete=()=>({outcome:'unknown',code:'incomplete_response'});
const maxEvent=4*1024*1024;
const maxOutput=512*1024;

export function responseText(output){
  if(!Array.isArray(output))return null;
  let text='';
  for(const item of output){
    if(typeof item?.type!=='string')return null;
    if(item.type!=='message')continue;
    if(!Array.isArray(item.content) || typeof item.role!=='string')return null;
    for(const part of item.content){
      if(typeof part?.type!=='string' || part.type==='refusal')return null;
      if(part.type!=='output_text')continue;
      if(typeof part.text!=='string')return null;
      if(item.role==='assistant')text+=part.text;
    }
  }
  return text;
}

export async function readHtmlStream(body){
  if(!body)return incomplete();
  const reader=body.getReader(),decoder=new TextDecoder();
  let pending='',tail='',text='';
  const frameEnd=/(?:\r\n|\r(?!\n)|\n)(?:\r\n?|\n)/;
  let afterCR=false;
  try{
    while(true){
      const chunk=await reader.read();
      if(chunk.done)return incomplete();
      let decoded=decoder.decode(chunk.value,{stream:true});
      if(!decoded)continue;
      if(afterCR && decoded.startsWith('\n'))decoded=decoded.slice(1);
      afterCR=false;
      let input=tail+decoded;
      for(let match;(match=frameEnd.exec(input));){
        if(pending.length+match.index>maxEvent)return incomplete();
        const frame=pending+input.slice(0,match.index);
        pending='';
        input=input.slice(match.index+match[0].length);
        afterCR=!input && match[0].endsWith('\r');
        const data=frame.split(/\r\n?|\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,'')).join('\n');
        if(!data)continue;
        if(data==='[DONE]')return incomplete();
        let event;
        try{event=JSON.parse(data);}catch{return incomplete();}
        if(event?.type==='response.output_text.delta'){
          if(typeof event.delta!=='string')return incomplete();
          text+=event.delta;
          if(text.length>maxOutput)return {outcome:'unknown',code:'html_output_too_large'};
        }
        if(event?.type==='response.completed' || event?.type==='response.done'){
          const result=event.response;
          if(result?.error || result?.incomplete_details || (result?.status ? result.status!=='completed' : event.type!=='response.completed'))return incomplete();
          if(result!==undefined && (!result || typeof result!=='object' || Array.isArray(result)))return incomplete();
          const finalText=result?.output===undefined?'':responseText(result.output);
          if(finalText===null)return incomplete();
          const html=finalText||text;
          if(Buffer.byteLength(html)>maxOutput)return {outcome:'unknown',code:'html_output_too_large'};
          return html.trim()?{outcome:'completed',text:html}:{outcome:'unknown',code:'no_final'};
        }
        if(['response.failed','error'].includes(event?.type))return {outcome:'unknown',code:'html_stream_failed'};
        if(['response.incomplete','response.refusal.delta','response.refusal.done'].includes(event?.type))return incomplete();
      }
      tail=input.slice(-3);
      pending+=input.slice(0,-3);
      if(pending.length>maxEvent)return incomplete();
    }
  }finally{
    void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
