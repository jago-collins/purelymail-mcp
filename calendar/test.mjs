import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash,generateKeyPairSync,sign} from 'node:crypto';
import {Miniflare,Response,convertV4MiniflareOptions} from 'miniflare';
import {readFileSync} from 'node:fs';
const root='https://calendar-mcp.quiet-firth-17f5c9.workers.dev';
const client='https://chatgpt.com/oauth/client.json';
const redirect='https://chatgpt.com/connector_platform_oauth_redirect';
const resource=root+'/mcp';
const keys='https://chatgpt.com/oauth/jwks.json';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const generate=()=>randomBytes(32).toString('base64url');
const auth={client_id:client,redirect_uri:redirect,resource,response_type:'code',scope:'calendar:manage offline_access',code_challenge_method:'S256'};
const bindings={CALENDAR_KEY:generate(),DAV_USER:'test@example.invalid',EVENT_URL:'https://purelymail.com/webdav/1/caldav/Cal/',DAV_PASSWORD:'aaaa bbbb cccc dddd eeee'};
const bundle=readFileSync('dist/calendar.js','utf8');
let content,href,version=0
const calls=[];
const settings=(bind=bindings)=>convertV4MiniflareOptions({cf:false,workers:[{
  name:'fake',modules:true,script:bundle,compatibilityDate:'2026-08-01',
  compatibilityFlags:['global_fetch_strictly_public'],kvNamespaces:['OAUTH_KV'],bindings:bind,
  outboundService:async req=>{
    if(req.url.startsWith(bindings.EVENT_URL)){
      const etag='"'+version+'"'
      if(req.method==='PUT'){
        if(version?req.headers.get('If-Match')!==etag:req.headers.get('If-None-Match')!=='*')return new Response(null,{status:412})
        href=req.url;content=await req.text()
        return new Response(null,{status:201,headers:{etag:'"'+(++version)+'"'}})
      }
      if(req.method==='GET')return new Response(content,{headers:{etag}})
      if(req.method==='REPORT')return new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>'+href+'</d:href><d:propstat><d:status>HTTP/1.1 200 OK</d:status><d:prop><d:getetag>'+etag+'</d:getetag><c:calendar-data>'+content+'</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>',{status:207})
    }
    calls.push(req.url);
    const headers={'Cache-Control':'public, max-age=300','Content-Type':'application/json'};
    if(req.url===client)return new Response(JSON.stringify({
      client_id:client,client_uri:'https://chatgpt.com/',client_name:'ChatGPT',redirect_uris:[redirect],
      token_endpoint_auth_method:'private_key_jwt',token_endpoint_auth_methods_supported:['none','private_key_jwt'],
      token_endpoint_auth_signing_alg:'RS256',jwks_uri:keys,grant_types:['authorization_code','refresh_token'],response_types:['code']
    }),{headers});
    if(req.url===keys)return new Response(JSON.stringify({keys:[{...publicKey.export({format:'jwk'}),kid:'test',use:'sig',alg:'RS256'}]}),{headers});
    return new Response(null,{status:403});
  }
}]});
const mf=new Miniflare(settings());
after(async()=>{await mf.dispose();assert.ok(calls.every(u=>[client,keys].includes(u)))});
const req=(path,opts={})=>mf.dispatchFetch(root+path,{redirect:'manual',...opts});
const form=(path,fields,headers={})=>req(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(fields).toString()});
const rpc=(token,method='tools/list',params={},headers={})=>req('/mcp',{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify({jsonrpc:'2.0',method,params,id:1})});
const open=(params={})=>{
  const verifier=generate(),state=generate();
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  const url='/authorize?'+new URLSearchParams({...auth,code_challenge:challenge,state,...params});
  return {url,verifier,state};
};
async function start(params={}){
  const {url,verifier,state}=open(params);
  const r=await req(url);
  const html=await r.text();
  assert.equal(r.status,200,html.slice(0,110));
  assert.ok(!html.includes(bindings.DAV_USER)&&!html.includes(bindings.CALENDAR_KEY));
  assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const handle=html.match(/name="handle" value="([^"]+)"/)[1];
  const cookie=r.headers.get('set-cookie');
  assert.ok(cookie.includes('HttpOnly')&&cookie.includes('Secure'));
  return {verifier,state,handle,cookie:cookie.split(';')[0]};
}
const submit=(s,fields={},headers={})=>form('/authorize',{handle:s.handle,decision:'approve',key:bindings.CALENDAR_KEY,...fields},{origin:root,cookie:s.cookie,...headers});
async function code(s){
  const r=await submit(s);
  assert.equal(r.status,303,(await r.text()).slice(0,90));
  const target=new URL(r.headers.get('location'));
  assert.equal(target.origin+target.pathname,redirect);
  assert.equal(target.searchParams.get('iss'),root);
  assert.equal(target.searchParams.get('state'),s.state);
  assert.ok(target.searchParams.get('code'));
  return {code:target.searchParams.get('code'),code_verifier:s.verifier,redirect_uri:redirect,client_id:client,grant_type:'authorization_code',resource};
}
const encode=obj=>Buffer.from(JSON.stringify(obj)).toString('base64url');
function signed(data){
  const now=Math.floor(Date.now()/1000);
  const base=encode({kid:'test',alg:'RS256',typ:'JWT'})+'.'+encode({iss:client,sub:client,aud:root+'/oauth/token',iat:now,exp:now+110,jti:generate()});
  const signature=sign('sha256',Buffer.from(base),privateKey).toString('base64url');
  return {...data,client_assertion_type:'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',client_assertion:base+'.'+signature};
}
const token=fields=>form('/oauth/token',fields);
async function exchange(fields){
  const r=await token(fields);
  const d=await r.json();
  assert.equal(r.status,200,d.error_description||d.error);
  assert.ok(d.access_token&&d.refresh_token);
  assert.equal(d.resource,resource);
  assert.ok(d.scope.split(' ').includes('calendar:manage'));
  assert.equal(d.expires_in,3600);
  return d;
}
const refresh=t=>({grant_type:'refresh_token',client_id:client,resource,refresh_token:t.refresh_token});
test('ChatGPT OAuth, discovery, synthetic DAV and revocation',async()=>{
  assert.equal((await req(open({scope:'mail:read'}).url)).status,400);
  assert.equal((await rpc(null)).status,401);
  assert.equal((await rpc(bindings.CALENDAR_KEY)).status,401);
  const s=await start();
  assert.equal((await submit(s,{key:generate()})).status,401);
  const t=await exchange(signed(await code(s)));
  const access=t.access_token;
  assert.equal((await (await rpc(access)).json()).result.tools.length,4)
  const call=async(name,args)=>(await (await rpc(access,'tools/call',{name,arguments:{kind:'task',...args}})).json()).result
  const created=await call('create_item',{fields:{title:'Synthetic',categories:['This Week']}})
  assert.ok(created.structuredContent?.saved,JSON.stringify(created))
  const result=await call('list_items',{category:'this week'})
  assert.equal(result.structuredContent?.items[0]?.title,'Synthetic',JSON.stringify(result))
  const {id,etag}=created.structuredContent
  assert.ok((await call('edit_item',{id,etag,fields:{completed:true}})).structuredContent?.saved)
  assert.ok((await call('edit_item',{id,etag,fields:{title:'Stale'}})).isError)
  assert.ok((await call('create_item',{fields:{title:'Bad',attendee:'x'}})).isError)
  await mf.setOptions(settings({...bindings,CALENDAR_KEY:generate()}));
  assert.equal((await rpc(access)).status,401);
  assert.equal((await token(refresh(t))).status,400);
});
import {calendar,instant} from './ical.mjs'
test('London DST, recurrence, alarms and all-day',()=>{
  assert.throws(()=>instant('2026-03-29T01:30'))
  assert.throws(()=>instant('2026-10-25T01:30'))
  for(const suffix of ['','T12:30']){
    const start='2026-07-01'+suffix,end='2026-07-02'+suffix
    const raw=calendar('event').edit({title:'Trip',start,end,recurrence:'WEEKLY;COUNT=4',reminders:[15]})
    const item=calendar('event',raw)
    assert.equal(item.info.start,start+(suffix?':00':''))
    assert.equal(item.info.recurrence,'FREQ=WEEKLY;COUNT=4')
    assert.match(raw,/TRIGGER:-PT15M/)
    assert.ok(!item.edit({reminders:[]}).includes('VALARM'))
  }
})
test('tags, extensions, scheduling guard',()=>{
  const raw=calendar('task').edit({title:'🎉'.repeat(60),categories:['Alpha,Beta','This Week']}).replace('END:VTODO','X-MOZ-TEST:keep\r\nEND:VTODO')
  const t=calendar('task',raw)
  assert.deepEqual(t.info.categories,['Alpha,Beta','This Week'])
  assert.match(t.edit({completed:true}),/X-MOZ-TEST:keep/)
  assert.throws(()=>calendar('task',raw.replace('X-MOZ-TEST','ATTENDEE')).edit({title:'test'}))
})
import {run} from './dav.mjs'
test('conditional PUT race, redirects, hostile ids and concurrent changes',async()=>{
  const raw=calendar('task').edit({title:'Original'})
  const edit={kind:'task',id:'task.ics',etag:'"v1"',fields:{title:'Edited'}}
  let puts=0
  const server=async(url,init)=>{
    assert.equal(url,bindings.EVENT_URL+'task.ics')
    assert.equal(init.redirect,'manual')
    if(init.method==='GET')return new globalThis.Response(raw,{headers:{etag:'"v1"'}})
    assert.equal(init.headers['If-Match'],'"v1"')
    puts++
    return new globalThis.Response(null,{status:412})
  }
  await assert.rejects(run('edit_item',edit,bindings,server),/Conflict/)
  for(const id of ['../abc.ics','%2F.ics','https://evil.invalid/x.ics','%252f.ics']){
    await assert.rejects(run('edit_item',{...edit,id},bindings,server),/Invalid resource/)
  }
  assert.equal(puts,1)
})
test('one collection uses separate DAV component filters',async()=>{
  for(const [kind,type] of [['event','VEVENT'],['task','VTODO']]){
    const result=await run('list_items',{kind},bindings,async(url,init)=>{
      assert.equal(url,bindings.EVENT_URL)
      assert.equal(init.method,'REPORT')
      assert.ok(init.body.includes('name="'+type+'"'))
      return new globalThis.Response('<d:multistatus xmlns:d="DAV:"/>',{status:207})
    })
    assert.deepEqual(result.items,[])
  }
})
test('Purelymail numeric carriage returns and escaped text',async()=>{
  const data=calendar('task').edit({title:'Wash & dry',notes:'Synthetic'})
    .replace('&','&amp;').replaceAll('\r','&#xd;')
  const xml='<multistatus><response><href>'+bindings.EVENT_URL+'a.ics</href><propstat><status>HTTP/1.1 200 OK</status><prop><calendar-data>'+data+'</calendar-data></prop></propstat></response></multistatus>'
  const result=await run('list_items',{kind:'task',query:'wash & dry'},bindings,async()=>new globalThis.Response(xml,{status:207}))
  assert.equal(result.skipped,0)
  assert.equal(result.items[0].title,'Wash & dry')
})
import {rangeFilter} from './range.mjs'
test('date windows across later occurrences, exclusions, due dates and London DST',()=>{
 const raw=calendar('event').edit({title:'Series',start:'2027-03-21T11:00',end:'2027-03-21T12:00',recurrence:'WEEKLY;COUNT=2'})
 const matches=(from,until,data=raw)=>rangeFilter({kind:'event',from,until})(calendar('event',data).info,data)
 assert.ok(matches('2027-03-28T11:30','2027-03-29'))
 assert.ok(!matches('2027-03-28T12:00','2027-04-06'))
 assert.ok(!matches('2027-03-28','2027-03-29',raw.replace('END:VEVENT','EXDATE;TZID=Europe/London:20270328T110000\r\nEND:VEVENT')))
 assert.ok(rangeFilter({kind:'task',from:'2034-07-01',until:'2034-07-06'})({end:'2034-07-05'},''))
})
