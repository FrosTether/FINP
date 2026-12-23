import {readFileSync,writeFileSync} from 'node:fs'
const files={'/':['index.html','text/html'],'/style.css':['style.css','text/css'],'/dsp.mjs':['dsp.mjs','text/javascript'],'/studio.mjs':['studio.mjs','text/javascript']}
const assets=Object.fromEntries(Object.entries(files).map(([path,[name,type]])=>[path,[readFileSync(name,'utf8'),type]]))
writeFileSync('worker.generated.mjs',`const assets=${JSON.stringify(assets)};
export default {fetch(request){
 const item=assets[new URL(request.url).pathname]
 if(!item)return new Response('Not found',{status:404})
 if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405})
 return new Response(request.method==='HEAD'?null:item[0],{headers:{
  'Content-Type':item[1]+'; charset=utf-8','Cache-Control':'no-cache',
  'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
  'Permissions-Policy':'microphone=(),camera=(),geolocation=()',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
 }})
}}`)
