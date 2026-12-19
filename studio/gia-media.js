// LTX's only client-controlled conditioning input: canonical RFC 4648 raw JPEG/PNG.
// Inspect bounded headers here to reject malformed/wrong-size references before waking a GPU.
// Native runtime decodes and stores the validated bytes in an internally named file.
const LTX_IMAGE_B64_MAX=1398104, LTX_IMAGE_BYTES_MAX=1048576, LTX_IMAGE_JSON_MAX=1425000;
function ltxImage(value){
 if(typeof value!=='string'||!value.length||value.length>LTX_IMAGE_B64_MAX||value.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))return false;
 try{
  const s=atob(value);
  if(s.length>LTX_IMAGE_BYTES_MAX||btoa(s)!==value)return false;
  const byte=i=>s.charCodeAt(i), u16=i=>byte(i)*256+byte(i+1),
   u32=i=>byte(i)*16777216+byte(i+1)*65536+byte(i+2)*256+byte(i+3);
  if(s.length>=33&&[137,80,78,71,13,10,26,10].every((n,i)=>byte(i)===n))
   return u32(8)===13&&s.slice(12,16)==='IHDR'&&u32(16)===832&&u32(20)===480;
  if(s.length<4||byte(0)!==255||byte(1)!==216||byte(2)!==255)return false;
  // JPEG segments carry a BE length including its two length bytes. Read only to SOF.
  let i=2;
  while(i<s.length){
   if(byte(i++)!==255)return false;
   while(i<s.length&&byte(i)===255)i++;
   if(i>=s.length)return false;
   const marker=byte(i++);
   if(marker===0||marker===216||marker===217||marker===218)return false;
   if(marker===1||(marker>=208&&marker<=215))continue;
   if(i+2>s.length)return false;
   const n=u16(i);
   if(n<2||i+n>s.length)return false;
   if([192,193,194].includes(marker))return n>=8&&u16(i+3)===480&&u16(i+5)===832;
   i+=n;
  }
  return false;
 }catch{return false;}
}
const GIA_MEDIA_CATALOG={
 fastwan:{host:'https://video.gialabs.sh',path:'/fastwan',models:['self-forcing-int4','self-forcing','self-forcing-int8','fastwan','fastwan-int4','fastwan-int8'],frames:{min:1,max:960,dense_max:81,default:81},size:[480,272],fps:16,output:'video/mp4',transport:'ndjson'},
 embeddings:{host:'https://video.gialabs.sh',path:'/fastwan/embeddings',formats:['safetensors','emb1'],output:'application/octet-stream'},
 ltx:{host:'https://video.gialabs.sh',path:'/ltx',frames:{min:9,max:121,step:8,default:121},size:[832,480],fps:24,output:'video/mp4',transport:'sync'},
 h3:{host:'https://video.gialabs.sh',path:'/h3',models:['fasth3-v2','fasth3-qad-v2','fasth3-trim-fp8','h3-plug4'],frames:{min:124,max:124,default:124},size:[832,480],fps:24,output:'video/mp4',transport:'sync'},
 longlive:{host:'https://encoders.gialabs.sh',path:'/longlive',frames:{min:1,max:120,default:120},size:[1280,704],fps:24,output:'video/mp4',transport:'poll'}
};
function giaInput(family,input){
 const d=Object.hasOwn(GIA_MEDIA_CATALOG,family)&&GIA_MEDIA_CATALOG[family];
 if(!d||!input||typeof input.prompt!=='string'||!input.prompt.trim()||new TextEncoder().encode(input.prompt).length>4096||input.prompt.includes('\0'))throw Error('Invalid prompt or family');
 const allowed=family==='embeddings'?['prompt','format']:['prompt','seed','frames',...(d.models?['model']:[]),...(family==='ltx'?['first_image_b64']:[])];
 if(Object.keys(input).some(k=>!allowed.includes(k)))throw Error('Unsupported dedicated parameter');
 if(family==='embeddings'){const format=input.format??'safetensors';if(!d.formats.includes(format))throw Error('Invalid embedding format');return {prompt:input.prompt,format}}
 const seed=input.seed??1,frames=input.frames??d.frames.default,model=input.model??d.models?.[0];
 if(!Number.isSafeInteger(seed)||seed<0||seed>4294967295||!Number.isInteger(frames)||frames<d.frames.min||frames>d.frames.max||(d.frames.step&&(frames-d.frames.min)%d.frames.step)||(d.models&&!d.models.includes(model))||(family==='fastwan'&&!model.startsWith('self-forcing')&&frames>81))throw Error('Unsupported shape or model');
 if(family==='ltx'&&Object.hasOwn(input,'first_image_b64')){
  if(!ltxImage(input.first_image_b64))throw Error('Invalid LTX source image');
  return {prompt:input.prompt,seed,frames,first_image_b64:input.first_image_b64};
 }
 return {prompt:input.prompt,seed,frames,...(d.models?{model}:{})};
}
// Do not allocate unbounded JSON even when Content-Length is missing or incorrect.
async function boundedText(req,limit){
 if(!req.body||Number(req.headers.get('content-length'))>limit)throw Error('size');
 const reader=req.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
 let raw='',size=0;
 for(;;){
  const {value,done}=await reader.read();
  if(done)break;
  size+=value.byteLength;
  if(size>limit){await reader.cancel();throw Error('size')}
  raw+=decoder.decode(value,{stream:true});
 }
 return raw+decoder.decode();
}
const giaPoll=p=>typeof p==='string'&&/^\/longlive\/jobs\/[\w-]{4,150}\/[a-f0-9]{64}$/.test(p);

export {GIA_MEDIA_CATALOG,giaInput};
export async function giaRoute(request,env,path){
 const result=(x,status=200)=>Response.json(x,{status,headers:{'Cache-Control':'no-store'}});
 if(path==='/api/gia/catalog'&&request.method==='GET')return result({backend:'gia-dedicated',configured:!!env.GIA_MEDIA,families:GIA_MEDIA_CATALOG});
 if(!env.GIA_MEDIA)return result({error:'Dedicated endpoint service binding is not configured'},503);
 const route=path.slice('/api/gia'.length);
 let url,body;
 if(request.method==='GET'&&giaPoll(route))url=GIA_MEDIA_CATALOG.longlive.host+route;
 else if(request.method==='POST'){
  const [family,action,extra]=route.slice(1).split('/');
  if(extra||action&&action!=='prepare'||!Object.hasOwn(GIA_MEDIA_CATALOG,family))return result({error:'Unknown dedicated route'},404);
  try{const raw=await boundedText(request,family==='ltx'&&!action?LTX_IMAGE_JSON_MAX:26000);body=giaInput(family,JSON.parse(raw));if(action&&Object.hasOwn(body,'first_image_b64'))throw Error('image not permitted for prepare')}catch{return result({error:'Invalid dedicated endpoint input'},400)}
  const d=GIA_MEDIA_CATALOG[family];url=d.host+d.path+(action?'/prepare':'');
 }else return result({error:'Unknown dedicated route'},404);
 const accept=request.headers.get('accept')==='application/x-ndjson'?'application/x-ndjson':'*/*';
 try{
  const res=await env.GIA_MEDIA.fetch(url,{method:request.method,headers:{'Content-Type':'application/json',Accept:accept},...(body?{body:JSON.stringify(body)}:{})});
  return new Response(res.body,{status:res.status,headers:{'Content-Type':res.headers.get('Content-Type')||'application/octet-stream','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}});
 }catch{return result({error:'Endpoint transport failed; do not automatically resubmit'},502)}
}
