import {t, onLanguageChange, bindLabels} from './i18n.js';
import {api} from './api.js';
import {invoke} from './view.js';

const levels=['none','minimal','low','medium','high','xhigh','max','ultra'];

export function groupEditor(view,refresh,persist){
  const list=document.querySelector('[data-group-rows]');
  const template=document.querySelector('[data-group-row-template]');
  const profiles=profileEditor(view,refresh,persist,serialize);
  const rows=new Map();
  onLanguageChange(()=>{for(const row of rows.values())row.translate()});
  let pending=Promise.resolve();
  function serialize(operation){
    const result=pending.then(operation);
    pending=result.catch(()=>{});
    return result;
  }
  return function render(){
    const {accounts,groups=[]}=view.data;
    profiles();
    const scopes=[...groups];
    if(!groups.length || accounts.some(account=>!account.groupId))scopes.push({id:'',name:t("未分组")});
    const wanted=new Set(scopes.map(group=>group.id));
    for(const [id,row] of rows)if(!wanted.has(id)){row.root.remove();rows.delete(id);}
    scopes.forEach((group,index)=>{
      if(!rows.has(group.id)){
        const root=template.content.firstElementChild.cloneNode(true);
        const translate=bindLabels(root);
        rows.set(group.id,{...modelRow(root,group.id,view,refresh,persist,serialize),translate});
      }
      const row=rows.get(group.id);
      if(list.children[index]!==row.root)list.insertBefore(row.root,list.children[index]??null);
      row.root.querySelector('[data-group-name-label]').textContent=group.name;
      row.root.setAttribute('aria-label',group.name);
      row.render();
    });
  };
}

function profileEditor(view,refresh,persist,serialize){
  const root=document.querySelector('[data-profiles]');
  const field=name=>root.querySelector('[data-profile-'+name+']');
  const scope=field('scope'),model=field('model'),effort=field('effort'),status=field('status');
  const tier=root.querySelector('[data-tier]'),methods=[...root.querySelectorAll('[data-method]')];
  const key=value=>(value??'').trim().toLowerCase().replace(/^pro[ _-]+([0-9]+)$/,'pro$1');
  const group=()=>view.data.groups?.find(item=>item.id===scope.value);
  const profile=owner=>Object.hasOwn(owner?.planProfiles??{},key(tier.value))?owner.planProfiles[key(tier.value)]:null;
  let entries=[],signature='';
  tier.value='Free';
  function strengths(wanted){
    const matches=entries.filter(entry=>entry.id===model.value);
    const choices=levels.filter(level=>matches.length && matches.every(entry=>entry.levels.includes(level)));
    effort.replaceChildren(...choices.map(level=>new Option(level,level)));
    if(wanted && !choices.includes(wanted)){
      const invalid=new Option(wanted+' · '+t('强度不可用'),wanted);
      invalid.disabled=true;
      effort.prepend(invalid);
    }
    effort.value=wanted || (choices.includes('medium')?'medium':choices[0]??'');
    field('save').disabled=!tier.value.trim() || !choices.includes(effort.value) || !model.value;
  }
  function load(){
    const {accounts,settings}=view.data,local=group(),override=profile(local),shared=profile(settings);
    const inherited=override || shared || local || settings;
    const candidates=accounts.filter(row=>row.kind!=='key' && (!local || row.groupId===local.id));
    const matches=candidates.filter(row=>key(row.plan)===key(tier.value));
    const pool=matches.length?matches:candidates.length?candidates:accounts;
    entries=pool.flatMap(row=>row.models??[]);
    const models=[...new Set(entries.map(entry=>entry.id))].filter(id=>!matches.length || matches.every(row=>row.models.some(entry=>entry.id===id)));
    model.replaceChildren(new Option(t('选择检测模型'),''),...models.map(id=>new Option(id,id)));
    const selected=inherited.model??settings.model;
    if(selected && !models.includes(selected)){
      const invalid=new Option(selected+' · '+t('模型不可用'),selected);
      invalid.disabled=true;
      model.append(invalid);
      entries=entries.filter(entry=>entry.id!==selected);
    }
    model.value=selected??'';
    strengths(inherited.effort??settings.effort);
    for(const input of methods)input.checked=!!inherited[input.dataset.method];
    field('clear').disabled=!profile(local??settings);
    status.textContent=models.length?t('配置来源')+' · '+t(override?'分组套餐配置':shared?'全局套餐配置':local?'分组默认配置':'全局默认配置'):t('此套餐暂无可选模型');
  }
  function render(){
    if(!root.open || !view.data)return;
    const {settings,accounts,groups=[],configRev}=view.data;
    const next=JSON.stringify([configRev,settings.language,accounts.map(row=>[row.plan,row.groupId,row.models])]);
    if(signature===next)return;
    signature=next;
    const selected=group()?.id??'';
    scope.replaceChildren(new Option(t('全部分组'),''),...groups.map(row=>new Option(row.name,row.id)));
    scope.value=selected;
    const names=new Map();
    for(const name of ['Free','Plus','Pro100','Pro500',...accounts.map(row=>row.plan),...[settings,...groups].flatMap(row=>Object.keys(row.planProfiles??{}))]){
      if(name && !names.has(key(name)))names.set(key(name),name);
    }
    tier.list.replaceChildren(...Array.from(names.values(),name=>new Option(name,name)));
    load();
  }
  async function write(clear){
    const local=group(),name=key(tier.value);
    if(!/^[\p{L}\p{N}][\p{L}\p{N} ._+:-]{0,127}$/u.test(name))throw Error(t('套餐名称无效'));
    const planProfiles={...(local??view.data.settings).planProfiles};
    if(clear)delete planProfiles[name];
    else planProfiles[name]={model:model.value,effort:effort.value,...Object.fromEntries(methods.map(input=>[input.dataset.method,input.checked]))};
    root.inert=true;
    try{
      if(local){
        await api.write('groups','POST',{action:'update',id:local.id,name:local.name,planProfiles,expectedRev:view.data.configRev});
        await refresh();
      }else await persist({planProfiles});
      load();
    }finally{root.inert=false;}
  }
  root.ontoggle=render;
  tier.oninput=scope.onchange=load;
  model.onchange=()=>strengths();
  effort.onchange=()=>strengths(effort.value);
  field('save').onclick=invoke(()=>serialize(()=>write(false)));
  field('clear').onclick=invoke(()=>serialize(()=>write(true)));
  return render;
}

