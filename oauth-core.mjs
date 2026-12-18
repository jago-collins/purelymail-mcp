import {AuthorizationError,CimdFetchError,OAuthError,OAuthProvider} from '@cloudflare/workers-oauth-provider';
import {boundedBody} from './rpc.mjs';
const client='https://chatgpt.com/oauth/client.json';
const callback='https://chatgpt.com/connector_platform_oauth_redirect';
const owner='owner';
const tokenPath='/oauth/token';
const approvePath='/authorize';
const resourcePath='/mcp';
const metadataPath='/.well-known/oauth-protected-resource';
export function createOAuthWorker(origin,dial,app){
  const {scope,checkKey,grantBinding,handleMcp,name,keyName,heading,description,caption,approval}=app;
  const scopes=[scope,'offline_access'];
  const reject=(status,text)=>new Response(text,{status,headers:{'Content-Type':'text/plain; charset=utf-8'}});
  const unauthorized=origin=>Response.json({error:'invalid_token'},{status:401,headers:{
    'WWW-Authenticate':'Bearer error="invalid_token", resource_metadata="'+origin+metadataPath+resourcePath+'", scope="'+scope+'"'
  }});
  function safeResponse(r){
    const h=new Headers(r.headers);
    h.set('Cache-Control','no-store');
    h.set('Referrer-Policy','same-origin');
    h.set('X-Robots-Tag','noindex, nofollow');
    h.set('X-Content-Type-Options','nosniff');
    h.set('X-Frame-Options','DENY');
    if(!h.has('Content-Security-Policy'))h.set('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    return new Response(r.body,{status:r.status,headers:h});
  }

  function approvedRequest(req,resource){
    return req.clientId===client && req.redirectUri===callback && req.responseType==='code' &&
      req.codeChallengeMethod==='S256' && /^[A-Za-z0-9_-]{43}$/.test(req.codeChallenge||'') &&
      req.resource===resource && req.state && req.scope.every(s=>scopes.includes(s));
  }
  function page({headers,handle},invalid=false){
    headers.set('Content-Type','text/html; charset=utf-8');
    headers.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://chatgpt.com");
    const escaped=handle.replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
    const html='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect '+name+'</title>'+
      '<style>body{margin:0;background:#f0f5f5;color:#123641;font:17px/1.5 system-ui}main{max-width:29rem;margin:6vh auto;padding:1.6rem;background:white;border-radius:16px}h1{font-size:1.65rem;line-height:1.16}small{color:#456469}label{font-weight:600}input,button{padding:.8rem;border:1px solid #a6bbbb;border-radius:.5rem;font:inherit}input{display:block;box-sizing:border-box;width:100%;margin:.4rem 0}button{margin:1rem .4rem 0 0;background:#fff;color:inherit;cursor:pointer}button:first-of-type{background:#11665e;border-color:#11665e;color:white}[role=alert]{color:#a32f18}</style>'+
      '<main><small>'+caption+'</small><h1>'+heading+'</h1>'+
      '<p>ChatGPT (<strong>chatgpt.com</strong>), including your Dot, '+description+'</p>'+
      '<p>Only continue if you started this connection from your own ChatGPT account. Access returns to <strong>chatgpt.com</strong>.</p>'+
      (invalid?'<p role="alert">The key did not match. Check your saved '+keyName.toLowerCase()+' and try again.</p>':'')+
      '<form method="post" action="/authorize"><input type="hidden" name="handle" value="'+escaped+'">'+
      '<label>'+keyName+'<input type="password" name="key" required autocomplete="current-password" maxlength="128"></label>'+
      '<small>Use your saved '+keyName.toLowerCase()+'. Never enter your email password here.</small><br>'+
      '<button type="submit" name="decision" value="approve">'+approval+'</button>'+
      '<button type="submit" name="decision" value="deny" formnovalidate>Cancel</button></form></main></html>';
    return new Response(html,{headers,status:invalid?401:200});
  }
  async function authorize(r,env,resource){
    const oauth=env.OAUTH_PROVIDER;
    const url=new URL(r.url);
    const bad=()=>reject(400,'Invalid or expired connection. Restart from '+name+' in ChatGPT.');
    if(r.method==='GET'){
      const p=url.searchParams;
      if(p.get('client_id')!==client || p.get('redirect_uri')!==callback ||
         new Set(p.keys()).size!==[...p.keys()].length || url.search.length>8192)return bad();
      const req=await oauth.parseAuthRequest(r);
      if(!approvedRequest(req,resource))return bad();
      return page(await oauth.beginConsent(req));
    }
    if(r.method!=='POST'||url.search)return bad();
    if(r.headers.get('origin')!==url.origin || r.headers.get('content-type')?.split(';')[0]!=='application/x-www-form-urlencoded')
      return reject(403,'Return to the approval form in the same browser.');
    const form=new URLSearchParams(await boundedBody(r,2048));
    const handle=form.get('handle');
    if(!handle||handle.length>256||form.getAll('handle').length!==1||form.getAll('decision').length!==1)return bad();
    if(form.get('decision')==='deny'){
      const {headers}=await oauth.denyConsent(r,handle);
      return new Response(null,{status:303,headers});
    }
    if(form.get('decision')!=='approve'||form.getAll('key').length!==1)return bad();
    if(!await checkKey(env,form.get('key')))return page({headers:new Headers(),handle},true);
    const approved=await oauth.approveConsent(r,handle);
    if(!approvedRequest(approved.request,resource))return bad();
    if(app.verify && !await app.verify(env))
      return reject(502,'SMTP login failed. Check the SMTP-only app password in Cloudflare and restart the connection. No email was sent.');
    const {redirectTo}=await oauth.completeAuthorization({
      request:approved.request,userId:owner,metadata:{},revokeExistingGrants:true,
      scope:[...new Set([scope,...approved.request.scope])],
      props:{binding:await grantBinding(env)}
    });
    approved.headers.set('Location',redirectTo);
    return new Response(null,{status:303,headers:approved.headers});
  }

  // Pin the lookup destination even when the OAuth client only presents an assertion.
  // The library verifies the full signed assertion, audience and replay protection.
  function tokenClient(body){
    const p=new URLSearchParams(body);
    if(p.getAll('client_id').length>1||p.getAll('client_assertion').length>1)return false;
    const declared=p.get('client_id');
    if(declared)return declared===client;
    try{
      const payload=p.get('client_assertion').split('.')[1].replace(/-/g,'+').replace(/_/g,'/');
      return JSON.parse(atob(payload)).iss===client;
    }catch{return false}
  }
  function providerFor(origin,dial){
    const resource=origin+resourcePath;
    return new OAuthProvider({
      apiRoute:resourcePath,
      apiHandler:{async fetch(request,env,ctx){
        const {auth,props}=ctx;
        if(auth?.clientId!==client || auth.userId!==owner || auth.audience!==resource ||
           !auth.scope.includes(scope)||props?.binding!==await grantBinding(env))return unauthorized(origin);
        return handleMcp(request,env,dial);
      }},
      defaultHandler:{async fetch(r,env){
        if(new URL(r.url).pathname!==approvePath)return reject(404,'Unknown path');
        return authorize(r,env,resource);
      }},
      authorizeEndpoint:approvePath,tokenEndpoint:tokenPath,
      resourceMetadata:{resource,authorization_servers:[origin],resource_name:name},
      requiredScopes:[scope],scopesSupported:scopes,
      accessTokenTTL:3600,refreshTokenTTL:30*86400,
      clientIdMetadataDocumentEnabled:true,
      clientIdMetadataDocumentFallback:{eligible:id=>id===client,maxAgeSeconds:3600},
      allowTokenExchangeGrant:false,
      async tokenExchangeCallback({props,env,userId,resource:aud,requestedScope}){
        if(userId!==owner||aud!==resource||!requestedScope.includes(scope)||props?.binding!==await grantBinding(env))
          throw new OAuthError('invalid_grant',{description:'Reconnect '+name+'.'});
      },
      onError:()=>{}
    });
  }


  let provider;
  async function route(r,env,ctx){
    const url=new URL(r.url);
    if(url.origin!==origin)return reject(404,'Unexpected host');
    if(url.pathname==='/')return app.home(r,env,dial);
    if(app.discoverBeforeSetup && url.pathname===resourcePath && !app.ready(env))return unauthorized(origin);
    if(!env.OAUTH_KV || (!app.ready(env) && !(app.discoverBeforeSetup && r.method==='GET' && url.pathname.startsWith('/.well-known/'))))
      return reject(503,name+' is awaiting configuration.');
    const path=url.pathname;
    if(![resourcePath,approvePath,tokenPath,metadataPath,metadataPath+resourcePath,'/.well-known/oauth-authorization-server'].includes(path) ||
        (path!==approvePath && url.search))return reject(404,'Unknown path');
    const from=r.headers.get('origin');
    if((path===resourcePath||path===tokenPath) && from!==null && from!==origin && from!=='https://chatgpt.com')
      return reject(403,'Origin rejected');
    if(path===tokenPath&&r.method==='POST'){
      if(r.headers.has('authorization')||!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(r.headers.get('content-type')||''))
        return Response.json({error:'invalid_client'},{status:400});
      const body=await boundedBody(r,16384);
      if(!tokenClient(body))return Response.json({error:'invalid_client'},{status:400});
      r=new Request(r.url,{method:'POST',body,headers:{'Content-Type':'application/x-www-form-urlencoded'}});
    }
    if(path===metadataPath)r=new Request(origin+metadataPath+resourcePath,r);
    provider??=providerFor(origin,dial);
    return provider.fetch(r,{...env},ctx);
  }
  return {async fetch(r,env,ctx){
    try{return safeResponse(await route(r,env,ctx))}
    catch(e){
      if(e instanceof AuthorizationError)return safeResponse(reject(400,'Invalid or expired connection. Restart from '+name+' in ChatGPT.'));
      if(e instanceof CimdFetchError)return safeResponse(reject(503,'ChatGPT could not be verified. Try connecting again later.'));
      return safeResponse(reject(503,'Request unavailable. Try again later.'));
    }
  }};
}
