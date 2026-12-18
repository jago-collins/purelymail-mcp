const utf8=new TextEncoder();
const b64=value=>btoa(String.fromCharCode(...utf8.encode(value)));
const forbidden=/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/u;

export function address(value){
  if(typeof value!=='string'||value.length>254||/[^!-~]/.test(value))return false;
  const [user,domain,...extra]=value.split('@');
  return !extra.length && user.length<=64 && /^[A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*$/.test(user) &&
    !!domain && domain.includes('.') && domain.split('.').every(x=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(x));
}
export function validate(args){
  if(!args||typeof args!=='object'||Object.keys(args).sort().join()!=='body,subject,to')throw Error();
  const {to,subject,body}=args;
  if(!address(to)||typeof subject!=='string'||!subject.trim()||subject.length>200||
    /[\r\n\t\u2028\u2029]/.test(subject)||forbidden.test(subject)||
    typeof body!=='string'||!body.trim()||body.length>12000||forbidden.test(body))throw Error();
  return {to,subject,body:body.replace(/\r\n?|\n/g,'\r\n')};
}

// Keep every UTF-8 code point inside a single RFC 2047 encoded word.
function encodeSubject(subject){
  let part='';
  const chunks=[];
  for(const c of subject){
    if(utf8.encode(part+c).length>42){chunks.push(part);part=''}
    part+=c;
  }
  chunks.push(part);
  return chunks.map(v=>'=?UTF-8?B?'+b64(v)+'?=').join('\r\n ');
}
function message(from,{to,subject,body},id){
  return ['From: '+from,'To: '+to,'Subject: '+encodeSubject(subject),
    'Date: '+new Date().toUTCString().replace('GMT','+0000'),'Message-ID: <'+id+'>',
    'MIME-Version: 1.0','Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64','',
    b64(body).match(/.{1,76}/g).join('\r\n'),'.',''].join('\r\n');
}

export function submit(dial,host,from,password,args){
  return smtp(dial,host,from,password,validate(args));
}
export async function verifyLogin(dial,host,from,password){
  return (await smtp(dial,host,from,password,null)).status==='verified';
}
async function smtp(dial,host,from,password,mail){
  if(!address(from)||!password||/[\0\r\n]/.test(password)||password.length>256||
    !/^[a-z0-9.-]+$/i.test(host))throw Error();
  const id=crypto.randomUUID()+'@'+from.split('@')[1];
  const wire=mail?message(from,mail,id):null;
  let socket,timer,uncertain=false,expired=false;
  try{
    socket=dial();
    socket.closed.catch(()=>{});
    timer=setTimeout(()=>{expired=true;socket.close().catch(()=>{})},15000);
    await socket.opened;
    const input=socket.readable.getReader(),out=socket.writable.getWriter();
    const decoder=new TextDecoder();
    let buf='';
    async function reply(){
      let code;
      const lines=[];
      while(lines.length<50){
        while(!buf.includes('\r\n')){
          const next=await input.read();
          if(next.done||expired)throw Error();
          buf+=decoder.decode(next.value,{stream:true});
          if(buf.length>16384)throw Error();
        }
        const end=buf.indexOf('\r\n');
        const match=/^(\d{3})([- ]?)([^\r\n]*)$/.exec(buf.slice(0,end));
        if(!match||end>2048||(!match[2]&&match[3]))throw Error();
        buf=buf.slice(end+2);
        if(code&&code!==Number(match[1]))throw Error();
        code=Number(match[1]);lines.push(match[3]);
        if(match[2]!=='-')return {code,lines};
      }
      throw Error();
    }
    async function expect(command,...codes){
      if(expired||buf)throw Error();
      if(command)await out.write(utf8.encode(command+'\r\n'));
      const r=await reply();
      if(!codes.includes(r.code))throw Error();
      return r;
    }
    await expect(null,220);
    const hello=await expect('EHLO '+host,250);
    if(!hello.lines.some(l=>/^AUTH[ =]/i.test(l)&&l.split(/[ =]+/).some(v=>v.toUpperCase()==='PLAIN')))throw Error();
    const auth=b64('\0'+from+'\0'+password);
    if((await expect('AUTH PLAIN '+auth,235,334)).code===334)await expect(auth,235);
    if(!mail){
      out.write(utf8.encode('QUIT\r\n')).catch(()=>{});
      return {status:'verified'};
    }
    await expect('MAIL FROM:<'+from+'>',250);
    await expect('RCPT TO:<'+mail.to+'>',250,251);
    await expect('DATA',354);
    if(expired||buf)throw Error();
    uncertain=true;
    await out.write(utf8.encode(wire));
    const {code}=await reply();
    if(code>=400&&code<600)return {status:'rejected'};
    if(code!==250)throw Error();
    out.write(utf8.encode('QUIT\r\n')).catch(()=>{});
    return {status:'accepted',message_id:id};
  }catch{return {status:uncertain?'unknown':'failed'}}
  finally{clearTimeout(timer);socket?.close().catch(()=>{})}
}
