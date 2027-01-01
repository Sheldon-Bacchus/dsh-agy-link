#!/usr/bin/env node
// Patch dsh-agy-link@0.6.211 dist/index.js to serve standard Streamable HTTP
// JSON-RPC 2.0 at /mcp and declare type:"http" in ACP mcpServers entries.
//
// Why: Antigravity ACP Server 1.6.4 only advertises mcpCapabilities: { http: true }
// (no stdio), so it silently ignores stdio bridge.mjs entries passed via session/new
// or session/resume when mcpConfigScope === "acp".
//
// Usage:
//   DSH_AGY_LINK_INDEX=/path/to/dsh-agy-link/dist/index.js node reapply.mjs --check
//   DSH_AGY_LINK_INDEX=/path/to/dsh-agy-link/dist/index.js node reapply.mjs
//   node reapply.mjs --target /path/to/dsh-agy-link/dist/index.js [--check]
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const CHECK_ONLY = args.includes('--check')
const targetIdx = args.indexOf('--target')
const TARGET = (targetIdx >= 0 && args[targetIdx + 1]) || process.env.DSH_AGY_LINK_INDEX || ''
if (!TARGET) {
  console.error('Usage: DSH_AGY_LINK_INDEX=/path/to/dist/index.js node reapply.mjs [--check]')
  console.error('   or: node reapply.mjs --target /path/to/dist/index.js [--check]')
  process.exit(1)
}
const BACKUP_DIR = process.env.DSH_AGY_LINK_BACKUP_DIR || path.dirname(TARGET)

