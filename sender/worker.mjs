import {connect} from 'cloudflare:sockets';
import {createSender} from './sender.mjs';
export {SendGuard} from './guard.mjs';

export default createSender(SENDER_ORIGIN,()=>connect(
  {hostname:'smtp.purelymail.com',port:465},
  {secureTransport:'on',allowHalfOpen:false}
));
