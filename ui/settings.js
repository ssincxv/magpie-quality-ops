import {t, localized, onLanguageChange} from './i18n.js';
import { api } from './api.js';
import { setupRoundsWheel, formatInterval } from './appearance.js';
import { invoke, notify } from './view.js';
import { playRefresh } from './refresh-v2.js';
import { groupEditor } from './group-settings.js';
import { regionSettings } from './region-settings.js';
import { fingerprintSettings } from './fingerprint-settings.js';

const periods=[1,2,5,10,20,30,60,120,180,360,720,1440];
const defaultPrompt='创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试';
export function settingsPanel(view,refresh) {
  const renderGroups=groupEditor(view,refresh,persist);
  const form=document.querySelector('#qo-settings-form'), fields=form.elements;
  function makePickerSpace(event){
    const picker=event.target.closest('.qo-model-fields select.qo-picker');
    if(!picker || picker.matches(':open'))return;
    if(innerHeight-picker.getBoundingClientRect().bottom<Math.min(160,innerHeight*.4)){
      picker.scrollIntoView({block:'center',behavior:'instant'});
    }
  }
  form.addEventListener('pointerdown',makePickerSpace);
  form.addEventListener('keydown',event=>{
    if(['Enter',' ','ArrowDown','ArrowUp'].includes(event.key))makePickerSpace(event);
  });
  const wheels=[...form.querySelectorAll('.qo-round-input')].map(setupRoundsWheel);
  const flags=['warmFive','warmWeek','restEnabled','quotaProtection','trigger'+'5xx','htmlAuto','accountHoursEnabled'];
  const hourFields=['accountHoursStart','accountHoursEnd'];
  const steps=['restMinutes','secondRestMinutes','thirdRestMinutes','lastRestMinutes'];
  const nums={imageDays:'imageDays',imageLimit:'imageLimit',newRule401:'unauthorizedRounds',detectionConcurrency:'detectionConcurrency',htmlConcurrency:'htmlConcurrency',importCooldownMinutes:'importCooldownMinutes',unknownRetryMinutes:'unknownRetryMinutes',minimumRestMinutes:'minimumRestMinutes',observationMinutes:'observationMinutes',observationFailureBuckets:'observationFailureBuckets'};
  for(const name of [...steps,'fingerprintConfidence','monitorSeconds','cialloSeconds'])nums[name]=name;
  const region=regionSettings(form,persist);
  const loadBank=fingerprintSettings(form.querySelector('[data-bank]'));
  const action=form.querySelector('[data-ticket-action]');
  const restore=form.querySelector('[data-ticket-restore]');
  const recheck=form.querySelector('[data-ticket-recheck]');
  const setupState=form.querySelector('[data-ticket-state]');
  const setupLabel=setupState.querySelector('[data-ticket-label]');
  const setupGlyph=setupState.querySelector('[data-ticket-glyph]');
  const notice=form.querySelector('[data-ticket-notice]');
  const stateText=localized({enabled:'门票透传已就绪',missing:'门票透传待配置',unknown:'门票透传状态未知，请检查本机网关和管理密钥。',pending:'配置已写入，等待网关重新加载。'});
  let setupStateKey='unknown',setupBusy=false,sequence=0;
  function syncSetupButtons(){
    const disabled=setupBusy || view.data?.settings.enabled!==true;
    action.disabled=disabled || setupStateKey!=='missing';
    restore.disabled=disabled || setupStateKey!=='enabled';
    recheck.hidden=!['unknown','pending'].includes(setupStateKey);
    recheck.disabled=setupBusy;
  }
  function showSetup(state){
    setupStateKey=state;
    const ready=state==='enabled';
    setupState.toggleAttribute('data-ready',ready);
    setupGlyph.toggleAttribute('hidden',!ready);
    setupLabel.textContent=stateText[state] ?? stateText.unknown;
    syncSetupButtons();
    notice.textContent=state==='missing'?t("配置后，使用本机 Codex 供应商的客户端可以收到门票响应头。"):'';
  }
  async function readTicketStatus(){
    if(setupBusy)return;
    const current=++sequence;
    try {
      const result=await api.get('ticket-setup');
      if(sequence===current)showSetup(result.state);
    }catch(error){if(sequence===current)showSetup('unknown');throw error;}
  }
  async function changeTicketSetup(enabled){
    if(setupBusy || (enabled?action:restore).disabled)return;
    setupBusy=true;sequence++;syncSetupButtons();
    try {
      const result=await api.write(`ticket-setup/${enabled?'enable':'restore'}`,'POST',{confirmed:true});
      showSetup(result.state);
    }catch(error){showSetup('unknown');throw error;}
    finally {setupBusy=false;syncSetupButtons();}
  }
  action.onclick=invoke(()=>changeTicketSetup(true));
  restore.onclick=invoke(()=>changeTicketSetup(false));
  recheck.onclick=invoke(readTicketStatus);
  const master=document.querySelector('[data-master]');
  master.onchange=invoke(async()=>{
    master.disabled=true;
    try {await persist({enabled:master.checked});}
    finally {master.checked=view.data.settings.enabled;master.disabled=false;}
  });
  let renderedRevision=-1, promptTimer, writing=Promise.resolve();
  function persist(patch) {
    const initial=Object.fromEntries(Object.keys(patch).map(field=>[field,JSON.stringify(view.data.settings[field])]));
    const operation=writing.then(async()=>{
      let result;
      try {result=await api.write('settings','PATCH',{expectedRev:view.data.configRev,patch});}
      catch(error){
        if(error.code!=='revision_conflict')throw error;
        await refresh();
        if(Object.keys(initial).some(field=>JSON.stringify(view.data.settings[field])!==initial[field]))throw error;
        result=await api.write('settings','PATCH',{expectedRev:view.data.configRev,patch});
      }
      view.data.settings=result.settings;view.data.configRev=result.configRev;
      await refresh();
    });
    writing=operation.catch(()=>{});return operation;
  }
  const sync=()=>{
    for(const key of ['quality','html']) {
      const custom=fields[`${key}Period`].value==='custom';
      form.querySelector(`[data-custom="${key}"]`).hidden=!custom;
      fields[`${key}Custom`].disabled=!custom || key==='html' && !fields.htmlAuto.checked;
    }
    form.querySelector('[data-rest-field]').hidden=!fields.restEnabled.checked;
    form.querySelector('[data-html-frequency]').hidden=!fields.htmlAuto.checked;
    form.querySelector('[data-account-hours]').hidden=!fields.accountHoursEnabled.checked;
    const shortMode=fields.detectionMode.value==='short';
    form.querySelector('[data-short-options]').hidden=!shortMode;
    form.querySelector('[data-regular-options]').hidden=shortMode;
    const singleMode=fields.accountMode.value==='single';
    form.querySelector('[data-single-options]').hidden=!singleMode;
    for(const row of form.querySelectorAll('[data-multi-options]'))row.hidden=singleMode;
  };
  const about=form.querySelector('.qo-about'),github=about.querySelector('[data-repository]'),check=about.querySelector('[data-update]');
  const updateStatus=about.querySelector('[data-update-status]');
  function showUpdateStatus(message){updateStatus.textContent=message;updateStatus.hidden=!message;}
  function followGitHub(event,link,target){
    if(self.origin!=='null')return;
    event.preventDefault();
    void api.write('github/open','POST',{target}).catch(()=>{
      showUpdateStatus(t("无法启动系统浏览器。请复制此链接："));
      const address=document.createElement('input');address.className='qo-input';address.readOnly=true;
      address.value=link.href;address.setAttribute('aria-label',t("GitHub 链接"));updateStatus.append(address);address.focus();address.select();
    });
  }
  function renderAbout(settings){
    about.querySelector('[data-repository-name]').textContent=settings.repository;
    github.href=`https://github.com/${settings.repository}`;
    check.title=t("检查插件更新");
  }
  github.onclick=event=>followGitHub(event,github,'project');
  check.onclick=invoke(async()=>{
    if(check.getAttribute('aria-busy')==='true')return;
    playRefresh(check);
    check.setAttribute('aria-busy','true');showUpdateStatus(t("正在检查更新…"));
    try{
      const result=await api.get('updates');
      showUpdateStatus(result.status==='no_release'?t("项目尚无公开发布。"):result.status==='up_to_date'?t("当前版本 {0} 已是最新。", result.installed):t("发现新版本 {0}。", result.latest));
      if(result.status==='update_available'){
        const link=document.createElement('a');link.href=result.releaseUrl;link.textContent=t("查看发布");link.target='_blank';link.rel='noopener noreferrer';
        link.onclick=click=>followGitHub(click,link,'releases');updateStatus.append(' ',link);
      }
    }catch(error){showUpdateStatus(error.message);}
    finally{check.removeAttribute('aria-busy');}
  });
  function renderPeriods(){
    for(const key of ['quality','html']) fields[`${key}Period`].replaceChildren(...periods.map(value=>new Option(formatInterval(value),value)),new Option(t("自定义"),'custom'));
  }
  renderPeriods();
  onLanguageChange(()=>{
    renderedRevision=-1;
    renderPeriods();
    showSetup(setupStateKey);
    showUpdateStatus('');
  });
  const font=fields.fontFamily;
  font.onkeydown=event=>{
    if(event.isComposing)return;
    if(event.key==='Escape')font.value=view.data.settings.fontFamily??'';
    if(event.key==='Enter'){
      event.preventDefault();
      font.blur();
    }
  };
  font.onchange=invoke(async()=>{
    const fontFamily=font.value.trim();
    font.disabled=true;
    try{
      if(fontFamily!==view.data.settings.fontFamily)await persist({fontFamily});
    }finally{
      font.disabled=false;
      font.value=view.data.settings.fontFamily??'';
    }
  });
  fields.language.onchange=invoke(async()=>{
    fields.language.disabled=true;
    try{await persist({language:fields.language.value})}
    finally{
      fields.language.disabled=false;
      fields.language.value=view.data.settings.language??'zh';
    }
  });
  for(const name of ['qualityPeriod','htmlPeriod','restEnabled','htmlAuto']) fields[name].addEventListener('change',sync);
  function render(){
    if(view.page==='settings')renderGroups();
    if(master.checked!==view.data.settings.enabled)master.checked=view.data.settings.enabled;
    if(!master.hasAttribute('data-initialized')){master.disabled=false;master.dataset.initialized='';}
    const label=document.querySelector('[data-master-label]'),text=master.checked?t("已开启"):t("已暂停");
    if(label.textContent!==text)label.textContent=text;
    if(renderedRevision===view.data.configRev) return;
    syncSetupButtons();
    renderedRevision=view.data.configRev;
    const settings=view.data.settings;
    if(document.activeElement!==font)font.value=settings.fontFamily??'';
    fields.language.value=settings.language??'zh';
    fields.tokenUnit.value=settings.tokenUnit??'compact';
    fields.detectionMode.value=settings.monitorEnabled?'short':'regular';
    fields.accountMode.value=settings.singleAccount?'single':'multi';
    region.sync(settings.timeZone??'');
    fields.singleOrder.value=settings.singleOrder??'name';
    renderAbout(settings);
    for(const name of flags) fields[name].checked=settings[name];
    for(const name of hourFields)fields[name].value=settings[name];
    for(const [key,name] of Object.entries(nums)){
      const input=fields[name];
      if(!editing.has(input))input.value=settings[key];
    }
    for(const [index,name] of steps.entries())fields[name].min=String(index?settings[steps[index-1]]:1);
    for(const key of ['quality','html']) {
      const minutes=settings[`${key}Minutes`];fields[`${key}Period`].value=periods.includes(minutes) ? String(minutes):'custom';fields[`${key}Custom`].value=minutes;
    }
    fields.htmlPrompt.value=settings.htmlPrompt;sync();wheels.forEach(wheel=>wheel.sync());
  }
  const savePrompt=invoke(async()=>{clearTimeout(promptTimer);const htmlPrompt=fields.htmlPrompt.value.trim();if(htmlPrompt && htmlPrompt!==view.data.settings.htmlPrompt) await persist({htmlPrompt});});
  fields.htmlPrompt.addEventListener('input',()=>{clearTimeout(promptTimer);promptTimer=setTimeout(savePrompt,250);});
  fields.htmlPrompt.addEventListener('blur',savePrompt);
  form.querySelector('[data-reset-html-prompt]').onclick=()=>{fields.htmlPrompt.value=defaultPrompt;savePrompt();};
  form.onsubmit=event=>event.preventDefault();
  for(const name of flags)fields[name].onchange=invoke(()=>{sync();return persist({[name]:fields[name].checked});});
  for(const name of hourFields)fields[name].onchange=invoke(async()=>{
    if(fields[name].validity.valid)await persist({[name]:fields[name].value});
    else fields[name].value=view.data.settings[name];
  });
  const editing=new Map();
  function saveNumber(input,name){
    let timer;
    const commit=invoke(async()=>{
      clearTimeout(timer);
      const value=input.valueAsNumber;
      if(input.disabled || !input.value || !input.validity.valid || !Number.isSafeInteger(value)){
        editing.delete(input);return;
      }
      const pending=Symbol();
      editing.set(input,pending);
      try{await persist({[name]:value});}
      finally{
        if(editing.get(input)===pending){
          editing.delete(input);
          if(nums[name] && input.valueAsNumber!==view.data.settings[name]){
            input.value=view.data.settings[name];wheels.forEach(wheel=>wheel.sync());
          }
        }
      }
    });
    input.addEventListener('input',()=>{editing.set(input,null);clearTimeout(timer);timer=setTimeout(commit,550);});
    input.addEventListener('change',commit);
  }
  for(const [setting,name] of Object.entries(nums))saveNumber(fields[name],setting);
  fields.singleOrder.onchange=invoke(()=>persist({singleOrder:fields.singleOrder.value}));
  fields.tokenUnit.onchange=invoke(async()=>{
    fields.tokenUnit.disabled=true;
    try{await persist({tokenUnit:fields.tokenUnit.value});}
    finally{
      fields.tokenUnit.disabled=false;
      fields.tokenUnit.value=view.data.settings.tokenUnit??'compact';
    }
  });
  fields.detectionMode.onchange=invoke(async()=>{
    fields.detectionMode.disabled=true;
    sync();
    try{await persist({monitorEnabled:fields.detectionMode.value==='short'});}
    finally{
      fields.detectionMode.disabled=false;
      fields.detectionMode.value=view.data.settings.monitorEnabled?'short':'regular';
      sync();
    }
  });
  fields.accountMode.onchange=invoke(()=>{sync();return persist({singleAccount:fields.accountMode.value==='single'});});
  for(const name of ['detectionConcurrency','htmlConcurrency','unknownRetryMinutes','importCooldownMinutes','minimumRestMinutes','fingerprintConfidence','monitorSeconds','cialloSeconds',...steps])fields[name].onblur=()=>{
    if(fields[name].validity.valid)return;
    fields[name].value=view.data.settings[name];wheels.forEach(wheel=>wheel.sync());
    if(name!=='lastRestMinutes')notify(t("{0}须为 {1} 至 {2} 的整数。", fields[name].labels[0].textContent, fields[name].min, fields[name].max));
  };
  for(const mode of ['quality','html']){
    const picker=fields[`${mode}Period`],custom=fields[`${mode}Custom`],name=`${mode}Minutes`;
    picker.onchange=invoke(()=>persist({[name]:Number(picker.value==='custom'?custom.value:picker.value)}));
    saveNumber(custom,name);
  }
  return {render,async load(){region.load();await Promise.all([readTicketStatus(),loadBank()]);}};
}
