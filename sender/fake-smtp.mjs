export function fakeDial(log=[],failAt=''){
  const encoder=new TextEncoder();
  let server;
  const respond=line=>{
    const data=encoder.encode(line+'\r\n');
    server.enqueue(data.slice(0,2));server.enqueue(data.slice(2));
  };
  const readable=new ReadableStream({start(c){server=c;respond('220 fake smtp')}});
  const writable=new WritableStream({write(bytes){
    const s=new TextDecoder().decode(bytes);
    log.push(s);
    if(s.startsWith('EHLO '))respond(failAt==='caps'?'250 fake':'250-fake\r\n250-AUTH LOGIN PLAIN\r\n250 SIZE 222222');
    else if(s.startsWith('AUTH PLAIN '))respond(failAt==='auth'?'535 denied':'235 accepted');
    else if(s.startsWith('MAIL FROM:'))respond('250 OK');
    else if(s.startsWith('RCPT TO:'))respond(failAt==='addr'?'550 denied':'250 OK');
    else if(s==='DATA\r\n')respond('354 go');
    else if(s.startsWith('From: ')&&s.endsWith('\r\n.\r\n')){
      if(failAt==='drop')server.close();
      else respond(failAt==='body'?'554 denied':'250 accepted');
    }else if(s!=='QUIT\r\n')throw Error();
  }});
  return {readable,writable,closed:Promise.resolve(),opened:Promise.resolve(),close:async()=>{}};
}
