'use strict';
// Fake standalone Kimi ACP + explicit wire v1.5 journal, no provider.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),readline=require('node:readline'),assert=require('node:assert/strict');
const a=process.argv.slice(2),home=process.env.KIMI_CODE_HOME,uuid=()=>crypto.randomUUID();
if(a.length===1&&a[0]==='--version'){assert(!process.env.HUB_KIMI_PROVIDER_KEY);console.log('2.10.2');return;}
assert.deepEqual(a,['acp']);assert.equal(process.env.HUB_KIMI_PROVIDER_KEY,'synthetic-not-a-real-key');assert(!process.env.HUB_TEST_SECRET);assert.deepEqual(fs.readdirSync(process.cwd()),[]);
assert.match(fs.readFileSync(path.join(home,'config.toml'),'utf8'),/api_key_env = "HUB_KIMI_PROVIDER_KEY"/);
assert(!fs.readFileSync(path.join(home,'config.toml'),'utf8').includes(process.env.HUB_KIMI_PROVIDER_KEY));
const agent=fs.readFileSync(path.join(home,'agents','agent.md'),'utf8');assert(agent.includes('tools: []\nsubagents: []'));const system=agent.split('---\n').at(-1).trim();
const sid='session_'+uuid(),send=(x)=>console.log(JSON.stringify({jsonrpc:'2.0',...x})),reply=(id,result)=>send({id,result});
const rl=readline.createInterface({input:process.stdin});let failExit=false;
rl.on('line',line=>{const x=JSON.parse(line);
 if(x.method==='initialize'){assert.equal(x.params.protocolVersion,1);reply(x.id,{protocolVersion:1,agentInfo:{name:'Kimi Code CLI',version:'2.10.2'}});}
 else if(x.method==='session/new'){assert.deepEqual(x.params.mcpServers,[]);assert.equal(x.params.cwd,process.cwd());reply(x.id,{sessionId:sid,configOptions:[{id:'model',currentValue:'hub-fixture'},{id:'mode',currentValue:'default'}]});}
 else if(x.method==='session/prompt'){
  const p=x.params.prompt[0].text,nonce=p.match(/Correlation: ([a-f0-9-]{36})\./)[1],data=JSON.parse(p.split('\n').at(-2)),has=k=>data.text.includes('['+k+']');assert.equal(x.params.sessionId,sid);
  const text=JSON.stringify({correlation:has('wrong-nonce')?'other':nonce,reply:'kimi fixture '+data.sequence}),u='msg_'+uuid().replaceAll('-',''),step=uuid();
  const row=(type,extra)=>({type,agentId:'main',...extra}),ev=e=>row('context.append_loop_event',{event:e});
  const journal=[{type:'metadata',protocol_version:'1.5',min_protocol_version:'1.5'},row('environment.set_binding',{environmentId:'local'}),row('profile.bind',{profileName:'agent',modelAlias:'hub-fixture',thinkingEffort:'off',systemPrompt:system,environmentDisclosure:{cwd:process.cwd()},activeToolNames:has('tool')?['Bash']:[],agentsMdPaths:[],subagents:[]}),row('turn.prompt',{promptId:u,turnId:0,trigger:'normal',origin:{kind:'user'},input:[{type:'text',text:has('wrong-prompt')?'other':p}]}),row('context.append_message',{message:{role:'user',id:u,origin:{kind:'user'},toolCalls:[],content:[{type:'text',text:p}]}}),ev({type:'step.begin',uuid:step,turnId:'0',step:1}),row('llm.tools_snapshot',{tools:has('inventory')?[{name:'Bash'}]:[]}),ev({type:'content.part',uuid:uuid(),stepUuid:step,turnId:'0',step:1,block:0,part:{type:'text',text:has('wrong-text')?'other':text}}),ev({type:'step.end',uuid:step,turnId:'0',step:1,finishReason:has('failed')?'max_tokens':'end_turn'}),row('turn.ended',{turnId:0,reason:'completed',continuation:'none',replyModel:{provider:'openai',model:'gpt-fixture'},modelSteps:[{step:1,provider:'openai',model:'gpt-fixture'}]}),row('prompt.completed',{promptId:has('wrong-id')?'foreign':u,reason:'completed'})];
  if(has('extra-turn'))journal.splice(4,0,journal[3]);if(has('missing-end'))journal.pop();if(has('tool-event'))journal.splice(-2,0,row('tool.result',{}));
  const dest=path.join(home,'sessions','wd_fixture',sid,'agents','main');fs.mkdirSync(dest,{recursive:true});if(!has('no-journal'))fs.writeFileSync(path.join(dest,'wire.jsonl'),journal.map(JSON.stringify).join('\n')+'\n');
  send({method:'session/update',params:{sessionId:has('foreign')?'foreign':sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
  if(has('unexpected-update'))send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'tool_call',toolCallId:'fixture'}}});
  if(has('permission'))send({id:999,method:'session/request_permission',params:{sessionId:sid,options:[{optionId:'deny',kind:'reject_once'}]}});
  reply(x.id,{stopReason:has('cancelled')?'cancelled':'end_turn'});failExit=has('nonzero');
 }
});
rl.on('close',()=>{process.exitCode=failExit?1:0;});
