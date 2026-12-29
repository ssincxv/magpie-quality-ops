import {api} from './api.js';
import {create} from './appearance.js';
import {t} from './i18n.js';
import {localStamp} from './view.js';

function stamp(at){
  const {date,time}=localStamp(at);
  return date.slice(5)+' '+time.slice(0,5);
}
const verdict=hit=>hit===null?t('未知'):hit?t('命中'):t('未命中');
const score=value=>value===null?'—':t('{0} 分',value);

export function openMonitor(account,refresh,initialKind){
  const dialog=create('dialog','qo-dialog qo-monitor');
  const heading=create('header'),title=create('h3','',t('探针观察')),close=create('button','qo-text-button',t('关闭'));
  heading.append(title,close);
  const meta=create('p','qo-muted'),stats=create('div','qo-monitor-stats'),trend=create('div','qo-monitor-chart');
  const detail=create('div'),actions=create('div','qo-monitor-actions'),status=create('p','qo-muted'),list=create('div','qo-monitor-list');
  status.setAttribute('role','status');dialog.setAttribute('aria-label',title.textContent);
  const labels={dog:t('叮咚鸡'),ciallo:'Ciallo',deep:t('深测 20 题'),cancel:t('取消')};
  for(const [kind,label] of Object.entries(labels)){
    const button=create('button','qo-button',label);
    button.dataset.check=kind;
    button.onclick=()=>update(kind);actions.append(button);
  }
  dialog.append(heading,meta,stats,create('h4','',t('近 7 天 · 每小时评分')),trend,detail,
    create('p','qo-muted',t('仅供观察，不改变质量或调度。短探针各消耗 1 次请求，深测最多 20 次，使用 high 推理强度。')),
    actions,status,list);
  document.querySelector('#quality-ops-plugin').append(dialog);
  let timer,changed=false;
  close.onclick=()=>dialog.close();
  dialog.onclose=()=>{clearTimeout(timer);dialog.remove();if(changed)void refresh().catch(()=>{});};
  dialog.showModal();
  function paint(data){
    const {summary,deep,samples,running}=data;
    meta.textContent=account.label+' · '+(data.model??'—');
    stats.replaceChildren();
    for(const [label,value] of [[t('滚动评分'),score(summary.score)+(summary.grade?' · '+summary.grade:'')],
      [labels.dog,summary.hits+' / '+summary.valid],['Ciallo',verdict(summary.ciallo)],
      [t('响应成功率'),summary.total?Math.round(summary.replies/summary.total*100)+'%':'—'],
      [t('平均耗时'),summary.latency===null?'—':summary.latency+' ms']]){
      const cell=create('div');cell.append(create('span','qo-muted',label),create('strong','',value));stats.append(cell);
    }
    trend.replaceChildren();
    if(!data.trend.length)trend.append(create('span','qo-muted',t('暂无')));
    for(const point of data.trend){
      const bar=create('span');bar.style.height=point.score===null?'2px':Math.max(4,point.score)+'%';
      bar.title=stamp(point.at)+' · '+score(point.score);bar.setAttribute('aria-label',bar.title);bar.setAttribute('role','img');
      trend.append(bar);
    }
    detail.replaceChildren();
    if(data.trend.length)detail.append(create('div','qo-monitor-axis',stamp(data.trend[0].at)+' — '+stamp(data.trend.at(-1).at)));
    if(deep){
      const row=create('p','',t('深测 · 正确 {0} / 有效 {1} / 共 20 题',deep.hits,deep.valid)+' · '+score(deep.score)+' · '+(deep.grade??t('未知'))+' · '+stamp(deep.at));
      row.dataset.deepResult='';detail.append(row);
    }
    status.textContent=running?labels[running]+' · '+data.progress+' / '+(running==='deep'?20:1):
      data.status==='blocked'?t('请求受限，请检查额度、登录状态或模型。'):data.status==='interrupted'?t('观察已中断'):'';
    for(const button of actions.children){button.disabled=false;button.hidden=(button.dataset.check==='cancel')!==!!running;}
    list.replaceChildren();
    for(const sample of samples){
      const row=create('div');row.dataset.sample=sample.kind;
      for(const text of [stamp(sample.at),labels[sample.kind],verdict(sample.hit),sample.ms+' ms'])row.append(create('span','',text));
      list.append(row);
    }
  }
  async function update(kind){
    clearTimeout(timer);
    for(const button of actions.children)button.disabled=true;
    try{
      if(kind){await api.write('monitor/run','POST',{accountKey:account.accountKey,kind});changed=true;}
      const data=await api.get('monitor?accountKey='+encodeURIComponent(account.accountKey));
      if(!dialog.open)return;
      paint(data);
      if(data.running)timer=setTimeout(()=>update(),800);
    }catch(error){
      status.textContent=error.code==='monitor_conflict'?t('账号忙或暂不可检测，请检查时段、冷却和模型设置。'):error.message;
      for(const button of actions.children)button.disabled=false;
    }
  }
  void update(initialKind);
}
