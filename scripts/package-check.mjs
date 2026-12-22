import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';

export function checkPackage(directory=fileURLToPath(new URL('../',import.meta.url))) {
  const pkg=JSON.parse(readFileSync(join(directory,'package.json'),'utf8'));
  assert.equal(pkg.name,'magpie-quality-ops');
  assert.equal(pkg.license,'MIT');
  const files=[pkg.main,pkg.magpie.page.file,pkg.magpie.page.icon,'bun.lock','README.md','LICENSE','THIRD-PARTY-NOTICES.md','ui/index.html','ui/app.js',
    'src/db/001.sql','src/render/worker.mjs','src/host/html-stream.mjs','scripts/authorize.mjs','scripts/inspect-host.mjs','scripts/verify-host.mjs','scripts/verify-magpie-page.mjs',
    'ui/refresh-v2.svg','ui/refresh-v2.js','ui/UseAnimations-LICENSE.txt'];
  files.push('ui/run-progress.js','ui/monitor-glyphs.png','ui/progress-fill.png','src/db/progress.mjs','src/runtime/quality-recovery.mjs','src/render/animated-webp.mjs','ui/region-settings.js','ui/zone.tab');
  files.push('ui/reset-motion.js','ui/reset-card-foil.png','ui/seat-tune.png','ui/history-delete-icon.png');
  files.push('src/db/quality-cycle.mjs','src/domain/account-schedule.mjs','src/runtime/account-hours.mjs','ui/accounts.js','ui/settings.js','page/boot.js');
  files.push('node_modules/playwright-core/LICENSE','node_modules/playwright-core/NOTICE');
  files.push('ui/fingerprint-settings.js','ui/fingerprint-actions.png','src/domain/fingerprint.mjs','node_modules/lmfpd-sdk/index.js','node_modules/lmfpd-data/bundle.json');
  files.push(pkg.magpie.hooks,pkg.magpie.middleware);
  files.push('ui/i18n.js','ui/messages.js');
  const bank=JSON.parse(readFileSync(join(directory,'node_modules/lmfpd-data/bundle.json'),'utf8'));
  for(const part of bank.files['shared_detector.bin'].parts)files.push(join('node_modules/lmfpd-data/chunks',part));
  for(const file of files) assert.ok(existsSync(join(directory,file)),`交付文件缺失 ${file}`);
  for(const file of ['src/db/002.sql','src/db/003.sql','src/host/ticket-probe.mjs','ui/account-list.js','ui/group-settings.js','ui/group-actions.js'])assert.ok(existsSync(join(directory,file)),`交付文件缺失 ${file}`);
  for(const [name,version] of Object.entries(pkg.dependencies)){
    assert.equal(version,JSON.parse(readFileSync(join(directory,'node_modules',name,'package.json'),'utf8')).version);
  }
  const html=readFileSync(join(directory,'ui/index.html'),'utf8');
  assert.ok(html.includes(`v${pkg.version}`));
  assert.ok(!html.includes('示例数据'));
  return {name:pkg.name,version:pkg.version,requiredFiles:files.length};
}
if(import.meta.main) console.log(JSON.stringify(checkPackage()));
