import {isDeepStrictEqual} from 'node:util';

export function matchReply(kind,reply){
  const text=reply?.outcome==='completed' && typeof reply.text==='string'?reply.text.trim():'';
  if(!text)return null;
  if(kind==='dog')return /^(?:(?:大狗)+叫|大狗大狗|大狗狗+叫)$/.test(text.replace(/[\s，,。.!！~～、]/gu,''));
  return /^ciallo[!！~～ \t]*[(（](?:∠・ω[<＜][ \t]*[)）]⌒[☆★]|(?:≧▽≦|\^_\^)[)）])(?:[ \t]+hello)?[!！~～。.…]*$/i.test(text);
}

export const grade=score=>score===null?null:score>=85?'A':score>=70?'B':score>=50?'C':'D';
export function summarize(samples){
  const ciallo=samples.find(row=>row.kind==='ciallo' && row.hit!==null)?.hit??null;
  let hits=0,valid=0,replies=0,total=0,elapsed=0;
  for(const row of samples){
    total++;
    if(row.hit===null)continue;
    replies++;elapsed+=row.ms;
    if(row.kind==='dog'){
      hits+=Number(row.hit);
      if(++valid===20)break;
    }
  }
  const latency=replies?Math.round(elapsed/replies):null;
  const speed=Math.max(0,Math.min(1,(10000-latency)/7000));
  const base=valid?60*hits/valid+10*replies/total+10*speed:0;
  const score=valid?Math.round(ciallo===null?base/0.8:base+20*ciallo):null;
  return {hits,valid,total,replies,latency,ciallo,score,grade:grade(score)};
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
