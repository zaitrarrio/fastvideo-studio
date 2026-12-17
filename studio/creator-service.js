import { WorkerEntrypoint } from 'cloudflare:workers'
import studio from './worker.js'
const deny=()=>new Response(null,{status:404})
export default studio
export class CreatorService extends WorkerEntrypoint {
 async fetch(request){
  const {origin,pathname:path,search}=new URL(request.url)
  if(origin!=='https://fastvideo-creator.internal'||search)return deny()
  const get=request.method==='GET'
  if(get?!/^\/api\/(health|story\/writers|jobs\/[\w-]{1,190})$/.test(path):
     request.method!=='POST'||!/^\/api\/(story\/bible|jobs|jobs\/[\w-]{1,190}\/cancel)$/.test(path))return deny()
  const body=get?undefined:await request.json()
  if(path==='/api/jobs'){
   if(body.op!=='generate'||body.backend!=='serverless'||body.width!==1280||body.height!==704)return deny()
   if(!(body.engine==='longlive'&&body.model==='longlive2-rs'&&body.task==='long'&&[509,1021].includes(body.frames))&&
      !(body.engine==='fastvideo'&&body.model==='fastwan22-ti2v-5b'&&['t2v','i2v'].includes(body.task)&&body.frames===121))return deny()
  }
  // Only this named service binding can invoke the embedded Studio API.
  const token=crypto.randomUUID()
  return studio.fetch(new Request(request.url,{method:request.method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)}),{RUNPOD_API_KEY:this.env.RUNPOD_API_KEY,RUNPOD_ENDPOINT_ID:this.env.RUNPOD_ENDPOINT_ID,ANTHROPIC_API_KEY:this.env.ANTHROPIC_API_KEY,OPENAI_API_KEY:this.env.OPENAI_API_KEY,STUDIO_TOKEN:token})
 }
}
