import {test} from 'node:test';
import assert from 'node:assert/strict';
import {handle} from './reader.mjs';

const origin='https://reader.example.invalid';
const key=crypto.randomUUID();
const credentials={IMAP_PASSWORD:'dummy-"pass',IMAP_USER:'me@example.invalid',READER_KEY:key};
const lookup={op:'search',field:'SUBJECT',q:'Lighthouse'};
const read={op:'read',uid:'7',validity:'45'};
const encoder=new TextEncoder();
const head='Subject: Lighthouse <script>\r\nFrom: Example <friend@example.invalid>\r\nDate: Wed, 16 Dec 2026 12:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n';
const mail=head+'£5\r\nA4 OK fake protocol message\r\n<img src=x onerror=alert(1)>\r\n';
let commands=[];
function dial(){
  let output;
  const send=s=>{
    const bytes=encoder.encode(s);
    for(let i=0;i<bytes.length;i+=7)output.enqueue(bytes.slice(i,i+7));
  };
  const readable=new ReadableStream({start(c){output=c;send('* OK mock imap\r\n')}});
  let pending=null;
  const writable=new WritableStream({write(bytes){
    const line=new TextDecoder().decode(bytes);
    commands.push(line);
    const length=line.match(/\{(\d+)\}\r\n$/)?.[1];
    if(pending || line.includes('UID SEARCH')){
      const tag=pending?.tag||line.split(' ')[0];
      if(pending)assert.ok(bytes.length>=pending.len+2);
      if(length){
        pending={tag,len:Number(length)};send('+ go\r\n');
      }else{
        send('* SEARCH 7\r\n'+tag+' OK done\r\n');pending=null;
      }
      return;
    }
    const [tag,cmd]=line.split(' ');
    if(cmd==='LOGIN')assert.ok(line.includes('dummy-\\"pass'));
    else if(cmd==='EXAMINE')send('* 1 EXISTS\r\n* OK [UIDVALIDITY 45] good\r\n');
    else if(line.includes('RFC822.SIZE'))send('* 1 FETCH (UID 7 RFC822.SIZE '+encoder.encode(mail).length+')\r\n');
    else if(line.includes('BODY.PEEK')){
      const text=line.includes('HEADER')?head:mail;
      send('* 1 FETCH (BODY[] {'+encoder.encode(text).length+'}\r\n'+text+' UID 7)\r\n');
    }else throw new Error('Refused unexpected command');
    send(tag+' OK done\r\n');
  }});
  return {readable,writable,opened:Promise.resolve(),closed:Promise.resolve(),close:async()=>output.close()};
}
function request(data,env=credentials,{token=key,form=false,site=origin,cookie=''}={}){
  const body=data?(form?new URLSearchParams(data).toString():JSON.stringify(data)):undefined;
  const headers={origin:site,cookie,'Content-Type':form?'application/x-www-form-urlencoded':'application/json','Content-Length':String(encoder.encode(body||'').length),'Authorization':'Bearer '+token};
  return handle(new Request(origin+'/',{method:data?'POST':'GET',headers,body}),env,dial);
}
test('no credentials means demo only, partial credentials fail closed',async()=>{
  assert.equal((await (await request(lookup,{})).json()).count,1);
  assert.equal((await request(lookup,{IMAP_USER:'me'})).status,503);
  assert.equal((await request(lookup,{...credentials,READER_KEY:''})).status,503);
  assert.equal((await request(lookup,credentials,{token:'bad'})).status,401);
  assert.deepEqual(commands,[]);
});
test('public demo cannot open sockets',async()=>{
  const r=await request({op:'probe'},{},{form:true});
  assert.equal(r.status,400);
  assert.deepEqual(commands,[]);
});
test('constraints apply before opening a socket',async()=>{
  for(const op of ['delete','send','copy','expunge','store','append','probe','move']){
    assert.equal((await request({...read,op})).status,400);
  }
  for(const bad of [{...read,uid:'1:*'},{...lookup,q:'test\r\nA7 EXPUNGE'},{...lookup,field:'ALL'},{...lookup,folder:'Sent'}])assert.equal((await request(bad)).status,400);
  assert.deepEqual(commands,[]);
});
test('read-only TLS transport contract and literal framing',async()=>{
  const r=await request({...lookup,q:'£"test OR 1'});
  assert.equal(r.status,200);
  assert.equal((await r.json()).items[0].uid,'7');
  assert.equal(commands[1],'A2 EXAMINE INBOX\r\n');
  assert.match(commands[4],/BODY.PEEK/);
  const d=await (await request(read)).json();
  assert.match(d.text,/£5/);
  assert.match(d.text,/A4 OK fake protocol/);
  assert.ok(commands.at(-1).includes('BODY.PEEK[]'));
  assert.equal((await request({...read,validity:'1'})).status,502);
});
test('secure browser session, escaped content, logout, origin and key rotation',async()=>{
  const r=await request({op:'login',key},credentials,{form:true});
  const c=r.headers.get('Set-Cookie');
  assert.match(c,/Secure; HttpOnly; SameSite=Strict/);
  const auth={form:true,cookie:c.split(';')[0]};
  const page=await (await request(read,credentials,auth)).text();
  assert.match(page,/&lt;img/);
  assert.ok(!page.includes('<script>')&&!page.includes(key));
  assert.equal((await request(read,credentials,{...auth,site:'https://evil.invalid'})).status,403);
  assert.equal((await request(read,{...credentials,READER_KEY:crypto.randomUUID()},auth)).status,401);
  assert.equal((await request({op:'logout'},credentials,auth)).headers.get('Set-Cookie').endsWith('Max-Age=0'),true);
});
test('ordinary form POST retains the page origin, and null or foreign origins are blocked',async()=>{
  for(const env of [{},credentials]){
    const page=await request(null,env,{form:true});
    assert.equal(page.headers.get('Referrer-Policy'),'same-origin');
    for (const site of ['null','','https://other.invalid']) {
      assert.equal((await request(lookup,env,{form:true,site})).status,403);
    }
    const next=await request(lookup,env,{form:true});
    assert.equal(next.status,env.READER_KEY?401:200);
    assert.equal(next.headers.get('Referrer-Policy'),'same-origin');
  }
});
test('nested query, compact result rows, IMAP date and flag rules',async()=>{
  const q='(from:aws.com OR subject:"payment due") NOT is:read since:2026-12-01';
  const result=await (await request({op:'find',q})).json();
  assert.deepEqual(result,{count:1,validity:'45',rows:[['7','2026-12-16','friend@example.invalid','Lighthouse <script>']]});
  assert.equal(commands.at(-2),'A3 UID SEARCH CHARSET UTF-8 ((OR FROM "aws.com" SUBJECT "payment due" NOT SEEN) SINCE 01-Dec-2026)\r\n');
  const page=await (await request({op:'search',field:'QUERY',q:'from:example AND NOT (is:read OR is:answered)'},{},{form:true})).text();
  assert.match(page,/Preview Lighthouse/);
  assert.match(page,/name="op" value="preview"/);
  const preview=await (await request({...read,op:'preview'})).json();
  assert.match(preview.text,/£5 A4/);
  assert.equal(preview.more,false);
});
test('count needs no fetch, exact literal lengths and escaped query strings',async()=>{
  const before=commands.length;
  const q='(text:£ OR text:€) subject:"someone said \\"hi\\""';
  assert.deepEqual(await (await request({op:'find',q,limit:0})).json(),{count:1});
  assert.deepEqual(commands.slice(before+2),['A3 UID SEARCH CHARSET UTF-8 (OR TEXT {2}\r\n','£ TEXT {3}\r\n','€ SUBJECT "someone said \\"hi\\"")\r\n']);
});
test('logical precedence, quoted phrases, dates, flags and nested negation',async()=>{
  for(const [q,expected] of [
    ['from:nowhere OR subject:test AND is:read',0],
    ['from:example OR subject:nothing AND is:read',1],
    ['(from:example OR subject:nothing) AND is:read',0],
    ['NOT (subject:bill OR NOT is:read)',0],
    ['"test bill" body:"£12.34" since:2026-12-01 before:2026-12-02',1],
    ['before:2026-12-01 OR is:answered',0],
    ['on:2026-12-01 AND NOT (is:flagged OR cc:foo)',1],
    ['not not is:unread',1],['subject:"OR"',0]
  ]) assert.equal((await (await request({op:'find',q},{})).json()).count,expected,q);
});
test('reject invalid inputs before connecting',async()=>{
  const before=commands.length;
  for(const q of ['','  ','from:','subject:""','abc"xx"','"abc"foo','"abc','subject:"abc','text:"bad\\q"','(aws','OR x','x OR','x AND OR y','()','NOT','foo)','x ( )','uid:1:*','NOT folder:Sent','is:foo','on:2025-02-29','since:2026-13-00','x\nLOGOUT','x\0y','x '.repeat(21),'NOT '.repeat(13)+'a','x'.repeat(641),null,{},1]){
    assert.equal((await request({op:'find',q})).status,400,JSON.stringify(q));
  }
  for(const opts of [{limit:-1},{limit:9},{limit:'1'},{limit:1.5},{folder:'Sent'},{'op,q':'x'}])
    assert.equal((await request({op:'find',q:'aws',...opts})).status,400);
  assert.equal((await request({op:'find',q:'aws'},credentials,{token:'x'})).status,401);
  assert.equal(commands.length,before);
});
