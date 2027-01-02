import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

import bundled from 'lmfpd-data/bundle.json' with {type:'json'};

const detectors=new WeakMap();
const updates=new WeakMap();
const syncing=new WeakMap();
const fileOf=bank=>bank.files['shared_detector.bin'];

function activeBank(db){
  const saved=db?.query('SELECT metadata FROM fingerprint_bank WHERE id=1').get();
  if(!saved)return bundled;
  const bank=JSON.parse(saved.metadata);
  return Date.parse(bank.built_at)>=Date.parse(bundled.built_at)?bank:bundled;
}

function excluded(db,id){
  return !!db?.query('SELECT 1 FROM fingerprint_exclusions WHERE model=?').get(id);
}

function remoteBank(db){
  const row=db.query('SELECT metadata FROM fingerprint_catalog WHERE id=1').get();
  return row?JSON.parse(row.metadata):null;
}

function versionFor(db,id){
  return db?.query('SELECT hash FROM fingerprint_bindings WHERE model=?').get(id)?.hash;
}

export function fingerprintCatalog(db){
  const base=activeBank(db);
  const remote=remoteBank(db);
  const installed=new Map(base.models.map(model=>[model.id,{model,bank:base}]));
  const bindings=new Map(db.query('SELECT model,hash FROM fingerprint_bindings').all().map(row=>[row.model,row.hash]));
  for(const {hash,metadata} of db.query('SELECT hash,metadata FROM fingerprint_versions').all()){
    const bank=JSON.parse(metadata);
    for(const model of bank.models)if(bindings.get(model.id)===hash)installed.set(model.id,{model,bank});
  }
  const removed=new Set(db.query('SELECT model FROM fingerprint_exclusions').all().map(row=>row.model));
  const latest=new Map(remote?.models.map(model=>[model.id,model]));
  const ids=new Set([...latest.keys(),...installed.keys()]);
  const models=Array.from(ids,id=>{
    const local=installed.get(id);
    const enabled=!!local && !removed.has(id);
    const excluded=removed.has(id);
    const model=enabled?local.model:latest.get(id)??local.model;
    return {id,name:model.display_name,family:model.family_name,samples:model.response_count,enabled,
      installed:!!local,removed:excluded,status:enabled?'enabled':excluded?'excluded':'missing',
      installedAt:enabled?local.bank.built_at:null,available:!remote || latest.has(id),
      outdated:enabled && latest.has(id) && fileOf(local.bank).sha256!==fileOf(remote).sha256};
  });
  return {builtAt:(remote??base).built_at,models};
}

function pruneVersions(db){
  db.exec('DELETE FROM fingerprint_versions WHERE hash NOT IN (SELECT hash FROM fingerprint_bindings)');
}

export function removeFingerprint(db,id){
  if(updates.has(db))throw Error('fingerprint_conflict');
  if(!fingerprintCatalog(db).models.some(model=>model.id===id))throw Error('invalid_fingerprint');
  db.transaction(()=>{
    db.query('INSERT OR IGNORE INTO fingerprint_exclusions VALUES(?)').run(id);
    db.query('DELETE FROM fingerprint_bindings WHERE model=?').run(id);
    pruneVersions(db);
  }).immediate();
  return fingerprintCatalog(db);
}

async function openDetector(bank,compressed){
  const {generateChallenges,loadDetector}=await import('lmfpd-sdk');
  const file=fileOf(bank);
  if(!compressed){
    const manifest=new URL(import.meta.resolve('lmfpd-data/bundle.json'));
    compressed=Buffer.concat(await Promise.all(file.parts.map(name=>readFile(new URL('chunks/'+name,manifest)))));
  }
  if(compressed.length!==file.bytes)throw Error('invalid_detector');
  const binary=Bun.zstdDecompressSync(compressed);
  if(createHash('sha256').update(binary).digest('hex')!==file.sha256)throw Error('invalid_detector');
  const directory=await mkdtemp(join(tmpdir(),'quality-fingerprint-'));
  try{
    await writeFile(join(directory,'unified_bank.json'),JSON.stringify(bank));
    await writeFile(join(directory,'shared_detector.bin'),binary);
    const detector=await loadDetector({source:directory});
    return {detector,generateChallenges,models:new Set(bank.models.map(model=>model.id))};
  }finally{
    await rm(directory,{recursive:true,force:true});
  }
}

