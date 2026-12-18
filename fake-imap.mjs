// Test fixture only. This file is excluded from the production bundle.
export function fakeDial(){
  const encoder = new TextEncoder();
  const header = 'Subject: Invoice for pies\r\nFrom: Baker <test@example.invalid>\r\nDate: Thu, 17 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n';
  const message = header+'Fictional test message.\r\n'+'A'.repeat(1500);
  let server;
  const send=text=>server.enqueue(encoder.encode(text));
  const readable=new ReadableStream({start(c){server=c;send('* OK fake server\r\n')}});
  const writable=new WritableStream({write(bytes){
    const line=new TextDecoder().decode(bytes);
    const tag=line.split(' ')[0];
    const cmd=line.slice(tag.length+1,-2);
    if(cmd.startsWith('LOGIN ')){}
    else if(cmd==='EXAMINE INBOX')send('* 3 EXISTS\r\n* OK [UIDVALIDITY 45] valid\r\n');
    else if(cmd.startsWith('UID SEARCH CHARSET UTF-8 '))send(cmd.includes('missing')?'* SEARCH\r\n':'* SEARCH 7 9 13\r\n');
    else if(cmd.match(/^UID FETCH \d+ \(UID RFC822.SIZE\)$/)){
      send('* 3 FETCH (UID '+cmd.split(' ')[2]+' RFC822.SIZE '+encoder.encode(message).length+')\r\n');
    }else if(cmd.match(/^UID FETCH [0-9,]+ \(UID BODY.PEEK\[/)){
      const text=cmd.includes('HEADER')?header:message;
      for(const id of cmd.split(' ')[2].split(',')){
        send('* 1 FETCH (UID '+id+' BODY[] {'+encoder.encode(text).length+'}\r\n'+text+')\r\n');
      }
    }else throw Error('Unexpected IMAP command');
    send(tag+' OK done\r\n');
  }});
  return {readable,writable,opened:Promise.resolve(),closed:Promise.resolve(),close:async()=>server.close()};
}
