export const efforts = ['none','minimal','low','medium','high','xhigh','max','ultra'];
export const intervals = [1,2,5,10,20,30,60,120,180,360,720,1440];
export const maxDetectionConcurrency = 32;
export const defaultRepository = 'ssincxv/magpie-quality-ops';
export const defaults = Object.freeze({
  language:'zh', fontFamily:'', tokenUnit:'compact',
  warmFive:true, warmWeek:true,
  monitorEnabled:false, monitorSeconds:60, cialloSeconds:3600,
  enabled:true, ungroupedEnabled:true, singleAccount:false, singleOrder:'name', singleQueue:[], minimumRestMinutes:15,
  planProfiles:Object.freeze({}), model:null, effort:null, customModels:[], probe:true, candy:true, fingerprint:false, fingerprintConfidence:95, qualityMinutes:30, detectionConcurrency:2,
  htmlAuto:true, htmlMinutes:360, htmlConcurrency:2, htmlPrompt:'创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试',
  restEnabled:true, restMinutes:20, quotaProtection:true, imageDays:7, imageLimit:10, newRule401:6, ...{['trigger'+'5xx']:true},repository:defaultRepository,timeZone:'',
  importCooldownMinutes:0, accountHoursEnabled:false, accountHoursStart:'09:00', accountHoursEnd:'23:00',
  secondRestMinutes:180,thirdRestMinutes:720,lastRestMinutes:1440,unknownRetryMinutes:5,
  observationMinutes:1, observationFailureBuckets:2,
});

function validTimeZone(value){
  if(typeof value!=='string' || (value!=='' && value!=='UTC' && !/^[a-zA-Z_]+(?:\/[a-zA-Z0-9_+\-]+)+$/.test(value)))return false;
  try {new Intl.DateTimeFormat('en',{timeZone:value||undefined});return true;}
  catch {return false;}
}

const isModel = value => typeof value === 'string' && value.length<=128 && /^[a-zA-Z0-9][\w.:+-]*(?:\/[\w.:+-]+)*$/.test(value) && !value.split('/').includes('..');
export function tierKey(value){
  const key=typeof value==='string'?value.trim().toLowerCase().replace(/^pro[ _-]+([0-9]+)$/,'pro$1'):'';
  return /^[\p{L}\p{N}][\p{L}\p{N} ._+:-]{0,127}$/u.test(key)?key:'';
}

function validProfiles(profiles){
  return profiles && typeof profiles==='object' && !Array.isArray(profiles) && Object.entries(profiles).every(([name,profile])=>
    name && tierKey(name)===name && profile && Object.keys(profile).length===5 && isModel(profile.model) && efforts.includes(profile.effort) &&
    ['probe','candy','fingerprint'].every(item=>typeof profile[item]==='boolean'));
}

export function validateSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('invalid_settings');
  for (const [field, value] of Object.entries(patch)) {
    let valid = Object.hasOwn(defaults, field);
    if(field==='planProfiles')valid=validProfiles(value);
    else if(field==='singleOrder')valid=['name','five','week','manual'].includes(value);
    else if(field==='singleQueue')valid=Array.isArray(value) && new Set(value).size===value.length && value.every(key=>typeof key==='string' && key.length>0 && key.length<=256);
    else if (field === 'model') valid = value === null || isModel(value);
    else if (field === 'effort') valid = value === null || efforts.includes(value);
    else if (field === 'customModels') valid = Array.isArray(value) && value.every(isModel) && new Set(value).size === value.length;
    else if (field === 'fingerprintConfidence') valid = Number.isInteger(value) && value>=50 && value<=100;
    else if (field === 'htmlPrompt') valid = typeof value === 'string' && !!value.trim() && value.length <= 3000;
    else if (field === 'timeZone') valid = validTimeZone(value);
    else if (field === 'language') valid = ['zh','en','ja'].includes(value);
    else if (field === 'fontFamily') valid = typeof value==='string' && value.length<=100 && value===value.trim() && !/[\p{Cc}{};]/u.test(value);
    else if (field === 'tokenUnit') valid = ['compact','yi'].includes(value);
    else if (field === 'monitorSeconds' || field === 'cialloSeconds') valid = Number.isInteger(value) && value>=60 && value<=86400;
    else if (field === 'accountHoursStart' || field === 'accountHoursEnd') valid = typeof value==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
    else if (field === 'repository') valid = false;
    else if (field === 'detectionConcurrency' || field === 'htmlConcurrency') valid = Number.isSafeInteger(value) && value >= 1 && value <= maxDetectionConcurrency;
    else if (['observationMinutes','observationFailureBuckets'].includes(field)) valid = Number.isSafeInteger(value) && value >= 1 && value <= 60;
    else if (typeof defaults[field] === 'boolean') valid = typeof value === 'boolean';
    else if (typeof defaults[field] === 'number') {
      const minimum = ['newRule401','importCooldownMinutes'].includes(field) ? 0 : 1;
      const maximum = field === 'newRule401' ? 100 : ['restMinutes','secondRestMinutes','thirdRestMinutes','lastRestMinutes','unknownRetryMinutes','minimumRestMinutes','importCooldownMinutes'].includes(field) ? 10080 : 2147483647;
      valid = Number.isSafeInteger(value) && value >= minimum && value <= maximum;
    }
    if (!valid) throw Error(`invalid_setting:${field}`);
  }
  return patch;
}

export function editableModels(accounts, custom = []) {
  const shared = accounts[0]?.models.filter(model => accounts.every(account => account.models.some(entry => entry.id === model.id))) ?? [];
  return [...new Set([...shared.map(model => model.id), ...custom])];
}

export function resolveEffort(model, accounts) {
  if (!model) return [];
  const known = accounts.map(account => account.models.find(entry => entry.id === model)).filter(Boolean);
  const candidates = known[0]?.levels ?? efforts;
  return candidates.filter(level => known.every(entry => entry.levels.includes(level)));
}

export function modelIssue(settings, account) {
  if (!settings.model || !settings.effort) return 'model_not_selected';
  const entry = account.models.find(model => model.id === settings.model);
  if (!entry) return !settings.profileActive && settings.customModels.includes(settings.model) ? null : 'model_unavailable';
  return entry.levels.includes(settings.effort) ? null : 'effort_unavailable';
}

export function suggestedModel(accounts) {
  const shared=editableModels(accounts);
  const candidates=shared.includes('gpt-6-astra') ? ['gpt-6-astra',...shared.filter(id=>id!=='gpt-6-astra')] : shared;
  for(const model of candidates){
    const supported=resolveEffort(model,accounts);
    if(supported.length)return {model,effort:supported.includes('medium')?'medium':supported[0]};
  }
  return {model:null,effort:null};
}
