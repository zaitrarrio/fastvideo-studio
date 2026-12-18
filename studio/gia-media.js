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
 const allowed=family==='embeddings'?['prompt','format']:['prompt','seed','frames',...(d.models?['model']:[])];
 if(Object.keys(input).some(k=>!allowed.includes(k)))throw Error('Unsupported dedicated parameter');
 if(family==='embeddings'){const format=input.format??'safetensors';if(!d.formats.includes(format))throw Error('Invalid embedding format');return {prompt:input.prompt,format}}
 const seed=input.seed??1,frames=input.frames??d.frames.default,model=input.model??d.models?.[0];
 if(!Number.isSafeInteger(seed)||seed<0||seed>4294967295||!Number.isInteger(frames)||frames<d.frames.min||frames>d.frames.max||(d.frames.step&&(frames-d.frames.min)%d.frames.step)||(d.models&&!d.models.includes(model))||(family==='fastwan'&&!model.startsWith('self-forcing')&&frames>81))throw Error('Unsupported shape or model');
 return {prompt:input.prompt,seed,frames,...(d.models?{model}:{})};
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
  try{const raw=await request.text();if(raw.length>26000)throw Error('size');body=giaInput(family,JSON.parse(raw))}catch{return result({error:'Invalid dedicated endpoint input'},400)}
  const d=GIA_MEDIA_CATALOG[family];url=d.host+d.path+(action?'/prepare':'');
 }else return result({error:'Unknown dedicated route'},404);
 const accept=request.headers.get('accept')==='application/x-ndjson'?'application/x-ndjson':'*/*';
 try{
  const res=await env.GIA_MEDIA.fetch(url,{method:request.method,headers:{'Content-Type':'application/json',Accept:accept},...(body?{body:JSON.stringify(body)}:{})});
  return new Response(res.body,{status:res.status,headers:{'Content-Type':res.headers.get('Content-Type')||'application/octet-stream','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}});
 }catch{return result({error:'Endpoint transport failed; do not automatically resubmit'},502)}
}
