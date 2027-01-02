import {t} from './i18n.js';
import {api} from './api.js';

export function runProgress(root){
  const label=root.querySelector('[data-progress-label]');
  const value=root.querySelector('[data-progress-value]');
  const track=root.querySelector('[role=progressbar]');
  let cursor=null,pending=null,keepUntil=0;
  function paint(state,caption,percent,detail=''){
    root.dataset.state=state;label.textContent=caption;value.textContent=`${percent}%`;
    root.title=detail||caption;track.setAttribute('aria-valuenow',percent);
    track.setAttribute('aria-valuetext',detail||caption);
    track.style.setProperty('--run-width',`${percent}%`);
  }
  async function update(){
    const info=await api.get('run-progress'+(cursor===null?'':`?after=${cursor}`));
    cursor=info.start;
    if(!info.total){if(Date.now()>=keepUntil)paint('idle',t("待检测"),0);return;}
    const done=info.finished===info.total;
    const samples=info.stage?.item==='fingerprint'?info.stage.samples??0:0;
    const partial=info.stage?.items>0?(info.stage.completed+samples/3)/info.stage.items:0;
    const percent=Math.floor(100*(info.finished+partial)/info.total);
    const summary=[`${info.finished}/${info.total}`,info.skip?t("跳过 {0}", info.skip):'',info.resting?t("静置 {0}", info.resting):'',info.stopped?t("中止 {0}", info.stopped):''].filter(Boolean).join(' · ');
    let caption=done?t("已结束"):info.running?t("检测中"):t("排队中");
    if(info.running===1){
      const stage=info.stage;
      const title={fingerprint:t("指纹检测"),probe:t("门票探针"),candy:t("糖果题"),html:t("HTML 检测")}[stage?.item];
      const step=stage?.item==='fingerprint'?title+' '+samples+'/3':title;
      caption=step?t("{0} · {1} 秒", step, Math.max(0,Math.floor((Date.now()-stage.reserved_at)/1000))):t("检测准备中");
    }
    paint(done?'complete':'running',`${caption} ${summary}`,percent,t("{0} {1} · 排队 {2} · 执行 {3}", caption, summary, info.queued, info.running));
    if(done){cursor=info.latest;keepUntil=Date.now()+6000;}
  }
  function poll(){
    if(!pending)pending=update().finally(()=>pending=null);
    return pending;
  }
  setInterval(()=>{if(api.connected && !document.hidden && !root.closest('[hidden]'))void poll().catch(()=>{label.textContent=t("进度待读取");});},850);
  return {poll};
}
