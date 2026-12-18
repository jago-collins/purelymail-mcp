import {connect} from 'cloudflare:sockets';
import {createWorker} from './oauth.mjs';

export default createWorker(READER_ORIGIN,()=>connect(
  {hostname:'imap.purelymail.com',port:993},
  {secureTransport:'on',allowHalfOpen:false}
));
