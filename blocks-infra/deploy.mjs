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
 await put('active',revision)
 console.log('FV> published',revision)
}
for(const h of hosts){
 const r=await fetch('https://'+h+'/health').catch(()=>null)
 console.log('FV> host',h,r?.status,r?.ok?(await r.text()).slice(0,200):'pending')
}
