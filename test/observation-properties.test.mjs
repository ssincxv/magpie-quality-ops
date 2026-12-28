import {expect,test} from 'bun:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore} from '../src/db/open.mjs';
import {syncAccounts} from '../src/db/catalog.mjs';
import {observeCycle} from '../src/db/quality-cycle.mjs';
import {FakeHost} from './support/fakes.mjs';

test('穷举四次观察结果：失败计数等于独立失败桶，单项通过或阈值可退出',()=>{
  const db=openStore(':memory:');
  try{
    syncAccounts(db,new FakeHost().rows,'lab');
    const read=db.query('SELECT failures FROM quality_observations WHERE account_key=?');
    const outcomes=['fail','limit','unknown','single','pass'];
    const original={quality:'healthy',rest_until:null};
    for(const threshold of [2,3,4])for(let sequence=0;sequence<outcomes.length**4;sequence++){
      db.exec('DELETE FROM quality_observations');
      const plan={probe:true,candy:true,qualityMinutes:2,observationMinutes:1,observationFailureBuckets:threshold};
      const apply=(outcome,minute)=>observeCycle(db,'A',plan,{
        category:outcome==='single'?'pass':outcome,
        evidence:outcome==='pass'?[{item:'probe',outcome:'pass'},{item:'candy',outcome:'pass'}]:[{item:'probe',outcome:outcome==='single'?'pass':outcome}],
      },minute*60000,original);
      apply('fail',0);
      const buckets=new Set([0]);
      for(let minute=1;minute<=4;minute++){
        const outcome=outcomes[Math.floor(sequence/outcomes.length**(minute-1))%outcomes.length];
        const result=apply(outcome,minute);
        if(outcome==='fail')buckets.add(Math.floor(minute/2));
        if(outcome==='pass' || outcome==='single' || buckets.size>=threshold){
          expect(result).toBeNull();expect(read.get('A')).toBeNull();break;
        }
        expect(result?.observing).toBe(true);
        expect(read.get('A').failures).toBe(buckets.size);
      }
    }
  }finally{db.close();}
});

test('完成时钟回拨时，首次出现的较早失败桶仍计数且重复桶不加计',()=>{
  const db=openStore(':memory:');
  try{
    syncAccounts(db,new FakeHost().rows,'lab');
    const plan={probe:true,qualityMinutes:1,observationMinutes:1,observationFailureBuckets:5};
    const original={quality:'healthy',rest_until:null};
    for(let sequence=0;sequence<5**4;sequence++){
      const buckets=[0,...Array.from({length:4},(_,index)=>Math.floor(sequence/5**index)%5-1)];
      db.exec('DELETE FROM quality_observations');
      const model=new Set();
      for(const bucket of buckets){
        observeCycle(db,'A',plan,{category:'fail',evidence:[]},120000+bucket*60000,original);
        model.add(Math.max(0,bucket));
        expect(db.query("SELECT failures,last_bucket FROM quality_observations WHERE account_key='A'").get())
          .toEqual({failures:model.size,last_bucket:Math.max(...model)});
      }
    }
  }finally{db.close();}
});

test('观察桶跨重启去重；旧库保留计数和未知历史桶的保守边界',()=>{
  const path=join(mkdtempSync(join(tmpdir(),'quality-rollback-')),'quality.sqlite');
  let db=openStore(path);
  const started=600000,minute=60000;
  const plan={probe:true,qualityMinutes:1,observationMinutes:1,observationFailureBuckets:5};
  const fail=(key,bucket)=>observeCycle(db,key,plan,{category:'fail',evidence:[]},started+bucket*minute,{quality:'healthy',rest_until:null});
  const read=key=>db.query('SELECT failures,last_bucket,next_at FROM quality_observations WHERE account_key=?').get(key);
  try{
    syncAccounts(db,new FakeHost().rows,'lab');
    db.exec('ALTER TABLE quality_observations DROP COLUMN bucket_state');
    db.query('INSERT INTO quality_observations VALUES (?,?,?,?,?,?)').run('A',started,minute,4,2,started+5*minute);
    db.close();db=openStore(path);
    expect(read('A')).toEqual({failures:2,last_bucket:4,next_at:started+5*minute});
    fail('A',2);fail('A',4);fail('A',5);
    expect(read('A').failures).toBe(3);
    fail('B',0);fail('B',3);fail('B',1);
    db.close();db=openStore(path);
    for(const bucket of [3,0,1])fail('B',bucket);
    expect(read('B').failures).toBe(3);
    fail('B',2);expect(read('B').failures).toBe(4);
    expect(fail('B',4)).toBeNull();expect(read('B')).toBeNull();
    fail('B',0);expect(read('B').failures).toBe(1);
  }finally{db.close();}
});
