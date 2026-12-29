'use strict';
const assert=require('node:assert/strict');
const TOKEN='synthetic-tembo-token',PROJECT='a1111111-1111-4111-8111-111111111111',OWNER='fixture-owner',AGENT='codex:fixture-model',REASON='low';
const CREATED='2026-12-29T01:00:00Z',QUEUED='2026-12-29T01:00:01Z',END='2026-12-29T01:00:04Z';
const USER='a2222222-2222-4222-8222-222222222222',ASSIST='a3333333-3333-4333-8333-333333333333',ART='a4444444-4444-4444-8444-444444444444';
const json=(v,status=200)=>new Response(JSON.stringify(v),{status});
function fakeTembo({getPhase,getData,saveData,onCreate=()=>{}}){
 let reads=0,prior;
 return async(url,opts)=>{
  const p=getPhase();if(p!==prior){reads=0;prior=p;}
  assert.equal(url.origin,'https://api.tembo.io');assert.equal(opts.headers.authorization,'Bearer '+TOKEN);assert.equal(opts.redirect,'error');
  const route=url.pathname;
  const state=(current='completed',needsInput=false)=>({current,isQueued:current==='queued',isCancelled:current==='cancelled',isCompleted:current==='completed',isFailed:current==='failed',inProgress:current==='inProgress',needsInput});
  const d=()=>getData();
  const nonce=()=>JSON.parse(d().description.split('\n').at(-1)).correlation;
  const reply=()=>JSON.stringify({correlation:p==='wrong-nonce'?'foreign':nonce(),reply:p==='echo'?TOKEN:'tembo fixture final'});
  function snapshot(created=false){
   const x=d(),done=!created&&!['running','waiting','not-ready','timed-out'].includes(p);
   const s={id:x.id,agent:p==='wrong-agent'&&!created?'codex:other':AGENT,projectId:p==='wrong-project'&&!created?'foreign':PROJECT,project:{id:PROJECT},createdAt:CREATED,updatedAt:done?END:CREATED,lastQueuedAt:created&&p==='null-queue'?null:p==='extra-queued'&&!created?END:QUEUED,mode:'planning',sessionType:'Chat',visibility:p==='shared'&&!created?'public':'private',parentSessionId:null,sourcePullRequest:null,sessionSource:{repositories:p==='repo'&&!created?[{id:'foreign'}]:[]},description:p==='wrong-prompt'&&!created?'foreign':x.description,artifacts:p==='artifact'&&!created?[{id:ART,type:'PullRequest',pullRequests:[{id:ART}]}]:[],diffSummary:null,state:created?state('queued'):p==='waiting'?state('inProgress',true):p==='failed'?state('failed'):p==='cancelled'?state('cancelled'):done?state():state('inProgress')};
   return s;
  }
  if(route==='/v1/users/me')return json({id:p==='wrong-owner'?'foreign':OWNER});
  if(route==='/v1/projects/'+PROJECT)return json({id:PROJECT,createdBy:OWNER,codeRepositoryIds:p==='project-repo'?['foreign']:[],setupScript:p==='setup'?'unapproved':null,agentInstructions:null,hostDeviceId:p==='host'?'foreign':null,warmPoolEnabled:false,activeSnapshots:p==='snapshot'?[{id:'foreign'}]:[],sizes:['nano'],updatedAt:p==='project-changed'?END:CREATED});
  if(route==='/v1/projects/'+PROJECT+'/sharing')return json({items:p==='project-shared'?[{}]:[],nextCursor:null});
  if(route==='/v1/projects/'+PROJECT+'/environment-variables'||route==='/v1/users/'+OWNER+'/environment-variables')return json({items:p==='env'?[{key:'UNRELATED'}]:[]});
  if(route==='/v1/models')return json({items:[{name:p==='fuzzy'?'fixture-model-other':'fixture-model',enabled:true,available:true,selectedInferenceProviderAvailable:true,agentInferenceAvailable:true}],nextCursor:null});
  if(route==='/v1/sessions'&&opts.method==='POST'){
   const b=JSON.parse(opts.body);onCreate(b);
   assert.equal(b.projectId,PROJECT);assert.equal(b.agent,AGENT);assert.deepEqual(b.codeRepositoryIds,[]);assert.deepEqual(b.mcpServers,[]);assert.deepEqual(b.sharedWith,[]);assert.equal(b.visibility,'private');assert.equal(b.sessionMode,'chat');assert.equal(b.queueRightAway,true);assert.equal(b.sandboxSize,'nano');assert.deepEqual(b.agentOptions,{mode:'planning',reasoningLevel:REASON,speed:'normal',goal:{enabled:false},ultracode:false});assert(!b.description.includes(TOKEN));
   saveData(b);if(p==='lose')throw Error('synthetic response loss');if(p==='conflict')return json({},409);return json(snapshot(true),201);
  }
  const base='/v1/sessions/'+d().id;
  if(route===base)return p==='not-found'?json({},404):json(snapshot());
  if(route===base+'/sharing')return json({items:p==='grant'?[{}]:[],nextCursor:null});
  if(route===base+'/diffs')return json({items:p==='diff'?[{}]:[],nextCursor:null});
  if(route===base+'/inputs')return json({items:p==='waiting'?[{status:'pending'}]:[],nextCursor:null});
  if(route===base+'/wait'){
   assert.equal(url.searchParams.get('timeoutSeconds'),'2');
   return json({id:p==='foreign-wait'?'foreign':d().id,outcome:p==='waiting'?'needsInput':['running','timed-out'].includes(p)?'timedOut':'finished',state:p==='failed'?state('failed'):p==='cancelled'?state('cancelled'):p==='waiting'?state('inProgress',true):['running','timed-out'].includes(p)?state('inProgress'):state(),reply:p==='partial'||p==='not-ready'?null:p==='stale'?'old reply':reply()});
  }
  if(route==='/v1/messages'){
   assert.equal(url.searchParams.get('sessionId'),d().id);assert.equal(url.searchParams.get('limit'),'20');
   reads++;
   const u={id:USER,sessionId:d().id,role:'user',content:p==='wrong-user'?'foreign':d().description,createdAt:QUEUED,updatedAt:QUEUED,createdBy:OWNER,parentMessageId:null,artifactId:null,sourceSessionId:null,bot:null,pullRequestId:null,slashCommand:null};
   const a={...u,id:ASSIST,role:'assistant',content:p==='changing'&&reads>1?'changed':reply(),createdAt:END,updatedAt:END,createdBy:null,parentMessageId:p==='wrong-parent'?ART:USER};
   const items=p==='not-ready'?[u]:p==='foreign-user'?[u,{...u,id:ART},a]:p==='foreign-message'?[u,{...a,sessionId:PROJECT}]:[a,u];
   return json({items,nextCursor:p==='paged'?ART:null});
  }
  throw Error('unexpected fixture API '+route);
 };
}
module.exports={fakeTembo,TOKEN,PROJECT,OWNER,AGENT,REASON};
