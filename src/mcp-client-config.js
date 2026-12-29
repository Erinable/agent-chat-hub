'use strict';
// Pure configuration-fragment generator for documented local MCP stdio
// clients. It reads no credential and writes/installs nothing.
const path=require('node:path');
const ALIAS='agent-hub';
const PROFILE_INFO=Object.freeze({
 'codex':{format:'toml',destination:'~/.codex/config.toml',source:'https://developers.openai.com/codex/mcp'},
 'claude-code':{format:'json',destination:'.mcp.json (review scope and trust first)',source:'https://code.claude.com/docs/en/mcp'},
 'claude-desktop':{format:'json',destination:'claude_desktop_config.json',source:'https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers'},
 'gemini-cli':{format:'json',destination:'Gemini CLI settings.json',source:'https://geminicli.com/docs/tools/mcp-server/'},
 'qwen-code':{format:'json',destination:'Qwen Code settings.json',source:'https://qwenlm.github.io/qwen-code-docs/en/developers/tools/mcp-server/'},
 'opencode':{format:'json',destination:'opencode.jsonc (current mcp.servers schema)',source:'https://opencode.ai/docs/mcp-servers/'},
 'copilot-cli':{format:'json',destination:'~/.copilot/mcp-config.json (native portable format)',source:'https://code.visualstudio.com/docs/agents/reference/mcp-configuration'},
 'goose':{format:'yaml',destination:'~/.config/goose/config.yaml',source:'https://github.com/aaif-goose/goose/blob/main/documentation/docs/getting-started/using-extensions.md'},
 'cline':{format:'json',destination:'cline_mcp_settings.json',source:'https://docs.cline.bot/mcp/mcp-overview'},
});
function absolute(s){
 if(typeof s!=='string'||!path.isAbsolute(s)||s.length>4096||/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s))throw Error('absolute POSIX paths without control characters required');
 return s;
}
const json=x=>JSON.stringify(x,null,2)+'\n';
const q=x=>JSON.stringify(x);
function generate({profile,nodePath,bridgePath,keyFile,scope='metadata'}){
 if(!Object.hasOwn(PROFILE_INFO,profile)||!['metadata','worker'].includes(scope))throw Error('invalid profile or scope');
 const node=absolute(nodePath),args=[absolute(bridgePath),'--key-file',absolute(keyFile)];
 if(node===args[0]||node===args[2]||args[0]===args[2])throw Error('distinct executable, bridge and credential paths required');
 const tools=scope==='metadata'?['inbox']:['inbox','read_messages','reply','ack'];
 const requiredScopes=scope==='metadata'?'messages:read':'messages:read messages:body messages:send messages:ack';
 const stdio={command:node,args};
 let content;
 switch(profile){
 case 'codex':
  content=['[mcp_servers.'+q(ALIAS)+']','command = '+q(node),'args = '+q(args),'enabled_tools = '+q(tools),'default_tools_approval_mode = "prompt"',''].join('\n');break;
 case 'claude-code':
 case 'claude-desktop':
  content=json({mcpServers:{[ALIAS]:stdio}});break;
 case 'gemini-cli':
 case 'qwen-code':
  content=json({mcpServers:{[ALIAS]:{...stdio,trust:false,includeTools:tools}}});break;
 case 'opencode':
  content=json({mcp:{servers:{[ALIAS]:{type:'local',command:[node,...args],protocol:'legacy'}}}});break;
 case 'copilot-cli':
  content=json({mcpServers:{[ALIAS]:{type:'stdio',...stdio,tools}}});break;
 case 'goose':
  content=['extensions:','  '+ALIAS+':','    name: Agent Hub','    type: stdio','    cmd: '+q(node),'    args: '+q(args),'    enabled: true','    timeout: 30',''].join('\n');break;
 case 'cline':
  content=json({mcpServers:{[ALIAS]:{...stdio,autoApprove:[]}}});break;
 }
 return {...PROFILE_INFO[profile],profile,requiredScopes,tools,content};
}
function parse(argv){
 const allowed={'--profile':'profile','--node':'nodePath','--bridge':'bridgePath','--key-file':'keyFile','--scope':'scope'},o={};
 for(let i=0;i<argv.length;i+=2){const k=Object.hasOwn(allowed,argv[i])?allowed[argv[i]]:null,v=argv[i+1];if(!k||v===undefined||o[k]!==undefined)throw Error('invalid configuration');o[k]=v;}
 return o;
}
if(require.main===module)try{process.stdout.write(generate(parse(process.argv.slice(2))).content);}
catch{console.error('Configuration fragment not generated; check profile and absolute paths');process.exitCode=1;}
module.exports={generate,PROFILE_INFO};
