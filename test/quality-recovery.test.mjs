import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {getSettings,saveSettings,appState} from '../src/db/catalog.mjs';

test('旧动态配置升级为普通模式，首次开启需显式设置',()=>{
  const db=openStore(':memory:');
  try{
    db.query('UPDATE app_state SET settings_json=?').run(JSON.stringify({dynamicWindow:true,coldStartCount:3,idleMinutes:5,recoveryMinutes:60}));
    const settings=getSettings(db);
    expect(settings).toMatchObject({singleAccount:false,singleOrder:'name',singleQueue:[],minimumRestMinutes:15});
    expect(settings).not.toHaveProperty('dynamicWindow');
    for(const patch of [{singleQueue:['A','A']},{singleOrder:'random'},{minimumRestMinutes:0}]){
      expect(()=>saveSettings(db,appState(db).config_rev,patch)).toThrow();
    }
  }finally{db.close();}
});
