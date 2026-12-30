import { openApplication } from './application.mjs';
import { apiHandler } from './routes.mjs';
import { admitConversation } from './admission.mjs';
import { pageAccess } from './page-access.mjs';
import manifest from '../../package.json' with {type:'json'};

const publicRoot = new URL('../../ui/', import.meta.url);
const assets=new Map([['/','index.html']]);
for(const file of [
  'style.css','app.js','api.js','history.js','settings.js','refresh-v2.js','gallery.js','view.js','appearance.js',
  'accounts.js','account-list.js','group-settings.js','group-actions.js','run-progress.js','i18n.js','messages.js',
  'monitor.js','region-settings.js','fingerprint-settings.js','reset-motion.js','geist-latin-wght-normal.woff2','zone.tab',
  'monitor-dog.png','monitor-ciallo.png','probe-score.png','fingerprint-actions.png','reset-card-foil.png','seat-tune.png','history-delete-icon.png',
])assets.set('/'+file,file);
assets.set('/q-short-tail.png','../page/q-short-tail.png');

export function startService(options = {}) {
  const port = Number(options.port ?? manifest.magpie.page.service.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid_port');
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  let server, application, handleApi, access;
  try {
    server = Bun.serve({
      hostname: '127.0.0.1', port, reusePort: false, development: false, maxRequestBodySize:16*1024*1024,
      fetch(request,listener) {
        if (!hosts.has(request.headers.get('host'))) return new Response(null, {status:403});
        const url=new URL(request.url);
        if(['/v1/responses','/v1/chat/completions'].includes(url.pathname)){
          return admitConversation(application,request,()=>listener.timeout(request,0));
        }
        if(url.pathname.startsWith('/api/')) {
          if(url.pathname.startsWith('/api/fingerprint/'))listener.timeout(request,90);
          if(request.method==='POST' && /\/(?:page-call|quota|reset)$/.test(url.pathname))listener.timeout(request,90);
          return handleApi(request,url);
        }
        const name = assets.get(url.pathname);
        if (!name || request.method !== 'GET') return new Response(null, {status:404});
        return new Response(Bun.file(new URL(name, publicRoot)), {headers:{
          ...(request.headers.get('origin')==='null' ? {'Access-Control-Allow-Origin':'null','Vary':'Origin'}:{}),
          'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff',
          'Content-Security-Policy':`default-src 'none'; script-src 'self' http://127.0.0.1:${port}; style-src 'self' 'unsafe-inline' http://127.0.0.1:${port}; font-src 'self' http://127.0.0.1:${port}; img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:${port}; base-uri 'none'; form-action 'none'`,
        }});
      },
    });
    application=openApplication(options.application);
    if(options.pageAccessFile)try{access=pageAccess(options.pageAccessFile);}catch{}
    handleApi=apiHandler(application,port,access);
  } catch (error) {
    server?.stop(true);
    if (error.code === 'EADDRINUSE' || /in use/i.test(error.message)) throw Error('port_busy', {cause:error});
    throw error;
  }
  return { stop: async () => {access?.close();await Promise.all([application.close(), server.stop(true)]); } };
}
