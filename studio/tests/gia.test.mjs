import {test} from 'node:test';
import assert from 'node:assert/strict';
import {giaRoute,giaInput} from '../gia-media.js';
test('dedicated routing validates native shape and never forwards browser credentials',async()=>{
 assert.throws(()=>giaInput('fastwan',{prompt:'x',model:'fastwan',frames:82}));
 assert.throws(()=>giaInput('ltx',{prompt:'x',frames:10}));
 assert.throws(()=>giaInput('h3',{prompt:'x',frames:123}));
 assert.throws(()=>giaInput('longlive',{prompt:'x',width:1280}));
 let calls=0;
 const env={GIA_MEDIA:{fetch:async(url,init)=>{calls++;assert.equal(url,'https://video.gialabs.sh/fastwan');assert(!init.headers.Authorization);assert(!init.headers.Cookie);assert.deepEqual(JSON.parse(init.body),{prompt:'x',seed:1,frames:81,model:'self-forcing-int4'});return new Response('fixture',{headers:{'Content-Type':'video/mp4'}})}}};
 const req=new Request('https://studio.test/api/gia/fastwan',{method:'POST',headers:{Authorization:'Bearer secret',Cookie:'secret'},body:JSON.stringify({prompt:'x'})});
 assert.equal((await giaRoute(req,env,'/api/gia/fastwan')).status,200);
 assert.equal((await giaRoute(new Request('https://studio.test'),env,'/api/gia/auth')).status,404);
 assert.equal(calls,1);
 assert.equal((await giaRoute(new Request('https://studio.test'),{},'/api/gia/fastwan')).status,503);
});
