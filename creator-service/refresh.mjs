const {CLOUDFLARE_ACCOUNT_ID:id,CLOUDFLARE_API_TOKEN:token,RUNPOD_ENDPOINT_ID:endpoint,RUNPOD_API_KEY:key,ANTHROPIC_API_KEY:anthropic}=process.env
console.log('CF> Credential availability',JSON.stringify({account:!!id,cloud:!!token,runpod:!!key,endpoint:!!endpoint,anthropic:!!anthropic}))
const root='https://api.cloudflare.com/client/v4/accounts/'+id
const cf=async(path,opts={})=>{
 const r=await fetch(root+path,{...opts,headers:{Authorization:'Bearer '+token,...opts.headers},redirect:'error'})
 const d=await r.json()
 if(!d.success)throw Error('Cloudflare '+r.status+' '+d.errors.map(e=>e.code).join(','))
 return d.result
}
if(!key||!endpoint||!/^[-a-zA-Z0-9_]+$/.test(endpoint))throw Error('RunPod configuration missing')
const health=await fetch('https://api.runpod.ai/v2/'+endpoint+'/health',{headers:{Authorization:'Bearer '+key},redirect:'error'})
console.log('CF> RunPod health',health.status)
if(!health.ok)throw Error('Endpoint not ready')
if((await cf('/workers/subdomain')).subdomain!=='maximalize')throw Error('Wrong Cloudflare account')
console.log('CF> Maximal verified')
if(!anthropic)throw Error('Missing vault writer credential')
const models=await fetch('https://api.anthropic.com/v1/models?limit=1',{headers:{'x-api-key':anthropic,'anthropic-version':'2023-06-01'},redirect:'error'})
if(!models.ok||!(await models.json()).data?.length)throw Error('Writer preflight failed')
const path='/workers/scripts/fastvideo-studio'
const cfg=await cf(path+'/settings')
if(!['ANTHROPIC_API_KEY','RUNPOD_API_KEY','STUDIO_TOKEN','RUNPOD_ENDPOINT_ID'].every(name=>cfg.bindings.some(b=>b.name===name&&b.type==='secret_text')))throw Error('Unexpected FastVideo worker')
for(const [name,text] of Object.entries({RUNPOD_API_KEY:key,ANTHROPIC_API_KEY:anthropic})){
 await cf(path+'/secrets',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'secret_text',name,text})})
 console.log('CF> Updated',name)
}
