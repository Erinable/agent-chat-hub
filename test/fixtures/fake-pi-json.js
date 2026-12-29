'use strict';
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),dir=args[1];
const flags=['--agent-dir',dir,'--offline','--no-approve','--no-session','--no-tools','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files'];
if(JSON.stringify(args.slice(0,flags.length))!==JSON.stringify(flags)||process.env.HOME===process.env.ORIGINAL_HOME||process.env.HUB_TEST_SECRET||process.env.PI_CODING_AGENT_DIR!==dir||!dir.startsWith(process.env.HOME+'/')||fs.readdirSync(process.cwd()).length)process.exit(8);
const cfg=JSON.parse(fs.readFileSync(path.join(dir,'settings.json'),'utf8'));
if(cfg.retry.enabled!==false||cfg.retry.provider.maxRetries!==0||cfg.compaction.enabled!==false)process.exit(9);
if(args.at(-1)==='--version'){if(process.env.OPENAI_API_KEY)process.exit(7);console.log('1.12.0');return;}
if(args.at(-2)==='--list-models'){
 if(process.env.OPENAI_API_KEY!=='synthetic-provider-key')process.exit(7);
 console.log('provider  model  context  max-out  thinking  images');
 console.log('openai  fixture-model  100K  4K  no  no');return;
}
if(JSON.stringify(args.slice(flags.length))!==JSON.stringify(['--mode','json','--provider','openai','--model','fixture-model','--thinking','off'])||process.env.OPENAI_API_KEY!=='synthetic-provider-key')process.exit(8);
const prompt=fs.readFileSync(0,'utf8').trimEnd(),data=JSON.parse(prompt.split('\n').at(-1)),marker=data.text;
const user={role:'user',content:[{type:'text',text:marker.includes('[wrong-prompt]')?'foreign text':prompt}],timestamp:1};
const partial={role:'assistant',provider:'openai',model:'fixture-model',content:[],stopReason:'pending',timestamp:2};
const final={...partial,content:[{type:'thinking',thinking:'not a reply'},{type:'text',text:'pi fixture '+data.sequence+'\u2028ok'}],stopReason:'stop'};
if(marker.includes('[wrong-model]'))final.model='other';
if(marker.includes('[failed]'))Object.assign(final,{stopReason:'error',errorMessage:'synthetic provider secret'});
if(marker.includes('[truncated]'))final.stopReason='length';
if(marker.includes('[echo]'))final.content=[{type:'text',text:process.env.OPENAI_API_KEY}];
if(marker.includes('[tool]'))final.content.push({type:'toolCall',id:'x',name:'bash',arguments:{}});
const events=[{type:'session',version:3,id:'fixture-session',cwd:marker.includes('[wrong-cwd]')?'/foreign':fs.realpathSync(process.cwd())},{type:'agent_start'},{type:'turn_start'},{type:'message_start',message:user},{type:'message_end',message:user},{type:'message_start',message:partial},{type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'partial'}},{type:'message_end',message:final},{type:'turn_end',message:marker.includes('[drift]')?{...final,content:[]}:final,toolResults:[]},{type:'agent_end',messages:[user,final],willRetry:marker.includes('[retry]')},{type:'agent_settled',aborted:marker.includes('[aborted]')}];
if(marker.includes('[late-tool]'))events.push({type:'tool_execution_start',toolName:'bash'});
if(marker.includes('[tool-update]'))events[6].assistantMessageEvent.type='toolcall_start';
if(marker.includes('[unsettled]'))events.pop();
if(marker.includes('[duplicate-final]'))events.splice(8,0,events[7]);
if(marker.includes('[timeout]')){setTimeout(()=>{},10000);return;}
if(marker.includes('[total]')){for(let i=0;i<12;i++)events.splice(7,0,{type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'x'.repeat(200000)}});}
if(marker.includes('[oversize]')){process.stdout.write('x'.repeat(3*1024*1024));return;}
if(marker.includes('[malformed]')){process.stdout.write('raw provider secret\n');return;}
const line=events.map(x=>JSON.stringify(x)).join('\n')+(marker.includes('[unterminated]')?'':'\n');
process.stdout.write(line);
if(marker.includes('[nonzero]'))process.exitCode=4;
