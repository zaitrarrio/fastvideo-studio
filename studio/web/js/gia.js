import {getToken} from './api.js';
const $=id=>document.getElementById(id), status=t=>$('status').textContent=t;
const headers=()=>({Authorization:'Bearer '+getToken(),'Content-Type':'application/json'});
let catalog={},blobURL,activePoll=null;
function update(){
 const d=catalog[$('family').value];if(!d)return;
 $('modelrow').hidden=!d.models;$('model').replaceChildren(...(d.models||[]).map(m=>new Option(m,m)));
 $('framerow').hidden=$('seedrow').hidden=!d.frames;$('frames').required=!!d.frames;$('formatrow').hidden=!!d.frames;
 if(d.frames){Object.assign($('frames'),{min:d.frames.min,max:d.frames.max,step:d.frames.step||1,value:d.frames.default});$('limits').textContent=d.size.join(' × ')+' · '+d.fps+' fps · native frames '+d.frames.min+'–'+d.frames.max+(d.frames.dense_max?' (dense variants max 81)':'');}
 else $('limits').textContent='Wan UMT5 embeddings';
}
$('family').onchange=update;
async function load(){
 const r=await fetch('/api/gia/catalog',{headers:headers()});if(!r.ok)throw Error('Unlock Studio on the main page first.');
 const c=await r.json();catalog=c.families;$('family').replaceChildren(...Object.keys(catalog).map(k=>new Option(k,k)));update();
 $('state').textContent=c.configured?'Dedicated service binding configured.':'Binding unavailable; use the direct Gia Auth consoles below.';
 $('submit').disabled=!c.configured;
}
function display(blob,family,format){
 if(blobURL)URL.revokeObjectURL(blobURL);blobURL=URL.createObjectURL(blob);
 $('download').href=blobURL;$('download').download=family==='embeddings'?'prompt.'+format:family+'.mp4';$('download').hidden=false;
 $('video').hidden=family==='embeddings';if(family!=='embeddings')$('video').src=blobURL;status('Complete.');
}
async function chunks(r){
 const reader=r.body.getReader(), decoder=new TextDecoder();let buf='',complete=false,total=0;const out=[];
 function record(line){if(!line.trim())return;const x=JSON.parse(line);if(x.status==='failed')throw Error('Render failed');if(x.status==='rendering')status('Rendering…');if(x.chunk){const data=Uint8Array.from(atob(x.chunk),c=>c.charCodeAt(0));total+=data.length;if(total>30000000)throw Error('Output limit');out.push(data)}if(x.status==='complete')complete=true}
 try{for(;;){const q=await reader.read();if(q.done)break;buf+=decoder.decode(q.value,{stream:true});let i;while((i=buf.indexOf('\n'))>=0){record(buf.slice(0,i));buf=buf.slice(i+1)}if(buf.length>100000)throw Error('Invalid stream')}record(buf+decoder.decode());if(!complete||!total)throw Error('Incomplete render');return new Blob(out,{type:'video/mp4'})}finally{await reader.cancel().catch(()=>{})}
}
async function consume(r,family,format){
 if(!r.ok)throw Error('Endpoint HTTP '+r.status);
 if(r.status===202){const p=(await r.json()).poll;if(!/^\/longlive\/jobs\/[\w-]{4,150}\/[a-f0-9]{64}$/.test(p))throw Error('Invalid poll');activePoll=p;$('resume').hidden=false;return false}
 const type=r.headers.get('content-type')?.split(';')[0];if(![catalog[family].output,...(family==='fastwan'?['application/x-ndjson']:[])].includes(type))throw Error('Unexpected output type');
 display(type==='application/x-ndjson'?await chunks(r):await r.blob(),family,format);activePoll=null;$('resume').hidden=true;return true
}
async function poll(){for(let i=0;i<180&&activePoll;i++){status('LongLive queued or rendering…');await new Promise(r=>setTimeout(r,5000));if(await consume(await fetch('/api/gia'+activePoll,{headers:headers()}),'longlive'))return;}if(activePoll)status('Still running. Resume polling without submitting a second job.')}
async function busy(fn){$('submit').disabled=true;$('resume').disabled=true;try{await fn()}catch(e){status(e.message+'. Do not resubmit automatically; the render may have started.')}finally{$('submit').disabled=!!activePoll;$('resume').disabled=false}}
$('resume').onclick=()=>busy(poll);
$('render').onsubmit=e=>{e.preventDefault();if(activePoll)return;const family=$('family').value,d=catalog[family],body={prompt:$('prompt').value},format=$('format').value;if(d.frames){body.frames=Number($('frames').value);body.seed=Number($('seed').value);if(d.models)body.model=$('model').value}else body.format=format;
 if(!confirm('Start one GPU request for '+family+'?'))return;
 busy(async()=>{status('Submitting…');const r=await fetch('/api/gia/'+family,{method:'POST',headers:{...headers(),Accept:family==='fastwan'?'application/x-ndjson':'*/*'},body:JSON.stringify(body)});if(!await consume(r,family,format))await poll()})
};
load().catch(e=>$('state').textContent=e.message);
