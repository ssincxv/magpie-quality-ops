import { readFileSync } from 'node:fs';

const manifest=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
const identifier=/^[A-Za-z0-9][\w.-]{0,99}$/;
export function projectSlug(value) {
  if(typeof value!=='string')return null;
  const parts=value.trim().replace(/^https:\/\/github\.com\//,'').replace(/\/$/,'').replace(/\.git$/,'').split('/');
  return parts.length===2 && parts.every(part=>identifier.test(part)) ? parts.join('/'):null;
}

export function repositoryLink(repository,target='project'){
  const slug=projectSlug(repository);
  if(!slug)throw Error('invalid_repository');
  if(!['project','releases'].includes(target))throw Error('invalid_link');
  return `https://github.com/${slug}${target==='releases'?'/releases/latest':''}`;
}

export async function openGitHubLink(url){
  const args=process.platform==='win32'?['rundll32.exe','url.dll,FileProtocolHandler',url]
    :process.platform==='darwin'?['open',url]:['xdg-open',url];
  try{
    const child=Bun.spawn(args,{stdin:'ignore',stdout:'ignore',stderr:'ignore',windowsHide:true});
    child.unref();
    const exit=await Promise.race([child.exited,Bun.sleep(1500).then(()=>null)]);
    if(exit!==null && exit!==0)throw Error('github_open_failed');
  }catch{throw Error('github_open_failed');}
}

function parseVersion(input){
  const match=/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(input);
  return match && {core:match.slice(1,4).map(Number),pre:match[4]?.split('.')};
}
function newer(latest,current){
  for(let index=0;index<3;index++)if(latest.core[index]!==current.core[index])return latest.core[index]>current.core[index];
  if(!latest.pre || !current.pre)return !latest.pre && !!current.pre;
  for(let index=0;index<Math.max(latest.pre.length,current.pre.length);index++){
    const left=latest.pre[index],right=current.pre[index];
    if(left===right)continue;
    if(left===undefined || right===undefined)return right===undefined;
    const leftNumber=/^\d+$/.test(left),rightNumber=/^\d+$/.test(right);
    if(leftNumber && rightNumber)return Number(left)>Number(right);
    if(leftNumber!==rightNumber)return rightNumber;
    return left>right;
  }
  return false;
}

export async function checkUpdate(repository, fetcher=fetch) {
  const slug=projectSlug(repository);
  if(!slug)throw Error('invalid_repository');
  const fetchOptions={redirect:'manual',headers:{accept:'application/vnd.github+json','user-agent':'magpie-quality-ops'}};
  const response=await fetcher(`https://api.github.com/repos/${slug}/releases/latest`,{...fetchOptions,signal:AbortSignal.timeout(5000)}).catch(()=>null);
  if(response?.status===404)return {status:'no_release',installed:manifest.version};
  let tag;
  if(response?.ok){
    tag=(await response.json().catch(()=>null))?.tag_name;
  }else{
    const url=repositoryLink(slug,'releases');
    const redirect=await fetcher(url,{...fetchOptions,method:'HEAD',signal:AbortSignal.timeout(4000)}).catch(()=>null);
    let destination;
    try{if(redirect && [301,302,303,307,308].includes(redirect.status))destination=new URL(redirect.headers.get('location')||url,url);}catch{}
    const releasePath=`/${slug}/releases`;
    if(destination?.origin==='https://github.com' && destination.pathname===releasePath)return {status:'no_release',installed:manifest.version};
    if(destination?.origin==='https://github.com' && destination.pathname.startsWith(`${releasePath}/tag/`)){
      try{tag=decodeURIComponent(destination.pathname.slice(releasePath.length+5));}catch{}
    }
    if(!tag)throw Error([403,429].includes(response?.status)?'release_rate_limited':'release_unavailable');
  }
  const latest=parseVersion(tag);
  if(!latest)throw Error('invalid_release_version');
  return {status:newer(latest,parseVersion(manifest.version))?'update_available':'up_to_date',installed:manifest.version,latest:tag,
    releaseUrl:`https://github.com/${slug}/releases/tag/${encodeURIComponent(tag)}`};
}
