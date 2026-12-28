import {expect,test} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getSettings,saveSettings,syncAccounts} from '../src/db/catalog.mjs';
import {readCap,setCap} from '../src/db/stability.mjs';
import {FakeHost} from './support/fakes.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('新库只存各账号的固定上限，拒绝无效值及已移除的设置',()=>{
  const db=openStore(':memory:');
  try{
    syncAccounts(db,new FakeHost().rows,'lab');
    expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'stability_%'").all()).toEqual([{name:'stability_caps'}]);
    for(const field of ['autoUsageCap','usageCapDecreaseWindows','usageCapIncreaseWindows']){
      expect(getSettings(db)).not.toHaveProperty(field);
      expect(()=>saveSettings(db,appState(db).config_rev,{[field]:field==='autoUsageCap'?true:3})).toThrow('invalid_setting:'+field);
    }
    expect(readCap(db,'A')).toBeNull();
    expect(()=>setCap(db,'missing',50,10)).toThrow('account_unavailable');
    for(const cap of [1,85,100])expect(setCap(db,'A',cap,10)).toMatchObject({cap,source:'manual'});
    for(const cap of [0,101,12.5,'40',null])expect(()=>setCap(db,'A',cap,20)).toThrow('invalid_usage_cap');
    expect(readCap(db,'A').cap).toBe(100);
    expect(readCap(db,'B')).toBeNull();
  }finally{db.close()}
});

test('升级保留旧上限，忽略旧设置，手动覆盖后重启仍有效',()=>{
  const directory=mkdtempSync(join(tmpdir(),'quality-caps-'));
  const path=join(directory,'test.sqlite');
  let db=openStore(path);
  try{
    syncAccounts(db,new FakeHost().rows,'lab');
    const old={autoUsageCap:true,usageCapDecreaseWindows:3,usageCapIncreaseWindows:5};
    db.query('UPDATE app_state SET settings_json=?').run(JSON.stringify({...getSettings(db),...old}));
    db.exec("INSERT INTO stability_caps VALUES ('A',70,'auto',0,123,'recurrent_recovery')");
    setCap(db,'B',85,10);
    db.close();db=openStore(path);
    for(const key of Object.keys(old))expect(getSettings(db)).not.toHaveProperty(key);
    expect(readCap(db,'A').cap).toBe(70);
    expect(readCap(db,'B').cap).toBe(85);
    saveSettings(db,appState(db).config_rev,{language:'ja'});
    for(const key of Object.keys(old))expect(JSON.parse(appState(db).settings_json)).not.toHaveProperty(key);
    setCap(db,'A',95,20);
    db.close();db=openStore(path);
    expect(readCap(db,'A')).toMatchObject({cap:95,source:'manual',manual_at:20,adjusted_window:null});
    expect(readCap(db,'B').cap).toBe(85);
  }finally{db.close();rmSync(directory,{recursive:true,force:true})}
});
