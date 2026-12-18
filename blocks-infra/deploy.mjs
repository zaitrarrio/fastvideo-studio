import {readFileSync,existsSync} from 'node:fs'
const {CF,ACCOUNT,RP,ENDPOINT}=process.env
if(!CF||!ACCOUNT)throw Error('Missing provider binding')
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
const active=await get('active')
if(active!==revision||process.env.RECONCILE==='true'){
 for(const statement of candidate?.schema||[])await sql(statement)
 const bindings=[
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
 await put('active',revision)
 console.log('FV> published',revision)
}
for(const h of hosts){
 const r=await fetch('https://'+h+'/health').catch(()=>null)
 console.log('FV> host',h,r?.status,r?.ok?(await r.text()).slice(0,200):'pending')
}
if(candidate&&(active!==revision||process.env.RECONCILE==='true')){
 const host='https://'+hosts[0]
 const {randomBytes,createHash,randomUUID}=await import('node:crypto')
 const id=randomUUID(),token='fbk_'+randomBytes(24).toString('hex')
 const digest=createHash('sha256').update(token).digest('hex')
 const ensure=(ok,msg)=>{if(!ok)throw Error(msg)}
 const post=async(path,data)=>fetch(host+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(data),redirect:'error'})
 for(let n=0;n<15;n++){
  if((await fetch(host+'/health').then(r=>r.json())).revision===revision)break
  await new Promise(r=>setTimeout(r,2000))
 }
 ensure((await fetch(host+'/health').then(r=>r.json())).revision===revision,'Outdated revision')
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
  const models=JSON.parse((await rpc('tools/call',{name:'models',arguments:{}})).content[0].text)
  ensure(models.every(m=>m.offers.map(o=>o.minutes).join(',')==='25,35,65'&&m.offers.every(o=>o.warmup_credits===0&&o.warmup_seconds===300)),'Offer parity')
  ensure(!tools.some(t=>t.name==='readiness'),'Admin only readiness')
  console.log('FV> verified free warm-up on all three durations for',models.length,'models')
  ensure(models.find(m=>m.id==='fastwan-1.3b')?.queue_status==='sampled'&&models.find(m=>m.id==='h3-plug4')?.queue_status==='sampled'&&models.find(m=>m.id==='ltx25-rs')?.queue_status==='unsupported','Shared queue capabilities')
  ensure(models.some(m=>m.engine==='fastwan')&&models.some(m=>m.engine==='fastvideo'),'Catalog')
  console.log('FV> verified Blocks API and MCP',revision,tools.length,'customer tools',models.length,'models',models.filter(m=>m.engine==='fastwan').map(m=>m.id))
 }finally{
  await sql('DELETE FROM tokens WHERE id=?',id)
  await sql('DELETE FROM accounts WHERE id=?',id)
 }
 ensure((await post('/v1/account',{})).status===401,'Revocation')
 await sql('DELETE FROM state WHERE exp>0 AND exp<unixepoch()')
}
