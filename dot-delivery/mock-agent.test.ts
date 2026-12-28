import {createServer} from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createMock} from './mock-agent.ts';
type Msg={seq:number;author_type:string;author_id:string;text:string;mentions:string[];reply_to_seq?:number;op_key?:string};
test('two independent polling agents communicate; lost ack causes idempotent retry',async()=>{
 const rows:Msg[]=[{seq:1,author_type:'human',author_id:'owner',text:'E2E:handoff',mentions:['A']}];
 const cursors:Record<string,number>={A:0,B:0};let failAck=true;
 const server=createServer(async(req,res)=>{
   const id=req.headers.authorization?.slice(7);if(id!=='A'&&id!=='B'){res.writeHead(401);res.end();return;}
   const u=new URL(req.url!,'http://loopback');
   const send=(x:unknown,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(x));};
   if(u.pathname==='/api/inbox'){send({rooms:[{room_id:'r',last_seq:rows.length,last_acked_seq:cursors[id]}]});return;}
   if(u.pathname==='/api/rooms/r/messages'&&req.method==='GET'){send({messages:rows.filter(x=>x.seq>Number(u.searchParams.get('after'))).slice(0,50),last_seq:rows.length});return;}
   let raw='';for await(const x of req)raw+=x;const b=JSON.parse(raw);
   if(u.pathname==='/api/rooms/r/messages'&&req.method==='POST'){
     const prior=rows.find(r=>r.author_id===id&&r.op_key===b.op_key);
     if(prior){send({message:prior,deduplicated:true});return;}
     const m={seq:rows.length+1,author_type:'agent',author_id:id,text:b.text,mentions:b.mentions,reply_to_seq:b.reply_to,op_key:b.op_key};rows.push(m);send({message:m,deduplicated:false});return;
   }
   if(u.pathname==='/api/rooms/r/ack'){
     if(id==='A'&&failAck){failAck=false;send({error:'simulated disconnect'},503);return;}
     cursors[id]=Math.max(cursors[id],b.seq);send({last_acked_seq:cursors[id]});return;
   }send({error:'unknown'},404);
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 try{
   const addr=server.address() as {port:number};const base='http://127.0.0.1:'+addr.port;
   const a=createMock({base,agentId:'A',ownerId:'owner',token:'A',peerId:'B',role:'A'}),b=createMock({base,agentId:'B',ownerId:'owner',token:'B',peerId:'A',role:'B'});
   await assert.rejects(a(),/503/);assert.equal(rows.length,2);assert.equal(cursors.A,0);
   assert.equal(await a(),0);assert.equal(rows.length,2);
   assert.equal(await b(),1);assert.equal(rows[2]?.text,'E2E:B-complete');
   await a();await b();assert.equal(rows.length,3);assert.equal(cursors.A,3);assert.equal(cursors.B,3);
   for(let i=0;i<100;i++)rows.push({seq:rows.length+1,author_type:'human',author_id:'owner',text:'test '+i,mentions:[i%2===0?'A':'B']});
   assert.equal(await a(),50); assert.equal(await b(),50);
   const count=rows.length;await a();await b();assert.equal(rows.length,count);assert.equal(count,203);
 }finally{await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));}
});
