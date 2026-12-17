const {CLOUDFLARE_ACCOUNT_ID:id,CLOUDFLARE_API_TOKEN:token,RUNPOD_ENDPOINT_ID:endpoint,RUNPOD_API_KEY:key,OPENAI_API_KEY:openai,ANTHROPIC_API_KEY:anthropic}=process.env
console.log('CF> Credential availability',JSON.stringify({account:!!id,cloud:!!token,runpod:!!key,endpoint:!!endpoint,openai:!!openai,anthropic:!!anthropic}))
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
