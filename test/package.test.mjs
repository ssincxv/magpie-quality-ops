import {test,expect} from 'bun:test';
import {mkdtempSync,cpSync,rmSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {checkPackage} from '../scripts/package-check.mjs';
import manifest from '../package.json' with {type:'json'};

test('package validation rejects missing runtime and page files',()=>{
  const directory=mkdtempSync(join(tmpdir(),'quality-package-test-'));
  try{
    const files=['README.md','package.json',...manifest.files.filter(name=>!name.startsWith('!')),
      ...Object.keys(manifest.dependencies).map(name=>'node_modules/'+name)];
    for(const file of files)cpSync(file,join(directory,file),{recursive:true,dereference:true});
    expect(checkPackage(directory).version).toBe(manifest.version);
    const project=new Bun.Glob('**/*');
    const names=[...project.scanSync({cwd:directory,onlyFiles:true})].map(name=>name.replaceAll(String.fromCharCode(92),'/'))
      .filter(name=>!name.startsWith('node_modules/') && !manifest.files.includes('!'+name));
    expect(names).toContain('src/runtime/engine.mjs');
    expect(names).toContain('ui/style.css');
    for(const name of names){
      const file=join(directory,name);
      renameSync(file,file+'.missing');
      try{expect(()=>checkPackage(directory),name).toThrow();}
      finally{renameSync(file+'.missing',file);}
    }
  }finally{rmSync(directory,{recursive:true,force:true});}
});
