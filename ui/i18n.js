import {messages} from './messages.js';

const locales={zh:'zh-CN',en:'en',ja:'ja'};
let language='zh';
const listeners=new Set();

export function locale(){return locales[language]}

export function t(source,...values){
  const pair=Object.hasOwn(messages,source)?messages[source]:null;
  const translation=language==='zh'?source:pair?.[language==='en'?0:1]??source;
  if(!values.length)return translation;
  return translation.replace(/\{(\d+)\}/g,(_,index)=>String(values[index]));
}

export function onLanguageChange(listener){
  listeners.add(listener);
}

export function localized(labels){
  const result={};
  const update=()=>{
    for(const [key,value] of Object.entries(labels))result[key]=t(value);
  };
  update();
  onLanguageChange(update);
  return result;
}

export function setLanguage(value){
  const next=Object.hasOwn(locales,value)?value:'zh';
  if(language===next)return false;
  language=next;
  document.documentElement.lang=locale();
  for(const listener of listeners)listener();
  return true;
}

export function bindLabels(root){
  const updates=[];
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT|NodeFilter.SHOW_TEXT);
  while(walker.nextNode()){
    const node=walker.currentNode;
    if(node.nodeType===Node.TEXT_NODE){
      const source=node.data,key=source.trim();
      if(Object.hasOwn(messages,key))updates.push(()=>{node.data=source.replace(key,()=>t(key))});
    }else{
      for(const attribute of ['title','aria-label','alt','placeholder']){
        const key=node.getAttribute(attribute);
        if(key && Object.hasOwn(messages,key))updates.push(()=>node.setAttribute(attribute,t(key)));
      }
    }
  }
  const render=()=>{for(const update of updates)update()};
  render();
  return render;
}
