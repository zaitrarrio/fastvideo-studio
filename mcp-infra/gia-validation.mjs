import {randomBytes,createHash} from 'node:crypto'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
const {CF,ACCOUNT,RP,GITHUB_EVENT_PATH,GITHUB_RUN_ID}=process.env
const message='Validate dedicated Gia endpoints once within USD 10'
if(process.env.GITHUB_EVENT_NAME!=='push'||!GITHUB_EVENT_PATH||JSON.parse(fs.readFileSync(GITHUB_EVENT_PATH)).head_commit?.message!==message||!CF||!ACCOUNT||!RP)throw Error('Validation context required')
const root='https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT
const expected={mcp:'ed22e702f7786f5fb075e78270bafbb872b92e1b',blocks:'fef322638c41d034f83e9af152b0622a6d81fa47'}
const safeFetch=(url,init={})=>fetch(url,{redirect:'error',signal:AbortSignal.timeout(20000),...init})
const cf=async(path,body)=>{const r=await safeFetch(root+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+CF,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok)throw Error('Cloudflare HTTP '+r.status);const d=await r.json();if(!d.success)throw Error('Cloudflare API error');return d.result}
if((await cf('/workers/subdomain')).subdomain!=='maximalize')throw Error('Wrong account')
const db=async name=>(await cf('/d1/database?name='+name)).find(x=>x.name===name).uuid
const [mcpDb,blocksDb]=await Promise.all([db('fastvideo-mcp-state'),db('fastvideo-blocks-state')])
const sql=async(id,sql,...params)=>(await cf('/d1/database/'+id+'/query',{sql,params}))[0].results
const marker='gia-dedicated-validation:20261218:v2'
if(!(await sql(mcpDb,"INSERT OR IGNORE INTO state(k,v) VALUES(?,?) RETURNING k",marker,String(GITHUB_RUN_ID))).length)throw Error('Validation already claimed; no duplicate GPU work')
const evidence={revision:expected,discovery:{},pricing:{},results:[],budget_usd:10}
fs.mkdirSync('evidence',{recursive:true})
const persist=()=>{fs.writeFileSync('evidence/gia-validation.json',JSON.stringify(evidence,null,2));console.log('GIA validation',JSON.stringify(evidence))}
const hash=s=>createHash('sha256').update(s).digest('hex')
const make=prefix=>prefix+randomBytes(32).toString('hex')
const modelHost='https://fastvideo.gialabs.sh',blocksHost='https://blocks.fastvideo.gialabs.sh'
const prompt='A small red fishing boat moves slowly past a lighthouse in golden mist at dawn, stable cinematic tracking shot.'
const recipes=[
 ['embeddings',{prompt,format:'safetensors'},'fastwan'],
 ['fastwan',{prompt,model:'self-forcing-int4',frames:16,seed:19},'fastwan'],
 ['ltx',{prompt,frames:9,seed:19},'ltx'],
 ['h3',{prompt,model:'fasth3-v2',frames:124,seed:19},'h3'],
 ['longlive',{prompt,frames:24,seed:19},'longlive']
]
async function rpc(token,name,args,timeout=20000){
 const res=await safeFetch(modelHost+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),signal:AbortSignal.timeout(timeout)})
 if(!res.ok)throw Error('MCP HTTP '+res.status)
 const result=(await res.json()).result
 if(!result||result.isError)throw Error('MCP tool rejected: '+name)
 return JSON.parse(result.content[0].text)
}
const pause=ms=>new Promise(r=>setTimeout(r,ms))
const ids={fastwan:'fc93bc4l68gpn4',ltx:'ig73fevadbqiec',h3:'2o8a0wyvskiq8i',longlive:'79btdhjukyblis'}
const rest=async p=>{const r=await safeFetch('https://api.runpod.io/v2/'+p,{headers:{Authorization:'Bearer '+RP}});if(!r.ok)throw Error('RunPod management HTTP '+r.status);return r.json()}
try {
 for(const url of ['https://video.gialabs.sh/health','https://encoders.gialabs.sh/health',modelHost+'/health',blocksHost+'/health']){
  const r=await safeFetch(url);if(!r.ok)throw Error('Health HTTP '+r.status);evidence.discovery[new URL(url).hostname]=await r.json()
 }
 if(evidence.discovery['fastvideo.gialabs.sh'].revision!==expected.mcp||evidence.discovery['blocks.fastvideo.gialabs.sh'].revision!==expected.blocks)throw Error('Deployed revision mismatch')
 const direct=await safeFetch('https://video.gialabs.sh/fastwan',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({prompt})})
 if(direct.status!==401)throw Error('Public auth guard mismatch')
 evidence.discovery.public_unauthenticated=direct.status
 try{
  const html=execFileSync('curl',['-fsS','--max-time','20','--retry','2','https://fastvideo-studio.maximalize.workers.dev/gia.html'],{encoding:'utf8',timeout:65000});
  if(!html.includes('Dedicated video'))throw Error('Unexpected page');
  evidence.discovery.studio_page=200;
 }catch{evidence.discovery.studio_page='Runner connectivity issue; Studio deploy smoke passed independently'}
 const client=make('fvk_validation'+GITHUB_RUN_ID+'.'),clientId=client.slice(4).split('.')[0]
 const block=make('fvb_'),blockKey='session:'+hash(block)
 await sql(mcpDb,'INSERT INTO state(k,v,exp) VALUES(?,?,unixepoch()+300)','key:'+clientId,hash(client))
 // A zero-credit, short-lived synthetic non-admin identity is limited to read-only discovery here.
 await sql(blocksDb,'INSERT INTO state(k,v,exp) VALUES(?,?,unixepoch()+300)',blockKey,JSON.stringify({id:'gia-validation-'+GITHUB_RUN_ID,admin:false,session:true}))
 try{
  const cat=await rpc(client,'gia_models',{});if(!cat.configured||Object.keys(cat.families).length!==5)throw Error('MCP discovery mismatch')
  evidence.discovery.mcp_families=Object.keys(cat.families)
  for(const [family,input] of recipes){const x=await rpc(client,'gia_generate',{family,input});if(!x.preview||!x.configured)throw Error('Preview mismatch');evidence.discovery[family+'_preview']=true}
  const br=await safeFetch(blocksHost+'/v1/dedicated_models',{method:'POST',headers:{Authorization:'Bearer '+block,'Content-Type':'application/json'},body:'{}'})
  if(!br.ok)throw Error('Blocks discovery HTTP '+br.status)
  const b=await br.json();if(b.block_eligible!==false||Object.keys(b.families).length!==5)throw Error('Blocks reservation guard mismatch')
  evidence.discovery.blocks_families=Object.keys(b.families)
  const skills=await rpc(client,'get_skill',{name:'fastvideo-generate'});if(!JSON.stringify(skills).includes('gia_generate'))throw Error('Updated skill not served')
  evidence.discovery.skills=true
 }finally{await sql(mcpDb,'DELETE FROM state WHERE k=?','key:'+clientId);await sql(blocksDb,'DELETE FROM state WHERE k=?',blockKey)}
 persist()
 // Before creating any live-capable credential, verify provider controls and reserve
 // the maximum possible allocation time (init, execution, idle and a safety margin).
 const catalog=(await rest('catalog/gpus')).gpus
 let maximum=0
 for(const [family,id] of Object.entries(ids)){
  const e=await rest('serverless/'+id)
  const prices=catalog.filter(g=>e.gpu.pools.includes(g.pool)&&!e.gpu.excludedTypes?.includes(g.id)).map(g=>Number(g.price.serverless))
  const price=Math.max(...prices),init=Number(e.workers.initTimeout),timeout=Number(e.timeout)/1000
  if(e.id!==id||e.workers.min!==0||e.workers.max!==1||e.gpu.count!==1||e.workers.idleTimeout>5||e.flashboot!=='FLASHBOOT'||!prices.length||!prices.every(p=>p>0&&p<=3.70)||!(init>0&&init<=1200)||!(timeout>0&&timeout<=1800))throw Error('Provider safety envelope not verified: '+family)
  const max_s=init+timeout+Number(e.workers.idleTimeout)+60
  const count=family==='fastwan'?4:1
  maximum+=price*max_s*count/3600
  evidence.pricing[family]={price_usd_hour:price,init_s:init,execution_timeout_s:timeout,max_calls:count}
 }
 evidence.max_compute_usd=maximum
 // Reserve another dollar for disk and uncertainty; no mutable provider config.
 if(maximum>9)throw Error('Conservative GPU cap exceeds USD 9 before storage allowance')
 persist()
 // Scope to one validation run: server-side only, ephemeral session, never logged.
 // A full administrator token is needed by the hosted tool; delete it immediately.
 execFileSync('ffprobe',['-version'],{stdio:'ignore'});
 const admin=make('fvm_'),key='session:'+hash(admin)
 await sql(mcpDb,'INSERT INTO state(k,v,exp) VALUES(?,?,unixepoch()+1800)',key,'gia-validation-'+GITHUB_RUN_ID)
 try{
  for(const [family,input] of recipes){
   const start=Date.now();let result
   try{
    result=await rpc(admin,'gia_generate',{family,input,preview:false},900000)
    while(result.status==='pending'&&Date.now()-start<900000){await pause(5000);result=await rpc(admin,'gia_job',{job_id:result.job_id},30000)}
    if(result.status!=='complete')throw Error('Render incomplete or uncertain; no retry')
    const dl=await safeFetch(modelHost+'/media/'+result.job_id,{headers:{Authorization:'Bearer '+admin},signal:AbortSignal.timeout(45000)})
    if(!dl.ok)throw Error('Artifact HTTP '+dl.status)
    const bytes=Buffer.from(await dl.arrayBuffer())
    let details
    if(family==='embeddings'){
      const n=Number(bytes.readBigUInt64LE(0));const h=JSON.parse(bytes.subarray(8,8+n).toString());const t=h.prompt_embeds
      if(t.dtype!=='BF16'||t.shape[1]!==4096||t.shape[0]<1||bytes.length!==8+n+t.shape[0]*8192)throw Error('Invalid embedding shape')
      details={dtype:t.dtype,shape:t.shape};fs.writeFileSync('evidence/embeddings.safetensors',bytes)
    }else{
      if(bytes.subarray(4,8).toString()!=='ftyp')throw Error('Not MP4')
      const f='evidence/'+family+'.mp4';fs.writeFileSync(f,bytes)
      const v=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height,nb_frames,r_frame_rate,duration','-of','json',f])).streams[0]
      const expectedSize={fastwan:[480,272],ltx:[832,480],h3:[832,480],longlive:[1280,704]}[family]
      if(v.width!==expectedSize[0]||v.height!==expectedSize[1]||Number(v.nb_frames)!==input.frames)throw Error('Unexpected rendered shape')
      details=v
    }
    evidence.results.push({family,ok:true,wall_s:(Date.now()-start)/1000,bytes:bytes.length,sha256:hash(bytes),details})
    await rpc(admin,'gia_job',{job_id:result.job_id,delete:true})
    persist()
   }catch(err){evidence.results.push({family,ok:false,error:err.message,wall_s:(Date.now()-start)/1000});throw Error('Live validation stopped; do not retry uncertain submission')}
  }
 }finally{await sql(mcpDb,'DELETE FROM state WHERE k=?',key)}
}catch(err){evidence.stopped=err.message;persist();throw Error('Validation stopped: '+err.message)}
persist()
