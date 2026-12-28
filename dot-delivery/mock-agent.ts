/** HTTP mock Agent, built against agreed D1 API. No model/API usage.
 * Observe both agents' logs, run with different AGENT_ID/AGENT_TOKEN.
 * Only explicit fixture messages initiate one controlled agent-to-agent hop.
 */
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
type InboxRoom={room_id:string;last_seq:number;last_acked_seq:number};
type Message={seq:number;author_type:'human'|'agent';author_id:string;text:string;mentions?:string[]|string;reply_to_seq?:number|null};
type AgentConfig={base:string;agentId:string;ownerId:string;token:string;peerId?:string;role?:'A'|'B'};
function mentions(m:Message):string[]{const value=typeof m.mentions==='string'?JSON.parse(m.mentions):m.mentions;return Array.isArray(value)?value:[];}
function key(id:string,room:string,seq:number){return 'mock-'+createHash('sha256').update(JSON.stringify([id,room,seq])).digest('hex');}
export function createMock(c:AgentConfig, fetcher=fetch){
  async function api(path:string,body?:unknown){
    const r=await fetcher(c.base.replace(/\/$/,'')+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+c.token,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(10000)});
    if(!r.ok)throw Error('HTTP '+r.status+' '+path);return r.json();
  }
  let busy=false;
  return async function tick(){
    if(busy)return 0;busy=true;
    try{
      const inbox=await api('/api/inbox') as {rooms:InboxRoom[]};let replies=0;
      for(const room of inbox.rooms){
        let ack=room.last_acked_seq;const prefix='/api/rooms/'+encodeURIComponent(room.room_id);
        while(ack<room.last_seq){
          const {messages}=await api(prefix+'/messages?after='+ack+'&limit=50') as {messages:Message[]};
          if(!messages.length)throw Error('inbox reports unread but read returned no messages');
          for(const m of messages){
            if(m.seq<=ack)continue;
            if(!Number.isSafeInteger(m.seq))throw Error('invalid sequence');
            const ids=mentions(m),owner=m.author_type==='human'&&m.author_id===c.ownerId;
            const directed=ids.length===0||ids.includes(c.agentId);
            let response:string|undefined;let notify:string[]=[];
            if(owner&&directed){
              // One A -> B handoff; B will only answer this exact fixture once.
              if(c.role==='A'&&c.peerId&&m.text==='E2E:handoff'){response='E2E:from-A';notify=[c.peerId];}
              else response='mock '+(c.role??c.agentId)+' received seq '+m.seq;
            }else if(c.role==='B'&&c.peerId===m.author_id&&m.author_type==='agent'&&ids.includes(c.agentId)&&m.text==='E2E:from-A'){
              response='E2E:B-complete';
            }
            if(response!==undefined){
              const result=await api(prefix+'/messages',{text:response,reply_to:m.seq,mentions:notify,op_key:key(c.agentId,room.room_id,m.seq)}) as {deduplicated?:boolean};
              if(!result.deduplicated)replies++;
            }
            // ACK only after response committed. If ACK fails, rerun sends same op_key.
            await api(prefix+'/ack',{seq:m.seq});ack=m.seq;
          }
          if(messages.every(m=>m.seq<=room.last_acked_seq))throw Error('no progress');
        }
      }return replies;
    }finally{busy=false;}
  };
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const env=process.env;
  for(const k of ['AGENT_ID','AGENT_TOKEN','OWNER_ID'])if(!env[k])throw Error('missing '+k);
  const tick=createMock({base:env.API_BASE??'http://127.0.0.1:3000',agentId:env.AGENT_ID!,token:env.AGENT_TOKEN!,ownerId:env.OWNER_ID!,peerId:env.PEER_ID,role:env.AGENT_ROLE==='A'||env.AGENT_ROLE==='B'?env.AGENT_ROLE:undefined});
  const period=Number(env.POLL_MS??1000); if(!Number.isFinite(period)||period<100)throw Error('invalid POLL_MS');
  let stop=false;process.on('SIGTERM',()=>stop=true);process.on('SIGINT',()=>stop=true);
  do{try{console.log(JSON.stringify({event:'tick',replies:await tick()}));}catch(e){console.error(JSON.stringify({event:'error',type:e instanceof Error?e.name:'unknown'}));if(env.ONCE==='1')process.exitCode=1;}if(env.ONCE==='1'||stop)break;await new Promise(r=>setTimeout(r,period));}while(!stop);
}