const HTTP_MCP_HANDLER = [
  `if(u===\`/mcp\`){`,
  `if(i.method===\`DELETE\`){s.writeHead(204);s.end();return}`,
  `if(i.method===\`GET\`){`,
  `s.writeHead(200,{"Content-Type":\`text/event-stream; charset=utf-8\`,"Cache-Control":\`no-cache\`,Connection:\`keep-alive\`});`,
  `s.write(\`: connected\\n\\n\`);`,
  `let _ab=new AbortController,_cl=()=>{_ab.abort()};i.once(\`close\`,_cl),s.once(\`close\`,_cl);`,
  `(async()=>{let _ep=n.current(d);while(!_ab.signal.aborted&&!s.writableEnded&&!s.destroyed){let _nx=await n.waitForChange(_ep,25e3,_ab.signal,d);if(_ab.signal.aborted||s.writableEnded||s.destroyed)break;if(_nx>_ep){_ep=_nx;try{s.write(\`event: message\\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\\n\\n\`)}catch{break}}else{try{s.write(\`: ping\\n\\n\`)}catch{break}}}})().finally(()=>{i.off(\`close\`,_cl),s.off(\`close\`,_cl);try{s.writableEnded||s.end()}catch{}});`,
  `return}`,
  `if(i.method!==\`POST\`){s.writeHead(405,{Allow:\`POST, GET, DELETE\`});s.end();return}`,
  `let _b=await lh(i,{maxBytes:e.maxBodyBytes??8388608});`,
  `if(_b.tooLarge)return dv(s,413,{jsonrpc:\`2.0\`,id:null,error:{code:-32000,message:\`request body too large\`}});`,
  `if(_b.invalid)return dv(s,400,{jsonrpc:\`2.0\`,id:null,error:{code:-32700,message:\`Parse error\`}});`,
  `let _msg=_b.value,_id=_msg.id,_mt=typeof _msg.method===\`string\`?_msg.method:\`\`;`,
  `let _j=(_r)=>dv(s,200,{jsonrpc:\`2.0\`,id:_id??null,result:_r});`,
  `let _je=(_c,_m)=>dv(s,200,{jsonrpc:\`2.0\`,id:_id??null,error:{code:_c,message:_m}});`,
  `let _cap=()=>{let _o={status:200,body:null,writableEnded:!1,destroyed:!1,writeHead(_st){_o.status=_st},end(_bf){_o.writableEnded=!0;if(_bf!=null){try{_o.body=JSON.parse(String(_bf))}catch{_o.body=String(_bf)}}},once(_ev,_fn){return s.once(_ev,_fn)},off(_ev,_fn){return s.off(_ev,_fn)}};return _o};`,
  `if(_id===void 0||_id===null||_mt.startsWith(\`notifications/\`)){s.writeHead(202);s.end();return}`,
  `if(_mt===\`initialize\`){let _pv=typeof _msg.params?.protocolVersion===\`string\`&&_msg.params.protocolVersion!==\`\`?_msg.params.protocolVersion:\`2025-11-25\`;return _j({protocolVersion:_pv,capabilities:{tools:{listChanged:!0}},serverInfo:{name:\`dsh-agy-link-bridge\`,version:\`0.3.0\`}})}`,
  `if(_mt===\`ping\`)return _j({});`,
  `if(_mt===\`tools/list\`){let _pt=l.address(),_pn=typeof _pt===\`object\`&&_pt?_pt.port:0,_cr=_cap();await hv(i,_cr,e,{resolveBoundStep:m,...f&&{waitForStep:h},rawRoute:d,toolChanges:n,publishReport:_rp=>{r=_rp}},_pn,a);if(_cr.status!==200||!Array.isArray(_cr.body?.tools))return _je(-32603,\`bridge /tools failed: \`+JSON.stringify(_cr.body));return _j({tools:_cr.body.tools.map(({dshName:_dn,..._t})=>({..._t,description:_t.description||_dn||_t.name,inputSchema:_t.inputSchema||{type:\`object\`}}))})}`,
  `if(_mt===\`tools/call\`){let _tn=String(_msg.params?.name??\`\`),_ta=_msg.params?.arguments&&typeof _msg.params.arguments===\`object\`?_msg.params.arguments:{};let _pt=l.address(),_pn=typeof _pt===\`object\`&&_pt?_pt.port:0,_lr=_cap();await hv(i,_lr,e,{resolveBoundStep:m,...f&&{waitForStep:h},rawRoute:d,toolChanges:n,publishReport:_rp=>{r=_rp}},_pn,a);let _ts=Array.isArray(_lr.body?.tools)?_lr.body.tools:[];let _hit=_ts.find(_t=>_t.name===_tn)??_ts.find(_t=>_t.dshName===_tn);if(!_hit){let _rs=typeof _lr.body?.reason===\`string\`&&_lr.body.reason!==\`\`?\` (\`+_lr.body.reason+\`)\`:\`\`;return _je(-32602,\`unknown tool: \`+_tn+_rs)}let _pb=Buffer.from(JSON.stringify({dshName:_hit.dshName,arguments:_ta}),\`utf8\`),_fr={headers:i.headers,on(_ev,_fn){if(_ev===\`data\`)_fn(_pb);else if(_ev===\`end\`)_fn();return _fr},once(_ev,_fn){return i.once(_ev,_fn)},off(_ev,_fn){return i.off(_ev,_fn)}},_cr=_cap();await gv(_fr,_cr,e,{resolveBoundStep:m,setRequestedName:_nm=>{p=_nm},grant:f,waitForStep:h,rawRoute:d,toolChanges:n});if(_cr.status!==200||!_cr.body||typeof _cr.body!==\`object\`||_cr.body.ok!==!0)return _j({content:[{type:\`text\`,text:\`ERROR: \`+(typeof _cr.body===\`object\`?JSON.stringify(_cr.body):String(_cr.body??_cr.status))}],isError:!0});let _ct=Array.isArray(_cr.body.content)&&_cr.body.content.length>0?_cr.body.content:[{type:\`text\`,text:_cr.body.text||\`\`}];return _j({content:_ct})}`,
  `return _je(-32601,\`method not found: \`+_mt)}`,
].join('')

