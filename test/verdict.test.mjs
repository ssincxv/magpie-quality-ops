import { expect, test } from 'bun:test';
import vectors from './support/vectors.json';
import { decideRound, admitsProbe } from '../src/domain/verdict.mjs';

test('所有检测项排列和七种结果组合满足判定优先级、隔离互斥与顺序无关性',()=>{
  const outcomes=['pass','fail','limit','unknown','model_unavailable','not_sent','gate_closed'];
  const methods=['probe','candy','fingerprint'];
  let checked=0;
  function visit(items,values){
    if(items.length){
      for(const before of ['healthy','pending','degraded'])for(const direct of [true,false])for(const retryProbe of [true,false]){
        const options={direct,retryProbe};
        const {evidence,...decision}=decideRound(before,items,values,options);
        const reversed=decideRound(before,items.slice().reverse(),values.slice().reverse(),options);
        const {category,holdsToAdd,holdsToRelease,afterQuality}=decision;
        expect(reversed).toEqual({...decision,evidence:evidence.slice().reverse()});
        expect(category==='fail').toBe(direct && values.includes('fail'));
        expect(category==='pass').toBe(direct && values.includes('pass') && !values.includes('fail') && !values.includes('limit'));
        expect(holdsToAdd.includes('limit')).toBe(values.includes('limit'));
        expect(holdsToAdd.some(hold=>holdsToRelease.includes(hold))).toBe(false);
        if(!direct)expect(afterQuality).toBe(before);
        if(category==='fail')expect(afterQuality).toBe('degraded');
        if(category==='pass')expect(afterQuality).toBe('healthy');
        checked++;
      }
    }
    for(const method of methods)if(!items.includes(method)){
      for(const outcome of outcomes)visit([...items,method],[...values,outcome]);
    }
  }
  visit([],[]);
  expect(checked).toBe(12*(3*7+6*7**2+6*7**3));
});

for (const row of vectors.rounds) {
  test(row.id, () => {
    const result = decideRound(row.before, row.items, row.outcomes);
    expect([result.category, result.afterQuality, result.holdsToAdd]).toEqual(row.want);
  });
}
for (const adapter of vectors.probeAdmission) {
  test(adapter.id, () => expect(admitsProbe(adapter)).toBe(adapter.admit));
}
