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

// Header fixtures exercise only the dedicated transport; native runtime verifies decode.
const ltxJpegHeader=Buffer.from('ffd8ffc000110801e0034003011100021101031101ffd9','hex');
function ltxPngHeader(width=832,height=480){
 const bytes=Buffer.alloc(33);bytes.set([137,80,78,71,13,10,26,10]);
 bytes.writeUInt32BE(13,8);bytes.write('IHDR',12);bytes.writeUInt32BE(width,16);bytes.writeUInt32BE(height,20);
 bytes[24]=8;bytes[25]=2;return bytes;
}
test('LTX I2V dedicated route forwards only a bounded canonical source reference',async()=>{
 const input={prompt:'continue the shot',frames:121,seed:7};
 const jpeg=ltxJpegHeader.toString('base64'),png=ltxPngHeader().toString('base64');
 const calls=[];let generatedError=false;
 const env={GIA_MEDIA:{fetch:async(url,init)=>{
  calls.push({url,init});return generatedError?new Response('provider unavailable',{status:503}):new Response('fixture',{headers:{'Content-Type':'video/mp4'}});
 }}};
 const posted=(path,body)=>giaRoute(new Request('https://studio.test/api/gia'+path,{method:'POST',headers:{'Authorization':'Bearer private','Cookie':'secret','Content-Type':'application/json'},body:typeof body==='string'?body:JSON.stringify(body)}),env,'/api/gia'+path);
 const wrongJpeg=Buffer.from(ltxJpegHeader);wrongJpeg.writeUInt16BE(831,9);
 for(const x of [
  {first_image_b64:null},{first_image_b64:jpeg+'\n'},{first_image_b64:jpeg.slice(0,-2)+'l='},{first_image_b64:'data:image/jpeg;base64,'+jpeg},
  {first_image_b64:'https://example.org/a.jpg'},{first_image_b64:'!!!!'},{first_image_b64:'AAAA'},
  {first_image_b64:wrongJpeg.toString('base64')},{first_image_b64:ltxPngHeader(480,832).toString('base64')},
  {first_image_b64:Buffer.concat([ltxPngHeader(),Buffer.alloc(1048576-33+1)]).toString('base64')},
  {first_image_b64:'A'.repeat(1398108)},{first_image_url:'https://example.org/a.jpg'},
  {cond:{path:'/etc/passwd'}},{first_image_b64:jpeg,inputs:{path:'/etc/passwd'}},
 ])assert.equal((await posted('/ltx',{...input,...x})).status,400);
 for(const f of ['fastwan','h3','embeddings','longlive'])assert.throws(()=>giaInput(f,{prompt:'x',first_image_b64:jpeg}));
 assert.equal((await posted('/ltx/prepare',{prompt:'x',first_image_b64:jpeg})).status,400);
 assert.equal((await posted('/h3',' '.repeat(26000)+JSON.stringify({prompt:'x'}))).status,400);
 assert.equal((await posted('/ltx',' '.repeat(1425000)+JSON.stringify(input))).status,400);
 assert.equal(calls.length,0);
 for(const first_image_b64 of [jpeg,png,Buffer.concat([ltxPngHeader(),Buffer.alloc(1048576-33)]).toString('base64')]){
  const res=await posted('/ltx',{...input,first_image_b64});assert.equal(res.status,200);assert.equal(await res.text(),'fixture');
  const call=calls.at(-1);
  assert.equal(call.url,'https://video.gialabs.sh/ltx');
  assert.deepEqual(JSON.parse(call.init.body),{...input,first_image_b64});
  assert.equal(new Headers(call.init.headers).has('authorization'),false);
  assert.equal(new Headers(call.init.headers).has('cookie'),false);
 }
 const before=calls.length;
 generatedError=true;
 assert.equal((await posted('/ltx',{...input,first_image_b64:jpeg})).status,503);
 assert.equal(calls.length,before+1); // do not retry, use legacy Studio or switch provider
});
