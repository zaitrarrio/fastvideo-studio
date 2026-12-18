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
