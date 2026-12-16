import {expect,test} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {syncAccounts} from '../src/db/catalog.mjs';
import {noteExposure,noteStability,readCap,setCap} from '../src/db/stability.mjs';
import {FakeHost} from './support/fakes.mjs';

test('只用有实载的独立窗口降额，手动改值后不复用旧证据',()=>{
  const db=openStore(':memory:');
  try{
    syncAccounts(db,new FakeHost().rows,'lab');
    const base=Date.UTC(2026,0,1),hour=3600000;
    const incident=(index,exposed=true,autoUsageCap=true,usageCapDecreaseWindows=3)=>{
      const started=base+index*5*hour,windowEnd=started+hour;
      const quota={five:{used:75,resetAt:windowEnd},report:{readAt:started-1000}};
      if(exposed)noteExposure(db,'A',quota,started-1);
      const context={load:1,model:'gpt-test'};
      noteStability(db,'A',quota,'first_failure',context,started,started+1000,{autoUsageCap,usageCapDecreaseWindows});
      noteStability(db,'A',quota,'recovered',context,started+2000,started+3000,{autoUsageCap,usageCapDecreaseWindows});
    };
    incident(0,false);incident(1);incident(2);
    expect(readCap(db,'A')).toBeNull();
    incident(3);
    expect(readCap(db,'A')).toMatchObject({cap:73,source:'auto'});
    setCap(db,'A',85,base+16*hour);
    incident(4,false);incident(5,true,false);incident(6,true,false);incident(7,true,false);
    expect(readCap(db,'A')).toMatchObject({cap:85,source:'manual'});
    incident(8,true,true,5);
    expect(readCap(db,'A')).toMatchObject({cap:85,source:'manual'});
    incident(9,true,true,5);
    expect(readCap(db,'A')).toMatchObject({cap:73,source:'auto'});
  }finally{db.close();}
});

test('升额以相容且已结束的实载窗口为单位，每个当前窗口只升一次',()=>{
  const db=openStore(':memory:');
  try{
    syncAccounts(db,new FakeHost().rows,'lab');
    const base=Date.UTC(2026,0,1),hour=3600000,context={load:1,model:'gpt-test'};
    for(const defect of ['none','failed','model','load','sparse','unexposed','low','oldManualEvidence']){
      db.exec('DELETE FROM stability_caps; DELETE FROM stability_samples; DELETE FROM stability_exposure');
      db.query("INSERT INTO stability_caps VALUES ('A',70,'auto',?,NULL,'recurrent_recovery')").run(defect==='oldManualEvidence'?base+hour:base-1);
      for(let index=0;index<=5;index++){
        const started=base+index*5*hour,resetAt=started+hour,variant=index===0?defect:'none';
        const quota={five:{used:variant==='low'?67:73,resetAt},report:{readAt:started-1000}};
        const sample={load:variant==='load'?2:context.load,model:variant==='model'?'different':context.model};
        const requests=variant==='unexposed'?0:variant==='sparse'?2:3;
        for(let request=1;request<=requests;request++)noteExposure(db,'A',quota,started-request);
        if(variant==='failed')noteStability(db,'A',quota,'first_failure',sample,started,started+1000);
        for(const offset of [2000,4000,6000])noteStability(db,'A',quota,'healthy',sample,started+offset-10,started+offset);
        expect(readCap(db,'A').cap).toBe(index===5 && defect==='none'?71:70);
      }
    }
  }finally{db.close();}
});
