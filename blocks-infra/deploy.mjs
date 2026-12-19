import {readFileSync,existsSync} from 'node:fs'
const {CF,ACCOUNT,RP,ENDPOINT}=process.env
if(!CF||!ACCOUNT||!RP)throw Error('Missing provider binding')
const root='https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT
const cf=async(path,method='GET',body)=>{
 const form=body instanceof FormData
 const r=await fetch(path.startsWith('https:')?path:root+path,{method,redirect:'error',
 headers:{Authorization:'Bearer '+CF,...(form?{}:{'content-type':'application/json'})},
 body:form?body:JSON.stringify(body)})
 const v=await r.json()
 if(!v.success){console.log('FV> CF failure',r.status,path.split('?')[0].split('/').pop(),v.errors?.map(x=>x.code));throw Error('Cloudflare API refused operation')}
 return v.result
}
const zones=await cf('https://api.cloudflare.com/client/v4/zones?name=gialabs.sh')
if(zones[0]?.account.id!==ACCOUNT||zones[0].status!=='active'||(await cf('/workers/subdomain')).subdomain!=='maximalize')throw Error('Wrong zone or account')
const name='fastvideo-blocks-state'
let db=(await cf('/d1/database?name='+name)).find(x=>x.name===name)
if(!db)db=await cf('/d1/database','POST',{name})
const sql=async(query,...params)=>(await cf('/d1/database/'+db.uuid+'/query','POST',{sql:query,params}))[0].results
await sql('CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY,v TEXT NOT NULL,exp INTEGER NOT NULL DEFAULT 0)')
const get=async k=>(await sql('SELECT v FROM state WHERE k=?',k))[0]?.v
const put=async(k,v)=>sql('INSERT OR REPLACE INTO state(k,v) VALUES(?,?)',k,v)
const hosts=['blocks.fastvideo.gialabs.sh']
let client=await get('gia')
if(!client){
 const r=await fetch('https://auth.gia.sh/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'FastVideo Blocks',redirect_uris:hosts.map(h=>'https://'+h+'/callback'),token_endpoint_auth_method:'none',grant_types:['authorization_code']})})
 client=(await r.json()).client_id
 if(!client)throw Error('Gia registration '+r.status)
 await put('gia',client)
}
console.log('FV> verified zone, D1 and Gia registration')
const script='fastvideo-blocks'
const path='/workers/scripts/'+script
let candidate=JSON.parse(await get('candidate')||'null')
const revision=candidate?.sha||'bootstrap'
const verifyWarm=process.env.GITHUB_EVENT_PATH&&JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)).head_commit?.message==='Verify one bounded automatic preload and scale-down'
let checkKey
const active=await get('active')
const refresh=process.env.GITHUB_EVENT_NAME==='push'||process.env.RECONCILE==='true'
if(active!==revision||verifyWarm||refresh){
 for(const statement of candidate?.schema||[])await sql(statement)
 const bindings=[
  {type:'secret_text',name:'RP',text:RP},
  {type:'r2_bucket',name:'CLIPS',bucket_name:'fastvideo-blocks-private'},
  {type:'d1',name:'DB',id:db.uuid},
  {type:'plain_text',name:'REV',text:revision},
  {type:'plain_text',name:'GIA',text:client},
  {type:'plain_text',name:'OWNER',text:'0bf634410cab38dc62db95a05fb9d3b9702f05fb39a74a764d15210c34a75107'},
  {type:'service',name:'MEDIA',service:'fastvideo-mcp'}
 ]
 if(candidate){
  const {randomBytes,createHash}=await import('node:crypto')
  const media=(await cf('/d1/database?name=fastvideo-mcp-state')).find(x=>x.name==='fastvideo-mcp-state')
  const secret='fvk_blocks.'+randomBytes(40).toString('hex')
  checkKey=secret
  const digest=createHash('sha256').update(secret).digest('hex')
  bindings.push({type:'secret_text',name:'MEDIA_KEY',text:secret})
  await cf('/d1/database/'+media.uuid+'/query','POST',{sql:'INSERT OR REPLACE INTO state(k,v,exp) VALUES(?,?,unixepoch()+7776000)',params:['key:blocks',digest]})
 }
 const form=new FormData()
 form.set('metadata',JSON.stringify({main_module:'worker.mjs',compatibility_date:'2026-01-01',bindings,keep_bindings:['secret_text']}))
 form.set('worker.mjs',new Blob([candidate?.source||readFileSync('blocks-infra/bootstrap.mjs','utf8')],{type:'application/javascript+module'}),'worker.mjs')
 const domains=await cf('/workers/domains')
 for(const hostname of hosts)if(domains.some(d=>d.hostname===hostname&&d.service!==script))throw Error('Conflicting domain')
 await cf(path,'PUT',form)
 for(const hostname of hosts)if(!domains.some(d=>d.hostname===hostname)){
   await cf('/workers/domains','PUT',{hostname,service:script,environment:'production',zone_id:zones[0].id})
 }
 if(candidate&&candidate.source.includes('async scheduled(')){
  const schedules=(await cf(path+'/schedules')).schedules||[]
  if(!schedules.some(t=>t.cron==='* * * * *')){
   await cf(path+'/schedules','PUT',[...schedules.map(({cron})=>({cron})),{cron:'* * * * *'}])
  }
  console.log('FV> scheduled hold release and job settlement')
 }
 if(!candidate)await put('active',revision)
 console.log('FV> published',revision)
}
for(const h of hosts){
 const r=await fetch('https://'+h+'/health').catch(()=>null)
 console.log('FV> host',h,r?.status,r?.ok?(await r.text()).slice(0,200):'pending')
}
if(candidate&&(active!==revision||verifyWarm||refresh)){
 const host='https://'+hosts[0]
 const {randomBytes,createHash,randomUUID}=await import('node:crypto')
 const id=randomUUID(),token='fbk_'+randomBytes(24).toString('hex')
 const digest=createHash('sha256').update(token).digest('hex')
 const ensure=(ok,msg)=>{if(!ok)throw Error(msg)}
 const post=async(path,data)=>fetch(host+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(data),redirect:'error'})
 for(let n=0;n<60;n++){
  if((await fetch(host+'/health?check='+Date.now()).then(r=>r.json())).revision===revision)break
  await new Promise(r=>setTimeout(r,2000))
 }
 ensure((await fetch(host+'/health?check='+Date.now()).then(r=>r.json())).revision===revision,'Outdated revision')
 await sql("INSERT INTO accounts(id) VALUES(?)",id)
 try{
  await sql("INSERT INTO tokens VALUES(?,?,?,unixepoch()+120)",id,id,digest)
  const account=await post('/v1/account',{}).then(r=>r.json())
  ensure(account.block_minutes?.join(',')==='25,35,65'&&account.warmup_seconds===300&&account.warmup_credits===0&&account.held_credits===0,'Free warm-up')
  ensure(account.id===id&&account.balance===0,'Account check')
  ensure((await post('/v1/monitor',{})).status===403,'Role check')
  const login=await fetch(host+'/login',{redirect:'manual'})
  ensure(new URL(login.headers.get('location')).origin==='https://auth.gia.sh','Identity routing')
  const rpc=async(method,params={})=>(await post('/mcp',{jsonrpc:'2.0',method,id:1,params}).then(r=>r.json())).result
  ensure((await rpc('initialize',{protocolVersion:'2025-06-18'})).serverInfo.name==='fastvideo-blocks','MCP initialization')
  const tools=(await rpc('tools/list')).tools
  let models
  for(let i=0;i<10;i++){
   models=JSON.parse((await rpc('tools/call',{name:'models',arguments:{}})).content[0].text)
   if(models.some(m=>m.automatic_preload))break
   await new Promise(r=>setTimeout(r,2000))
  }
  console.log('FV> model visibility',models.length,models.filter(m=>m.automatic_preload).length,models.find(m=>m.id==='fastwan-1.3b')?.lineage)
  ensure(models.every(m=>m.offers.map(o=>o.minutes).join(',')==='25,35,65'&&m.offers.every(o=>o.warmup_credits===0&&o.warmup_seconds===300)),'Offer parity')
  const resident=models.filter(m=>m.execution==='resident_sync')
  ensure((await fetch(host+'/health?check='+Date.now()).then(r=>r.json())).resident_sync,'Missing resident bindings')
  ensure(resident.length>=37&&resident.filter(m=>m.resident_benchmark?.sample==='warm').length>=32,'Missing measured variants')
  ensure(resident.every(m=>m.automatic_preload&&m.offers.every(o=>o.min_forecast_cents>0)),'Resident admission')
  ensure((await post('/internal/resident/pull',{})).status===403,'Customer cannot act as pod')
  console.log('FV> verified resident catalog and callback isolation',resident.length)
  ensure(!tools.some(t=>t.name==='readiness'),'Automatic readiness only')
  ensure(models.some(m=>m.automatic_preload&&m.id==='fastwan-1.3b'),'Preload eligibility')
  ensure(models.some(m=>m.lineage==='sfwan')&&models.some(m=>m.lineage==='longlive'&&m.commercial_blocked),'Family coverage')
  for(const family of ['h3','ltx']){
   const variants=JSON.parse((await rpc('tools/call',{name:'models',arguments:{family}})).content[0].text)
   ensure(new Set(variants.map(v=>v.cost)).size===3,'Missing relative cost levels')
  }
  console.log('FV> verified free warm-up on all three durations for',models.length,'models')
  ensure(models.find(m=>m.id==='fastwan-1.3b')?.queue_status==='sampled'&&models.find(m=>m.id==='h3-plug4')?.queue_status==='sampled'&&models.find(m=>m.id==='ltx25-rs')?.queue_status==='unsupported','Shared queue capabilities')
  ensure(models.some(m=>m.engine==='fastwan')&&models.some(m=>m.engine==='fastvideo'),'Catalog')
  console.log('FV> verified Blocks API and MCP',revision,tools.length,'customer tools',models.length,'models',models.filter(m=>m.engine==='fastwan').map(m=>m.id))
 }finally{
  await sql('DELETE FROM tokens WHERE id=?',id)
  await sql('DELETE FROM accounts WHERE id=?',id)
 }
 ensure((await post('/v1/account',{})).status===401,'Revocation')
 await put('active',revision)
 await sql('DELETE FROM state WHERE exp>0 AND exp<unixepoch()')
}
if(checkKey&&process.env.GITHUB_EVENT_PATH&&JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)).head_commit?.message==='Verify one bounded automatic preload and scale-down'){
 const prime=async data=>{
  const r=await fetch('https://fastvideo.gialabs.sh/internal/prime',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',authorization:'Bearer '+checkKey},body:JSON.stringify(data),signal:AbortSignal.timeout(20000)})
  if(!r.ok)throw Error('Preload service HTTP '+r.status)
  return r.json()
 }
 const pause=ms=>new Promise(r=>setTimeout(r,ms))
 const h=await prime({health:true})
 if(h.jobs.inQueue||h.jobs.inProgress)throw Error('Busy endpoint')
 if((await sql("INSERT OR IGNORE INTO state(k,v) VALUES('bounded-preload-smoke','1') RETURNING k")).length){
  const model='fastwan-1.3b'
  let r=await prime({model})
  for(let i=0;i<180&&r.pending;i++){
   await pause(1800)
   r=await prime({model,job:r.job})
  }
  if(r.pending)await prime({model,job:r.job,cancel:true})
  if(!r.resident||!r.worker||r.model!==model)throw Error('Missing model readiness')
  console.log('FV> automatic preload verified',model,r.execution_ms,r.load_s)
  let after
  for(let i=0;i<12;i++){
   await pause(5000)
   after=await prime({health:true})
   if(!after.jobs.inProgress&&!after.jobs.inQueue&&!after.workers.running&&!after.workers.initializing)break
  }
  console.log('FV> scale down observation',JSON.stringify(after))
 }
}

if(process.env.GITHUB_EVENT_NAME==='push'&&process.env.GITHUB_RUN_ATTEMPT==='1'&&JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)).head_commit?.message==='Validate one private resident reservation with a 780 second provider limit'){
 if(revision!=='292dfd013392994dbf5470b3cc4ab698ccdc6f5e')throw Error('Unexpected Blocks revision')
 const {validate}=await import('./validate.mjs')
 await validate({sql,RP,revision})
}
