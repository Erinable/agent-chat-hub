'use strict';
// Synthetic v0.34.0 CLI result contract; never invokes Qwen or a provider.
const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto'),path=require('node:path');
const a=process.argv.slice(2),uuid=()=>crypto.randomUUID(),get=k=>a[a.indexOf(k)+1];
try{
 assert.equal(process.env.QWEN_HOME,path.join(process.env.HOME,'.qwen'));assert.equal(process.env.QWEN_RUNTIME_DIR,path.join(process.env.HOME,'runtime'));
 assert.equal(fs.statSync(process.env.QWEN_HOME).mode&0o777,0o700);assert.deepEqual(fs.readdirSync(process.cwd()),[]);assert(!process.env.HUB_TEST_SECRET);
 if(a.length===1&&a[0]==='--version'){assert(!process.env.OPENAI_API_KEY);console.log('0.34.0');return;}
 assert.deepEqual(a.slice(0,9),['--bare','--no-chat-recording','--no-telemetry','--approval-mode','default','--auth-type','openai','--model','gpt-fixture']);
 assert.equal(get('--output-format'),'json');assert.equal(get('--max-session-turns'),'1');assert.equal(get('--max-tool-calls'),'0');assert(Number(get('--max-wall-time'))>=1);
 assert.equal(get('--exclude-tools'),'read_file,edit,notebook_edit,run_shell_command,get_goal,update_goal,propose_goal,exec');
 assert.equal(process.env.OPENAI_API_KEY,'synthetic-provider-key');assert.equal(process.env.OPENAI_BASE_URL,'https://api.openai.com/v1');assert.equal(process.env.OPENAI_MODEL,'gpt-fixture');
 const session=get('--session-id'),sc=JSON.parse(get('--json-schema')),nonce=sc.properties.correlation.const;
 assert.match(session,/^[a-f0-9-]{36}$/);assert.match(nonce,/^[a-f0-9-]{36}$/);assert.notEqual(session,nonce);assert.deepEqual(sc.required,['correlation','reply']);assert.equal(sc.additionalProperties,false);
 const prompt=fs.readFileSync(0,'utf8').trimEnd(),data=JSON.parse(prompt.split('\n').at(-2)),marker=data.text;
 assert(prompt.endsWith(nonce+'.'));assert(!prompt.includes(process.env.OPENAI_API_KEY));
 if(marker.includes('[hang]')){setTimeout(()=>{},10000);return;}
 if(marker.includes('[oversize]')){process.stdout.write('x'.repeat(2*1024*1024+1));return;}
 if(marker.includes('[malformed]')){console.log('raw invalid result');return;}
 const has=x=>marker.includes('['+x+']'),model='gpt-fixture',payload={correlation:has('foreign')?'other':nonce,reply:'qwen fixture '+data.sequence};
 if(has('echo'))payload.reply=process.env.OPENAI_API_KEY;if(has('echo-nonce'))payload.reply=nonce;if(has('extra'))payload.extra='forbidden';if(has('empty'))payload.reply=' ';
 const init={type:'system',subtype:'init',uuid:session,session_id:session,cwd:process.cwd(),qwen_code_version:has('version')?'0.33.0':'0.34.0',tools:has('tool-inventory')?['structured_output','run_shell_command']:['structured_output'],mcp_servers:has('mcp')?[{name:'foreign'}]:[],model:has('model')?'gpt-other':model,permission_mode:has('yolo')?'yolo':'default'};
 const call=uuid(),msg=uuid(),toolMsg={type:'assistant',uuid:msg,session_id:session,parent_tool_use_id:has('subagent')?'foreign':null,message:{id:msg,type:'message',role:'assistant',model,content:[{type:'tool_use',id:call,name:has('foreign-tool')?'read_file':'structured_output',input:has('redacted')?{__redacted:'structured_output payload (see stdout result)'}:has('wrong-tool-payload')?{correlation:nonce,reply:'different'}:payload}]}};
 const confirm={type:'user',uuid:uuid(),session_id:session,parent_tool_use_id:null,message:{role:'user',content:[{type:'tool_result',tool_use_id:has('wrong-call')?'other':call,is_error:has('tool-error')}]}};
 const end={type:'result',subtype:'success',uuid:uuid(),session_id:has('wrong-session')?uuid():session,is_error:false,terminal_reason:has('refusal')?'model_refusal':has('missing-reason')?undefined:'completed',num_turns:has('turns')?2:1,permission_denials:has('denied')?[{}]:[],result:has('mismatch')?'plain':JSON.stringify(payload),structured_result:has('plain')?undefined:payload};
 if(has('error'))end.is_error=true;
 const rows=[init,toolMsg,confirm,end];
 if(has('no-tool'))rows.splice(1,2);if(has('no-confirm'))rows.splice(2,1);
 if(has('fallback'))rows.splice(1,0,{type:'system',subtype:'model_fallback',uuid:uuid(),session_id:session});
 if(has('two-results'))rows.splice(3,0,{...end,uuid:uuid()});
 if(has('duplicate-uuid'))rows[2].uuid=rows[1].uuid;
 console.log(JSON.stringify(rows));
 if(has('multiple'))console.log(JSON.stringify(rows));
 if(has('signal')){process.kill(process.pid,'SIGTERM');return;}
 if(has('failed'))process.exitCode=1;
 if(has('cancelled'))process.exitCode=143;
 if(has('budget'))process.exitCode=55;
}catch{process.exitCode=9;}
