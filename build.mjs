import {build} from 'esbuild';
import {existsSync,readFileSync} from 'node:fs';

const licenses=['postal-mime','@cloudflare/workers-oauth-provider']
  .map(pkg=>'/* '+pkg+'\n'+readFileSync('node_modules/'+pkg+'/LICENSE.txt','utf8')+'\n*/').join('\n');
export const options={bundle:true,format:'esm',external:['cloudflare:*'],minify:true,charset:'ascii',banner:{js:licenses}};

if(import.meta.main){
  const test=process.argv.includes('--test');
  if(!test && !existsSync('.reader-host'))throw Error('Set your workers.dev hostname in .reader-host first.');
  const host=test ? 'reader.example.invalid' : readFileSync('.reader-host','utf8').trim();
  if(!test && !/^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9-]{0,62}\.workers\.dev$/.test(host))
    throw Error('Expected a workers.dev hostname without scheme, port or path.');
  await build({...options,entryPoints:['worker.mjs'],outfile:test?'inbox-reader.js':'dist/inbox-reader.js',
    define:{READER_ORIGIN:JSON.stringify('https://'+host)}});
}
