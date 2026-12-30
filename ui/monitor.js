import {api} from './api.js';
import {create} from './appearance.js';
import {t} from './i18n.js';
import {localStamp} from './view.js';
import {evidenceText} from './view.js';

function stamp(at){
  const {date,time}=localStamp(at);
  return date.slice(5)+' '+time.slice(0,5);
}
const verdict=hit=>hit===null?t('未知'):hit?t('命中'):t('未命中');
const score=value=>value===null?'—':t('{0} 分',value);

const hour=3600000;
const tone=value=>value==null?'empty':value>=85?'high':value>=70?'mid':value>=50?'low':'poor';

export function scoreBadge(button,value){
  let label=button.querySelector('.qo-probe-score');
  if(!label){
    label=create('span','qo-probe-score');
    button.append(label);
  }
  const next=value==null?'':String(value),previous=label.dataset.score;
  label.textContent=next || t('趋势');
  label.dataset.score=next;
  label.dataset.tone=tone(value);
  if(previous===undefined || previous===next || !next || matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  const shift=Number(previous)>value?-5:5;
  for(const animation of label.getAnimations())animation.cancel();
  label.animate([
    {opacity:0.35,transform:'translateY('+shift+'px) scale(.9)'},
    {opacity:1,transform:'translateY(0) scale(1.12)',offset:.48},
    {opacity:1,transform:'none'},
  ],{duration:420,easing:'ease-out'});
}

function drawTrend(chart,readout,trend){
  const end=Math.floor(Date.now()/hour)*hour,start=end-167*hour;
  const points=trend.filter(point=>point.at>=start && point.at<=end && Number.isFinite(point.score)).sort((left,right)=>left.at-right.at);
  const plot=create('div','qo-probe-plot'),dates=create('div','qo-probe-dates');
  for(const level of [100,75,50,25,0]){
    const line=create('div','qo-probe-grid');line.style.top=(100-level)+'%';
    line.append(create('span','',String(level)));plot.append(line);
  }
  for(let day=7;day>=0;day--)dates.append(create('span','',stamp(end-Math.min(167,day*24)*hour).slice(0,5)));
  chart.replaceChildren(plot,dates);
  readout.textContent='';
  if(!points.length){plot.append(create('span','qo-probe-empty',t('暂无评分')));return;}
  const drawing=document.createElementNS('http://www.w3.org/2000/svg','svg');
  drawing.setAttribute('viewBox','0 0 167 100');drawing.setAttribute('preserveAspectRatio','none');
  drawing.setAttribute('aria-hidden','true');
  const path=document.createElementNS(drawing.namespaceURI,'path');
  const xAt=point=>(point.at-start)/hour;
  const segments=[];
  for(const point of points){
    if(point.at-segments.at(-1)?.at(-1)?.at!==hour)segments.push([]);
    segments.at(-1).push(point);
  }
  const line=segment=>'M'+segment.map(point=>xAt(point)+' '+(100-point.score)).join('L');
  path.setAttribute('d',segments.map(segment=>line(segment)+(segment.length===1?'h0':'')).join(' '));
  path.setAttribute('vector-effect','non-scaling-stroke');
  const area=document.createElementNS(drawing.namespaceURI,'path');
  area.setAttribute('d',segments.filter(segment=>segment.length>1).map(segment=>line(segment)+'V100H'+xAt(segment[0])+'Z').join(' '));
  area.setAttribute('class','qo-probe-area');
  drawing.append(path,area);
  const cursor=create('div','qo-probe-cursor'),dot=create('div','qo-probe-dot');
  plot.append(drawing,cursor,dot);
  plot.tabIndex=0;plot.setAttribute('role','slider');plot.setAttribute('aria-label',t('近 7 天 · 每小时评分'));
  plot.setAttribute('aria-valuemin','1');plot.setAttribute('aria-valuemax',String(points.length));
  let selected=points.length-1;
  function select(index){
    selected=Math.max(0,Math.min(points.length-1,index));
    const point=points[selected];
    dot.style.left=cursor.style.left=xAt(point)*100/167+'%';dot.style.top=(100-point.score)+'%';
    readout.textContent=stamp(point.at)+' · '+score(point.score);
    plot.setAttribute('aria-valuenow',String(selected+1));plot.setAttribute('aria-valuetext',readout.textContent);
  }
  plot.onpointermove=plot.onpointerdown=event=>{
    const bounds=plot.getBoundingClientRect(),target=167*(event.clientX-bounds.left)/bounds.width;
    let nearest=0;
    for(let index=1;index<points.length;index++)if(Math.abs(xAt(points[index])-target)<Math.abs(xAt(points[nearest])-target))nearest=index;
    select(nearest);
  };
  plot.onkeydown=event=>{
    const keys={ArrowLeft:selected-1,ArrowDown:selected-1,ArrowRight:selected+1,ArrowUp:selected+1,Home:0,End:points.length-1};
    if(Object.hasOwn(keys,event.key)){event.preventDefault();select(keys[event.key]);}
  };
  select(selected);
}

export function openMonitor(account,refresh,initialKind){
  const dialog=create('dialog','qo-dialog qo-monitor');
  const heading=create('header'),title=create('h3','',t('探针观察')),close=create('button','qo-text-button',t('关闭'));
  heading.append(title,close);
  const meta=create('p','qo-muted'),stats=create('div','qo-monitor-stats'),trend=create('div','qo-monitor-chart');
  const detail=create('div'),actions=create('div','qo-monitor-actions'),status=create('p','qo-muted'),list=create('div','qo-monitor-list');
  status.setAttribute('role','status');dialog.setAttribute('aria-label',title.textContent);
  const labels={dog:t('叮咚鸡'),ciallo:'Ciallo',deep:t('深测 20 题'),cancel:t('取消')};
  labels.mix=t('能力题');
  for(const [kind,label] of Object.entries(labels)){
    const button=create('button','qo-button',label);
    button.dataset.check=kind;
    button.onclick=()=>update(kind);actions.append(button);
  }
  Object.assign(labels,{logic:t('逻辑'),math:t('计算'),instruction:t('指令'),json:'JSON'});
  const reasons={empty:t('无有效文本'),format:t('格式错误'),match:t('命中'),wrong:t('答案错误'),pattern:t('应答模式不符')};
  const caption=create('div','qo-probe-caption'),readout=create('output');
  caption.append(create('h4','',t('近 7 天 · 每小时评分')),readout);
  dialog.append(heading,meta,stats,caption,trend,detail,actions,status,list);
  document.querySelector('#quality-ops-plugin').append(dialog);
  let timer,chartKey,lastSamples,changed=false;
  close.onclick=()=>dialog.close();
  dialog.onclose=()=>{clearTimeout(timer);dialog.remove();if(changed)void refresh().catch(()=>{});};
  dialog.showModal();
  function paint(data){
    const {summary,deep,samples,running}=data;
    meta.textContent=account.label+' · '+(data.model??'—');
    const dial=create('div','qo-probe-dial');
    dial.dataset.tone=tone(summary.score);
    dial.style.setProperty('--score',(summary.score??0)+'%');
    dial.append(create('strong','',summary.score??'—'),create('span','',t('滚动评分')+(summary.grade?' · '+summary.grade:'')));
    stats.replaceChildren(dial);
    const mixed=['logic','math','instruction','json','dog'].reduce((total,kind)=>total+(summary.counts?.[kind]?.hits??0),0);
    const mixedValid=['logic','math','instruction','json','dog'].reduce((total,kind)=>total+(summary.counts?.[kind]?.valid??0),0);
    for(const [label,value] of [[t('混合探针'),mixed+' / '+mixedValid],['Ciallo',verdict(summary.ciallo)],
      [t('响应成功率'),summary.total?Math.round(summary.replies/summary.total*100)+'%':'—'],
      [t('平均耗时'),summary.latency===null?'—':summary.latency+' ms']]){
      const cell=create('div');cell.append(create('span','qo-muted',label),create('strong','',value));stats.append(cell);
    }
    const signature=JSON.stringify([Math.floor(Date.now()/hour),data.trend]);
    if(signature!==chartKey){drawTrend(trend,readout,data.trend);chartKey=signature;}
    detail.replaceChildren();
    if(account.latestEvidence?.length){
      const fingerprint=account.latestEvidence.find(sample=>sample.item==='fingerprint' && sample.outcome!=='not_sent');
      if(fingerprint){
        const evidence=create('p','qo-muted');evidence.textContent=evidenceText([fingerprint]);detail.append(evidence);
      }
    }
    if(summary.counts){
      const confidence=summary.depth<2?t('样本不足，四类能力题各需 2 次回复'):summary.depth<5?t('初步评分'):t('样本较充足');
      detail.append(create('p','qo-muted',confidence+' · '+['logic','math','instruction','json','dog'].map(kind=>{
        const {hits,valid}=summary.counts[kind];return labels[kind]+' '+hits+'/'+valid;
      }).join(' · ')));
    }
    if(deep){
      const row=create('p','',t('深测 20 题 · 回复 {0} / JSON 有效 {1} / 正确 {2}',deep.replies,deep.valid??'—',deep.hits)+' · '+score(deep.score)+' · '+(deep.grade??t('未知'))+' · '+stamp(deep.at));
      row.dataset.deepResult='';detail.append(row);
    }
    status.textContent=running?labels[running]+' · '+data.progress+' / '+(running==='deep'?20:1):
      data.status==='blocked'?t('请求受限，请检查额度、登录状态或模型。'):data.status==='interrupted'?t('观察已中断'):'';
    for(const button of actions.children){button.disabled=false;button.hidden=(button.dataset.check==='cancel')!==!!running;}
    const sampleKey=JSON.stringify(samples);
    if(sampleKey===lastSamples)return;
    lastSamples=sampleKey;
    list.replaceChildren();
    for(const sample of samples){
      const row=create('div');row.dataset.sample=sample.kind;row.dataset.hit=String(sample.hit);
      for(const text of [stamp(sample.at),labels[sample.kind],verdict(sample.hit),sample.ms+' ms'])row.append(create('span','',text));
      if(!sample.reason){list.append(row);continue;}
      const entry=create('details'),summaryRow=create('summary');
      summaryRow.append(row);
      entry.append(summaryRow,create('p','qo-muted',[sample.prompt,reasons[sample.reason],
        sample.expected && t('预期：{0}',sample.expected),sample.hit!==null && (sample.preview?t('回复：{0}',sample.preview):t('回复已隐藏'))].filter(Boolean).join(' · ')));
      list.append(entry);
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
