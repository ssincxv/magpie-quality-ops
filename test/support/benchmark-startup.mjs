import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=pathToFileURL(resolve(process.argv[2]??'.')+'/');
const start=performance.now();
await import(new URL('index.mjs',root).href);
const {makeRenderer}=await import(new URL('src/render/capture.mjs',root).href);
const available=typeof makeRenderer();
const ms=performance.now()-start;
Bun.gc(true);
const {rss,heapUsed}=process.memoryUsage();
console.log(JSON.stringify({available,ms,rss,heapUsed}));
