const versions=['2025-11-25','2025-06-18','2025-03-26'];
export async function boundedBody(request,max){
  const reader=request.body?.getReader();
  if(!reader)throw Error();
  const buf=new Uint8Array(max);
  let n=0;
  for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    if(n+value.byteLength>max){await reader.cancel();throw Error()}
    buf.set(value,n);n+=value.byteLength;
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n));
}

export async function dispatch(request,env,dial,{serverName,instructions,tools,execute}){
  if(request.method!=='POST')return new Response(null,{status:405,headers:{Allow:'POST'}});
  if(!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type')||''))return new Response(null,{status:415});
  let msg,id=null;
  const rpc=(body,status=200)=>Response.json({jsonrpc:'2.0',id,...body},{status});
  const error=(code,message,status)=>rpc({error:{code,message}},status);
  try{msg=JSON.parse(await boundedBody(request,65536))}
  catch{return error(-32700,'Invalid JSON or payload too large',400)}
  if(Array.isArray(msg)||msg?.jsonrpc!=='2.0'||typeof msg.method!=='string')return error(-32600,'Invalid request',400);
  if(msg.id===undefined)return new Response(null,{status:202});
  if(!['number','string'].includes(typeof msg.id))return error(-32600,'Invalid ID',400);
  id=msg.id;
  const p=msg.params||{};
  if(typeof p!=='object'||Array.isArray(p))return error(-32602,'Invalid params');
  let result;
  switch(msg.method){
    case 'initialize':
      result={protocolVersion:versions.includes(p.protocolVersion)?p.protocolVersion:versions[0],
        capabilities:{tools:{listChanged:false}},serverInfo:{name:serverName,version:'2.0.0'},
        instructions};
      break;
    case 'ping':result={};break;
    case 'tools/list':result={tools};break;
    case 'tools/call':
      result=await execute(p,env,dial);
      if(!result)return error(-32602,'Unknown tool');
      break;
    case 'resources/list':result={resources:[]};break;
    case 'prompts/list':result={prompts:[]};break;
    case 'resources/templates/list':result={resourceTemplates:[]};break;
    default:return error(-32601,'Method not found');
  }
  return rpc({result});
}
