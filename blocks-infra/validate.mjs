import {randomBytes,randomUUID,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
export async function validate({sql,RP,revision}){
 const host='https://blocks.fastvideo.gialabs.sh',model='fastwan22-ti2v-5b-taehv'
 const sleep=ms=>new Promise(r=>setTimeout(r,ms))
 const hash=x=>createHash('sha256').update(x).digest('hex')
 const uid=randomUUID(),lane='validation-'+uid,token='fbk_'+randomBytes(32).toString('hex')
 const now=()=>Math.floor(Date.now()/1000)
 const log=(...a)=>console.log('FV> validation',now(),...a)
 const req=async(op,data={})=>{
  const r=await fetch(host+'/v1/'+op,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(40000)})
  if(!r.ok)throw Error(op+' HTTP '+r.status)
  return r.json()
 }
 const gpu='NVIDIA RTX PRO 6000 Blackwell Workstation Edition'
 const provider=async path=>{
  const r=await fetch('https://api.runpod.io/v2/'+path,{redirect:'error',headers:{Authorization:'Bearer '+RP,'content-type':'application/json'}})
  if(r.status===404&&path.startsWith('pods/'))return {status:'absent'}
  if(!r.ok){
   const err=await r.json().catch(()=>({}))
   log('read failure',path,r.status,String(err.title||'').slice(0,70),String(err.detail||'').replace(/[^ ]{22,}/g,'...').slice(0,120))
   throw Error('Read provider '+r.status)
  }
  return r.json()
 }
 const h=await fetch(host+'/health').then(r=>r.json())
 assert(h.resident_sync&&h.revision===revision)
 const [catalog,inventory]=await Promise.allSettled([provider('catalog/gpus'),provider('pods')])
 if(catalog.status==='rejected'||inventory.status==='rejected')throw Error('Preflight provider access')
 const rate=catalog.value.gpus.find(g=>g.id===gpu)?.price.secure
 assert(rate>0&&rate<=2.79)
 assert(inventory.value.pods.every(p=>p.status==='EXITED'))
 assert.equal((await sql('SELECT id FROM lanes WHERE enabled=1 UNION ALL SELECT id FROM residents WHERE stopped IS NULL')).length,0)
 assert.equal((await sql('SELECT * FROM offers WHERE model=? AND minutes=25',model)).length,0)
 const once=await sql("INSERT OR IGNORE INTO state(k,v) VALUES(?,?) RETURNING k",'private-validation:'+process.env.GITHUB_SHA,uid)
 assert(once.length===1)
 let id
 const detail=async()=> (await sql("SELECT b.status,b.starts,b.ends,b.ready_at,r.pod,r.created,r.deadline,r.checked,r.claimed,r.seconds,r.finished,r.stopped,r.price,b.actual_usd,(SELECT v FROM state WHERE k='trace:'||b.id) trace,(SELECT v FROM state WHERE k='probe:'||b.id) probe FROM blocks b LEFT JOIN residents r USING(id) WHERE b.id=?",id))[0]
 try{
  await sql('INSERT INTO accounts(id) VALUES(?)',uid)
  await sql("INSERT INTO ledger(id,account,delta,kind,ref) VALUES(?,?,1,'grant','isolated GPU validation')",uid,uid)
  await sql('INSERT INTO tokens VALUES(?,?,?,unixepoch()+1800)',uid,uid,hash(token))
  await sql('INSERT INTO lanes VALUES(?,1,326)',lane)
  await sql('INSERT INTO offers VALUES(?,25,1,326,1)',model)
  try{
   const starts=Math.ceil((now()+320)/300)*300
   const spec={model,minutes:25,starts}
   assert.equal((await req('availability',{...spec,count:1}))[0].available,1)
   const booking=await req('reserve',{...spec,request_id:uid})
   id=booking.id
   log('reserved',id,starts,booking.warmup_at)
   assert(booking.lane===lane&&booking.warmup_credits===0&&booking.held_credits===1)
  }finally{
   await sql('UPDATE lanes SET enabled=0 WHERE id=?',lane)
   await sql('DELETE FROM offers WHERE model=? AND minutes=25 AND credits=1 AND cost_cents=326',model)
  }
  const checkHold=async()=>{const a=await req('account');assert(a.held_credits===1&&a.balance===0)}
  await checkHold()
  const params={prompt:'A red sailboat glides across a calm mountain lake at sunrise, golden reflections ripple on the water, steady wide shot.',seed:78,backend:'resident_sync'}
  const preview=await req('generate',{id,params})
  assert(preview.preview&&preview.execution==='resident_sync')
  const scheduled=(await detail()).starts
  await sleep(Math.max(0,scheduled-300-now())*1000)
  let b,seen=false
  while(now()<scheduled+430){
   b=await detail()
   if(!['reserved','ready'].includes(b.status)){log('halt',JSON.stringify(b));throw Error('Readiness failed')}
   if(b.pod&&!seen){
    seen=true
    const p=await provider('pods/'+b.pod)
    log('provisioned',b.pod,p.status,p.cost,p.stopAt)
    assert(b.deadline-b.created<=780&&p.cost<=2.79&&p.gpu.id===gpu&&p.gpu.count===1&&Date.parse(p.stopAt)===b.deadline*1000)
   }
   if(b.status==='ready'&&now()>=b.starts)break
   await sleep(5000)
  }
  assert(b.status==='ready'&&b.ends-b.starts===1500&&b.starts>=b.ready_at&&Number(b.probe)>0)
  log('ready',b.ready_at-b.created,'probe',b.probe,'window',b.ends-b.starts)
  await checkHold()
  let result=await req('generate',{id,params,confirm:true,wait_seconds:20})
  log('generation',result.status,result.execution)
  for(let i=0;result.status==='IN_PROGRESS'&&i<45;i++){await sleep(2000);result=await req('job',{id})}
  assert.equal(result.status,'COMPLETED')
  assert(result.charged_credits===1&&result.warmup_credits===0)
  const url=host+'/v1/clips/'+id
  assert.equal(result.output.video_url,url)
  assert.equal((await fetch(url)).status,401)
  const clip=await fetch(url,{redirect:'error',headers:{Authorization:'Bearer '+token}})
  const bytes=Buffer.from(await clip.arrayBuffer())
  assert(clip.ok&&clip.headers.get('content-type')==='video/mp4'&&bytes.length>1000&&bytes.toString('ascii',4,8)==='ftyp')
  log('private R2',url,bytes.length,hash(bytes))
  assert.equal((await req('job',{id})).charged_credits,1)
  const a=await req('account')
  assert(a.balance===0&&a.held_credits===0)
  const ledger=await sql('SELECT kind,delta FROM ledger WHERE account=?',uid)
  log('ledger',JSON.stringify(ledger))
  assert(ledger.length===2&&ledger.some(x=>x.kind==='service'&&x.delta===-1))
  for(let i=0;i<27;i++){
   b=await detail()
   const p=await provider('pods/'+b.pod)
   if(['EXITED','absent'].includes(p.status)&&b.stopped){
    log('shutdown',p.status,JSON.stringify(b))
    return
   }
   await sleep(5000)
  }
  throw Error('Shutdown unconfirmed')
 }finally{
  if(id){
   const b=await detail()
   log('final',JSON.stringify(b))
   if(['reserved','ready'].includes(b.status))await req('cancel',{id}).catch(()=>{})
  }
  await sql('DELETE FROM tokens WHERE id=?',uid)
  await sql('UPDATE lanes SET enabled=0 WHERE id=?',lane)
 }
}