function modelRow(root,id,view,refresh,persist,serialize){
  root.setAttribute('role','group');
  const editor=root.querySelector('.qo-model-editor');
  editor.id=`qo-model-editor-${id||'default'}`;
  root.querySelector('label[for]').htmlFor=editor.id;
  const picker=root.querySelector('[name=modelChoice]');
  const strength=root.querySelector('[name=reasoningEffort]');
  const probe=root.querySelector('[name=probe]');
  const candy=root.querySelector('[name=candy]');
  const fingerprint=root.querySelector('[name=fingerprint]');
  const enabled=root.querySelector('[name=groupEnabled]');
  let signature='';
  const currentGroup=()=>view.data.groups?.find(group=>group.id===id);
  const members=()=>view.data.accounts.filter(row=>(row.groupId??'')===id);
  function setStrengths(model,wanted,stored=false){
    const entries=members().flatMap(row=>row.models.filter(entry=>entry.id===model));
    const available=model?(entries[0]?.levels??levels).filter(level=>entries.every(entry=>entry.levels.includes(level))):[];
    strength.replaceChildren(...available.map(level=>new Option(level,level)));
    if(stored && wanted && !available.includes(wanted)){
      const invalid=new Option(wanted+' · '+t('强度不可用'),wanted);
      invalid.disabled=true;
      strength.replaceChildren(invalid,...available.map(level=>new Option(level,level)));
      strength.value=wanted;
      return;
    }
    strength.value=available.includes(wanted)?wanted:available.includes('medium')?'medium':available[0]??'';
  }
  function render(force=false){
    const {settings}=view.data;
    const group=currentGroup(),accounts=members();
    const next=JSON.stringify([group,settings.ungroupedEnabled,settings.model,settings.effort,settings.probe,settings.candy,settings.fingerprint,settings.customModels,accounts.map(row=>row.models)]);
    if(!force && next===signature)return;
    if(!force && !editor.readOnly)return;
    signature=next;
    const model=group?.model??settings.model;
    const shared=(accounts[0]?.models??[]).filter(entry=>accounts.every(row=>row.models.some(candidate=>candidate.id===entry.id)));
    const choices=new Set([...shared.map(entry=>entry.id),...settings.customModels,...(model?[model]:[])]);
    picker.replaceChildren(...Array.from(choices,id=>new Option(id,id)));
    picker.value=editor.value=model??'';
    setStrengths(model,group?.effort??settings.effort,true);
    probe.checked=group?.probe??settings.probe;
    candy.checked=group?.candy??settings.candy;
    fingerprint.checked=group?.fingerprint??settings.fingerprint;
    enabled.checked=group?.enabled??settings.ungroupedEnabled;
  }
  async function save(model,effort,methods={}){
    root.inert=true;
    try{
      await serialize(async()=>{
        if(id){
          const group=currentGroup();
          if(!group)throw Error(t("分组已删除。"));
          await api.write('groups','POST',{action:'update',id,name:group.name,model,effort,...methods,expectedRev:view.data.configRev});
          await refresh();
        }else{
          const customModels=[...view.data.settings.customModels];
          if(!members().some(row=>row.models.some(entry=>entry.id===model)) && model && !customModels.includes(model))customModels.push(model);
          await persist({model,effort,customModels,...methods});
        }
      });
    }finally{root.inert=false;render(true);}
  }
  editor.readOnly=true;
  editor.ondblclick=()=>{editor.readOnly=false;editor.select();};
  editor.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();editor.blur();}};
  editor.onblur=invoke(()=>{
    editor.readOnly=true;
    const model=editor.value.trim();
    if(!model || model===picker.value){editor.value=picker.value;return;}
    setStrengths(model,strength.value);
    return save(model,strength.value||null);
  });
  picker.onchange=invoke(()=>{setStrengths(picker.value,strength.value);return save(picker.value,strength.value||null);});
  strength.onchange=invoke(()=>save(picker.value||null,strength.value||null));
  for(const input of [probe,candy,fingerprint])input.onchange=invoke(()=>save(currentGroup()?.model??view.data.settings.model,
    currentGroup()?.effort??view.data.settings.effort,{[input.name]:input.checked}));
  enabled.onchange=invoke(()=>{
    const group=currentGroup(),{settings}=view.data;
    return save(group?group.model:settings.model,group?group.effort:settings.effort,{[id?'enabled':'ungroupedEnabled']:enabled.checked});
  });
  return {root,render};
}