export function fingerprintDetector(db,id){
  const key=db??bundled;
  const hash=id && versionFor(db,id);
  const cached=detectors.get(key);
  if(cached && cached.hash===hash)return cached.pending;
  const saved=hash && db.query('SELECT metadata,compressed FROM fingerprint_versions WHERE hash=?').get(hash);
  const bank=saved?JSON.parse(saved.metadata):activeBank(db);
  const bytes=saved?.compressed??(bank===bundled?null:db.query('SELECT compressed FROM fingerprint_bank WHERE id=1').get().compressed);
  const pending=openDetector(bank,bytes).catch(error=>{
    if(detectors.get(key)?.pending===pending)detectors.delete(key);
    throw error;
  });
  detectors.set(key,{hash,pending});
  return pending;
}

async function download(fetcher,url,signal,limit){
  const response=await fetcher(url,{signal,redirect:'error'});
  if(!response.ok || !response.body)throw Error('fingerprint_download_failed');
  const parts=[];
  let size=0;
  for await(const part of response.body){
    size+=part.byteLength;
    if(size>limit)throw Error('fingerprint_invalid');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function readRemote(fetcher,source,signal){
  const bank=JSON.parse(await download(fetcher,source+'bundle.json',signal,1024*1024));
  const file=fileOf(bank);
  if(bank.schema!==bundled.schema || bank.detector_schema!==bundled.detector_schema || !Number.isFinite(Date.parse(bank.built_at)) ||
    !Array.isArray(bank.models) || !bank.models.length || bank.models.length>2000 ||
    !bank.models.every(model=>typeof model.id==='string' && /^[a-z0-9._:+-]{1,128}$/i.test(model.id) && typeof model.display_name==='string' && typeof model.family_name==='string' && Number.isSafeInteger(model.response_count)) ||
    new Set(bank.models.map(model=>model.id)).size!==bank.models.length ||
    !Array.isArray(file.parts) || !file.parts.length || file.parts.length>16 || !file.parts.every(name=>/^shared_detector[.]bin[.][a-z0-9.]+[.]zst$/.test(name)) ||
    !Number.isSafeInteger(file.bytes) || file.bytes<1 || file.bytes>32*1024*1024)throw Error('fingerprint_invalid');
  if(!/^[a-f0-9]{64}$/.test(file.sha256))throw Error('fingerprint_invalid');
  return bank;
}

async function fetchCatalog(db,fetcher){
  const {DEFAULT_DATA_URLS}=await import('lmfpd-sdk');
  for(const source of DEFAULT_DATA_URLS){
    let bank;
    try{bank=await readRemote(fetcher,source,AbortSignal.timeout(6000));}
    catch{continue;}
    const last=remoteBank(db)??activeBank(db);
    if(Date.parse(bank.built_at)<Date.parse(last.built_at))continue;
    if(JSON.stringify(bank)!==JSON.stringify(remoteBank(db))){
      db.query('INSERT OR REPLACE INTO fingerprint_catalog VALUES(1,?)').run(JSON.stringify(bank));
    }
    return {bank,source};
  }
  throw Error('fingerprint_update_failed');
}

function syncRemote(db,fetcher){
  if(!syncing.has(db))syncing.set(db,fetchCatalog(db,fetcher).finally(()=>syncing.delete(db)));
  return syncing.get(db);
}

export async function syncFingerprintCatalog(db,fetcher=fetch){
  const online=await syncRemote(db,fetcher).then(()=>true,()=>false);
  return {...fingerprintCatalog(db),online};
}

async function downloadDetector(bank,source,fetcher){
  const {DEFAULT_DATA_URLS}=await import('lmfpd-sdk');
  const file=fileOf(bank);
  const sources=[source,...DEFAULT_DATA_URLS.filter(url=>url!==source)];
  const deadline=AbortSignal.timeout(60000);
  for(const url of sources){
    const signal=AbortSignal.any([deadline,AbortSignal.timeout(30000)]);
    try{
      const parts=[];
      let remaining=file.bytes;
      for(const name of file.parts){
        const part=await download(fetcher,url+'chunks/'+name,signal,remaining);
        parts.push(part);
        remaining-=part.length;
      }
      const compressed=Buffer.concat(parts);
      return {compressed,library:await openDetector(bank,compressed)};
    }catch{
      if(deadline.aborted)break;
    }
  }
  throw Error('fingerprint_update_failed');
}

async function install(db,ids,fetcher){
  const {bank,source}=await syncRemote(db,fetcher);
  const remoteIds=new Set(bank.models.map(model=>model.id));
  if(ids.some(id=>!remoteIds.has(id)))throw Error('invalid_fingerprint');
  const file=fileOf(bank);
  const hash=file.sha256;
  const baseHash=fileOf(activeBank(db)).sha256;
  const changed=ids.some(id=>excluded(db,id) || (versionFor(db,id)??baseHash)!==hash);
  let compressed,library;
  if(hash!==baseHash && !db.query('SELECT 1 FROM fingerprint_versions WHERE hash=?').get(hash)){
    ({compressed,library}=await downloadDetector(bank,source,fetcher));
  }
  db.transaction(()=>{
    const installed=hash===baseHash?activeBank(db):compressed?bank:
      JSON.parse(db.query('SELECT metadata FROM fingerprint_versions WHERE hash=?').get(hash).metadata);
    const supported=new Set(installed.models.map(model=>model.id));
    if(ids.some(id=>!supported.has(id)))throw Error('fingerprint_update_failed');
    if(compressed)db.query('INSERT INTO fingerprint_versions VALUES(?,?,?)').run(hash,JSON.stringify(bank),compressed);
    for(const id of ids){
      db.query('DELETE FROM fingerprint_exclusions WHERE model=?').run(id);
      if(hash===baseHash)db.query('DELETE FROM fingerprint_bindings WHERE model=?').run(id);
      else db.query('INSERT OR REPLACE INTO fingerprint_bindings VALUES(?,?)').run(id,hash);
    }
    pruneVersions(db);
  }).immediate();
  if(library)detectors.set(db,{hash,pending:Promise.resolve(library)});
  return {...fingerprintCatalog(db),updated:changed};
}

export function updateFingerprints(db,ids,fetcher=fetch){
  if(!Array.isArray(ids) || !ids.length || ids.length>2000 || ids.some(id=>typeof id!=='string'||!id))throw Error('invalid_fingerprint');
  const selection=[...new Set(ids)].sort();
  const key=JSON.stringify(selection);
  const running=updates.get(db);
  if(running){
    if(running.key!==key)throw Error('fingerprint_conflict');
    return running.pending;
  }
  const pending=install(db,selection,fetcher).finally(()=>updates.delete(db));
  updates.set(db,{key,pending});
  return pending;
}

export function fingerprintVerdict(analysis,expected,threshold){
  const {prediction,decision,probability,used_outputs}=analysis;
  const sample={outcome:'unknown',expected,prediction,probability,threshold,valid:used_outputs};
  if(decision!=='scored' || used_outputs!==3 || !prediction || !Number.isFinite(probability)){
    return {...sample,code:decision==='not_model'?'fingerprint_pattern':'fingerprint_samples'};
  }
  if(probability*100<threshold)return {...sample,code:'fingerprint_uncertain'};
  return prediction===expected ? {...sample,outcome:'pass',code:'fingerprint_match'} :
    {...sample,outcome:'fail',code:'fingerprint_mismatch'};
}

export async function runFingerprint({db,host,account,settings,signal,stillCurrent,recheck,onSample}){
  const expected=settings.model.toLowerCase().replace(/^codex[/]/,'');
  const library=await fingerprintDetector(db,expected).catch(()=>null);
  if(!library)return {outcome:'unknown',code:'fingerprint_unavailable',wireRequestCount:0};
  if(!library.models.has(expected))return {outcome:'unknown',code:'fingerprint_unsupported',expected,wireRequestCount:0};
  const removed={outcome:'unknown',code:'fingerprint_removed',expected};
  if(excluded(db,expected))return {...removed,wireRequestCount:0};
  const outputs=[];
  let wireRequestCount=0;
  for(const challenge of library.generateChallenges(3)){
    if(outputs.length){
      const reason=await recheck();
      if(reason)return {outcome:'gate_closed',code:reason,wireRequestCount};
    }
    if(signal.aborted || !stillCurrent())throw Error('job_cancelled');
    if(excluded(db,expected))return {...removed,wireRequestCount};
    const reply=await host.runPinned(account,settings,challenge.prompt,undefined,signal,{mode:'fingerprint',guard:stillCurrent});
    wireRequestCount+=reply.wireRequestCount??1;
    if(reply.wireRequestCount>1)return {outcome:'unknown',code:'budget_violation',wireRequestCount};
    if(reply.outcome!=='completed')return {outcome:reply.outcome,code:reply.code,wireRequestCount};
    outputs.push({text:reply.text,expected_count:challenge.expected_count});
    onSample?.(outputs.length);
  }
  const analysis=library.detector.analyze(outputs);
  if(excluded(db,expected) || analysis.prediction && excluded(db,analysis.prediction))return {...removed,wireRequestCount};
  return {...fingerprintVerdict(analysis,expected,settings.fingerprintConfidence),wireRequestCount};
}
