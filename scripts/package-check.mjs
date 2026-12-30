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
  files.push('src/runtime/single-account.mjs','ui/geist-latin-wght-normal.woff2','ui/Geist-LICENSE.txt');
  files.push('node_modules/playwright-core/LICENSE','node_modules/playwright-core/NOTICE');
  files.push('ui/fingerprint-settings.js','ui/fingerprint-actions.png','src/domain/fingerprint.mjs','node_modules/lmfpd-sdk/index.js','node_modules/lmfpd-data/bundle.json');
  files.push(pkg.magpie.hooks,pkg.magpie.middleware);
  files.push('ui/i18n.js','ui/messages.js');
  files.push('STABILITY.md');
  files.push('src/domain/monitor.mjs','src/runtime/monitor.mjs','ui/monitor.js');
  files.push('ui/monitor-dog.png','ui/monitor-ciallo.png','ui/probe-score.png');
  files.push('scripts/package-check.mjs','scripts/pack-local.mjs','src/db/catalog.mjs','src/db/groups.mjs');
  files.push('src/db/migrate.mjs','src/db/open.mjs','src/db/records.mjs','src/db/stability.mjs');
  files.push('src/domain/candy.mjs','src/domain/oauth401.mjs','src/domain/settings.mjs','src/domain/verdict.mjs');
  files.push('src/host/account-activity.mjs','src/host/accounts.mjs','src/host/detection-session.mjs','src/host/eligibility.mjs');
  files.push('src/db/quota-trials.mjs','src/host/magpie.mjs','src/host/quota-estimates.mjs','src/host/releases.mjs','src/host/ticket-setup.mjs');
  files.push('src/http/admission.mjs','src/http/application.mjs','src/http/page-access.mjs','src/http/routes.mjs');
  files.push('src/http/service.mjs','src/http/session.mjs','src/render/capture.mjs','src/runtime/actions.mjs');
  files.push('src/runtime/detect.mjs','src/runtime/engine.mjs','src/runtime/events.mjs','src/runtime/gateway-key.mjs');
  files.push('src/runtime/paths.mjs','src/runtime/queue.mjs','src/runtime/reconcile.mjs','src/runtime/registration.mjs');
  files.push('ui/api.js','ui/appearance.js','ui/gallery.js');
  files.push('ui/history.js','ui/key-text-frames.png','ui/style.css');
  files.push('ui/UI-Moments-LICENSE.txt','ui/view.js');
  const bank=JSON.parse(readFileSync(join(directory,'node_modules/lmfpd-data/bundle.json'),'utf8'));
  for(const part of bank.files['shared_detector.bin'].parts)files.push(join('node_modules/lmfpd-data/chunks',part));
  files.push('package.json','src/db/002.sql','src/db/003.sql','src/host/ticket-probe.mjs','ui/account-list.js','ui/group-settings.js','ui/group-actions.js');
  for(const file of files) assert.ok(existsSync(join(directory,file)),`交付文件缺失 ${file}`);
  for(const [name,version] of Object.entries(pkg.dependencies)){
    assert.equal(version,JSON.parse(readFileSync(join(directory,'node_modules',name,'package.json'),'utf8')).version);
  }
  const html=readFileSync(join(directory,'ui/index.html'),'utf8');
  const style=readFileSync(join(directory,'ui/style.css'),'utf8');
  assert.ok(html.includes('href="style.css"'));
  for(const selector of ['.qo-strength', '.qo-secret-meter', '.qo-accounts-table', '.qo-run-progress'])assert.ok(style.includes(selector),selector);
  assert.ok(html.includes(`v${pkg.version}`));
  assert.ok(!html.includes('示例数据'));
  return {name:pkg.name,version:pkg.version,requiredFiles:files.length};
}
if(import.meta.main) console.log(JSON.stringify(checkPackage()));
