import {readFileSync,existsSync} from 'node:fs'
const {CF,ACCOUNT,RP,ENDPOINT}=process.env
if(!CF||!ACCOUNT||!RP||!ENDPOINT)throw Error('Missing provider binding')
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
const name='fastvideo-mcp-state'
let db=(await cf('/d1/database?name='+name)).find(x=>x.name===name)
if(!db)db=await cf('/d1/database','POST',{name})
const sql=async(query,...params)=>(await cf('/d1/database/'+db.uuid+'/query','POST',{sql:query,params}))[0].results
await sql('CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY,v TEXT NOT NULL,exp INTEGER NOT NULL DEFAULT 0)')
const get=async k=>(await sql('SELECT v FROM state WHERE k=?',k))[0]?.v
const put=async(k,v)=>sql('INSERT OR REPLACE INTO state(k,v) VALUES(?,?)',k,v)
const hosts=['fastvideo.gialabs.sh','ops.fastvideo.gialabs.sh']
let client=await get('gia')
if(!client){
 const r=await fetch('https://auth.gia.sh/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'FastVideo MCP',redirect_uris:hosts.map(h=>'https://'+h+'/callback'),token_endpoint_auth_method:'none',grant_types:['authorization_code']})})
 client=(await r.json()).client_id
 if(!client)throw Error('Gia registration '+r.status)
 await put('gia',client)
}
console.log('FV> verified zone, D1 and Gia registration')
const script='fastvideo-mcp'
const path='/workers/scripts/'+script
let candidate=JSON.parse(await get('candidate')||'null')
if(process.env.BENCHMARK==='yes'){
 for(let i=0;i<16&&candidate?.sha!=='6c531545c981a0464c9e851462cf0b36fad85a26';i++){
  await new Promise(r=>setTimeout(r,4000))
  candidate=JSON.parse(await get('candidate')||'null')
 }
 if(candidate?.sha!=='6c531545c981a0464c9e851462cf0b36fad85a26')throw Error('Expected signed version absent')
}
const revision=candidate?.sha||'bootstrap'
const active=await get('active')
if(active!==revision||process.env.RECONCILE==='true'){
 const bindings=[
  {type:'d1',name:'DB',id:db.uuid},
  {type:'plain_text',name:'REV',text:revision},
  {type:'plain_text',name:'GIA',text:client},
  {type:'plain_text',name:'OWNER',text:'0bf634410cab38dc62db95a05fb9d3b9702f05fb39a74a764d15210c34a75107'},
  {type:'secret_text',name:'RP',text:RP},
  {type:'secret_text',name:'ENDPOINT',text:ENDPOINT},
  {type:'service',name:'CONTROL',service:'fv-control-staging'}
 ]
 const form=new FormData()
 form.set('metadata',JSON.stringify({main_module:'worker.mjs',compatibility_date:'2026-01-01',bindings,keep_bindings:['secret_text']}))
 form.set('worker.mjs',new Blob([candidate?.source||readFileSync('mcp-infra/bootstrap.mjs','utf8')],{type:'application/javascript+module'}),'worker.mjs')
 const domains=await cf('/workers/domains')
 for(const hostname of hosts)if(domains.some(d=>d.hostname===hostname&&d.service!==script))throw Error('Conflicting domain')
 await cf(path,'PUT',form)
 for(const hostname of hosts)if(!domains.some(d=>d.hostname===hostname)){
   await cf('/workers/domains','PUT',{hostname,service:script,environment:'production',zone_id:zones[0].id})
 }
 await put('active',revision)
 console.log('FV> published',revision)
}
for(const h of hosts){
 const r=await fetch('https://'+h+'/health').catch(()=>null)
 console.log('FV> host',h,r?.status,r?.ok?(await r.text()).slice(0,200):'pending')
}
if(!candidate){
 const certs=await cf('https://api.cloudflare.com/client/v4/zones/'+zones[0].id+'/ssl/certificate_packs?status=all').catch(()=>[])
 console.log('FV> certs',JSON.stringify(certs.filter(x=>x.hosts?.some(h=>hosts.includes(h)||h==='*.gialabs.sh')).map(x=>[x.type,x.status,x.hosts.filter(h=>hosts.includes(h)||h==='*.gialabs.sh')])))
 const d=await cf('/workers/domains')
 console.log('FV> domains',JSON.stringify(d.filter(x=>hosts.includes(x.hostname)).map(x=>[x.hostname,x.service,x.environment])))
}
await sql("DELETE FROM state WHERE exp>0 AND exp<unixepoch()")
if(candidate&&process.env.BENCHMARK==='yes'){
 const {benchmark}=await import('./benchmark.mjs')
 await benchmark({sql,put,hosts,revision})
}
if(process.env.BENCHMARK==='yes' && candidate){
 const after=await fetch('https://api.runpod.ai/v2/'+ENDPOINT+'/health',{headers:{Authorization:'Bearer '+RP}}).then(r=>r.json())
 console.log('FV> after',JSON.stringify(after))
}
const audit=await sql("SELECT k AS stage,v AS credits FROM state WHERE k='remaining'")
const jobCount=await sql("SELECT COUNT(*) n FROM state WHERE k LIKE 'job:%'")
console.log('FV> ledger',audit[0]?.credits,jobCount[0].n)
console.log('FV> provider health',JSON.stringify(await fetch('https://api.runpod.ai/v2/'+ENDPOINT+'/health',{headers:{Authorization:'Bearer '+RP}}).then(r=>r.json())))
if(candidate && active!==revision){
 const {randomBytes,createHash}=await import('node:crypto')
 const token='fvk_smoke.'+randomBytes(32).toString('hex')
 await sql('INSERT OR REPLACE INTO state(k,v,exp) VALUES(?,?,unixepoch()+120)','key:smoke',createHash('sha256').update(token).digest('hex'))
 try{
  const host='https://'+hosts[0]
  for(let n=0;n<20;n++){
   if((await fetch(host+'/health').then(r=>r.json())).revision===revision)break
   await new Promise(r=>setTimeout(r,2000))
  }
  for(const [model,frames,ok] of [['fastwan-1.3b',33,true],['h3-plug4',124,true],['ltx25-rs',49,false],['fastwan21-1.3b',33,false]]){
   const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'generate_video',arguments:{model,frames,width:832,height:480,prompt:'A sailboat',preview:true}}})
   const {result}=await fetch(host+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'content-type':'application/json'},redirect:'error',body}).then(r=>r.json())
   if(!result||(ok? !JSON.parse(result.content[0].text).preview:!result.isError))throw Error('Preview check failed '+model)
  }
  console.log('FV> shared preview and guard checks passed',revision)
 }finally{await sql('DELETE FROM state WHERE k=?','key:smoke')}
}
if(process.env.GITHUB_EVENT_PATH && JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)).head_commit?.message==='Check bounded SFWAN and LTX recipes'){
 const api=async(path,body)=>fetch('https://api.runpod.'+path,{headers:{Authorization:'Bearer '+RP,'content-type':'application/json'},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined}).then(r=>r.json())
 const ep=(await api('io/v2/serverless')).endpoints.find(x=>x.id===ENDPOINT)
 const prices=(await api('io/v2/catalog/gpus')).gpus.filter(x=>ep.gpu.pools.includes(x.pool)&&!ep.gpu.excludedTypes?.includes(x.id)).map(x=>Number(x.price.serverless))
 console.log('FV> preflight',ep.workers.max,ep.workers.idleTimeout,Math.max(...prices))
 if(ep.gpu.count!==1||ep.workers.max!==1||ep.workers.min!==0||ep.workers.idleTimeout>5||!prices.length||!prices.every(p=>p>0&&p<=3.70))throw Error('Worker limits')
 const base='ai/v2/'+ENDPOINT+'/'
 const h=await api(base+'health')
 if(h.jobs.inQueue||h.jobs.inProgress)throw Error('Busy')
 for(const [model,frames] of [['sfwan21-1.3b',81],['ltx25-distill-sol',49],['ltx25-distill-dense',49],['ltx25-distill-sol-nvfp4-taehv',49]]){
  if(!(await sql("INSERT OR IGNORE INTO state(k,v) VALUES(?,'1') RETURNING k",'family-check-1:'+model)).length)continue
  const start=Date.now()
  let j=await api(base+'run',{input:{op:'generate',engine:'fastvideo',model,task:'t2v',width:832,height:480,frames,seed:7,prompt:'A small red sailboat glides across a turquoise mountain lake at sunrise, gentle ripples spreading behind it, mist over the water, smooth cinematic tracking shot.'},policy:{executionTimeout:360000,ttl:440000}})
  for(let n=0;n<148&&['IN_QUEUE','IN_PROGRESS'].includes(j.status);n++){
   await new Promise(r=>setTimeout(r,3000));j=await api(base+'status/'+j.id)
  }
  const o=j.output||{}
  let bytes=0
  if(o.video_url&&o.model===model&&j.status==='COMPLETED'&&!o.error){
   const r=await fetch(o.video_url,{redirect:'error',signal:AbortSignal.timeout(30000)})
   const b=Buffer.from(await r.arrayBuffer())
   if(r.ok&&b.subarray(4,8).toString()==='ftyp')bytes=b.length
  }
  console.log('FV> recipe',JSON.stringify({model,frames,status:j.status,bytes,wall_s:(Date.now()-start)/1000,execution_ms:j.executionTime,estimated_execution_usd:j.executionTime*Math.max(...prices)/3600000,load_s:o.timings?.load_s}))
  if(!['COMPLETED','FAILED','TIMED_OUT'].includes(j.status))break
 }
}
