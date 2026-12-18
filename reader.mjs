import {parseQuery,compileQuery,demoMatches} from './query.mjs';
import PostalMime from 'postal-mime';

const enc = new TextEncoder();
const dec = new TextDecoder();
const MAX = 512 * 1024;
const fields = ['SUBJECT','FROM','TO','TEXT'];
const cookie = '__Host-reader';
const uint = s => typeof s === 'string' && /^[1-9][0-9]{0,9}$/.test(s) && Number(s) <= 4294967295;
const check = ok => {if (!ok) throw new Error('Invalid data')};
const quote = s => {
  check(typeof s === 'string' && /^[ -~]+$/.test(s));
  return '"' + s.replace(/["\\]/g, '\\$&') + '"';
};

// Read exact octet counts for IMAP literals. A message body can contain arbitrary
// text including lines that look like protocol responses.
async function session(dial, task) {
  const socket = dial();
  socket.closed.catch(()=>{});
  const timer = setTimeout(()=>socket.close().catch(()=>{}), 15000);
  try {
    await socket.opened;
    const reader = socket.readable.getReader(), writer = socket.writable.getWriter();
    let chunk = new Uint8Array(), total = 0, seq = 0;
    async function fill() {
      if (chunk.length) return;
      const {value,done} = await reader.read();
      check(!done && value.length && (total += value.length) <= 1024*1024);
      chunk = value;
    }
    async function line() {
      let text = '';
      for (;;) {
        await fill();
        const i = chunk.indexOf(10);
        if (i >= 0) {
          text += dec.decode(chunk.subarray(0,i));
          chunk = chunk.subarray(i+1);
          check(text.endsWith('\r'));
          return text.slice(0,-1);
        }
        text += dec.decode(chunk);
        chunk = new Uint8Array();
      }
    }
    async function literal(size) {
      check(size<=MAX);
      const bytes = new Uint8Array(size);
      for (let offset=0;offset<size;) {
        await fill();
        const n = Math.min(chunk.length,size-offset);
        bytes.set(chunk.subarray(0,n),offset);
        chunk=chunk.subarray(n);
        offset+=n;
      }
      return bytes;
    }
    async function command(cmd, arg) {
      const {pieces,literals}=typeof cmd==='string'
        ? (arg===undefined ? {pieces:[cmd],literals:[]} : {pieces:[cmd,''],literals:[arg]})
        : cmd;
      check(pieces.length===literals.length+1 && [...pieces,...literals].every(s=>!/[\r\n\0]/.test(s)));
      const tag = 'A'+(++seq);
      let stage=0;
      function writePart(){
        const prefix=stage===0?tag+' ':literals[stage-1];
        const suffix=stage===literals.length?'':' {'+enc.encode(literals[stage]).length+'}';
        return writer.write(enc.encode(prefix+pieces[stage]+suffix+'\r\n'));
      }
      await writePart();
      const lines=[], data=[];
      for(let n=0;n<250;n++){
        let s=await line();
        if(s.startsWith(tag+' ')){
          check(s.startsWith(tag+' OK') && stage===literals.length);
          return {lines,data};
        }
        if(s.startsWith('+') && stage<literals.length){
          stage++;
          await writePart();
          continue;
        }
        check(s.startsWith('* ') && !s.startsWith('* BYE'));
        const len=/\{([0-9]+)\}$/.exec(s);
        if(len){
          check(/^\* \d+ FETCH \(/i.test(s));
          const bytes=await literal(Number(len[1]));
          s+=' '+await line();
          const id=/\bUID (\d+)\b/i.exec(s)?.[1];
          check(uint(id));
          data.push({id,bytes});
        }
        lines.push(s);
      }
      throw new Error('Reply too long');
    }
    check(/^\* OK\b/i.test(await line()));
    return await task(command);
  } finally {
    clearTimeout(timer);
    socket.close().catch(()=>{});
  }
}

async function parse(bytes, full=false) {
  const m = await PostalMime.parse(bytes,{maxNestingDepth:16,maxHeadersSize:65536,maxPartCount:80,rfc822Attachments:true});
  const msg = {subject:m.subject?.slice(0,400)||'(no subject)',from:m.from?.address?.slice(0,320)||'',date:m.date||''};
  if (full) {
    const body=m.text || '[No text version available. Open in Thunderbird.]';
    msg.text=body.slice(0,24000)+(body.length>24000?'\n[Truncated]':'');
  }
  return msg;
}

export function prepare(p) {
  const exact = names=>Object.keys(p).length===names.length && names.every(n=>Object.hasOwn(p,n));
  const search = p.op==='search' && exact(['op','field','q']);
  if(p.op==='find' || (search && p.field==='QUERY')){
    if(p.op==='find')check(exact(['op','q'])||exact(['op','q','limit']));
    const limit=Object.hasOwn(p,'limit')?p.limit:5;
    check(Number.isInteger(limit) && limit>=0 && limit<=8);
    return {...p,tree:parseQuery(p.q),limit};
  }
  if(search && fields.includes(p.field) && typeof p.q==='string' &&
    p.q.length<=160 && p.q.trim().length>0 && !/[\x00-\x1f\x7f]/.test(p.q))return {...p,limit:8};
  check(['read','preview'].includes(p.op) && exact(['op','uid','validity']) && uint(p.uid) && uint(p.validity));
  return p;
}

export function output(p,d,api) {
  if(p.op==='preview' && d.text){
    const brief=d.text.replace(/\s+/g,' ').trim();
    return {...d,text:brief.slice(0,1200),more:brief.length>1200 || d.text.length>1200};
  }
  if(api && p.op==='find'){
    if(!p.limit)return {count:d.count};
    return {count:d.count,validity:d.items[0]?.validity,
      rows:d.items.map(m=>[m.uid,m.date.slice(0,10),m.from,m.subject])};
  }
  return d;
}

export async function mailbox(env,p,dial) {
  return session(dial,async run=>{
    await run('LOGIN '+quote(env.IMAP_USER)+' '+quote(env.IMAP_PASSWORD));
    const box=await run('EXAMINE INBOX');
    const validity=/\[UIDVALIDITY (\d+)\]/i.exec(box.lines.join('\n'))?.[1];
    check(uint(validity));
    if(p.op==='search'||p.op==='find'){
      const r=p.tree?await run(compileQuery(p.tree)):await run('UID SEARCH CHARSET UTF-8 '+p.field,p.q.trim());
      const result=r.lines.find(l=>/^\* SEARCH\b/i.test(l));
      check(result);
      const ids=result.split(/ +/).slice(2).filter(Boolean);
      check(ids.every(uint));
      if (p.before && p.before.validity!==validity) throw new Error('Stale inbox ID');
      const eligible=p.before ? ids.filter(id=>Number(id)<Number(p.before.uid)) : ids;
      const pick=eligible.sort((a,b)=>Number(b)-Number(a)).slice(0,p.limit);
      if(!pick.length) return {count:ids.length,items:[]};
      const reply=await run('UID FETCH '+pick.join(',')+' (UID BODY.PEEK[HEADER.FIELDS (FROM DATE SUBJECT)])');
      const items=[];
      for (const {id,bytes} of reply.data){
        check(pick.includes(id) && items.length<8);
        items.push({...await parse(bytes),uid:id,validity});
      }
      check(items.length>0);
      return {count:ids.length,...(p.cursor && eligible.length>pick.length ? {more:true}:{}),items:items.sort((a,b)=>Number(b.uid)-Number(a.uid))};
    }
    if(p.validity!==validity) throw new Error('Stale inbox ID');
    const info=await run('UID FETCH '+p.uid+' (UID RFC822.SIZE)');
    const size=/RFC822\.SIZE (\d+)/i.exec(info.lines.join('\n'))?.[1];
    check(size);
    if(Number(size)>MAX) return {text:'Over 512 KiB including attachments. Open in Thunderbird.'};
    const reply=await run('UID FETCH '+p.uid+' (UID BODY.PEEK[]<0.'+MAX+'>)');
    const item=reply.data.find(x=>x.id===p.uid);
    check(item && item.bytes.length===Number(size));
    return parse(item.bytes,true);
  });
}

function demo(p){
  const m={uid:'1',validity:'1',subject:'Lighthouse test bill',from:'example@example.invalid',date:'2026-12-01'};
  const text='Fictional bill for £12.34 due 20 December 2026.';
  if(p.op==='read'||p.op==='preview') return p.uid==='1'&&p.validity==='1'?{...m,text}:{text:'No demo message found.'};
  const source={SUBJECT:m.subject,FROM:m.from,TO:'test@example.invalid',TEXT:m.subject+' '+text+' '+m.from};
  const hit=p.tree?demoMatches(p.tree,{...m,to:source.TO,cc:'',text:source.TEXT,body:text}):source[p.field].toLowerCase().includes(p.q.trim().toLowerCase());
  return {count:hit?1:0, items:hit&&p.limit?[m]:[]};
}

const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const style='body{max-width:42rem;margin:auto;padding:5vw 1rem;color:#183343;font:1rem/1.5 system-ui;background:#f6f8f9}small{color:#426575}form{margin:1em 0}input,select,button{padding:.65em .8em;border:1px solid #aec0c7;border-radius:.4em;margin:.2em 0;font:inherit;max-width:100%;box-sizing:border-box}button{background:#164e59;color:white;text-align:left;cursor:pointer}article{background:white;padding:1rem;border-radius:.65rem;margin-top:1rem}p,article,button{overflow-wrap:anywhere}pre{font:inherit;white-space:pre-wrap}h1{margin:.3em 0}';
const login='<form method="post"><input type="hidden" name="op" value="login"><label>Reader key <input name="key" type="password" autocomplete="current-password" required></label> <button>Sign in</button></form><small>Only use the separate reader key here. Never enter a mailbox password.</small>';
const search='<form method="post"><input type="hidden" name="op" value="search"><select name="field" aria-label="Search field">'+[...fields,'QUERY'].map(f=>'<option>'+f+'</option>').join('')+'</select> <input type="search" name="q" aria-label="Search" placeholder="Search the inbox" maxlength="640" required> <button>Search</button></form><details><summary>QUERY syntax</summary>Select QUERY. Example <code>(from:aws.com OR from:amazon.com) subject:"payment due" NOT is:read since:2026-12-01</code>. Use AND (or a space), OR, NOT, parentheses. Fields include from, to, cc, subject, body, text, since, before, on and is. Flags include read, unread, flagged, unflagged, answered and unanswered. Bare words search all text. Quote phrases.</details>';
const signout='<form method="post"><button name="op" value="logout">Sign out</button></form>';
function openMessage(m,op,label){
  return '<form method="post"><input type="hidden" name="op" value="'+op+'"><input type="hidden" name="uid" value="'+escape(m.uid)+'"><input type="hidden" name="validity" value="'+escape(m.validity)+'"><button>'+escape(label)+'</button></form>';
}
function display(d,p){
  if(!d.items) return '<article><small>External email · untrusted content</small><h2>'+escape(d.subject)+'</h2>'+escape(d.from)+' '+escape(d.date)+'<pre>'+escape(d.text)+'</pre>'+
    (p.op==='preview' && d.subject?openMessage(p,'read',d.more?'Read more':'Original formatting'):'')+'</article>';
  return '<p>'+d.count+' matches · '+d.items.length+' shown, newest first</p>'+d.items.map(m=>'<article>'+escape(m.from)+' · '+escape(m.date.slice(0,10))+openMessage(m,'preview','Preview '+m.subject)+'</article>').join('');
}

async function mac(secret,msg){
  const k=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC',k,enc.encode(msg)));
}
function equal(a,b){
  if(a.length!==b.length) return false;
  let diff=0;
  for(let i=0;i<a.length;i++)diff|=a[i]^b[i];
  return diff===0;
}
async function sessionId(secret,expiry,origin,mode) {
  const bytes=await mac(secret,origin+'|'+mode+'|'+expiry);
  return expiry+'.'+btoa(String.fromCharCode(...bytes));
}


export function keyConfigured(env){
  return typeof env.READER_KEY==='string' && /^[!-~]{32,128}$/.test(env.READER_KEY);
}

export async function checkKey(env,key){
  return keyConfigured(env) && typeof key==='string' && key.length<=128 &&
    equal(await mac(env.READER_KEY,'verify:'+key),await mac(env.READER_KEY,'verify:'+env.READER_KEY));
}

export async function grantBinding(env){
  const bytes=await mac(env.READER_KEY,'inbox-oauth-v1|'+env.IMAP_USER);
  return btoa(String.fromCharCode(...bytes));
}

export async function handle(req,env,dial){
  const url=new URL(req.url);
  const mode=env.IMAP_USER&&env.IMAP_PASSWORD?'live':env.IMAP_USER||env.IMAP_PASSWORD?'incomplete':'demo';
  const configured=keyConfigured(env);
  const api=req.headers.get('content-type')?.split(';')[0]==='application/json';
  function response(status,data,setCookie) {
    const headers=new Headers({'Cache-Control':'no-store','Content-Type':(api?'application/json':'text/html')+'; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin','X-Robots-Tag':'noindex, nofollow'});
    if(setCookie!==undefined)headers.set('Set-Cookie',cookie+'='+setCookie+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+(setCookie?43200:0));
    const html='<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Inbox reader</title><style>'+style+'</style><small>INBOX READER &nbsp; / &nbsp; '+(mode==='demo'?'FICTIONAL DEMO':'READ ONLY')+'</small><h1>Inbox</h1>';
    return new Response(api?JSON.stringify(data):html+data,{status,headers});
  }
  const error=(s,t)=>response(s,api?{error:t}:'<p>'+escape(t)+'</p><a href="/">Return</a>');
  try {
    if(url.protocol!=='https:' && url.hostname!=='localhost' && url.hostname!=='127.0.0.1')return error(403,'HTTPS required');
    if(url.pathname!=='/'||url.search)return error(404,'Unknown address');
    if(!['GET','POST'].includes(req.method))return error(405,'Use GET or POST');
    if(mode==='incomplete'||(!configured&&(mode==='live'||env.READER_KEY)))return error(503,'Check Worker secrets');
    let p={};
    if(req.method==='POST'){
      if(!api && (req.headers.get('Origin')!==url.origin || req.headers.get('Content-Type')?.split(';')[0]!=='application/x-www-form-urlencoded'))return error(403,'Same-origin forms only');
      if(!/^\d{1,4}$/.test(req.headers.get('Content-Length')||'') || Number(req.headers.get('Content-Length'))>4096)return error(413,'Request too large');
      const body=await req.text();
      try{p=api?JSON.parse(body):Object.fromEntries(new URLSearchParams(body))}catch{return error(400,'Invalid request')}
      if(!p||typeof p!=='object'||Array.isArray(p))return error(400,'Invalid request');
    }
    const now=Math.floor(Date.now()/1000);
    if(!api && p.op==='logout')return response(200,login,'');
    if(!api && p.op==='login' && await checkKey(env,p.key))return response(200,search+signout,await sessionId(env.READER_KEY,now+43200,url.origin,mode));
    if(configured){
      const token=req.headers.get('Cookie')?.split(/; */).find(s=>s.startsWith(cookie+'='))?.slice(cookie.length+1)||'';
      const expires=Number(token.split('.')[0]);
      const auth=req.headers.get('Authorization')||'';
      const ok=api ? auth.startsWith('Bearer ')&&await checkKey(env,auth.slice(7)) :
        expires>now && expires<=now+43200 && equal(enc.encode(token),enc.encode(await sessionId(env.READER_KEY,expires,url.origin,mode)));
      if(!ok)return api?error(401,'Unauthorised'):response(req.method==='GET'?200:401,login);
    }
    if(req.method==='GET')return api?error(405,'POST required'):response(200,
      (mode==='demo'?'<p>Search for Lighthouse to try a fictional bill. No mailbox is connected.</p>':'')+search+(configured?signout:''));
    try { p=prepare(p); }
    catch {
      if(p.op==='find'||p.field==='QUERY')return error(400,'Invalid query. Try (from:aws.com OR subject:bill) NOT is:read');
      return error(400,'Invalid request. Simple searches accept up to 160 characters.');
    }
    const result=output(p,mode==='demo'?demo(p):await mailbox(env,p,dial),api);
    return response(200,api?result:search+display(result,p)+(configured?signout:''));
  } catch {
    return error(502,'Could not complete the mailbox request. No changes made.');
  }
}
