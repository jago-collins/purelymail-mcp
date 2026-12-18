import {checkKey,grantBinding,handle,keyConfigured} from './reader.mjs';
import {handleMcp,scope} from './mcp.mjs';
import {createOAuthWorker} from './oauth-core.mjs';

export function createWorker(origin,dial){
  return createOAuthWorker(origin,dial,{
    scope,checkKey,grantBinding,handleMcp,home:handle,
    ready:env=>env.IMAP_USER&&env.IMAP_PASSWORD&&keyConfigured(env),
    name:'Inbox Reader',keyName:'Reader key',heading:'Let ChatGPT read your inbox?',
    description:'will be able to search, preview and read any message in your Purelymail INBOX for up to 30 days. This connection cannot send, delete, move or mark mail as read.',
    caption:'INBOX READER &nbsp; / &nbsp; READ ONLY',approval:'Allow read access'
  });
}
