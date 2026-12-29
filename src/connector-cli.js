'use strict';
// Generic standalone HTTPS connector. No listener, model launch, or system
// installation. Codes via private stdin/file; keys never printed or in argv.
const fs=require('node:fs');
const {constants:C}=fs;
const COMMANDS=new Set(['pair','whoami','tools','call']);
const FLAGS=new Set(['--origin','--profile','--key-file','--code-file','--name','--args-file']);
function parse(argv){
 const [command,...rest]=argv;if(!COMMANDS.has(command))throw Error('unknown command');
 const o={command};
 for(let i=0;i<rest.length;i++){
  const k=rest[i];if(Object.hasOwn(o,k))throw Error('duplicate option');
  if(k==='--allow-http-loopback'){o[k]=true;continue;}
  if(!FLAGS.has(k)||!rest[i+1]||rest[i+1].startsWith('--'))throw Error('invalid option');
  o[k]=rest[++i];
 }
 if(!o['--key-file'])throw Error('--key-file is required');
 const permitted=command==='pair'?['--origin','--profile','--key-file','--code-file','--allow-http-loopback']:
  command==='call'?['--origin','--key-file','--name','--args-file','--allow-http-loopback']:['--origin','--key-file','--allow-http-loopback'];
 if(Object.keys(o).some(k=>k!=='command'&&!permitted.includes(k)))throw Error('option not valid for command');
 if(command==='pair'&&(!o['--origin']||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(o['--profile']||'')))throw Error('pair requires --origin and --profile');
 if(command==='call'&&!/^[a-z][a-z0-9_]{0,63}$/.test(o['--name']||''))throw Error('call requires --name');
 return o;
}
function canonicalOrigin(raw,allowLoopback){
 const u=new URL(raw);
 if(u.origin!==raw||u.username||u.password||
  !(u.protocol==='https:'||(allowLoopback&&u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname))))
  throw Error('canonical HTTPS origin required');
 return u.origin;
}
function privateFile(file,max){
 const fd=fs.openSync(file,C.O_RDONLY|(C.O_NOFOLLOW??0));
 try{
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.size>max||(st.mode&0o077)!==0)throw Error('private regular file required (0600 on POSIX)');
  return fs.readFileSync(fd,'utf8');
 }finally{fs.closeSync(fd);}
}
function readCode(file){
 if(file)return Promise.resolve(privateFile(file,256).trim());
 if(process.stdin.isTTY)throw Error('pairing code must be supplied via private stdin or --code-file; do not put it in argv');
 return (async()=>{const chunks=[];let n=0;for await(const c of process.stdin){n+=c.length;if(n>256)throw Error('invalid pairing code input');chunks.push(c);}return Buffer.concat(chunks).toString('utf8').trim();})();
}
async function request(origin,uri,{method='GET',key,body}={}){
 const r=await fetch(origin+uri,{method,redirect:'error',signal:AbortSignal.timeout(10000),
  headers:{accept:'application/json',...(key?{authorization:'Bearer '+key}:{}),...(body===undefined?{}:{'content-type':'application/json'})},
  ...(body===undefined?{}:{body:JSON.stringify(body)})});
 // A failed or revoked key is never retried automatically.
 if(!r.ok){
  let code='';try{const b=await r.json();if(typeof b.code==='string'&&/^[a-z0-9_]{1,64}$/.test(b.code))code=' ('+b.code+')';}catch{}
  throw Error('connector HTTP '+r.status+code);
 }
 return r.json();
}
function checkRecord(k,origin){
 if(!k||k.origin!==origin||!/^hbk_[A-Za-z0-9_-]{43}$/.test(k.key||'')||!Number.isSafeInteger(k.key_id)||!Number.isSafeInteger(k.agent_id)||! /^[a-z0-9][a-z0-9-]{0,63}$/.test(k.profile||'')||typeof k.scope!=='string'||!Number.isFinite(Date.parse(k.expires_at)))
  throw Error('invalid connector credential file');
}
function createConnectorClient({keyFile,origin:expectedOrigin,allowHttpLoopback=false}){
 const record=JSON.parse(privateFile(keyFile,8192)),origin=canonicalOrigin(record.origin,allowHttpLoopback);
 checkRecord(record,origin);
 if(expectedOrigin&&canonicalOrigin(expectedOrigin,allowHttpLoopback)!==origin)throw Error('credential origin mismatch');
 const opts={key:record.key};
 async function identity(){
  const me=await request(origin,'/connector/whoami',opts);
  if(['agent_id','key_id','profile','scope','expires_at'].some(field=>me[field]!==record[field]))throw Error('credential identity mismatch');
  return {...me,origin};
 }
 async function call(name,args={}){
  if(!/^[a-z][a-z0-9_]{0,63}$/.test(name)||!args||typeof args!=='object'||Array.isArray(args))throw Error('invalid tool arguments');
  return request(origin,'/connector/call',{...opts,method:'POST',body:{name,arguments:args}});
 }
 async function tools(){return request(origin,'/connector/tools',opts);}
 return {identity,call,tools};
}
async function main(argv=process.argv.slice(2)){
 const o=parse(argv),file=o['--key-file'];
 if(o.command==='pair'){
  const origin=canonicalOrigin(o['--origin'],o['--allow-http-loopback']);
  // Reserve the private file BEFORE redeeming: never consume a valid
  // pairing code merely to discover that an identity already occupies it.
  const fd=fs.openSync(file,C.O_WRONLY|C.O_CREAT|C.O_EXCL|(C.O_NOFOLLOW??0),0o600);
  let saved=false;
  try{
   const code=await readCode(o['--code-file']);
   if(!/^hpc_[A-Za-z0-9_-]{24}$/.test(code))throw Error('invalid pairing code input');
   const k=await request(origin,'/connector/pair',{method:'POST',body:{code,profile:o['--profile']}});
   const record={origin,key:k.key,key_id:k.key_id,agent_id:k.agent_id,profile:k.profile,scope:k.scope,expires_at:k.expires_at};
   checkRecord(record,origin);
   if(k.profile!==o['--profile']||k.mcp_url!==origin+'/mcp'||k.connector_url!==origin+'/connector')throw Error('pairing response identity/origin mismatch');
   fs.writeFileSync(fd,JSON.stringify(record,null,2)+'\n');fs.fsyncSync(fd);saved=true;
   console.log(JSON.stringify({paired:true,agent_id:k.agent_id,name:k.name,profile:k.profile,scope:k.scope,expires_at:k.expires_at}));
  }finally{fs.closeSync(fd);if(!saved)try{fs.unlinkSync(file);}catch{}}
  return;
 }
 const record=JSON.parse(privateFile(file,8192)),origin=canonicalOrigin(record.origin,o['--allow-http-loopback']);
 checkRecord(record,origin);
 if(o['--origin']&&canonicalOrigin(o['--origin'],o['--allow-http-loopback'])!==origin)throw Error('credential origin mismatch');
 const opts={key:record.key};
 const identity=await request(origin,'/connector/whoami',opts);
 if(['agent_id','key_id','profile','scope','expires_at'].some(field=>identity[field]!==record[field]))throw Error('credential identity mismatch');
 let result;
 if(o.command==='whoami')result=identity;
 if(o.command==='tools')result=await request(origin,'/connector/tools',opts);
 if(o.command==='call'){
  let args={};
  if(o['--args-file']){
   const st=fs.statSync(o['--args-file']);if(!st.isFile()||st.size>64*1024)throw Error('invalid argument file');
   args=JSON.parse(fs.readFileSync(o['--args-file'],'utf8'));
   if(!args||typeof args!=='object'||Array.isArray(args))throw Error('tool arguments must be an object');
  }
  result=await request(origin,'/connector/call',{...opts,method:'POST',body:{name:o['--name'],arguments:args}});
 }
 // Identity/tool results are expected data; raw credential is never sent
 // as a command argument, included in a result, or printed by this CLI.
 console.log(JSON.stringify(result));
}
if(require.main===module)main().catch(e=>{const m=String(e?.message||'connector failed');
 // Never print arbitrary network/JSON parser messages or filesystem paths.
 const allowed=/^(unknown command|duplicate option|invalid option|--key-file is required|option not valid for command|pair requires --origin and --profile|call requires --name|canonical HTTPS origin required|private regular file required \(0600 on POSIX\)|pairing code must be supplied via private stdin or --code-file; do not put it in argv|invalid pairing code input|invalid connector credential file|pairing response identity\/origin mismatch|credential origin mismatch|credential identity mismatch|invalid argument file|tool arguments must be an object|connector HTTP [0-9]{3}(?: \([a-z0-9_]{1,64}\))?)$/;
 console.error(allowed.test(m)?m:'connector failed; no credential printed');process.exitCode=1;});
module.exports={parse,canonicalOrigin,main,createConnectorClient};
