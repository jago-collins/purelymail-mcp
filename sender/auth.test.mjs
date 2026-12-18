import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash,generateKeyPairSync,sign} from 'node:crypto';
import {Miniflare,Response,convertV4MiniflareOptions} from 'miniflare';
import {build} from 'esbuild';
import {options} from '../build.mjs';
import {readFileSync} from 'node:fs';
const root='https://sender.example.invalid';
const client='https://chatgpt.com/oauth/client.json';
const redirect='https://chatgpt.com/connector_platform_oauth_redirect';
const resource=root+'/mcp';
const keys='https://chatgpt.com/oauth/jwks.json';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const generate=()=>randomBytes(32).toString('base64url');
const auth={client_id:client,redirect_uri:redirect,resource,response_type:'code',scope:'mail:send offline_access',code_challenge_method:'S256'};
const bindings={SENDER_KEY:generate(),SMTP_USER:'test@example.invalid',SMTP_PASSWORD:'aaaa bbbb cccc dddd eeee'};
const bundle=await build({...options,write:false,stdin:{contents:
  "import {fakeDial} from './sender/fake-smtp.mjs';import {createSender} from './sender/sender.mjs';export {SendGuard} from './sender/guard.mjs';export default createSender('"+root+"',fakeDial);",
  resolveDir:process.cwd()}});
const calls=[];
const settings=(bind=bindings)=>convertV4MiniflareOptions({cf:false,workers:[{
  name:'fake',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-08-01',
  compatibilityFlags:['global_fetch_strictly_public'],durableObjects:{SEND_GUARD:{className:'SendGuard',useSQLite:true}},kvNamespaces:['OAUTH_KV'],bindings:bind,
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
  assert.ok(!html.includes(bindings.SMTP_USER)&&!html.includes(bindings.SENDER_KEY));
  assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const handle=html.match(/name="handle" value="([^"]+)"/)[1];
  const cookie=r.headers.get('set-cookie');
  assert.ok(cookie.includes('HttpOnly')&&cookie.includes('Secure'));
  return {verifier,state,handle,cookie:cookie.split(';')[0]};
}
const submit=(s,fields={},headers={})=>form('/authorize',{handle:s.handle,decision:'approve',key:bindings.SENDER_KEY,...fields},{origin:root,cookie:s.cookie,...headers});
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
  assert.ok(d.scope.split(' ').includes('mail:send'));
  assert.equal(d.expires_in,3600);
  return d;
}
const refresh=t=>({grant_type:'refresh_token',client_id:client,resource,refresh_token:t.refresh_token});
test('separate send-only worker and secure discovery without secrets',async()=>{
  const src=readFileSync('sender-test.js','utf8');
  assert.ok(src.includes('smtp.purelymail.com')&&!src.includes('imap.purelymail.com')&&!src.includes('fake smtp'));
  const blank=new Miniflare(settings({}));
  try{
    const get=path=>blank.dispatchFetch(root+path);
    assert.deepEqual((await (await get('/.well-known/oauth-protected-resource/mcp')).json()).scopes_supported,['mail:send']);
    assert.equal((await get('/mcp')).status,401);
    assert.equal((await get(open().url)).status,503);
  }finally{await blank.dispose()}
});
test('OAuth separation, tool metadata, concurrent duplicate blocking and revocation',async()=>{
  assert.equal((await req(open({scope:'mail:read'}).url)).status,400);
  assert.equal((await rpc(null)).status,401);
  assert.equal((await rpc(bindings.SENDER_KEY)).status,401);
  const s=await start();
  assert.equal((await submit(s,{key:generate()})).status,401);
  const t=await exchange(signed(await code(s)));
  const access=t.access_token;
  const [tool,...other]=(await (await rpc(access)).json()).result.tools;
  assert.equal(other.length,0);assert.equal(tool.name,'send_mail');
  assert.equal(tool.annotations.readOnlyHint,false);assert.equal(tool.annotations.openWorldHint,true);
  assert.deepEqual(tool.securitySchemes[0].scopes,['mail:send']);
  const mail={to:'friend@example.invalid',subject:'Hello',body:'Test only'};
  const run=async(args,name='send_mail')=>(await rpc(access,'tools/call',{name,arguments:args})).json();
  assert.equal((await run(mail,'read_mail')).error.code,-32602);
  assert.ok((await run({...mail,from:'other@example.invalid'})).result.isError);
  const pair=await Promise.all([run(mail),run(mail)]);
  const messages=pair.map(r=>r.result.content[0].text);
  assert.equal(messages.filter(m=>m.includes('"accepted"')).length,1,JSON.stringify(messages));
  assert.equal(messages.filter(m=>m.includes('Duplicate blocked')).length,1);
  assert.ok(!(await run({...mail,subject:'Different'})).result.isError);
  await mf.setOptions(settings({...bindings,SENDER_KEY:generate()}));
  assert.equal((await rpc(access)).status,401);
  assert.equal((await token(refresh(t))).status,400);
});
