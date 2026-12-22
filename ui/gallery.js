import {t} from './i18n.js';
import { api } from './api.js';
import { create,galleryComponent } from './appearance.js';
import { invoke,localStamp } from './view.js';

export function installGallery(view,remove) {
  const pictures=new Map(), urls=new Map();
  const reducedMotion=matchMedia('(prefers-reduced-motion:reduce)');
  let active, playback, sequence=0, thumbnailRevision=0, paused=reducedMotion.matches;
  const toggle=create('button','qo-gallery-playback');
  toggle.type='button';toggle.hidden=true;
  const dialog=document.querySelector('[data-gallery]');
  const thumbs=new Map(), latestMedia=new Map();
  const preload=id=>{
    if(!urls.has(id)) urls.set(id,api.image(id).then(blob=>URL.createObjectURL(blob)).catch(error=>{urls.delete(id);throw error;}));
    return urls.get(id);
  };
  function imageFor(picture) {
    const image=create('img');image.alt=t("{0} {1} HTML 截图", picture.date, picture.time);image.draggable=false;
    preload(picture.id).then(src=>{image.src=src;}).catch(()=>{image.alt=t("截图暂时不可用");});return image;
  }
  function releaseMotion(node) {
    if(node?.tagName==='IMG')URL.revokeObjectURL(node.src);
    node?.remove();
  }
  async function motionFor(picture,current,thumbnail=false) {
    const cached=load=>{
      const id=picture.id;
      if(!thumbnail)return load();
      if(!latestMedia.has(id)){
        if(latestMedia.size>=32)latestMedia.delete(latestMedia.keys().next().value);
        latestMedia.set(id,load().catch(error=>{latestMedia.delete(id);throw error;}));
      }
      return latestMedia.get(id);
    };
    const content=await cached(async()=>{
      if(picture.native){
        const preview=await api.get(`pictures/${encodeURIComponent(picture.id)}?preview=html`).catch(()=>null);
        if(preview?.html)return preview.html;
      }
      if(picture.animated)return api.image(picture.id,true);
      return null;
    });
    if(!content || !current())return null;
    if(typeof content==='string'){
      const frame=create('iframe',thumbnail?'qo-thumb-native':'qo-gallery-native');
      frame.title=t("HTML 原生预览");frame.tabIndex=-1;
      frame.setAttribute('sandbox','');frame.referrerPolicy='no-referrer';
      frame.srcdoc=content;return frame;
    }
    const motion=create('img',thumbnail?'qo-thumb-animation':'qo-gallery-animation');motion.alt='';motion.draggable=false;
    motion.src=URL.createObjectURL(content);
    try {await motion.decode();if(current())return motion;}catch{}
    releaseMotion(motion);return null;
  }
  function syncThumb(state) {
    const shouldPlay=()=>state.visible && state.overlay.isConnected && !reducedMotion.matches && !document.hidden && !active;
    if(!shouldPlay()){
      state.generation++;state.pending=false;releaseMotion(state.motion);state.motion=null;return;
    }
    if(state.motion || state.pending)return;
    const generation=++state.generation;
    const current=()=>state.generation===generation && shouldPlay();
    state.pending=true;
    motionFor(state.picture,current,true).then(node=>{
      if(!current()){releaseMotion(node);return;}
      if(node){state.motion=node;state.overlay.append(node);}
    }).catch(()=>{}).finally(()=>{if(state.generation===generation)state.pending=false;});
  }
  const syncThumbs=()=>{for(const state of thumbs.values())syncThumb(state);};
  const visibility=new IntersectionObserver(entries=>{
    for(const {target,isIntersecting} of entries){const state=thumbs.get(target);if(state){state.visible=isIntersecting;syncThumb(state);}}
  });
  const resizing=new ResizeObserver(entries=>{
    for(const {target,contentRect} of entries)target.style.setProperty('--qo-html-thumb-scale',contentRect.width/960);
  });
  const removed=new MutationObserver(records=>{
    if(!records.some(record=>record.removedNodes.length && (record.target===accountRows || record.target.tagName==='TR')))return;
    for(const [overlay,state] of thumbs)if(!overlay.isConnected){
      visibility.unobserve(overlay);resizing.unobserve(overlay);syncThumb(state);thumbs.delete(overlay);
    }
  });
  const accountRows=document.querySelector('[data-accounts]');
  if(accountRows)removed.observe(accountRows,{childList:true,subtree:true});
  document.addEventListener('visibilitychange',syncThumbs);
  function watchThumb(button,picture) {
    const overlay=create('span','qo-thumb-motion');overlay.setAttribute('aria-hidden','true');overlay.inert=true;button.append(overlay);
    thumbs.set(overlay,{overlay,picture,visible:false,generation:0});
    visibility.observe(overlay);resizing.observe(overlay);
  }
  function activatePicture(slide) {
    const generation=++sequence;
    releaseMotion(playback);playback=null;
    toggle.remove();
    active=slide;syncThumbs();
    if(!slide || !slide.picture.native && !slide.picture.animated)return;
    const {picture,media}=slide;
    toggle.hidden=false;toggle.textContent=paused?t("播放动画"):t("暂停动画");
    media.append(toggle);
    if(paused)return;
    const current=()=>generation===sequence && dialog.open;
    motionFor(picture,current).then(node=>{
      if(!current()){releaseMotion(node);return;}
      if(node){playback=node;media.prepend(node);}else toggle.hidden=true;
    }).catch(()=>{if(current())toggle.hidden=true;});
  }
  toggle.onclick=()=>{paused=!paused;activatePicture(active);active && toggle.focus({preventScroll:true});};
  reducedMotion.addEventListener('change',()=>{paused=reducedMotion.matches;activatePicture(active);});
  function removePictureButton(account,picture) {
    const button=create('button','qo-image-remove cursor-interaction');button.type='button';button.dataset.removePicture=picture.id;
    button.setAttribute('aria-label',t("删除 {0} {1} 的 HTML 截图", account.name, picture.time));
    button.append(create('span','qo-delete-glyph'));
    button.onclick=invoke(async()=>{
      const inGallery=!!button.closest('[data-gallery]');
      if(inGallery && !await deck.animateRemoval(button)) return;
      try {await remove('image',[picture.id],account.id,t("已删除 {0} {1} 的 HTML 截图。", account.name, picture.time));}
      finally {await load(account);if(inGallery) deck.refresh({removedId:picture.id});}
    });return button;
  }
  const deck=galleryComponent({pictures,removePictureButton,imageFor,activatePicture,detailRows:document.querySelector('[data-detail-rows]'),
    undoShelf:document.querySelector('[data-undo-shelf]'),get activePage(){return view.page;},get detailAccountId(){return view.detail;}});
  let opened=null;
  const toPicture=row=>({...row,id:row.picture_id,...localStamp(row.captured_at),model:`${row.model} · ${row.effort}`});
  async function load(account){const result=await api.get(`pictures?accountKey=${account.id}`);pictures.set(account.id,result.items.map(toPicture));}
  async function open(account,id,trigger){await load(account);opened=account;paused=reducedMotion.matches;deck.open(account,id,trigger);}
  function thumb(raw,id,capturedAt,motion={}) {
    const account={name:raw.label,id:raw.accountKey}, picture={id,...motion,...localStamp(capturedAt ?? Date.now())};
    const frame=create('div','qo-image-frame'),button=create('button','qo-thumb cursor-interaction');button.type='button';button.dataset.openGallery=id;
    button.setAttribute('aria-label',t("查看 {0} 的 HTML 截图", raw.label));button.append(imageFor(picture));
    if(picture.native || picture.animated)watchThumb(button,picture);
    button.onclick=invoke(()=>open(account,id,button));frame.append(button,removePictureButton(account,picture));return frame;
  }
  function clearCache(){thumbnailRevision++;for(const promise of urls.values()) promise.then(url=>URL.revokeObjectURL(url)).catch(()=>{});urls.clear();pictures.clear();latestMedia.clear();}
  window.addEventListener('pagehide',event=>{
    if(event.persisted)return;
    visibility.disconnect();resizing.disconnect();removed.disconnect();
    for(const state of thumbs.values()){state.visible=false;syncThumb(state);}thumbs.clear();
    activatePicture(null);clearCache();
  });
  return {thumb,clearCache,get thumbnailRevision(){return thumbnailRevision;},async refresh(){if(opened && dialog.open){await load(opened);deck.refresh();}}};
}
