import {isDeepStrictEqual} from 'node:util';

export function matchReply(kind,reply){
  const text=reply?.outcome==='completed' && typeof reply.text==='string'?reply.text.trim():'';
  if(!text)return null;
  if(kind==='dog')return /^(?:叮咚鸡)?(?:大狗大狗|(?:(?:大狗)+狗*叫)+)汪*$/u.test(text.replace(/[\s，,。.!！~～、*_🐶🐕🎵]/gu,''));
  return /^ciallo[!！~～ \t]*[(（](?:∠・ω[<＜][ \t]*[)）]⌒[☆★]|(?:≧▽≦|\^_\^)[)）])(?:[ \t]+hello)?[!！~～。.…]*$/i.test(text);
}

export const grade=score=>score===null?null:score>=85?'A':score>=70?'B':score>=50?'C':'D';
const weights={logic:30,math:25,instruction:20,json:15,dog:5,ciallo:5};
const core=['logic','math','instruction','json'];

export function shortQuestion(kind,samples,auto=true){
  if(kind==='mix'){
    const pool=auto?[...core,'dog']:core;
    const recent=samples.filter(row=>row.auto===auto && pool.includes(row.kind)).slice(0,pool.length-1);
    const choices=pool.filter(name=>!recent.some(row=>row.kind===name));
    kind=auto && !recent.length?'dog':choices[Math.floor(Math.random()*choices.length)];
  }
  if(kind==='dog' || kind==='ciallo')return {kind,prompt:kind==='dog'?'叮咚鸡':'ciallo'};
  const number=()=>10+Math.floor(Math.random()*80);
  const first=number(),second=number(),third=number();
  const digits=String(first)+second+third;
  const [prompt,answer]={
    logic:['若 '+first+' 大于 '+second+'，返回两者之差，否则返回 '+third+'。',first>second?first-second:third],
    math:['计算 '+first+' + '+second+' × '+third+'。',first+second*third],
    instruction:['将字符串 '+digits+' 逐字符逆序，返回 JSON 字符串，保留前导零。',digits.split('').reverse().join('')],
    json:['将 '+first+' 和 '+second+' 依次写入对象的 first 和 second 字段，值为整数，不要其他字段。',{first,second}]
  }[kind];
  return {kind,prompt,answer};
}

export function evaluateShort(item,reply){
  const text=reply?.outcome==='completed' && typeof reply.text==='string'?reply.text.trim():'';
  const expected=JSON.stringify(item.answer);
  const result=!text?null:expected?checkAnswer(text,item.answer):matchReply(item.kind,reply);
  const reason=!text?'empty':result===null?'format':result?'match':expected?'wrong':'pattern';
  const safe=text.length<=96 && (expected?/^(?:-?\d{1,6}|"\d{1,6}"|\{\s*"(?:first|second)"\s*:\s*\d{1,2}\s*,\s*"(?:first|second)"\s*:\s*\d{1,2}\s*\})$/.test(text):
    /^(?:ciallo|hello|[叮咚鸡大小狗猫叫汪喵不是，。！、\s,.!*_🐶🐕🎵~～()（）∠・ω<＜⌒☆★≧▽≦^])+$/iu.test(text));
  return {hit:text?Number(result===true):null,reason,prompt:item.prompt,expected,preview:safe?text:null};
}

export function summarize(samples){
  const counts=Object.fromEntries(Object.keys(weights).map(kind=>[kind,{valid:0,hits:0}]));
  let replies=0,elapsed=0;
  for(const row of samples){
    if(row.hit===null)continue;
    replies++;elapsed+=row.ms;
    const count=counts[row.kind];
    if(count && count.valid<20){count.valid++;count.hits+=Number(row.hit);}
  }
  const depth=Math.min(...core.map(kind=>counts[kind].valid));
  let points=0,weight=0;
  for(const [kind,count] of Object.entries(counts))if(count.valid){
    points+=weights[kind]*count.hits/count.valid;weight+=weights[kind];
  }
  const score=depth<2?null:Math.round(100*points/weight);
  return {...counts.dog,counts,depth,total:samples.length,replies,latency:replies?Math.round(elapsed/replies):null,
    ciallo:samples.find(row=>row.kind==='ciallo' && row.hit!==null)?.hit??null,score,grade:grade(score)};
}

export function checkAnswer(text,answer){
  try{return isDeepStrictEqual(JSON.parse(text),answer);}catch{return null;}
}

export const correct=(text,answer)=>checkAnswer(text,answer)===true;

export function questions(){
  const deck=[];
  const random=max=>Math.floor(Math.random()*max);
  for(let round=1;round<=4;round++){
    const values=Array.from({length:8+round},()=>random(90)+10);
    const data=JSON.stringify(values),mod=round+2;
    const sorted=[...values].sort((left,right)=>left-right);
    const counts=Array(mod).fill(0);
    for(const value of values)counts[value%mod]++;
    const state=values.reduce((sum,value)=>(sum*mod+value)%101,0);
    deck.push(
      {prompt:data+' 按升序排列后，取从第 1 项开始的所有奇数位置，返回数组。',answer:sorted.filter((value,index)=>index%2===0)},
      {prompt:data+' 每项除以 '+mod+'，按余数从 0 到 '+(mod-1)+' 的顺序返回各余数出现次数的数组。',answer:counts},
      {prompt:data+' 从左向右，初值为 0，每步将当前值乘以 '+mod+' 再加此项后对 101 取余。返回最终整数。',answer:state},
      {prompt:data+' 返回对象，min 是最小值，max 是最大值，sum 是所有偶数的和。',answer:{min:sorted[0],max:sorted.at(-1),sum:values.reduce((sum,value)=>sum+(value%2?0:value),0)}},
      {prompt:data+' 删除小于 '+(30+round*5)+' 的项，然后逆序返回剩余数组，保留重复项。',answer:values.filter(value=>value>=30+round*5).reverse()}
    );
  }
  for(let index=deck.length-1;index>0;index--){
    const swap=random(index+1);
    [deck[index],deck[swap]]=[deck[swap],deck[index]];
  }
  return deck;
}
