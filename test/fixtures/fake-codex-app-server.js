'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),readline=require('node:readline');
assert.deepEqual(process.argv.slice(2),['app-server','--listen','stdio://','-c','mcp_servers={}']);
assert(process.env.CODEX_HOME&&process.env.HOME!==process.env.CODEX_HOME);assert(!process.env.HUB_TEST_SECRET);assert.deepEqual(fs.readdirSync(process.cwd()),[]);
const THREAD='thread-fixture',TURN='turn-fixture',VERSION='0.172.0-alpha.2';
const send=o=>process.stdout.write(JSON.stringify(o)+'\n'),notice=(method,params)=>send({method,params});
const item=(id,phase,text)=>({type:'agentMessage',id,...(phase===undefined?{}:{phase}),text});
const complete=(i,threadId=THREAD,turnId=TURN)=>({method:'item/completed',params:{threadId,turnId,item:i,completedAtMs:10}});
let state=0;
const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
rl.on('line',line=>{
 const m=JSON.parse(line);assert(!Object.hasOwn(m,'jsonrpc'));
 if(m.method==='initialize'){assert.equal(state++,0);assert.equal(m.id,1);assert.equal(m.params.clientInfo.name,'agent-hub');send({id:1,result:{userAgent:'codex-fixture/0.172.0-alpha.2',codexHome:process.env.CODEX_HOME,platformFamily:'unix',platformOs:'linux'}});return;}
 if(m.method==='initialized'){assert.equal(state++,1);return;}
 if(m.method==='thread/start'){
  assert.equal(state++,2);assert.equal(m.id,2);assert.deepEqual(m.params,{cwd:process.cwd(),ephemeral:true,model:m.params.model,approvalPolicy:'never',sandbox:'read-only',config:{mcp_servers:{}}});
  const model=m.params.model,wrong=model==='wrong-version';send({id:2,result:{thread:{id:THREAD,ephemeral:true,cliVersion:wrong?'0.0.0':VERSION,cwd:process.cwd(),turns:[],parentThreadId:null,forkedFromId:null},cwd:process.cwd(),model,modelProvider:'fixture',approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:model==='wrong-policy'?'dangerFullAccess':'readOnly',networkAccess:false}}});return;
 }
 if(m.method==='turn/start'){
  assert.equal(state++,3);assert.equal(m.id,3);assert.equal(m.params.threadId,THREAD);assert.equal(m.params.cwd,process.cwd());assert.equal(m.params.approvalPolicy,'never');assert.deepEqual(m.params.sandboxPolicy,{type:'readOnly',networkAccess:false});assert.equal(m.params.summary,'none');assert.deepEqual(m.params.outputSchema,{type:'object',properties:{reply:{type:'string'}},required:['reply'],additionalProperties:false});
  const prompt=m.params.input[0].text;assert(prompt.includes('message_id'));assert(prompt.includes('Return exactly the JSON object'));
  let mode=(prompt.match(/\[([a-z-]+)\]/)||[])[1]||'ok';
  if(mode==='timeout')return;
  const response={id:3,result:{turn:{id:TURN,status:'inProgress',items:[]}}};
  const comment=item('comment','commentary','progress only');const partial=item('partial','partial_answer','part only');const final=item('final','final_answer','{"reply":"app-server fixture final"}');
  // Simulate interleaving before turn/start response and one merged stdout write.
  const events=[complete(comment),complete(item('foreign','final_answer','{"reply":"foreign"}'),'foreign-thread',TURN),response,complete(partial)];
  if(mode==='approval'){events.push({id:99,method:'item/commandExecution/requestApproval',params:{threadId:THREAD,turnId:TURN,itemId:'tool'}});}
  else if(mode==='tool'){events.push({method:'item/started',params:{threadId:THREAD,turnId:TURN,item:{id:'tool',type:'commandExecution'}}});}
  else if(mode==='unknown-phase'){events.push(complete(item('unknown',undefined,'{"reply":"unknown"}')));}
  else if(mode==='ambiguous'){events.push(complete(final),complete(item('other','final_answer','{"reply":"two"}')));}
  else if(mode==='bad-json'){events.push(complete(item('final','final_answer','not JSON')));}
  else if(mode==='foreign-only'){events.push(complete(final,'other-thread'));}
  else events.push(complete(final));
  const status=['failed','interrupted'].includes(mode)?mode:'completed';
  const terminal={method:'turn/completed',params:{threadId:THREAD,turn:{id:TURN,status,items:mode==='notloaded'?[]:[comment,partial,final],itemsView:mode==='notloaded'?'notLoaded':'full',error:status==='completed'?null:{message:'synthetic private diagnostic'}}}};
  if(mode==='mismatch')terminal.params.turn.items[2]={...final,text:'{"reply":"different"}'};
  if(mode==='foreign-only')terminal.params.turn.items=[comment,partial];
  events.push(terminal);
  if(mode==='late-approval')events.push({id:101,method:'item/commandExecution/requestApproval',params:{threadId:THREAD,turnId:TURN,itemId:'late'}});
  if(mode==='late-final')events.push(complete(item('late','final_answer','{"reply":"late"}')));
  if(mode==='wrong-wire')events[2].jsonrpc='2.0';
  process.stdout.write(events.map(o=>JSON.stringify(o)+'\n').join(''));
  return;
 }
 if(m.method==='turn/interrupt'){assert.equal(m.params.threadId,THREAD);assert.equal(m.params.turnId,TURN);return;}
 if(m.error)return;throw Error('unexpected fixture request');
});
rl.on('close',()=>process.exit(0));
