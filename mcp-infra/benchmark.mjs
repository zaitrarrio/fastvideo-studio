import {createHash,randomBytes} from 'node:crypto'
import fs from 'node:fs'
const pause=ms=>new Promise(r=>setTimeout(r,ms))
function ensure(ok,msg){if(!ok)throw Error(msg)}
export async function benchmark({sql,put,hosts,revision}){
 const token='test_'+randomBytes(32).toString('hex'),key='test:'+createHash('sha256').update(token).digest('hex')
 const [client,ops]=hosts.map(h=>'https://'+h)
 await sql('INSERT INTO state(k,v,exp) VALUES(?,?,unixepoch()+2600)',key,'benchmark')
 await sql("INSERT OR IGNORE INTO state(k,v) VALUES('comparison','4')")
 let id=0
 async function rpc(host,method,params={}){
  const r=await fetch(host+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({id:++id,jsonrpc:'2.0',method,params}),signal:AbortSignal.timeout(35000),redirect:'error'})
  ensure(r.ok,method+' HTTP '+r.status)
  const v=await r.json()
  ensure(v.result&&!v.result.isError,(params.name||method)+' failed '+(v.result?.content?.[0]?.text||'').slice(0,100))
  return v.result
 }
 async function tool(host,name,args={}){return JSON.parse((await rpc(host,'tools/call',{name,arguments:args})).content[0].text)}
 const results=[]
 let current
 try{
  for(const h of [client,ops]){
   for(let retry=0;retry<12;retry++){
    if((await fetch(h+'/health').then(r=>r.json())).revision===revision)break
    await pause(2500)
   }
   const health=await fetch(h+'/health').then(r=>r.json())
   ensure(health.revision===revision,'Revision mismatch')
   ensure((await fetch(h+'/mcp',{method:'POST'})).status===401,'anonymous access')
   const login=await fetch(h+'/login',{redirect:'manual'})
   const redirect=new URL(login.headers.get('location'))
   ensure(redirect.origin==='https://auth.gia.sh'&&redirect.searchParams.get('provider')==='google','Gia redirect')
   const init=await rpc(h,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fv-smoke',version:'1'}})
   const list=await rpc(h,'tools/list')
   console.log('FV> MCP',init.serverInfo.name,list.tools.length,health.revision)
  }
  const pack=await tool(client,'get_skill')
  for(const name of pack.skills)ensure((await tool(client,'get_skill',{name})).skills.includes('name: '+name),'skill '+name)
  console.log('FV> skills',pack.revision,pack.skills.length)
  ensure(pack.skills.includes('fastvideo-generate'),'Missing skill')
  console.log('FV> access',JSON.stringify(await tool(client,'whoami')))
  console.log('FV> health before pricing',JSON.stringify(await tool(ops,'endpoint_health')))
  const fleet=await tool(ops,'runpod_inventory',{resource:'serverless'})
  console.log('FV> Studio present',fleet.some(x=>x.name==='studio'))
  const perf=await tool(ops,'endpoint_performance')
  console.log('FV> rate',JSON.stringify(perf.price))
  ensure(perf.price.usd_hour<=3.70&&perf.price.timeout_ms<=1800000&&perf.price.idle_s<=5,'Pricing guard')
  const models=await tool(client,'list_models',{})
  const health=await tool(ops,'endpoint_health')
  console.log('FV> before',JSON.stringify(health))
  ensure(!health.jobs.inProgress&&!health.jobs.inQueue,'Queue busy')
  const plan=['fastwan-1.3b','ltx25-rs','h3-plug4','longlive-rs-1.0']
  console.log('FV> preflight complete, version',revision)
  for(const [i,model] of plan.entries()){
   if(!Number((await sql("SELECT v FROM state WHERE k='comparison'"))[0].v))break

   ensure(models.some(m=>m.id===model),'Model classification')
   const info=await tool(client,'get_model',{model})
   const args={model,width:832,height:480,frames:[33,49,124,237][i],seed:7,task:info.tasks[0],prompt:'A small red sailboat glides across a turquoise mountain lake at sunrise, gentle ripples spreading behind it, mist over the water, smooth cinematic tracking shot.'}
   const preview=await tool(client,'generate_video',args)
   ensure(preview.preview&&preview.input.engine===info.engine,'preview')
   const quote=await tool(client,'estimate_cost',{seconds:480})
   ensure(quote.estimated_usd<0.51,'Quote')
   const start=Date.now()
   try{current=(await tool(client,'generate_video',{...args,preview:false})).job_id}
   catch(error){console.log('FV> submission failed',model,error.message.slice(0,90));break}
   console.log('FV> submitted',i,model)
   let job
   do{
    await pause(2500)
    job=await tool(client,'job',{job_id:current})
    if(Date.now()-start>585000)throw Error('Polling deadline')
   }while(['IN_QUEUE','IN_PROGRESS'].includes(job.status))
   current=null
   const {output,...metric}=job
   const result={...metric,wall_s:(Date.now()-start)/1000,engine:info.engine,timings:output.timings}
   console.log('FV> result',JSON.stringify(result))
   results.push(result)
   if(job.status==='COMPLETED'&&!job.failed&&output.video_url){
    const url=new URL(output.video_url)
    ensure(url.protocol==='https:','Expected HTTPS output')
    const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000)})
    const buf=Buffer.from(await r.arrayBuffer())
    ensure(r.ok&&buf.length>4096&&buf.subarray(4,8).toString()==='ftyp','Expected MP4')
    result.bytes=buf.length
    result.sha256=createHash('sha256').update(buf).digest('hex')
    fs.mkdirSync('evidence',{recursive:true})
    fs.writeFileSync('evidence/'+model+'-'+i+'.mp4',buf)
    console.log('FV> verified mp4',buf.length,result.sha256)
   }
  }
  console.log('FV> samples',(await tool(ops,'endpoint_performance')).samples.length)
  ensure(results.some(r=>r.bytes),'No verified MP4')
 }finally{
  if(current)await tool(client,'job',{job_id:current,cancel:true}).catch(()=>{})
  await sql('DELETE FROM state WHERE k=?',key)
  fs.mkdirSync('evidence',{recursive:true})
  fs.writeFileSync('evidence/benchmark.json',JSON.stringify({revision,results},null,2))
 }
}
