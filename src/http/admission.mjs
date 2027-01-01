import { createHash, timingSafeEqual } from 'node:crypto';
import { appState, getSettings } from '../db/catalog.mjs';

const digest=value=>createHash('sha256').update(value).digest();
const failure=(status,code)=>Response.json({error:{type:'quality_admission',code,message:code}},{status,headers:{'Cache-Control':'no-store'}});

export async function admitConversation(app,request,onAdmittedClient=()=>{}) {
  if(request.method!=='POST')return failure(405,'method_not_allowed');
  if(request.headers.has('origin') || request.headers.has('sec-fetch-site'))return failure(403,'local_client_required');
  const bearer=request.headers.get('authorization')?.match(/^Bearer ([!-~]+)$/i)?.[1];
  const credential=bearer && await app.credentials.key('gateway');
  if(!credential || !timingSafeEqual(digest(credential),digest(bearer)))return failure(401,'gateway_key_required');
  onAdmittedClient();
  const session=request.headers.get('x-magpie-session') || request.headers.get('session_id');
  if(!session || session.length>256)return failure(400,'stable_session_id_required');
  const body=await request.json().catch(()=>null);
  if(!body || typeof body.model!=='string' || !/^(?:codex\/)?[\w.-]+$/.test(body.model))return failure(400,'codex_model_required');
  const model=body.model.replace(/^codex\//,'');
  const {engine,db,host}=app;
  const settings=getSettings(db);
  if(!settings.enabled || !settings.singleAccount)return failure(503,'single_disabled');
  const client=AbortSignal.any([request.signal,engine.admission.signal,engine.controller.signal]);
  let signal=client;
  let lease;
  try {
    let reply,failedKey;
    const path=new URL(request.url).pathname;
    while(true){
      const waiting=signal;
      waiting.throwIfAborted();
      lease=await engine.single.acquire(model,waiting);
      waiting.throwIfAborted();
      if(appState(db).paused)throw Error('single_disabled');
      if(lease.signal.aborted || !lease.ready()){lease.release();continue;}
      if(lease.target.accountKey===failedKey)throw Error('single_not_ready');
      signal=AbortSignal.any([client,lease.signal]);
      reply=await host.forwardConversation(lease.target,model,session,body,bearer,signal,path);
      if(reply.status!==429 || reply.headers.get('content-type')?.includes('text/event-stream'))break;
      const error=(await reply.clone().json().catch(()=>null))?.error;
      if(![error?.type,error?.code].includes('usage_limit_reached') &&
        !/^(?:ChatGPT: )?The usage limit has been reached\b/i.test(error?.message??''))break;
      signal.throwIfAborted();
      engine.single.rejectQuota(lease.target.accountKey);
      if(failedKey)break;
      failedKey=lease.target.accountKey;
      lease.release();
      void reply.body?.cancel().catch(()=>{});
      signal=AbortSignal.any([client,AbortSignal.timeout(app.retryWaitMs??120000)]);
    }
    const headers=new Headers({'cache-control':'no-store','content-type':reply.headers.get('content-type') || 'application/json'});
    if(!reply.body){lease.release();return new Response(null,{status:reply.status,headers});}
    lease.touch();
    const reader=reply.body.getReader();
    const release=()=>{signal.removeEventListener('abort',release);lease.release();};
    signal.addEventListener('abort',release,{once:true});
    if(signal.aborted)release();
    const stream=new ReadableStream({
      async pull(controller) {
        try {
          const part=await reader.read();
          signal.throwIfAborted();
          if(part.done){release();controller.close();}else controller.enqueue(part.value);
        } catch(error){release();void reader.cancel().catch(()=>{});controller.error(error);}
      },
      async cancel(){try{await reader.cancel();}finally{release();}},
    });
    return new Response(stream,{status:reply.status,headers});
  } catch(error){
    lease?.release();
    const code=['single_queue_full','single_no_accounts','single_disabled'].includes(error.message)?error.message:'single_not_ready';
    return failure(code==='single_queue_full'?429:503,code);
  }
}
