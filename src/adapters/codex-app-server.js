'use strict';
// Fresh-thread, reply-only Codex app-server stdio contract. No daemon proxy,
// existing session, tool authorization, or provider start on import.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process'),{TextDecoder}=require('node:util');
const {AdapterError,readInput}=require('./process-runner'),{makePrompt}=require('./codex-cli');
const VERSION='0.172.0-alpha.2',MAX_LINE=256*1024,MAX_TOTAL=2*1024*1024,MAX_EARLY=64;
const schema={type:'object',properties:{reply:{type:'string'}},required:['reply'],additionalProperties:false};
const rec=x=>x&&typeof x==='object'&&!Array.isArray(x),id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const model=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(x);
const fail=x=>new AdapterError('app_server_'+x);
function privateHome(home){
 if(typeof home!=='string'||!path.isAbsolute(home))throw fail('private_home_required');
 try{const st=fs.lstatSync(home);if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o077)!==0||fs.realpathSync(home)!==home)throw Error();}catch{throw fail('private_home_required');}
 return home;
}
function parse(argv){let home,m,allow=false;for(let i=0;i<argv.length;i++){
 const k=argv[i];if(k==='--allow-provider'&&!allow){allow=true;continue;}
 if(k==='--codex-home'&&home===undefined){home=argv[++i];continue;}if(k==='--model'&&m===undefined){m=argv[++i];continue;}throw fail('invalid_configuration');}
 if(!allow||!model(m))throw fail('provider_disabled');return {allowProvider:true,codexHome:privateHome(home),modelId:m};}
