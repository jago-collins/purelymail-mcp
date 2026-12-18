import {DurableObject} from 'cloudflare:workers';

// One object per keyed digest. No message, address, or password goes into storage.
export class SendGuard extends DurableObject {
  async claim(){
    return this.ctx.blockConcurrencyWhile(async()=>{
      const storage=this.ctx.storage;
      const now=Date.now();
      if((await storage.get('until'))>now)return false;
      const until=now+10*60*1000;
      await storage.setAlarm(until);
      await storage.put('until',until);
      return true;
    });
  }
  async alarm(){
    const storage=this.ctx.storage;
    const until=await storage.get('until');
    if(until>Date.now())await storage.setAlarm(until);
    else await storage.deleteAll();
  }
}
