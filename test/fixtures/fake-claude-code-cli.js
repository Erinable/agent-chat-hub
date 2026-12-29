'use strict';
// Original synthetic print-mode JSON fixture. No API call.
const fs=require('node:fs');
const expected=['--bare','--print','--output-format','json','--tools','','--disallowedTools','mcp__*','--permission-prompts','none','--no-session-persistence','--max-turns','1','--max-budget-usd','0.1','Reply only to the provided hub message data. Do not use tools or take external actions.'];
if(JSON.stringify(process.argv.slice(2))!==JSON.stringify(expected)||process.env.ANTHROPIC_API_KEY!=='synthetic-provider-key'||process.env.HUB_TEST_SECRET||fs.readdirSync(process.cwd()).length)process.exit(9);
const prompt=fs.readFileSync(0,'utf8'),data=JSON.parse(prompt.trimEnd().split('\n').at(-1));
if(data.text.includes('[timeout]')){setTimeout(()=>{},10000);return;}
if(data.text.includes('[oversize]')){process.stdout.write('x'.repeat(3*1024*1024));return;}
if(data.text.includes('[malformed]')){process.stdout.write('raw secret');return;}
const result={type:'result',subtype:'success',is_error:false,num_turns:1,result:'claude fixture '+data.sequence};
if(data.text.includes('[failed]'))Object.assign(result,{is_error:true,subtype:'error_during_execution',result:'synthetic provider raw error'});
if(data.text.includes('[multiple]'))result.num_turns=2;
if(data.text.includes('[echo]'))result.result=process.env.ANTHROPIC_API_KEY;
if(data.text.includes('[empty]'))result.result='';
console.log(JSON.stringify(result));
if(data.text.includes('[nonzero]'))process.exit(4);
