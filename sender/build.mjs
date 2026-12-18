import {build} from 'esbuild';
import {readFileSync} from 'node:fs';
import {options} from '../build.mjs';
const test=process.argv.includes('--test');
const host=test?'sender.example.invalid':readFileSync('.sender-host','utf8').trim();
if(!test&&!/^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9-]{0,62}\.workers\.dev$/.test(host))throw Error('Invalid sender hostname');
await build({...options,entryPoints:['sender/worker.mjs'],outfile:test?'sender-test.js':'dist-sender/mail-sender.js',
  banner:{js:'/* '+readFileSync('node_modules/@cloudflare/workers-oauth-provider/LICENSE.txt','utf8')+'\n*/'},
  define:{SENDER_ORIGIN:JSON.stringify('https://'+host)}});