const PATCHES = [
  {
    name: 'add-http-mcp-endpoint',
    find: 'if(i.method===`POST`&&(u===`/call`||u===`/mcp/call`))return gv(i,s,e,{resolveBoundStep:m,setRequestedName:e=>{p=e},grant:f,waitForStep:h,rawRoute:d,toolChanges:n});dv(s,404,{error:`not found`})',
    replace: 'if(i.method===`POST`&&(u===`/call`||u===`/mcp/call`))return gv(i,s,e,{resolveBoundStep:m,setRequestedName:e=>{p=e},grant:f,waitForStep:h,rawRoute:d,toolChanges:n});' + HTTP_MCP_HANDLER + 'dv(s,404,{error:`not found`})',
  },
  {
    name: 'acp-http-mcp-entry-yv',
    find: 'function yv(e,t,n=Gg(e.port)){let r=y_(),{command:i,args:a,env:o}=vv(e,r.nodeBin,r.isElectron);return{name:n,command:i,args:a,env:Object.entries({...o,DSH_MCP_ROUTE:t,DSH_MCP_SERVER_KEY:n}).map(([e,t])=>({name:e,value:t}))}}',
    replace: 'function yv(e,t,n=Gg(e.port)){return{type:`http`,name:n,url:e.url+`/mcp`,headers:[{name:`Authorization`,value:`Bearer `+e.token},{name:`X-DSH-Route`,value:t},{name:`X-DSH-Server-Key`,value:n}]}}',
  },
  {
    name: 'acp-http-mcp-session-header-aY',
    find: 'return a.env.push({name:`DSH_MCP_SESSION`,value:t},{name:`DSH_MCP_STEP_WAIT_MS`,value:`0`}),a}',
    replace: 'return Array.isArray(a.headers)?(t&&a.headers.push({name:`X-DSH-Session`,value:t})):a.env.push({name:`DSH_MCP_SESSION`,value:t},{name:`DSH_MCP_STEP_WAIT_MS`,value:`0`}),a}',
  },
  {
    name: 'acp-http-mcp-route-reader-iR',
    find: 'let o=t?n?.[0]?.env.find(e=>e.name===`DSH_MCP_ROUTE`)?.value:e.processRoute',
    replace: 'let o=t?(n?.[0]?.headers?.find(e=>e.name===`X-DSH-Route`)?.value??n?.[0]?.env?.find(e=>e.name===`DSH_MCP_ROUTE`)?.value):e.processRoute',
  },
  {
    name: 'acp-http-mcp-fingerprint-TI',
    find: 'for(let t of e.env??[])t.name!==`DSH_MCP_ROUTE`&&n.set(t.name,t.value);return t({...e,env:[...n.entries()].sort(([e],[t])=>e<t?-1:+(e>t))})',
    replace: 'for(let t of e.env??[])t.name!==`DSH_MCP_ROUTE`&&n.set(t.name,t.value);let r=new Map;for(let t of e.headers??[])t.name.toLowerCase()!==`x-dsh-route`&&r.set(t.name,t.value);return t({...e,...Array.isArray(e.env)?{env:[...n.entries()].sort(([e],[t])=>e<t?-1:+(e>t))}:{},...Array.isArray(e.headers)?{headers:[...r.entries()].sort(([e],[t])=>e<t?-1:+(e>t))}:{}})',
  },
]

let src = fs.readFileSync(TARGET, 'utf8')
let alreadyPatched = 0
for (const p of PATCHES) {
  const count = src.split(p.find).length - 1
  if (count === 1) {
    console.log(`[OK] anchor "${p.name}" matched uniquely`)
    continue
  }
  const repCount = src.split(p.replace).length - 1
  if (count === 0 && repCount === 1) {
    console.log(`[SKIP] patch "${p.name}" already applied`)
    alreadyPatched += 1
    continue
  }
  console.error(`[FAIL] anchor "${p.name}" matched ${count} times (replace matched ${repCount})`)
  process.exit(1)
}

if (CHECK_ONLY) {
  console.log(`CHECK PASSED (${alreadyPatched}/${PATCHES.length} already applied)`)
  process.exit(0)
}
if (alreadyPatched === PATCHES.length) {
  console.log('All patches already applied; nothing to write.')
  process.exit(0)
}

fs.mkdirSync(BACKUP_DIR, { recursive: true })
const bakPath = path.join(BACKUP_DIR, 'index.js.pre-http-mcp.bak')
if (!fs.existsSync(bakPath)) {
  fs.copyFileSync(TARGET, bakPath)
  console.log('Backed up original to:', bakPath)
}

for (const p of PATCHES) {
  if (src.includes(p.find)) src = src.replace(p.find, p.replace)
}
fs.writeFileSync(TARGET, src, 'utf8')
console.log('Patched:', TARGET)
