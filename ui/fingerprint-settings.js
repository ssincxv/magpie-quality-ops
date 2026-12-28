import {t, onLanguageChange} from './i18n.js';
import {api} from './api.js';
import {create} from './appearance.js';

export function fingerprintSettings(panel){
  const title=panel.querySelector('[data-bank-title]');
  const summary=panel.querySelector('[data-bank-summary]');
  const status=panel.querySelector('[data-bank-status]');
  const search=panel.querySelector('[data-bank-search]');
  const update=panel.querySelector('[data-bank-update]');
  const list=panel.querySelector('[data-bank-list]');
  const selected=new Set();
  let models=[],busy=false,syncing=false,revision=0;

  function targets(){
    if(selected.size)return [...selected];
    const query=search.value.trim().toLowerCase();
    if(!query)return [];
    const matches=models.filter(model=>model.available && [model.name,model.id,model.family].some(value=>value.toLowerCase().includes(query)));
    const exact=matches.find(model=>model.id.toLowerCase()===query);
    return exact?[exact.id]:matches.length===1?[matches[0].id]:[];
  }

  function syncButton(){
    const ids=targets();
    update.disabled=busy || !ids.length;
    update.textContent=ids.length>1?t('更新指纹（{0}）',ids.length):t('更新指纹');
    update.title=ids.length?ids.join('、'):t("输入具体模型名或勾选模型");
  }

  function stateLabel(model){
    if(!model.enabled)return model.status==='excluded'?t('已移除'):!model.available?t('上游已下架'):t('未下载');
    return model.available?'':t('上游已下架');
  }

  function syncHeading(){
    const enabled=models.filter(model=>model.enabled).length;
    title.textContent=t("模型指纹库 · ")+enabled+' / '+models.length;
    const inactive=models.filter(model=>!model.enabled);
    summary.textContent=t("已启用 {0} / {1}",enabled,models.length);
    if(inactive.length){
      const listed=inactive.slice(0,3).map(model=>stateLabel(model)+' '+model.id).join(' · ');
      summary.textContent+=' · '+t("未启用 {0}：{1}",inactive.length,listed+(inactive.length>3?' · '+t("等 {0} 个",inactive.length):''));
    }
    summary.title=inactive.map(model=>model.id+' · '+stateLabel(model)).join('\n');
  }

  function iconFor(operation){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('width','16');
    svg.setAttribute('height','16');
    svg.setAttribute('fill','none');
    svg.setAttribute('stroke','currentColor');
    svg.setAttribute('stroke-width','1.8');
    svg.setAttribute('stroke-linecap','round');
    svg.setAttribute('stroke-linejoin','round');
    svg.setAttribute('aria-hidden','true');
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d',operation==='remove'?'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5':'M12 4v11m0 0 4-4m-4 4-4-4M5 19h14');
    svg.append(path);
    return svg;
  }

  function render(){
    const query=search.value.trim().toLowerCase();
    const visible=models.filter(model=>[model.name,model.id,model.family].some(value=>value.toLowerCase().includes(query)));
    const rows=visible.map(model=>{
      const row=create('li');
      const label=create('label');
      const box=create('input');
      box.type='checkbox';
      box.checked=selected.has(model.id);
      box.disabled=!model.available;
      box.setAttribute('aria-label',t("选择指纹 ")+model.id);
      box.onchange=()=>{
        if(box.checked)selected.add(model.id);
        else selected.delete(model.id);
        syncButton();
      };
      const info=create('span','',model.name);
      info.title=[model.id,stateLabel(model),model.outdated?t("可更新"):''].filter(Boolean).join(' · ');
      const date=create('time','qo-muted',model.date);
      date.dateTime=model.date;
      label.append(box,info);
      const action=create('button','qo-bank-action');
      action.dataset.bankAction=model.enabled?'remove':'download';
      action.type='button';
      action.disabled=!model.enabled && !model.available;
      const operation=action.dataset.bankAction;
      action.title=t(model.enabled?'移除':'下载')+' '+model.id;
      action.setAttribute('aria-label',action.title);
      action.onclick=()=>change(operation,[model.id]);
      action.append(iconFor(operation));
      row.dataset.status=model.enabled?'enabled':model.status??'missing';
      const tag=stateLabel(model);
      if(tag)row.append(label,create('em','qo-bank-state',tag),date,action);
      else row.append(label,date,action);
      return row;
    });
    list.replaceChildren(...(rows.length?rows:[create('li','qo-muted',t("没有匹配的模型"))]));
    syncButton();
  }

  function show(data,message=''){
    models=data.models.map(model=>({...model,date:(model.installedAt??data.builtAt).slice(0,10)}))
      .sort((left,right)=>left.id.localeCompare(right.id,'en',{numeric:true}));
    for(const id of selected)if(!models.some(model=>model.id===id && model.available))selected.delete(id);
    syncHeading();
    status.textContent=message;
    render();
  }

  async function change(operation,ids){
    if(busy || !ids.length)return;
    revision++;
    busy=update.disabled=list.inert=search.disabled=true;
    const label=t({remove:'移除',download:'下载',update:'更新'}[operation]);
    status.textContent=t("正在")+label+'…';
    try{
      const data=operation==='remove'?await api.write('fingerprint/selection','PATCH',{id:ids[0],enabled:false}):
        await api.write('fingerprint/update','POST',{ids});
      if(operation!=='remove' && ids.some(id=>!data.models?.some(model=>model.id===id && model.enabled && model.installedAt && !model.outdated)))throw Error('fingerprint_update_failed');
      for(const id of ids)selected.delete(id);
      show(data,operation==='update' && !data.updated?t("已是最新"):t("已")+label+' '+(ids.length===1?ids[0]:ids.length+t(" 个模型")));
    }catch{
      status.textContent=label+t("失败，已保留原有指纹。请稍后重试。");
    }finally{
      busy=list.inert=search.disabled=false;
      syncButton();
    }
  }

  async function sync(){
    if(syncing || busy || document.hidden || panel.closest('[hidden]') || !api.connected)return;
    const current=revision;
    syncing=true;
    try{
      const data=await api.get('fingerprint/models?sync=1');
      if(current===revision)show(data,data.online?'':t("同步失败，显示本地目录"));
    }catch{
      if(current===revision)status.textContent=t("同步失败，显示本地目录");
    }finally{syncing=false;}
  }
  onLanguageChange(()=>{
    if(models.length){
      syncHeading();
      status.textContent='';
      render();
    }
    else syncButton();
  });
  search.oninput=()=>{selected.clear();render();};
  update.onclick=()=>change('update',targets());
  setInterval(sync,60000);
  document.addEventListener('visibilitychange',sync);
  return async()=>{
    if(!models.length){
      try{show(await api.get('fingerprint/models'));}
      catch{status.textContent=t("读取指纹库失败");}
    }
    void sync();
  };
}
