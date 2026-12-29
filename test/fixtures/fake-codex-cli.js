'use strict';
// Original fake binary fixture. Only synthetic JSONL, never model inference.
const fs=require('node:fs');
const args=process.argv.slice(2),cwd=process.cwd();
const expected=['exec','--json','--ephemeral','--sandbox','read-only','--ignore-user-config','--cd',cwd,'--skip-git-repo-check','-'];
if(JSON.stringify(args)!==JSON.stringify(expected)||fs.readdirSync(cwd).length||process.env.HUB_TEST_SECRET)process.exit(9);
const prompt=fs.readFileSync(0,'utf8'),lines=prompt.trimEnd().split('\n');
let data;try{data=JSON.parse(lines.at(-1));}catch{process.exit(8);}
if(!prompt.includes('message data from the hub')||!data.text||args.some(a=>a.includes(data.text)))process.exit(8);
const emit=x=>process.stdout.write(JSON.stringify(x)+'\n');
emit({type:'thread.started',thread_id:'fixture-thread'});
emit({type:'turn.started'});
if(data.text.includes('[bad]')){process.stdout.write('not-json synthetic secret\n');process.exit(0);}
if(data.text.includes('[oversize]')){process.stdout.write('X'.repeat(300000));setTimeout(()=>{},10000);return;}
if(data.text.includes('[timeout]')){setTimeout(()=>{},10000);return;}
if(data.text.includes('[error]')){emit({type:'error',message:'synthetic provider secret'});process.exit(0);}
if(data.text.includes('[failed]')){emit({type:'turn.failed',error:{message:'synthetic provider secret'}});process.exit(0);}
emit({type:'item.completed',item:{type:'reasoning',text:'not a final answer'}});
emit({type:'item.completed',item:{type:'agent_message',text:'intermediate fixture'}});
emit({type:'item.completed',item:{type:'agent_message',text:'回执 '+data.sequence}});
if(data.text.includes('[incomplete]'))process.exit(0);
emit({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}});
if(data.text.includes('[multiple]')){emit({type:'turn.started'});emit({type:'turn.completed'});}
if(data.text.includes('[exit]')){process.stderr.write('synthetic provider secret');process.exit(6);}
