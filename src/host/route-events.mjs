import {setTimeout as delay} from 'node:timers/promises';

const path='/v1/magpie/route-events';

function priority({kind,route}){
  if(!route || !['first_content','attempt_finished','request_finished'].includes(kind))return 0;
  if(route.provider && route.provider!=='codex')return 0;
  if(route.status===429 || route.status===404 && route.attempt===0)return 2;
  return route.provider==='codex' || !route.provider && route.agent==='codex'?1:0;
}

export async function watchRoutes(host,signal,notify){
  let cursor,backoff=250;
  while(!signal.aborted){
    const connection=new AbortController();
    const stop=AbortSignal.any([signal,connection.signal]);
    let watchdog;
    try{
      if(!cursor){
        const snapshot=await host.json(path+'/snapshot',{signal});
        if(typeof snapshot?.cursor!=='string' || !snapshot.cursor)throw Error('route_snapshot_invalid');
        cursor=snapshot.cursor;
        if(signal.aborted)return;
        notify(true);
      }
      watchdog=setTimeout(()=>connection.abort(),45000);
      const response=await host.request(path+'?after='+encodeURIComponent(cursor),{
        headers:{accept:'text/event-stream'},deadline:stop,
      });
      if(!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')){
        await response.body?.cancel();
        if(response.status===409)cursor=null;
        throw Error('route_stream_unavailable');
      }
      const decoder=new TextDecoder();
      let pending='';
      for await(const chunk of response.body){
        if(signal.aborted)return;
        watchdog.refresh();
        backoff=250;
        const lines=(pending+decoder.decode(chunk,{stream:true})).split(String.fromCharCode(10));
        pending=lines.pop();
        let level=0;
        for(const line of lines){
          if(line.trim()==='event: reset'){cursor=null;break;}
          if(!line.startsWith('data:'))continue;
          const event=JSON.parse(line.slice(5));
          if(!event.kind)continue;
          if(typeof event.cursor!=='string' || !event.cursor){cursor=null;break;}
          cursor=event.cursor;
          level=Math.max(level,priority(event));
        }
        if(!cursor)break;
        if(level)notify(level===2);
      }
      if(!cursor)continue;
    }catch(error){
      if(error instanceof SyntaxError)cursor=null;
    }finally{
      clearTimeout(watchdog);
      connection.abort();
    }
    if(!signal.aborted)await delay(backoff,undefined,{signal}).catch(()=>{});
    backoff=Math.min(backoff*2,30000);
  }
}
