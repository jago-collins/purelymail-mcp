import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash,generateKeyPairSync,sign} from 'node:crypto';
import {Miniflare,Response,convertV4MiniflareOptions} from 'miniflare';
import {build} from 'esbuild';
import {options} from './build.mjs';
import {readFileSync} from 'node:fs';
const root='https://reader.example.invalid';
const client='https://chatgpt.com/oauth/client.json';
const redirect='https://chatgpt.com/connector_platform_oauth_redirect';
const resource=root+'/mcp';
const keys='https://chatgpt.com/oauth/jwks.json';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const generate=()=>randomBytes(32).toString('base64url');
const auth={client_id:client,redirect_uri:redirect,resource,response_type:'code',scope:'mail:read offline_access',code_challenge_method:'S256'};
const bindings={READER_KEY:generate(),IMAP_USER:'test@example.invalid',IMAP_PASSWORD:generate()};
const bundle=await build({...options,write:false,stdin:{contents:
  "import {fakeDial} from './fake-imap.mjs';import {createWorker} from './oauth.mjs';export default createWorker('"+root+"',fakeDial);",
  resolveDir:process.cwd()}});
const calls=[];
const settings=(bind=bindings)=>convertV4MiniflareOptions({cf:false,workers:[{
  name:'fake',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-08-01',
  compatibilityFlags:['global_fetch_strictly_public'],kvNamespaces:['OAUTH_KV'],bindings:bind,
  outboundService:async req=>{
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
  assert.ok(!html.includes(bindings.IMAP_USER)&&!html.includes(bindings.READER_KEY));
  assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const handle=html.match(/name="handle" value="([^"]+)"/)[1];
  const cookie=r.headers.get('set-cookie');
  assert.ok(cookie.includes('HttpOnly')&&cookie.includes('Secure'));
  return {verifier,state,handle,cookie:cookie.split(';')[0]};
}
const submit=(s,fields={},headers={})=>form('/authorize',{handle:s.handle,decision:'approve',key:bindings.READER_KEY,...fields},{origin:root,cookie:s.cookie,...headers});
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
  assert.ok(d.scope.split(' ').includes('mail:read'));
  assert.equal(d.expires_in,3600);
  return d;
}
const refresh=t=>({grant_type:'refresh_token',client_id:client,resource,refresh_token:t.refresh_token});
test('production bundle contains no test transport or keys',()=>{
  const src=readFileSync('inbox-reader.js','utf8');
  assert.ok(!src.includes('fake server')&&!src.includes('Invoice for pies')&&!src.includes(bindings.READER_KEY));
  assert.ok(src.includes('imap.purelymail.com')&&src.includes('cloudflare:sockets'));
});
test('OAuth discovery and strict separation from the existing reader',async()=>{
  const discovery=await (await req('/.well-known/oauth-authorization-server')).json();
  assert.equal(discovery.issuer,root);
  assert.equal(discovery.client_id_metadata_document_supported,true);
  assert.equal(discovery.authorization_response_iss_parameter_supported,true);
  assert.equal(discovery.registration_endpoint,undefined);
  assert.deepEqual(discovery.code_challenge_methods_supported,['S256']);
  assert.deepEqual(discovery.grant_types_supported.sort(),['authorization_code','refresh_token']);
  for(const suffix of ['','/mcp']){
    const meta=await (await req('/.well-known/oauth-protected-resource'+suffix)).json();
    assert.equal(meta.resource,resource);assert.deepEqual(meta.scopes_supported,['mail:read']);
  }
  const challenge=await rpc(null,'initialize');
  assert.equal(challenge.status,401);
  assert.match(challenge.headers.get('www-authenticate'),/oauth-protected-resource\/mcp/);
  assert.equal((await rpc(bindings.READER_KEY)).status,401);
  assert.equal((await rpc('bad','tools/list',{}, {origin:'https://wrong.invalid'})).status,403);
  assert.equal((await req('/mcp?access_token=bad')).status,404);
  const r=await form('/',{op:'login',key:bindings.READER_KEY},{origin:root});
  assert.equal(r.status,200);
  const cookie=r.headers.get('set-cookie').split(';')[0];
  assert.equal((await rpc(null,'tools/list',{},{cookie})).status,401);
  assert.match(await (await req('/',{headers:{cookie}})).text(),/QUERY syntax/);
});
test('client, redirect, resource, PKCE, scopes and origin are pinned',async()=>{
  for(const param of [{client_id:'https://other.invalid/client.json'},{redirect_uri:redirect+'?redirect=other'},{response_type:'token'},{state:''},{code_challenge_method:'plain'},{code_challenge:''},{scope:'mail:write'},{resource:root+'/not-mail'}]){
    assert.equal((await req(open(param).url)).status,400);
  }
  assert.equal((await req(open().url+'&client_id=other')).status,400);
  assert.equal((await token({client_id:'https://other.invalid/client.json'})).status,400);
  const s=await start();
  assert.equal((await submit(s,{},{origin:'https://other.invalid'})).status,403);
  assert.equal((await submit(s,{},{cookie:''})).status,400);
  assert.equal((await submit(s,{key:'incorrect'})).status,401);
  const result=await submit(s,{decision:'deny',key:''});
  assert.equal(result.status,303);
  assert.equal(new URL(result.headers.get('location')).searchParams.get('error'),'access_denied');
  assert.equal((await submit(s)).status,400);
});
test('wrong verifier and wrong resource never return a token',async()=>{
  const data=await code(await start());
  for(const edit of [{code_verifier:generate()},{resource:root+'/not-this-resource'}]){
    const r=await token({...data,...edit});
    assert.equal(r.status,400);assert.ok(!(await r.json()).access_token);
  }
});
test('signed ChatGPT-style client, single-use consent, discovery, mail and revocation',async()=>{
  const s=await start(),grant=await code(s);
  assert.equal((await submit(s)).status,400);
  const assertion=signed(grant);
  delete assertion.client_id;
  const t=await exchange(assertion);
  const access=t.access_token;
  const init=await (await rpc(access,'initialize',{protocolVersion:'2025-11-25'})).json();
  assert.equal(init.result.serverInfo.name,'inbox-reader');
  const listing=await (await rpc(access)).json();
  assert.deepEqual(listing.result.tools.map(x=>x.name),['search_mail','preview_mail','read_mail']);
  for(const spec of listing.result.tools){
    assert.ok(spec.annotations.readOnlyHint);assert.equal(spec.securitySchemes[0].type,'oauth2');
  }
  const run=async(name,args)=>{
    const r=await rpc(access,'tools/call',{name,arguments:args});
    assert.equal(r.status,200);
    assert.equal(r.headers.get('cache-control'),'no-store');
    return (await r.json()).result;
  };
  const get=async(name,args)=>{
    const result=await run(name,args);
    assert.equal(result.isError,false,result.content[0].text.slice(0,80));
    return JSON.parse(result.content[0].text);
  };
  const query='(subject:invoice OR subject:bill) since:2026-12-01';
  const x=await get('search_mail',{query,limit:2});
  assert.equal(x.count,3);assert.equal(x.next,'45:9');assert.equal(x.rows[0][0],'45:13');
  const next=await get('search_mail',{query,before_id:x.next,limit:2});
  assert.deepEqual(next.rows.map(r=>r[0]),['45:7']);assert.ok(!next.next);
  assert.deepEqual(await get('search_mail',{query,limit:0}),{count:3});
  assert.deepEqual(await get('search_mail',{query:'subject:missing'}),{count:0,rows:[]});
  const id=x.rows[0][0];
  const preview=await get('preview_mail',{id});assert.ok(preview.more&&preview.text.length===1200);
  assert.ok((await get('read_mail',{id})).text.length>1200);
  assert.equal((await run('read_mail',{id:'47:13'})).isError,true);
  assert.equal((await run('search_mail',{query,folder:'Sent'})).isError,true);
  assert.equal((await run('search_mail',{query,limit:100})).isError,true);
  assert.equal((await run('read_mail',{id:'45:7\r\nSTORE'})).isError,true);
  for(const name of ['send_mail','delete_mail','imap','move','execute']){
    const invalid=await (await rpc(access,'tools/call',{name,arguments:{}})).json();
    assert.equal(invalid.error.code,-32602);
  }
  const browser=await req('/',{method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},body:JSON.stringify({op:'find',q:'hello'})});
  assert.equal(browser.status,401);
  const t2=await exchange(signed(refresh(t)));
  assert.ok(t2.access_token!==access&&t2.refresh_token!==t.refresh_token);
  assert.equal((await rpc(t2.access_token)).status,200);
  const revoked=await token(signed({token:t2.refresh_token,client_id:client,token_type_hint:'refresh_token'}));
  assert.equal(revoked.status,200);
  assert.equal((await rpc(t2.access_token)).status,401);
  assert.ok((await token(refresh(t2))).status>=400);
});
test('public client with PKCE, second approval revokes first, key rotation invalidates grant',async()=>{
  const a=await exchange(await code(await start({scope:'mail:read'})));
  const b=await exchange(await code(await start()));
  assert.equal((await rpc(a.access_token)).status,401);
  assert.equal((await rpc(b.access_token)).status,200);
  await mf.setOptions(settings({...bindings,READER_KEY:generate()}));
  assert.equal((await rpc(b.access_token)).status,401);
  assert.equal((await token(refresh(b))).status,400);
});
