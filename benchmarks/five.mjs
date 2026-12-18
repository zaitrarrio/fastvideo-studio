import fs from 'node:fs'
import {execFileSync as exec} from 'node:child_process'
import {createHash} from 'node:crypto'
const extra=process.env.BATCH==='20'
const {RP,ENDPOINT,CF,ACCOUNT,BATCH,GITHUB_EVENT_PATH,GITHUB_RUN_ID}=process.env
if(!GITHUB_EVENT_PATH||JSON.parse(fs.readFileSync(GITHUB_EVENT_PATH)).head_commit?.message!==(extra?'Benchmark remaining eligible H3 text variants within the shared spend cap':'Run five-second cold and warm pairs')||!RP||!ENDPOINT||!CF||!ACCOUNT)throw Error('Missing benchmark context')
const dir='evidence'
fs.mkdirSync(dir,{recursive:true})
const plan=[
 [
  "ltx25-distill-sol-nvfp4-taehv",
  "fastvideo",
  "t2v",
  832,
  480,
  121,
  24
 ],
 [
  "ltx25-distill-dense",
  "fastvideo",
  "t2v",
  832,
  480,
  121,
  24
 ],
 [
  "ltx25-distill-sol",
  "fastvideo",
  "t2v",
  832,
  480,
  121,
  24
 ],
 [
  "sfwan21-1.3b",
  "fastvideo",
  "t2v",
  832,
  480,
  81,
  16
 ],
 [
  "fastwan-1.3b",
  "fastwan",
  "t2v",
  832,
  480,
  81,
  16
 ],
 [
  "fastwan21-1.3b",
  "fastvideo",
  "t2v",
  832,
  480,
  81,
  16
 ],
 [
  "fastwan-qad-1.3b",
  "fastvideo",
  "t2v",
  832,
  480,
  81,
  16
 ],
 [
  "fastwan-qad-1.3b-sa2",
  "fastvideo",
  "t2v",
  832,
  480,
  81,
  16
 ],
 [
  "fastwan-qad-fp8-1.3b",
  "fastvideo",
  "t2v",
  832,
  480,
  81,
  16
 ],
 [
  "fasth3-v1",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-v2",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-plug4",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "ltx25-ref2v",
  "fastvideo",
  "ref2v",
  1280,
  720,
  121,
  24
 ],
 [
  "ltx25-a2v-guided",
  "fastvideo",
  "a2v",
  832,
  480,
  121,
  24
 ],
 [
  "fastwan22-ti2v-5b-taehv",
  "fastvideo",
  "t2v",
  832,
  480,
  121,
  24
 ],
 [
  "fastwan22-ti2v-5b",
  "fastvideo",
  "t2v",
  832,
  480,
  121,
  24
 ],
 [
  "fasth3-4step-vsa-480p-taeh3",
  "fastvideo",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-4step-vsa",
  "fastvideo",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "sol-h3",
  "fastvideo",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-turbo4",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-turbo8",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-trim",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-qad-v2",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "self-forcing-1.3b",
  "fastwan",
  "long",
  832,
  480,
  81,
  16
 ],
 [
  "wan14b-plug-4step",
  "fastvideo",
  "t2v",
  832,
  480,
  81,
  16
 ],
 [
  "wan22-ti2v-5b",
  "fastvideo",
  "t2v",
  832,
  480,
  121,
  24
 ],
 [
  "h3-turbo4-ref",
  "h3",
  "ref2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-turbo8-ref",
  "h3",
  "ref2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-omni",
  "h3",
  "ref2v",
  832,
  480,
  124,
  24
 ],
 [
  "pika-flex",
  "h3",
  "fl2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-ref2v-turbo",
  "fastvideo",
  "ref2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-ref2v-max",
  "fastvideo",
  "ref2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-omni-8step",
  "fastvideo",
  "ref2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-omni-8step-taeh3",
  "fastvideo",
  "ref2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-trim-nvfp4",
  "fastvideo",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "fasth3-v2-nvfp4",
  "fastvideo",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-lightx2v-turbo",
  "fastvideo",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3-cfg",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "h3",
  "h3",
  "t2v",
  832,
  480,
  124,
  24
 ],
 [
  "regen-2k",
  "h3",
  "regen2k",
  2560,
  1440,
  124,
  24
 ]
]
const batch=Number(BATCH)
const wait=ms=>new Promise(r=>setTimeout(r,ms))
async function request(url,key,body){
 const res=await fetch(url,{method:body?'POST':'GET',body:body&&JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(20000),headers:{Authorization:'Bearer '+key,'content-type':'application/json'}})
 if(!res.ok)throw Error('API HTTP '+res.status)
 return res.json()
}
const rest=path=>request('https://api.runpod.io/v2/'+path,RP)
const api=(path,body)=>request('https://api.runpod.ai/v2/'+ENDPOINT+'/'+path,RP,body)
const cf=async(path,body)=>{
 const r=await request('https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT+path,CF,body)
 if(!r.success)throw Error('Cloudflare error')
 return r.result
}
if((await cf('/workers/subdomain')).subdomain!=='maximalize')throw Error('Wrong account')
const db=async name=>(await cf('/d1/database?name='+name)).find(x=>x.name===name).uuid
const audit=await db('fastvideo-mcp-state'),blocks=await db('fastvideo-blocks-state')
const sql=async(id,sql,...params)=>(await cf('/d1/database/'+id+'/query',{sql,params}))[0].results
const ep=await rest('serverless/'+ENDPOINT)
const rates=(await rest('catalog/gpus')).gpus.filter(g=>ep.gpu.pools.includes(g.pool)&&!ep.gpu.excludedTypes?.includes(g.id)).map(g=>Number(g.price.serverless))
const price=Math.max(...rates)
if(!rates.length||!rates.every(x=>x>0&&x<=3.70)||ep.workers.min!==0||ep.workers.max!==1||ep.gpu.count!==1||ep.workers.idleTimeout!==5||ep.flashboot!=='FLASHBOOT')throw Error('Provider caps changed')
const original='five-second-20261217-v1'
const key=extra?original+':h3text':original
if(extra){
 const previous=(await sql(audit,'SELECT v FROM state WHERE k=?',original))[0]
 if(!previous||Number(previous.v)!==188)throw Error('Recheck cumulative budget')
}
await sql(audit,"INSERT OR IGNORE INTO state(k,v) VALUES(?,?)",key,extra?'1500':'11000')
const left=async()=>Number((await sql(audit,'SELECT v FROM state WHERE k=?',key))[0].v)
const cmd=(...args)=>exec('ffmpeg',['-nostdin','-loglevel','error','-y',...args],{stdio:'pipe',timeout:90000})
const meta=file=>JSON.parse(exec('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height,nb_frames,duration,r_frame_rate','-of','json',file])).streams[0]
const packed=(path,mime)=>({mime,b64:fs.readFileSync(path).toString('base64')})
function inputs(task){
 if(task==='t2v'||task==='long')return {}
 if(task==='a2v'){
  cmd('-f','lavfi','-i','sine=frequency=330:sample_rate=24000:duration=5.05','-af','tremolo=f=3:d=0.85','tone.wav')
  return {audio:packed('tone.wav','audio/wav')}
 }
 if(task==='ref2v'||task==='fl2v'){
  const pic={mime:'image/jpeg',b64:fs.readFileSync('benchmarks/paired-sailboat.b64','utf8').trim()}
  return task==='ref2v'?{references:[pic]}:{first_image:pic}
 }
 if(task==='regen2k'&&fs.existsSync('evidence/h3-first.mp4'))return {draft:packed('evidence/h3-first.mp4','video/mp4')}
 return null
}
const checks=[]
async function pair(spec){
 const [model,engine,task,width,height,frames,fps]=spec
 const marker=original+':'+model
 const budget=await left()
 if(budget<240)return
 const active=await sql(blocks,"SELECT count(*) n FROM blocks WHERE status IN ('ready','dispatching','submitted') OR (status='reserved' AND warmup_at<unixepoch()+1800)")
 const h=await api('health')
 if(active[0].n||h.jobs.inQueue||h.jobs.inProgress){console.log('FV> busy',model);return}
 const refs=inputs(task)
 if(!refs){console.log('FV> missing reference',model);return}
 const input={op:'generate',engine,model,task,width,height,frames,seed:7,prompt:'A small red sailboat glides across a turquoise mountain lake at sunrise, gentle ripples spreading behind it, mist over the water, smooth cinematic tracking shot.'}
 if(Object.keys(refs).length)input.inputs=refs
 const hard=Math.min(budget,['h3','h3-cfg'].includes(model)?2900:1500)
 if(!(await sql(audit,'INSERT OR IGNORE INTO state(k,v) VALUES(?,?) RETURNING k',marker,GITHUB_RUN_ID)).length)return
 if(!(await sql(audit,'UPDATE state SET v=CAST(v AS INTEGER)-? WHERE k=? AND CAST(v AS INTEGER)>=? RETURNING v',hard,key,hard)).length)return
 const begin=Date.now(),jobs=[]
 let prev
 for(let i=0;i<2;i++){
  const t=Date.now()
  const ttl=Math.floor(Math.min(i?hard:hard*0.60,hard-(t-begin)/1000-30))
  if(ttl<100)break
  let j=await api('run',{input,policy:{executionTimeout:(ttl-25)*1000,ttl:ttl*1000}})
  const id=j.id
  if(!id)throw Error('No queue id')
  while(['IN_QUEUE','IN_PROGRESS'].includes(j.status)){
   if(Date.now()-t>ttl*1000){await api('cancel/'+id,{});throw Error('Exceeded deadline')}
   await wait(950)
   try{j=await api('status/'+id)}catch(err){await wait(1000);j=await api('status/'+id)}
  }
  const wall_s=(Date.now()-t)/1000,o=j.output||{},tim=o.timings||{}
  const same_worker=!!prev&&prev===j.workerId
  const row={model,engine,task,width,height,frames,fps,repeat:!!i,same_worker,status:j.status,wall_s,execution_s:j.executionTime/1000,delay_s:j.delayTime/1000,estimated_execution_usd:j.executionTime*price/3600000,load_s:tim.load_s,stage_s:tim.stage_s,denoise_s:tim.denoise_s,decode_s:tim.decode_s,worker_s:tim.total_s,valid:false}
  checks.push(row)
  if(j.status!=='COMPLETED'||o.error||j.error||o.model!==model||!o.video_url)break
  jobs.push([row,o.video_url]);prev=j.workerId
 }
 const occupied=Math.ceil((Date.now()-begin)/1000)+15
 if(occupied<hard)await sql(audit,'UPDATE state SET v=CAST(v AS INTEGER)+? WHERE k=?',hard-occupied,key)
 for(const [r,url] of jobs){
  try{
   const b=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(35000)})
   if(!b.ok)throw Error('Output missing')
   const buf=Buffer.from(await b.arrayBuffer())
   if(buf.subarray(4,8).toString()!=='ftyp')throw Error('Expected MP4')
   fs.writeFileSync('native.mp4',buf)
   const info=meta('native.mp4')
   r.native_duration=Number(info.duration)
   if(Number(info.nb_frames)!==frames||info.width!==width||info.height!==height||r.native_duration<5)throw Error('Native shape mismatch')
   const out=dir+'/'+model+(r.repeat?'-repeat':'-first')+'.mp4'
   cmd('-i','native.mp4','-t','5','-map','0:v:0','-map','0:a?','-c:v','libx264','-preset','veryfast','-crf','17','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',out)
   const final=meta(out)
   r.seconds=Number(final.duration)
   r.valid=r.seconds===5&&Number(final.nb_frames)===5*fps
   r.sha256=createHash('sha256').update(fs.readFileSync(out)).digest('hex')
   if(!r.valid)fs.unlinkSync(out)
  }catch{r.validation='Media check failed'}
 }
 for(const x of checks.filter(x=>x.model===model))console.log('FV> result',JSON.stringify(x))
 fs.writeFileSync(dir+'/results.json',JSON.stringify(checks,null,2))
 console.log('FV> budget seconds',await left())
}
const todo=extra?['h3-lightx2v-turbo','fasth3-trim-nvfp4','fasth3-v2-nvfp4'].map(m=>plan.find(spec=>spec[0]===m)):plan.slice(batch*2,batch*2+2)
for(const spec of todo)await pair(spec)
if(checks.length){
 for(let i=0;i<15;i++){
  const h=await api('health')
  if(!h.workers.running||i===14){console.log('FV> after',JSON.stringify(h));break}
  await wait(5000)
 }
}