async function runAppServer(input,{allowProvider=false,codexHome,modelId,binary='codex',timeoutMs=120000,spawnImpl=spawn}={}){
 if(!allowProvider||!model(modelId)||typeof binary!=='string'||!binary||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>300000)throw fail('provider_disabled');
 const home=privateHome(codexHome),prompt=makePrompt(input)+'\nReturn exactly the JSON object {"reply":"..."}, without any prose outside the object.';
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-codex-app-server-')),cwd=path.join(dir,'work'),isolatedHome=path.join(dir,'home');
 fs.mkdirSync(cwd,{mode:0o700});fs.mkdirSync(isolatedHome,{mode:0o700});
 const env={...Object.fromEntries(['PATH','LANG','LC_ALL','LC_CTYPE','TZ','TMPDIR'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]])),HOME:isolatedHome,CODEX_HOME:home};
 try{return await new Promise((resolve,reject)=>{
  let child,buffer=Buffer.alloc(0),total=0,stage='initialize',thread,turn,terminal=null,error=null,settled=false,timer,hard,guard;
  const early=[],completedItems=new Map();
  function settle(err,result){if(settled)return;settled=true;clearTimeout(timer);clearTimeout(hard);clearTimeout(guard);err?reject(err):resolve(result);}
  function stop(err,interrupt=false){if(error||settled)return;error=err instanceof AdapterError?err:fail('invalid_output');
   if(interrupt&&thread&&turn&&!terminal){try{send({id:4,method:'turn/interrupt',params:{threadId:thread,turnId:turn}});}catch{}}
   try{child?.kill('SIGTERM');}catch{}hard=setTimeout(()=>{try{child?.kill('SIGKILL');}catch{}},500);hard.unref();guard=setTimeout(()=>settle(error),2000);guard.unref();
  }
  function send(o){if(child.stdin.destroyed||child.stdin.writableEnded)throw fail('stdin_failed');child.stdin.write(JSON.stringify(o)+'\n');}
  function requireOk(ok,code){if(!ok)throw fail(code);}
  function allowedItem(item){requireOk(rec(item)&&id(item.id)&&typeof item.type==='string','invalid_item');
   if(!['userMessage','agentMessage','reasoning'].includes(item.type))throw fail('unexpected_tool_or_item');
  }
  function classify(item){allowedItem(item);if(item.type!=='agentMessage')return;
   requireOk(typeof item.text==='string'&&item.text.length<=17000&&['commentary','partial_answer','final_answer'].includes(item.phase),'ambiguous_message_phase');
   requireOk(item.delivery==null&&item.moderation?.moderated!==true&&(!item.questions||Array.isArray(item.questions)&&item.questions.length===0),'message_not_final');
  }
  function notice(method,p){
   // Never use notifications from another thread or turn for this reply.
   if(!rec(p)||p.threadId!==thread)return;
   if(stage==='turn-start'&&!turn){if(early.length>=MAX_EARLY)throw fail('early_event_limit');early.push([method,p]);return;}
   const incoming=method.startsWith('turn/')?p.turn?.id??p.turnId:p.turnId;
   if(incoming!==turn)return;
   if(terminal&&['turn/completed','turn/started','item/completed','item/started'].includes(method))throw fail('event_after_terminal');
   if(method==='error')throw fail('turn_failed');
   if(method==='item/started'){allowedItem(p.item);return;}
   if(method==='item/completed'){
    requireOk(Number.isSafeInteger(p.completedAtMs),'invalid_item');classify(p.item);
    requireOk(!completedItems.has(p.item.id),'duplicate_item');completedItems.set(p.item.id,p.item.type==='agentMessage'?{type:p.item.type,id:p.item.id,phase:p.item.phase,text:p.item.text}:{type:p.item.type,id:p.item.id});return;
   }
   if(method==='turn/completed'){
    const t=p.turn;requireOk(t&&t.status==='completed'&&t.error==null&&Array.isArray(t.items),'turn_failed');
    const finals=[...completedItems.values()].filter(i=>i.type==='agentMessage'&&i.phase==='final_answer');requireOk(finals.length===1,'ambiguous_final');
    // The protocol may omit items (notLoaded) or provide a full terminal view.
    requireOk(['full','summary','notLoaded',undefined].includes(t.itemsView),'invalid_terminal');
    const snapshotFinals=[];const snapshotIds=new Set();for(const i of t.items){classify(i);requireOk(!snapshotIds.has(i.id),'duplicate_item');snapshotIds.add(i.id);if(i.type==='agentMessage'&&i.phase==='final_answer')snapshotFinals.push(i);}
    if(t.itemsView==='notLoaded')requireOk(t.items.length===0,'invalid_terminal');
    else if(t.itemsView==='full'||t.itemsView===undefined)requireOk(snapshotFinals.length===1&&snapshotFinals[0].id===finals[0].id&&snapshotFinals[0].text===finals[0].text,'terminal_mismatch');
    else requireOk(snapshotFinals.length<=1&&(!snapshotFinals.length||snapshotFinals[0].id===finals[0].id&&snapshotFinals[0].text===finals[0].text),'terminal_mismatch');
    let out;try{out=JSON.parse(finals[0].text);}catch{throw fail('invalid_final_json');}
    requireOk(rec(out)&&Object.keys(out).length===1&&typeof out.reply==='string'&&out.reply.trim()&&out.reply.length<=16000,'invalid_final_json');
    terminal={kind:'reply',text:out.reply};stage='terminal';child.stdin.end();
   }
  }
  function frame(line){
   if(!line.length)return;requireOk(line.length<=MAX_LINE,'frame_too_large');let m;try{m=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line));}catch{throw fail('invalid_json');}
   requireOk(rec(m)&&m.jsonrpc===undefined,'invalid_wire');
   if(typeof m.method==='string'&&m.id!==undefined){
    // Any server-to-client request (permission or otherwise) is denied.
    if(!child.stdin.writableEnded)send({id:m.id,error:{code:-32601,message:'Not supported by reply-only client'}});throw fail('server_request_denied');
   }
   if(typeof m.method==='string'){
    if(m.method==='error'&&(!m.params?.threadId||m.params.threadId===thread))throw fail('turn_failed');
    notice(m.method,m.params);return;
   }
   requireOk(Number.isSafeInteger(m.id)&&m.error===undefined&&rec(m.result),'rpc_failed');
   if(stage==='initialize'&&m.id===1){requireOk(typeof m.result.userAgent==='string'&&m.result.codexHome===home&&typeof m.result.platformFamily==='string'&&typeof m.result.platformOs==='string','invalid_initialize');send({method:'initialized'});stage='thread-start';send({id:2,method:'thread/start',params:{cwd,ephemeral:true,model:modelId,approvalPolicy:'never',sandbox:'read-only',config:{mcp_servers:{}}}});return;}
   if(stage==='thread-start'&&m.id===2){const r=m.result,t=r.thread;
    requireOk(rec(t)&&id(t.id)&&t.ephemeral===true&&t.cliVersion===VERSION&&t.cwd===cwd&&r.cwd===cwd&&r.model===modelId&&r.approvalPolicy==='never'&&r.sandbox?.type==='readOnly'&&r.sandbox.networkAccess!==true&&Array.isArray(t.turns)&&t.turns.length===0&&t.parentThreadId==null&&t.forkedFromId==null,'thread_policy_mismatch');
    thread=t.id;stage='turn-start';send({id:3,method:'turn/start',params:{threadId:thread,cwd,approvalPolicy:'never',sandboxPolicy:{type:'readOnly',networkAccess:false},summary:'none',input:[{type:'text',text:prompt,text_elements:[]}],outputSchema:schema}});return;
   }
   if(stage==='turn-start'&&m.id===3){const t=m.result.turn;requireOk(rec(t)&&id(t.id)&&t.status==='inProgress'&&Array.isArray(t.items),'invalid_turn');requireOk(t.items.every(i=>rec(i)&&['userMessage','reasoning'].includes(i.type)),'unexpected_tool_or_item');turn=t.id;stage='turn';for(const [method,p] of early)notice(method,p);early.length=0;return;}
   throw fail('unexpected_response');
  }
  try{child=spawnImpl(binary,['app-server','--listen','stdio://','-c','mcp_servers={}'],{cwd,env,shell:false,stdio:['pipe','pipe','ignore']});}catch{return settle(fail('spawn_failed'));}
  child.on('error',()=>stop(fail('spawn_failed')));child.stdin.on('error',()=>stop(fail('stdin_failed')));child.stdout.on('error',()=>stop(fail('stdout_failed')));
  child.stdout.on('data',chunk=>{if(error||settled)return;try{total+=chunk.length;requireOk(total<=MAX_TOTAL,'output_too_large');buffer=Buffer.concat([buffer,chunk]);let n;while((n=buffer.indexOf(10))>=0){frame(buffer.subarray(0,n));buffer=buffer.subarray(n+1);}requireOk(buffer.length<=MAX_LINE,'frame_too_large');}catch(e){stop(e);}});
  child.on('close',status=>{if(error)return settle(error);if(status!==0||buffer.length||!terminal)return settle(fail('incomplete_turn'));settle(null,terminal);});
  timer=setTimeout(()=>stop(fail('timeout'),true),timeoutMs);
  try{send({id:1,method:'initialize',params:{clientInfo:{name:'agent-hub',version:'0.1.0'}}});}catch(e){stop(e);}
 });}finally{fs.rmSync(dir,{recursive:true,force:true});}
}
if(require.main===module)(async()=>{const opts=parse(process.argv.slice(2)),input=await readInput();console.log(JSON.stringify(await runAppServer(input,opts)));})().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof AdapterError?e.code:'app_server_failed'}));process.exitCode=1;});
module.exports={runAppServer,parse,VERSION};
