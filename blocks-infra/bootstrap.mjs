const issuer='https://auth.gia.sh'
const bytes=s=>new TextEncoder().encode(s)
const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
const un64=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0))
const random=()=>b64(crypto.getRandomValues(new Uint8Array(32)))
const hash=s=>crypto.subtle.digest('SHA-256',bytes(s))
const hex=async s=>Array.from(new Uint8Array(await hash(s)),b=>b.toString(16).padStart(2,'0')).join('')
const now=()=>Math.floor(Date.now()/1000)
const json=(x,status=200)=>Response.json(x,{status,headers:{'cache-control':'no-store'}})
function check(ok,msg='Access denied'){if(!ok)throw Error(msg)}
const sql=(e,q,...args)=>e.DB.prepare(q).bind(...args)
async function get(e,k,consume=false){
 const r=await sql(e,consume?'DELETE FROM state WHERE k=? AND (exp=0 OR exp>?) RETURNING v':'SELECT v FROM state WHERE k=? AND (exp=0 OR exp>?)',k,now()).first()
 return r?.v
}
const save=(e,k,v,ttl=0)=>sql(e,'INSERT OR REPLACE INTO state(k,v,exp) VALUES(?,?,?)',k,v,ttl?now()+ttl:0).run()
async function verify(token,iss,aud,url){
 const [head,body,sig,extra]=token.split('.')
 const parse=s=>JSON.parse(new TextDecoder().decode(un64(s)))
 const h=parse(head),p=parse(body)
 check(!extra&&h.alg==='RS256'&&p.iss===iss&&p.aud===aud&&p.exp>now()&&p.iat<=now()+30&&(!p.nbf||p.nbf<=now()+30)&&p.sub)
 const keys=await fetch(url,{cf:{cacheTtl:300,cacheEverything:true}}).then(r=>r.json())
 const jwk=keys.keys.find(k=>k.kid===h.kid&&k.kty==='RSA')
 const key=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify'])
 check(await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,un64(sig),bytes(head+'.'+body)))
 return p
}
async function release(req,e){
 const raw=await req.text()
 check(raw.length<600000)
 const gh='https://token.actions.githubusercontent.com'
 const p=await verify(req.headers.get('Authorization')?.slice(7)||'',gh,'fastvideo:'+await hex(raw),gh+'/.well-known/jwks')
 const data=JSON.parse(raw),repo='zaitrarrio/fastvideo-blocks'
 check(p.repository===repo&&String(p.repository_id)==='1501443420'&&p.ref==='refs/heads/main'&&p.event_name==='push'&&p.sha===data.sha&&p.workflow_ref===repo+'/.github/workflows/release.yml@refs/heads/main')
 const k='candidate'
 check(typeof data.source==='string'&&Array.isArray(data.schema))
 const result=await sql(e,"INSERT INTO state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v WHERE CAST(json_extract(state.v,'$.run') AS INTEGER)<CAST(json_extract(excluded.v,'$.run') AS INTEGER)",k,JSON.stringify({...data,run:p.run_id})).run()
 return json({accepted:!!result.meta.changes,sha:data.sha})
}
async function login(req,e,url){
 const state=random(),verifier=random(),nonce=random()
 await save(e,'state:'+state,JSON.stringify({verifier,nonce,origin:url.origin}),600)
 const q=new URLSearchParams({response_type:'code',client_id:e.GIA,provider:'google',redirect_uri:url.origin+'/callback',scope:'openid email profile',state,nonce,code_challenge:b64(await hash(verifier)),code_challenge_method:'S256'})
 return new Response(null,{status:302,headers:{Location:issuer+'/oauth/authorize?'+q,'Set-Cookie':'__Host-state='+state+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600','Cache-Control':'no-store'}})
}
async function callback(req,e,url){
 const s=url.searchParams.get('state'),code=url.searchParams.get('code')
 check(code&&s&&req.headers.get('Cookie')?.split(/; */).includes('__Host-state='+s))
 const a=JSON.parse(await get(e,'state:'+s,true))
 check(a.origin===url.origin)
 const token=await fetch(issuer+'/oauth/token',{method:'POST',body:new URLSearchParams({grant_type:'authorization_code',client_id:e.GIA,code_verifier:a.verifier,code,redirect_uri:url.origin+'/callback'})}).then(r=>r.json())
 const id=await verify(token.id_token,issuer,e.GIA,issuer+'/.well-known/jwks.json')
 check(id.nonce===a.nonce)
 const info=await fetch(issuer+'/oauth/userinfo',{headers:{Authorization:'Bearer '+token.access_token}}).then(r=>r.json())
 check(info.sub===id.sub&&info.email_verified===true&&info.email)
 const key='fvb_'+random()
 const profile={id:await hex('gia:'+id.sub),admin:await hex(info.email.toLowerCase())===e.OWNER,session:true}
 await sql(e,'INSERT OR IGNORE INTO accounts(id) VALUES(?)',profile.id).run()
 await save(e,'session:'+await hex(key),JSON.stringify(profile),3600)
 return new Response('FastVideo Blocks • expires in 60 minutes. Save this Bearer token in your MCP client. Never paste it into a chat.\n\n'+key,{headers:{'Cache-Control':'no-store','Content-Type':'text/plain; charset=utf-8','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}})
}
export default {async fetch(req,e){
 try{
  const u=new URL(req.url)
  if(u.pathname==='/gitops'&&req.method==='POST')return await release(req,e)
  if(u.pathname==='/health')return json({phase:'bootstrap'})
 }catch{return json({error:'release denied'},403)}
 return json({error:'initializing'},503)
}}
