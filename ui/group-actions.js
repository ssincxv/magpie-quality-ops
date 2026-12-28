import {t} from './i18n.js';
import {api} from './api.js';
import {create} from './appearance.js';
import {invoke} from './view.js';

export function groupActions(root,view,refresh,afterMove,afterReset){
  const dialog=root.querySelector('[data-group-dialog]');
  const menu=root.querySelector('[data-group-menu]');
  const field=dialog.querySelector('[data-group-name]');
  const submit=dialog.querySelector('[data-group-submit]');
  const cancel=dialog.querySelector('[data-group-cancel]');
  const message=dialog.querySelector('[data-group-message]');
  let deleting=null;
  async function write(command){
    await api.write('groups','POST',{...command,expectedRev:view.data.configRev});
    await refresh();
  }
  function openDialog(group){
    deleting=group;
    dialog.querySelector('h3').textContent=group?t("删除分组「{0}」？", group.name):t("新建分组");
    message.textContent=group?t("组内账号将移回未分组，测试历史保留。"):'';
    field.hidden=field.disabled=!!group;
    field.value='';submit.textContent=group?t("删除分组"):t("创建");
    dialog.showModal();(group?cancel:field).focus();
  }
  root.querySelector('[data-new-group]').onclick=()=>openDialog(null);
  cancel.onclick=()=>dialog.close();
  dialog.oncancel=event=>{if(submit.disabled)event.preventDefault();};
  async function confirmGroup(){
    if(submit.disabled)return;
    const name=field.value.trim();
    if(!deleting && !name){message.textContent=t("请输入分组名称。");field.focus();return;}
    submit.disabled=cancel.disabled=field.readOnly=true;
    message.textContent=deleting?t("正在删除分组…"):t("正在创建分组…");
    try{
      await write(deleting?{action:'delete',id:deleting.id}:{action:'create',name});
      dialog.close();
    }catch(error){message.textContent=error.code==='group_name_conflict'?t("该组名已存在。"):error.code==='invalid_group_name'?t("请输入有效的组名。"):error.message;}
    finally{submit.disabled=cancel.disabled=field.readOnly=false;}
  }
  submit.onclick=confirmGroup;
  field.onkeydown=event=>{
    if(event.key!=='Enter' || event.isComposing || event.keyCode===229)return;
    event.preventDefault();void confirmGroup();
  };
  function openMenu(event,items){
    event.preventDefault();
    const anchor=event.currentTarget.getBoundingClientRect();
    const left=event.clientX||anchor.left,top=event.clientY||anchor.bottom;
    const scrollLeft=window.scrollX,scrollTop=window.scrollY;
    if(menu.matches(':popover-open'))menu.hidePopover();
    menu.replaceChildren(...items.map(({name,action})=>{
      const button=create('button','',name);button.type='button';
      button.onclick=invoke(()=>{menu.hidePopover();return action();});return button;
    }));
    menu.style.left=`${Math.max(4,left)}px`;
    menu.style.top=`${Math.max(4,top)}px`;
    menu.showPopover();
    menu.style.left=`${Math.max(4,Math.min(left,innerWidth-menu.offsetWidth-4))}px`;
    menu.style.top=`${Math.max(4,Math.min(top,innerHeight-menu.offsetHeight-4))}px`;
    menu.firstElementChild.focus({preventScroll:true});
    if(window.scrollX!==scrollLeft || window.scrollY!==scrollTop)window.scrollTo({left:scrollLeft,top:scrollTop,behavior:'instant'});
  }
  async function reorderSingle(keys,kind){
    if(!view.data.settings.singleAccount)return;
    const scopes=new Map((view.data.accounts??[]).map(account=>[account.accountKey,String(account.groupId??'')]));
    const queues={...(view.data.singleQueues??{})};
    const touched=new Set();
    let changed=false;
    for(const scope of new Set(keys.map(key=>scopes.get(key)).filter(value=>value!==undefined))){
      const current=view.data.singleCurrents?.[scope]??null;
      const full=queues[scope]??[];
      const list=full.filter(key=>key!==current);
      const picked=new Set(keys.filter(key=>key!==current && scopes.get(key)===scope && list.includes(key)));
      if(!picked.size)continue;
      let next=list.slice();
      if(kind==='top')next=[...list.filter(key=>picked.has(key)),...list.filter(key=>!picked.has(key))];
      else if(kind==='bottom')next=[...list.filter(key=>!picked.has(key)),...list.filter(key=>picked.has(key))];
      else if(kind==='up'){
        for(let index=1;index<next.length;index++)if(picked.has(next[index])&&!picked.has(next[index-1]))[next[index-1],next[index]]=[next[index],next[index-1]];
      }else if(kind==='down'){
        for(let index=next.length-2;index>=0;index--)if(picked.has(next[index])&&!picked.has(next[index+1]))[next[index+1],next[index]]=[next[index],next[index+1]];
      }
      if(next.every((key,index)=>key===list[index]))continue;
      queues[scope]=[...(current?[current]:[]),...next];
      for(const key of full)touched.add(key);
      changed=true;
    }
    if(!changed)return;
    const replaced=new Set(Object.entries(queues).filter(([scope])=>touched.has(view.data.singleCurrents?.[scope]) || queues[scope]?.some(key=>touched.has(key))).flatMap(([,list])=>list));
    const singleQueue=[...(view.data.singleQueue??[]).filter(key=>!replaced.has(key)),...replaced];
    await api.write('settings','PATCH',{expectedRev:view.data.configRev,patch:{singleOrder:'manual',singleQueue}});
    await refresh();
  }
  const move=(event,keys,enable)=>openMenu(event,[
    ...(enable?[{name:t('手动启用'),action:enable}]:[]),
    ...(view.data.settings.singleAccount && keys.some(key=>{
      const scope=String((view.data.accounts??[]).find(account=>account.accountKey===key)?.groupId??'');
      const current=view.data.singleCurrents?.[scope]??null;
      return key!==current && (view.data.singleQueues?.[scope]??[]).includes(key);
    })?[
      {name:t("排队置顶"),action:()=>reorderSingle(keys,'top')},
      {name:t("排队上移"),action:()=>reorderSingle(keys,'up')},
      {name:t("排队下移"),action:()=>reorderSingle(keys,'down')},
      {name:t("排队置底"),action:()=>reorderSingle(keys,'bottom')},
    ]:[]),
    {name:t("使用重置卡"),action:()=>afterReset(keys)},
    ...[...(view.data.groups??[]),{id:null,name:t("未分组")}].map(group=>({
      name:t("移动到{0}", group.name),action:async()=>{await write({action:'assign',id:group.id,accountKeys:keys});afterMove(keys);},
    })),
  ]);
  const remove=(event,group)=>openMenu(event,[{name:t("删除分组"),action:()=>openDialog(group)}]);
  return {move,remove};
}
