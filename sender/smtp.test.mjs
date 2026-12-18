import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fakeDial} from './fake-smtp.mjs';
import {validate,submit,verifyLogin} from './smtp.mjs';

const from='owner@example.invalid';
const mail={to:'user+test@example.invalid',subject:'Test 🦉 '.repeat(20),body:'hello\n.\r\nBcc: spoof@example.invalid\n£ 🦉'};
const send=(log,failAt)=>submit(()=>fakeDial(log,failAt),'example.invalid',from,'dummy',mail);

test('single envelope and safe UTF-8 message composition',async()=>{
  const log=[];
  const {status,message_id}=await send(log);
  assert.equal(status,'accepted');
  assert.ok(message_id.endsWith('@example.invalid'));
  assert.deepEqual(log.slice(2,5),['MAIL FROM:<'+from+'>\r\n','RCPT TO:<'+mail.to+'>\r\n','DATA\r\n']);
  assert.equal(Buffer.from(log[1].split(' ')[2],'base64').toString(),'\0'+from+'\0dummy');
  const [headers,body]=log[5].split('\r\n\r\n');
  assert.ok(!headers.includes('Bcc:')&&headers.includes(message_id));
  assert.equal([...headers.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map(m=>Buffer.from(m[1],'base64').toString()).join(''),mail.subject);
  assert.ok(body.endsWith('\r\n.\r\n'));
  assert.equal(Buffer.from(body.slice(0,-5),'base64').toString(),validate(mail).body);
});
test('reject extra recipients, control characters, arbitrary sender and invalid data',()=>{
  for(const bad of [{to:'a@b.com,b@b.com'},{to:'a@b.com\r\nBcc:other@b.com'},{to:'x <a@b.org>'},{to:'a@b.org\n'},{subject:'test\nBcc: x@y.z'},{subject:'\u202e'},{body:' '},{from},{bcc:mail.to},{attachments:[]},{body:'a'.repeat(12001)}])assert.throws(()=>validate({...mail,...bad}));
});
test('distinguish failures and ambiguous delivery without automatic retries',async()=>{
  for(const failAt of ['caps','auth','addr','drop','body']){
    const log=[];
    const result=await send(log,failAt);
    assert.equal(result.status,failAt==='drop'?'unknown':failAt==='body'?'rejected':'failed');
    assert.equal(log.filter(s=>s.startsWith('From:')).length,['drop','body'].includes(failAt)?1:0);
    if(failAt==='caps')assert.equal(log.length,1);
  }
});

test('connection check authenticates without starting a mail transaction',async()=>{
  for(const failAt of ['','auth']){
    const log=[];
    assert.equal(await verifyLogin(()=>fakeDial(log,failAt),'example.invalid',from,'dummy'),!failAt);
    assert.ok(!log.some(line=>/^(MAIL FROM|RCPT TO|DATA|From:)/.test(line)));
  }
});
