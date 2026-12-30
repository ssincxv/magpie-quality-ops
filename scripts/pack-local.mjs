import {cpSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {checkPackage,checkRuntime} from './package-check.mjs';

const source=fileURLToPath(new URL('../',import.meta.url));
const destination=resolve(process.argv[2]??'.');
checkPackage(source);
const manifest=JSON.parse(readFileSync(join(source,'package.json'),'utf8'));
const staging=mkdtempSync(join(tmpdir(),'quality-pack-'));
try{
  for(const file of ['README.md',...manifest.files.filter(name=>!name.startsWith('!'))]){
    cpSync(join(source,file),join(staging,file),{recursive:true});
  }
  manifest.bundledDependencies=Object.keys(manifest.dependencies);
  for(const name of manifest.bundledDependencies){
    const dependency=join('node_modules',name);
    cpSync(join(source,dependency),join(staging,dependency),{recursive:true,dereference:true});
  }
  writeFileSync(join(staging,'package.json'),JSON.stringify(manifest,null,2));
  checkPackage(staging);
  await checkRuntime(staging);
  const args=['pack','--offline','--ignore-scripts','--loglevel=error','--cache',join(staging,'.cache'),'--pack-destination',destination];
  const options={cwd:staging,stdio:'inherit'};
  if(process.platform==='win32'){
    const npm=join(dirname(Bun.which('npm.cmd')),'node_modules/npm/bin/npm-cli.js');
    execFileSync('node',[npm,...args],options);
  }else execFileSync('npm',args,options);
}finally{
  rmSync(staging,{recursive:true,force:true});
}
