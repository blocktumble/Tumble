import {createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';
import {promisify} from 'node:util';

// Somente no servidor. Uma falha de autenticação nunca redireciona para outro banco.
import {getStore as netlifyStore} from '@netlify/blobs';
const env=key=>String(process.env[key]||'').trim();
const SUPABASE_URL=(env('SUPABASE_URL')||'https://dgpnqmaemndrrnasmbls.supabase.co').replace(/\/+$/,'');
const SUPABASE_SERVICE_ROLE_KEY=env('SUPABASE_SERVICE_ROLE_KEY')||env('SUPABASE_SECRET_KEY');
// A URL pública, sozinha, não autentica o projeto. A conta da V38 continua no Blobs.
const storageMode=env('BT_STORAGE').toLowerCase()||(SUPABASE_SERVICE_ROLE_KEY?'supabase':'blobs');
class SupabaseBlobStore{
 constructor(){
  if(!SUPABASE_SERVICE_ROLE_KEY)fail(503,'Falta configurar a chave do Supabase no Netlify.','db_key');
  if(!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(SUPABASE_URL))fail(503,'Confira a URL do Supabase no Netlify.','db_url');
 }
 async request(path,body){
  const key=SUPABASE_SERVICE_ROLE_KEY;
  const headers={apikey:key,Accept:'application/json'};
  if(!key.startsWith('sb_secret_'))headers.Authorization='Bearer '+key;
  if(body)headers['Content-Type']='application/json';
  let r;
  try{
   r=await fetch(SUPABASE_URL+'/rest/v1/'+path,{method:body?'POST':'GET',headers,redirect:'error',cache:'no-store',
    signal:AbortSignal.timeout(6600),body:body?JSON.stringify(body):undefined})
  }catch{fail(503,'Sem resposta do Supabase. Confira o projeto e tente novamente.','db_offline')}
  if(!r.ok){
   const info=await r.json().catch(()=>({}));
   console.error('[Block Tumble] Supabase',r.status,String(info?.code||'').slice(0,28));
   if(r.status===401||r.status===403)fail(503,'Acesso ao banco recusado. Confira a chave de servidor e as permissões do Supabase.','db_access');
   if(r.status===404||['PGRST202','PGRST205','42P01','42883'].includes(info?.code))fail(503,'Banco incompleto. Execute supabase-setup.sql no projeto do jogo.','db_schema');
   if(r.status===429)fail(503,'Banco ocupado. Aguarde alguns segundos para tentar de novo.','db_busy');
   fail(503,'O banco do jogo não respondeu corretamente ('+r.status+').','db_request')
  }
  try{return await r.json()}catch{fail(503,'Resposta inválida do Supabase. Confira a URL do projeto.','db_format')}
 }
 async getWithMetadata(key){
  const rows=await this.request('tumble_blobs?key=eq.'+encodeURIComponent(key)+'&select=data,version&limit=1');
  if(!Array.isArray(rows))fail(503,'Não foi possível ler os dados do jogo.','db_read');
  const row=rows[0];
  if(row&&(!row.version||!row.data||typeof row.data!=='object'))fail(503,'O registro do jogo está incompleto.','db_record');
  return row?{data:row.data,etag:String(row.version)}:null
 }
 async setJSON(key,data,conditions={}){
  const result=await this.request('rpc/tumble_write',{p_key:key,p_data:data,p_expected_version:conditions.onlyIfMatch==null?null:Number(conditions.onlyIfMatch),p_only_if_new:conditions.onlyIfNew===true});
  if(typeof result?.modified!=='boolean')fail(503,'Confira a função tumble_write no Supabase.','db_write');
  return {modified:result.modified,etag:result.version==null?undefined:String(result.version)}
 }
}
function getStore(){
 if(storageMode==='supabase')return new SupabaseBlobStore();
 if(storageMode!=='blobs')fail(503,'Confira BT_STORAGE no Netlify.','db_config');
 try{
  const db=netlifyStore({name:'tumble-v2',consistency:'strong'});
  // Separar erros de infraestrutura de credenciais inválidas do jogador.
  const invoke=async (method,args)=>{
   try{return await db[method](...args)}
   catch(e){
    console.error('[Block Tumble] Netlify Blobs',method,e?.status||e?.name);
    fail(503,'Não foi possível acessar o Netlify Blobs. Confira o armazenamento deste site.','db_blobs')
   }
  };
  return {getWithMetadata:(...a)=>invoke('getWithMetadata',a),setJSON:(...a)=>invoke('setJSON',a),list:(...a)=>invoke('list',a)}
 }
 catch{fail(503,'O armazenamento do site está indisponível. Confira o deploy no Netlify.','db_blobs')}
}

export const config={path:'/api/game'};

const pending48=new Map();
async function write48(store,key,data,conditions){
 const prior=pending48.get(key);
 if('onlyIfMatch' in conditions&&!conditions.onlyIfMatch)fail(503,'Gravação sem versão bloqueada.');
 const commit=()=>store.setJSON(key,data,conditions);
 const job=prior?prior.then(commit,commit):commit();
 pending48.set(key,job);
 try{return await job}finally{if(pending48.get(key)===job)pending48.delete(key)}
}

async function read48(store,key){
 const first=await store.getWithMetadata(key,{type:'json'});
 if(!first||first.etag)return first;
 const {blobs}=await store.list({prefix:key});
 const tag=blobs.find(item=>item.key===key)?.etag;
 if(!tag)fail(503,'Não foi possível confirmar a versão dos dados. Tente novamente.');
 const latest=await store.getWithMetadata(key,{type:'json'});
 return latest?{...latest,etag:latest.etag||tag}:null
}

const OWNER_ID='819399',COOWNER_ID='929245';
const day=86400000, hashPass=promisify(scrypt);
const hex=n=>randomBytes(n).toString('hex');
const sha=s=>createHash('sha256').update(s).digest('hex');
const fail=(status,message,code='')=>{throw Object.assign(new Error(message),{status,code,expose:true})};
const fixedRole=id=>String(id)===OWNER_ID?'owner':String(id)===COOWNER_ID?'coowner':'';
const staffName50=x=>String(x?.name||'').normalize('NFC').trim().toLowerCase();
const admins50=new Set(['karting','vega']);
const namedRole50=(db,x)=>{
 const name=staffName50(x);
 if(!admins50.has(name)||x.review50===true||x.adminOff50===true)return '';
 return name
};
const roleOf=(db,x)=>fixedRole(x.id)||namedRole50(db,x);
const view=x=>({id:String(x.id),name:x.name,tag:fixedRole(x.id)?'rgb':(x.tagOverride??(x.tag==='rgb'?'':x.tag||'')),wins:x.wins||0,tone:Number.isInteger(x.tone)&&x.tone>=0&&x.tone<=6?x.tone:0,skin:x.skin||0,best:x.best||0,glove:inventory(x).glove,badge:fixedRole(x.id)==="coowner"?"CO-OWNER":fixedRole(x.id)?"OWNER":""});
const initial=()=>({users:{},sessions:{},bans:{ips:[],devs:[]},tries:{},helper:''});
const members=db=>Object.values(db.users);
const normalize=s=>String(s??'').normalize('NFC').trim().replace(/ +/g,' ');
const username=s=>{
 const n=normalize(s);
 if(!/^[\p{L}\p{N}_ ]{3,16}$/u.test(n))fail(400,'Use de 3 a 16 letras, números, espaços ou _.');
 return n
};
const live=(ban,now)=>!!ban&&(!ban.until||ban.until>now);
const ident=(db,type,v)=>v?createHmac('sha256',db.indexSecret).update(type+'|'+v).digest('hex'):'';
function prepare(db){
 db.users??={};db.sessions??={};db.tries??={};db.bans??={};db.blocks??={};db.expiry??={};
 db.bans.ips??=[];db.bans.devs??=[];
 if(db.indexSecret)return;
 db.indexSecret=hex(32);
 // Converte os dados da versão anterior no próprio armazenamento.
 for(const x of [...members(db),db.bans]){
  x.ips=(x.ips||[]).slice().reverse().filter(Boolean).map(s=>ident(db,'ip',s));
  x.devs=(x.devs||[]).slice().reverse().filter(Boolean).map(s=>ident(db,'device',s))
 }
 db.tries=Object.fromEntries(Object.entries(db.tries).map(([k,v])=>[ident(db,'ip',k),v]));
 for(const k of Object.keys(db.sessions))db.expiry[k]=Date.now()+30*day
}
function denied(db,x,ip,dev,now){
 const id=String(x?.id||'');
 if(id===OWNER_ID)return false;
 if(live(db.blocks[id],now))return true;
 if(id===COOWNER_ID)return false;
 if(ip&&db.bans.ips.includes(ip)||dev&&db.bans.devs.includes(dev))return true;
 return Object.values(db.blocks).some(b=>live(b,now)&&((ip&&b.ips.includes(ip))||(dev&&b.devs.includes(dev))))
}
const deny=()=>fail(403,'Acesso suspenso. Você pode entrar com outra conta autorizada.','banned');
function revoke(db,pid){
 for(const [token,id] of Object.entries(db.sessions))if(String(id)===pid){delete db.sessions[token];delete db.expiry[token]}
}
function allowed(actor,role,target){
 return (role==='owner'||role==='coowner')&&actor!==target&&target!==OWNER_ID&&(target!==COOWNER_ID||role==='owner')
}
const sessionUser=(db,who)=>who.token&&(db.expiry[who.token]||Infinity)>Date.now()?db.users[db.sessions[who.token]]:null;
// Economia. O cliente nunca escolhe o valor de uma eliminação.
const prices={normal:0,water:400,fire:700};
const skinPrices=[0,100,120,150,180,200,250,300,450];
const football48=[9,10,11],unitFootball50=300;
const itemPrices48={water:400,fire:700};
const gemCount=u=>Number.isSafeInteger(u.gems)&&u.gems>=0?u.gems:0;
function inventory(u){
 const owned=Object.keys(prices).filter(k=>k==='normal'||Array.isArray(u.gloves)&&u.gloves.includes(k));
 const skins=[...new Set([0,u.skin||0,...(Array.isArray(u.skins)?u.skins:[])])];
 return {gems:gemCount(u),skins,owned,glove:owned.includes(u.glove)?u.glove:'normal',rev:u.gemRev||0}
}
function credit(u,n){
 const next=gemCount(u)+n;
 if(!Number.isSafeInteger(next)||next<0)fail(400,'Confira a quantidade de gemas.');
 u.gems=next;u.gemRev=(u.gemRev||0)+1
}
const validAmount=(n,min=1)=>Number.isSafeInteger(n)&&n>=min;
async function inGroup(u,store,now){
 if(!u.group)return false;
 const entry=await store.getWithMetadata('rooms/'+u.group,{type:'json'});
 if(entry?.data?.players?.some(s=>s.id===String(u.id)&&now-s.seen<=18000))return true;
 delete u.group;return false
}
const near=(a,b)=>a&&b&&['x','y','z'].every(k=>Number.isFinite(a[k])&&Number.isFinite(b[k]))&&
 Math.hypot(a.x-b.x,a.z-b.z)<4.25&&Math.abs(a.y-b.y)<2.5;
function scoreSolo(u,body,now){
 const run=u.solo,b=body.bot;
 if(u.group||!run||body.run!==run.key||now-run.at>3600000)fail(409,'Partida solo encerrada.');
 if(!Number.isInteger(b)||b<1||b>5)fail(400,'Alvo inválido.');
 if(run.dead.includes(b))return 0;
 if(body.action==='strike'){
  if(now-run.at<1750||now-(run.last||0)<380||!near(body.a,body.b)||
     Math.hypot(body.a.x-body.b.x,body.a.z-body.b.z)>2.6||Math.abs(body.a.y-body.b.y)>1.31)
   fail(409,'Soco fora de alcance ou em recarga.');
  run.last=now;run.hits[b]=now;return 0
 }
 if(!run.hits[b]||now-run.hits[b]>5200||!['laser','void'].includes(body.reason))fail(409,'Eliminação sem soco recente.');
 run.dead.push(b);credit(u,5);return 5
}

// Cada participante escreve somente o próprio pacote. Leituras independentes em paralelo.
async function exchange(store,key,db,ids,actor,body,now,driver){
 const roster=ids.filter(human), cache={}, seq=Math.min(2147483647,Math.max(0,body.seq|0));
 await Promise.all(roster.map(async id=>{
  const slot='wire41/'+id;
  if(id===actor&&body.frame&&seq){
   const frame=pack(body.frame,!!fixedRole(id)),bots={};
   if(driver===actor)for(const bid of ids)if(!human(bid)&&body.bots?.[bid])bots[bid]=pack(body.bots[bid],false);
   // Sequência monotônica, terminal persistente e envelope de deslocamento
   // compatível com os impulsos do mapa. Retorna a posição aceita ao remetente.
   for(let n=0;n<4;n++){
    const prev=await read48(store,slot),last=prev?.data;
    if(last?.k===key){
     if(last.seq>=seq||last.frame.out||last.frame.tick48>frame.tick48&&frame.tick48&&!frame.out){cache[id]=last;return}
     const dt=Math.max(.025,(now-last.at)/1000);
     const dx=frame.x-last.frame.x,dz=frame.z-last.frame.z;
     const lim=dt*27+.45,dy=dt*36+.75;
     const scale=Math.min(1,lim/Math.max(.001,Math.hypot(dx,dz)));
     frame.x=last.frame.x+scale*dx;frame.z=last.frame.z+scale*dz;
     frame.y=num(frame.y,last.frame.y-dy,last.frame.y+dy);
     if(frame.swing<last.frame.swing){frame.swing=last.frame.swing;frame.hit=''}
    }
    const v={k:key,seq,at:now,frame,bots};
    const saved=await write48(store,slot,v,prev?{onlyIfMatch:prev.etag}:{onlyIfNew:true});
    if(saved.modified){cache[id]=v;return}
   }
   fail(503,'Sincronizando a partida…')
  }else{
   const v=(await store.getWithMetadata(slot,{type:'json'}))?.data;
   if(v?.k===key&&now-v.at<22000)cache[id]=v
  }
 }));
 const result={};
 for(const id of ids){
  const v=cache[human(id)?id:driver],frame=human(id)?v?.frame:v?.bots?.[id];
  if(frame)result[id]={frame,seen:v.at,seq:v.seq}
 }
 for(const v of Object.values(result)){
  const f=v.frame,t=result[f.hit]?.frame;
  if(f.bomb&&(!t||Math.hypot(t.x-f.contact48[3],t.z-f.contact48[5])>3.1||Math.abs(t.y-f.contact48[4])>2.4)){
   f.bomb=false;delete f.contact48
  }
 }
 return result
}
// Sinalização entre participantes da rodada. A sessão fica no servidor.
async function signal(store,db,body,who){
 const u=sessionUser(db,who),now=Date.now();
 if(!u)fail(401,'Entre na sua conta.');
 if(denied(db,u,ident(db,'ip',who.ip),ident(db,'device',who.dev),now))deny();
 const actor=String(u.id);
 let ids=[],key='';
 if(body.code&&body.code===u.group){
  const r=(await store.getWithMetadata('rooms/'+u.group,{type:'json'}))?.data;
  if(r?.starts){key=r.code+'-'+r.round;ids=r.players.map(x=>x.id)}
 }else{
  const m=pickMatch(db.cup,actor);
  if(m){key=m.key;ids=m.ids.filter(human)}
 }
 if(!key||body.key!==key||!ids.includes(actor))fail(409,'Partida já encerrada.');
 const signals={},send={};
 for(const id of ids)if(id!==actor){
  const msg=body.to?.[id];
  if(msg&&['offer','answer'].includes(msg.type)&&typeof msg.sdp==='string'&&msg.sdp.length<7000)send[id]={type:msg.type,sdp:msg.sdp}
 }
 await Promise.all(ids.map(async id=>{
  const addr='links41/'+id;
  if(id===actor)return write48(store,addr,{key,to:send},{});
  const peer=(await store.getWithMetadata(addr,{type:'json'}))?.data;
  if(peer?.key===key&&peer.to?.[actor])signals[id]=peer.to[actor]
 }));
 return {signals}
}

// Competidores são individuais no solo e uma equipe inteira nos modos em grupo.
const human=id=>typeof id==='string'&&id.length===6&&id[0]!=='0';
const names41=['Luma','Bento','Ravi','Nina','Pip','Kai','Tico','Liz','Sol','Mel','Fox','Léo','Cacau','Kiko','Noa','Zig'];
const letters='ABCDEFGH';
const rounds41=['r1','r2','oitavas','quartas','semi','sideFinal','final'];
const pickMatch=(c,id)=>c?.matches?.find(m=>m.win==null&&m.ids.includes(id)&&!m.seats[id].out);
function registered(c,id){
 if(!c||c.v!==41||c.stage==='done'||!c.ids?.includes(id)||c.withdrawn?.[id])return false;
 if(c.stage==='lobby'||c.stage==='groups')return true;
 return c.matches.some(m=>(m.a===c.slot[id]||m.b===c.slot[id])&&(m.win==null||m.win===c.slot[id]))
}
function teams41(c){
 const count=c.groups*c.cap;
 return Array.from({length:count},(_,i)=>({n:i,ids:[],pts:0,w:0,l:0,ko:0,diff:0,rank:randomInt(2147483647)}))
}
function sort41(c,ids){
 return [...ids].sort((i,j)=>{
  const a=c.teams[i],b=c.teams[j];
  return b.pts-a.pts||b.diff-a.diff||b.ko-a.ko||a.rank-b.rank||i-j
 })
}
function table41(c,g){
 const ids=c.groupSlots?.[g]||Array.from({length:c.cap},(_,i)=>g*c.cap+i);
 return sort41(c,ids)
}
function bot41(c,n,j){
 const k=n*4+j+1,id=String(k).padStart(6,'0');
 c.people[id]={id,bot:true,name:names41[k%16]+' '+(1+Math.floor(k/16))+' · Bot',skin:(k*3)%8,glove:'normal'};
 return id
}
function title41(c,n){
 const names=c.teams[n].ids.map(id=>c.people[id]?.name||'Bot');
 return c.size===1?names[0]||'Vaga livre':('Time '+String(n+1).padStart(2,'0'))
}
function newMatch41(c,a,b,now){
 const ids=[...c.teams[a].ids,...c.teams[b].ids],driver=ids.find(id=>human(id)&&!c.withdrawn[id]);
 const m={a,b,win:null,ids,starts:0,ends:0,ready:{},readyBy:now+180000};
 if(!driver){
  m.sim=true;
  const dq=t=>c.teams[t].ids.filter(human).length>0&&c.teams[t].ids.filter(human).every(id=>c.withdrawn[id]);
  m.win=dq(a)!==dq(b)?(dq(a)?b:a):randomInt(2)?a:b;m.kills=[randomInt(c.size+1),randomInt(c.size+1)];
  m.margin=1+randomInt(c.size);delete m.ids;return m
 }
 m.driver=driver;m.key=hex(10);m.seed=randomInt(4294967296);m.seats={};
 for(const id of ids)m.seats[id]={out:false,ko:0,team:c.teams[a].ids.includes(id)?a:b};
 return m
}
function shuffle41(t){
 for(let i=t.length-1;i>0;i--){const j=randomInt(i+1);[t[i],t[j]]=[t[j],t[i]]}
 return t
}
function stage41(c,stage,num,active,now){
 const prevStage=c.stage,prevEnd=c.phaseEndsAt;
 c.stage=stage;c.num=num;c.active=active;c.starts=now;c.phaseEndsAt=prevStage===stage&&prevEnd>now?prevEnd:now+Math.max(1,Math.min(240,Number(c.stageMinutes?.[stage]||c.stageMinutes?.default||30)))*60000;c.matches=[];
 const add=(a,b)=>c.matches.push(newMatch41(c,a,b,now));
 if(stage==='groups'){
  // Emparelhamento circular: sete oponentes diferentes em cada grupo.
  for(let group=0;group<c.groups;group++){
   const t=c.draw[group].slice();
   for(let j=1;j<num;j++)t.splice(1,0,t.pop());
   for(let j=0;j<c.cap/2;j++)add(t[j],t[c.cap-1-j])
  }
 }else for(let i=0;i<active.length;i+=2)add(active[i],active[i+1]);
}
function finish41(db,c,now){
 const wins=[];
 for(const m of c.matches){
  const a=c.teams[m.a],b=c.teams[m.b],aw=m.win===m.a,w=aw?a:b,l=aw?b:a;
  wins.push(m.win);
  if(c.stage==='groups'){
   w.w++;l.l++;w.pts+=3;w.diff+=m.margin;l.diff-=m.margin;
   a.ko+=m.kills[0];b.ko+=m.kills[1];
  }
 }
 const pairs=c.matches.map(({a,b,win,sim})=>({a,b,win,sim:!!sim}));
 if(c.stage==='groups'){
  for(const p of pairs)for(const t of [p.a,p.b])if(c.teams[t].ids.some(human)){
   (c.log[t]??=[]).push({vs:p.a===t?p.b:p.a,win:p.win===t})
  }
  if(c.num<7){stage41(c,'groups',c.num+1,c.active,now);return}
  c.qualified=Array.from({length:c.groups},(_,g)=>table41(c,g).slice(0,16)).flat();
  const seeds=[];
  // Dois lados de 64. Campeão de um grupo x 16º do grupo vizinho.
  const order=[0,15,7,8,3,12,4,11,1,14,6,9,2,13,5,10];
  for(let g=0;g<8;g+=2)for(const i of order)seeds.push(c.qualified[g*16+i],c.qualified[g*16+31-i]);
  stage41(c,'r1',1,seeds,now);return
 }
 c.history.push({stage:c.stage,num:c.num,pairs});
 if(c.stage!=='final'){stage41(c,rounds41[rounds41.indexOf(c.stage)+1],1,wins,now);return}
 c.stage='done';c.active=[];c.matches=[];c.champ=wins[0];c.paid={};
 db.cupHistory??=[];db.cupHistory.push({id:c.id,title:c.title,size:c.size,prize:c.prize,rewardLabel:c.rewardLabel,champion:title41(c,c.champ),finishedAt:now});db.cupHistory=db.cupHistory.slice(-12);
 for(const id of c.teams[c.champ].ids){
  const u=db.users[id];
  if(!u||!human(id)||c.withdrawn[id]||live(db.blocks[id],now))continue;
  if(c.prizeType==='skin'){u.skins=[...new Set([...(Array.isArray(u.skins)?u.skins:[0]),c.prizeItem])];credit(u,0);c.paid[id]=c.rewardLabel}
  else if(c.prizeType==='bundle'){u.skins=[...new Set([...(Array.isArray(u.skins)?u.skins:[0]),...football48])];credit(u,0);c.paid[id]=c.rewardLabel}
  else{const amount=Math.min(Number.MAX_SAFE_INTEGER-gemCount(u),c.prize);credit(u,amount);c.paid[id]=amount}
 }
}
function eliminate(db,m,id,now,byHit){
 const s=m.seats[id];if(!s||s.out)return;
 s.out=true;s.died=now;
 if(!byHit||!s.hit||now-s.hit.at>4300)return;
 const who=s.hit.from;m.seats[who].ko++;
 if(human(who)&&db.users[who]&&gemCount(db.users[who])<=Number.MAX_SAFE_INTEGER-5)credit(db.users[who],5)
}
function resolve41(db,c,m,now){
 if(!m.starts||now<m.starts||m.win!=null)return;
 const S=m.seats;
 const liveIds=m.ids.filter(id=>!S[id].out),driver=liveIds.find(human);
 const count=t=>liveIds.filter(id=>S[id].team===t).length;
 const x=count(m.a),y=count(m.b);
 if(x&&y&&driver&&now<m.ends){m.driver=driver;return}
 const ko=t=>m.ids.reduce((n,id)=>n+(S[id].team===t?S[id].ko:0),0);
 m.kills=[ko(m.a),ko(m.b)];m.margin=Math.abs(x-y);
 const diff=x-y||m.kills[0]-m.kills[1]||((m.seed&1)?1:-1);
 m.win=diff>0?m.a:m.b;
 if(x&&y&&!driver)m.sim=true
}
function advance(db,c,now){
 if(!c||c.v!==41||['lobby','done'].includes(c.stage))return;
 if(c.phaseEndsAt&&now>=c.phaseEndsAt){
  for(const m of c.matches)if(m.win==null){
   if(!m.starts){const readyA=m.ids.filter(id=>m.seats[id]?.team===m.a&&m.ready?.[id]).length,readyB=m.ids.filter(id=>m.seats[id]?.team===m.b&&m.ready?.[id]).length;m.win=readyA===readyB?(randomInt(2)?m.a:m.b):(readyA>readyB?m.a:m.b);m.sim=true;m.kills=[0,0];m.margin=0;}
   else{const liveIds=m.ids.filter(id=>!m.seats[id].out),a=liveIds.filter(id=>m.seats[id].team===m.a).length,b=liveIds.filter(id=>m.seats[id].team===m.b).length;m.win=a===b?(randomInt(2)?m.a:m.b):(a>b?m.a:m.b);m.kills=[0,0];m.margin=Math.abs(a-b);}
  }
  finish41(db,c,now);return
 }
 for(let guard=0;guard<16&&c.matches.length;guard++){
  for(const m of c.matches){
   if(m.win==null&&!m.starts&&m.readyBy&&now>=m.readyBy){const ra=m.ids.filter(id=>m.seats[id]?.team===m.a&&m.ready?.[id]).length,rb=m.ids.filter(id=>m.seats[id]?.team===m.b&&m.ready?.[id]).length;m.win=ra===rb?(randomInt(2)?m.a:m.b):(ra>rb?m.a:m.b);m.sim=true;m.kills=[0,0];m.margin=0;}
   if(m.win!=null)continue;
   for(const id of m.ids)if(human(id)&&(c.withdrawn[id]||!db.users[id]||live(db.blocks[id],now))){c.withdrawn[id]=true;eliminate(db,m,id,now,false)}
   resolve41(db,c,m,now)
  }
  if(c.matches.some(m=>m.win==null))break;
  finish41(db,c,now)
 }
}
function ingest41(db,c,m,actor,frames,now){
 if(!m.starts||now<m.starts)return;
 for(const id of m.ids){
  const s=m.seats[id],snap=frames[id];
  if(s.out)continue;
  if(!snap){if(human(id)&&now-m.starts>23000){c.withdrawn[id]=true;eliminate(db,m,id,now,false)}continue}
  const f=snap.frame,other=m.seats[f.hit];
  if(f.swing>(s.swing||0)&&snap.seen>=(s.hitAt||0)+370&&other&&!other.out&&s.team!==other.team&&near(f,frames[f.hit]?.frame)){
   other.hit={from:id,at:snap.seen};s.swing=f.swing;s.hitAt=snap.seen
  }
 }
 for(const id of m.ids)if(frames[id]?.frame.out&&!m.seats[id].out){
  m.seats[id].last=frames[id].frame;
  eliminate(db,m,id,now,true)
 }
 resolve41(db,c,m,now)
}
function startCup41(db,c,now){
 if(!c||c.stage!=='lobby')return false;
 c.ids=c.ids.filter(id=>db.users[id]&&!live(db.blocks[id],now)&&c.slot[id]!=null);
 if(!c.ids.length)return false;
 for(const id of c.ids){delete db.users[id].solo;c.people[id]=view(db.users[id])}
 for(const t of c.teams){t.ids=t.ids.filter(id=>c.ids.includes(id));if(c.botFill!==false)while(t.ids.length<c.size)t.ids.push(bot41(c,t.n,t.ids.length))}
 const shuffledTeams=shuffle41(c.teams.map(t=>t.n));
 c.groupSlots=c.draw=Array.from({length:c.groups},(_,g)=>{
  const a=shuffledTeams.slice(g*c.cap,(g+1)*c.cap),humans=a.filter(n=>c.teams[n].ids.some(human)),others=shuffle41(a.filter(n=>!humans.includes(n))),ds=shuffle41(humans).concat(others);
  return ds.filter((_,i)=>!(i%2)).concat(ds.filter((_,i)=>i%2).reverse())
 });
 stage41(c,'groups',1,c.teams.map(t=>t.n),now);c.startedAt=now;return true
}

function cupView(c,actor,body,packets={},requestedKey=''){
 if(!c||c.v!==41)return {cup:null};
 const m=pickMatch(c,actor);
 let match=null;
 if(m){
  const frames=m.key===requestedKey?packets:{};
  match={key:m.key,number:c.num,stage:c.stage,starts:m.starts,ends:m.ends,readyBy:m.readyBy||0,ready:m.ready||{},myReady:!!m.ready?.[actor],seed:m.seed,driver:m.driver,seq:frames[actor]?.seq||0,
   players:m.ids.map(id=>{
    const s=m.seats[id],f=frames[id];
    return {...c.people[id],team:s.team,seen:f?.seen||0,seq:f?.seq||0,frame:s.out?s.last||{out:true}:f?.frame||null,done:s.out}
   })}
 }
 if(body.action==='cupSync'&&m&&m.key===body.key)return {match,delta:true};
 const mine=c.slot[actor]??-1;
 const assignedGroup=mine>=0&&c.groupSlots?Math.max(0,c.groupSlots.findIndex(ids=>ids.includes(mine))):Math.max(0,Math.floor(mine/c.cap));
 const group=Number.isInteger(body.group)&&body.group>=0&&body.group<c.groups?body.group:assignedGroup;
 const order=c.stage==='lobby'?Array.from({length:c.cap},(_,i)=>group*c.cap+i):table41(c,group);
 const counts=Array.from({length:c.groups},(_,g)=>(c.groupSlots?.[g]||c.teams.slice(g*c.cap,g*c.cap+c.cap).map(t=>t.n)).reduce((s,n)=>s+c.teams[n].ids.length,0));
 const names={},label=n=>{if(n!=null&&n>=0)names[n]=title41(c,n)};
 const rows=order.map(n=>{
  label(n);const t=c.teams[n];
  return {n,p:t.pts,w:t.w,l:t.l,d:t.diff,k:t.ko,members:t.ids.map(id=>c.people[id]?.name||'Jogador')}
 });
 const pairs=c.matches.filter(x=>c.stage!=='groups'||x.a===mine||x.b===mine).map(({a,b,win,sim})=>({a,b,win,sim:!!sim}));
 const bracket=[...c.history];if(!['groups','lobby','done'].includes(c.stage))bracket.push({stage:c.stage,num:c.num,pairs});
 for(const e of bracket)for(const m of e.pairs){label(m.a);label(m.b)}
 const log=c.log[mine]||[];
 for(const m of log)label(m.vs);
 label(mine);label(c.champ);
 const rank=mine>=0?table41(c,assignedGroup).indexOf(mine)+1:0;
 const cup={id:c.id,assignedGroup,title:c.title,size:c.size,prize:c.prize,prizeType:c.prizeType||'gems',prizeItem:c.prizeItem,rewardLabel:c.rewardLabel||Number(c.prize||0).toLocaleString('pt-BR')+' gemas',stage:c.stage,num:c.num,starts:c.starts,ends:c.ends,openAt:c.openAt||0,closeAt:c.closeAt||0,startAt:c.startAt||0,botFill:c.botFill!==false,host:c.host,
  groups:c.groups,cap:c.cap,counts,group,rows,names,rank,mine,log,bracket,pairs:c.stage==='groups'?pairs:[],enrolled:registered(c,actor),qual:c.qualified?.includes(mine),
  left:c.matches.filter(m=>m.win==null).length,phaseEndsAt:c.phaseEndsAt||0,stageMinutes:c.stageMinutes||{},champ:c.champ,awarded:c.paid?.[actor]||0,won:c.champ===mine,
  teamCode:Object.entries(c.teamCodes||{}).find(([code,slot])=>slot===mine&&c.teamCaptain?.[slot]===actor)?.[0]||'',
  teamMembers:mine>=0?(c.teams[mine]?.ids||[]).map(id=>c.people[id]?.name||'Jogador'):[],teamFull:mine>=0?(c.teams[mine]?.ids.length||0)>=c.size:false};
 return {cup,match}
}
async function tournament(db,u,body,now,store){
 const actor=String(u.id),staff=roleOf(db,u),act=body.action;
 let c=db.cup,frames={},key='',played;
 if(['cupCreate','cupStart','cupCancel'].includes(act)&&!staff)fail(403,'Apenas administradores podem organizar torneios.');
 if(c?.v!==41)c=null;
 advance(db,c,now);
 if(c&&c.stage==='lobby'&&c.startAt&&now>=c.startAt)startCup41(db,c,now);
 if(act==='cupCreate'){
  if(c&&c.stage!=='done')fail(409,'Já existe um torneio aberto.');
  const title=normalize(body.title).replace(/[\p{Cc}\p{Cf}<>]/gu,'').trim().slice(0,28);
  const size=body.size??1,openAt=Number(body.openAt)||now,closeAt=Number(body.closeAt)||0,startAt=Number(body.startAt)||0;
  const prizeType=['gems','skin','bundle'].includes(body.prizeType)?body.prizeType:'gems';
  const prize=prizeType==='gems'?body.prize:0,prizeItem=prizeType==='skin'?Number(body.prizeItem):body.prizeItem;
  const stageKeys=['groups','r1','r2','oitavas','quartas','semi','sideFinal','final'];
  const stageMinutes=Object.fromEntries(stageKeys.map(k=>[k,Math.max(1,Math.min(240,Number(body.stageMinutes?.[k]||body.stageMinutes)||30))]));stageMinutes.default=30;
  if(![1,2,3,4].includes(size)||!title||(prizeType==='gems'&&!validAmount(prize,0))||(prizeType==='skin'&&(!Number.isInteger(prizeItem)||prizeItem<1||prizeItem>11))||(prizeType==='bundle'&&prizeItem!=='football-beta')||!Number.isFinite(openAt)||!Number.isFinite(closeAt)||!Number.isFinite(startAt)||closeAt<=openAt||startAt<closeAt||openAt<now-60000)fail(400,'Confira nome, formato, prêmio e horários. O início deve ser depois do fim das inscrições.');
  const rewardLabel=prizeType==='gems'?Number(prize).toLocaleString('pt-BR')+' gemas':prizeType==='skin'?['Tumble','Chiclete','Polar','Solar','Menta','Foguete','Oceano','Lutador','Ninja','Lionel Pessi','Neymiro','Cristiano Ronald'][prizeItem]:'Bundle Football Beta';
  db.cup=c={v:41,id:hex(10),title,prize,prizeType,prizeItem,rewardLabel,size,groups:8,cap:size===1?64:32,host:actor,stage:'lobby',openAt,closeAt,startAt,stageMinutes,botFill:body.botFill!==false,ids:[],people:{},withdrawn:{},slot:{},teamCodes:{},teamCaptain:{},active:[],log:{},history:[],matches:[]};
  c.teams=teams41(c)
 }else if(act!=='cupStatus'){
  if(!c||c.id!==body.cup)fail(409,'O torneio mudou. Confira a lista.');
  const lobby=c.stage==='lobby';
  if(act==='cupJoin'){
   if(!lobby||now<(c.openAt||0)||c.closeAt&&now>=c.closeAt||c.startAt&&now>=c.startAt)fail(409,'Inscrições encerradas ou ainda não abertas.');
   if(await inGroup(u,store,now))fail(409,'Saia da sala privada para participar.');
   if(c.ids.includes(actor))fail(409,'Você já está inscrito.');
   c.ids.push(actor);c.people[actor]=view(u);delete u.solo;
   if(c.size===1){
    const slot=c.teams.find(t=>!t.ids.length)?.n;
    if(slot==null)fail(409,'Não há vagas neste torneio.');
    c.teams[slot].ids.push(actor);c.slot[actor]=slot;
   }
  }else if(act==='cupTeamCreate'&&lobby){
   if(c.size===1)fail(409,'Este torneio é individual.');
   if(!c.ids.includes(actor))fail(403,'Inscreva-se primeiro no torneio.');
   if(c.slot[actor]!=null)fail(409,'Você já está em uma equipe.');
   const team=c.teams.find(t=>!t.ids.length);
   if(!team)fail(409,'Não há vagas para criar outra equipe.');
   let code;do{code=hex(3).toUpperCase()}while(Object.hasOwn(c.teamCodes||{},code));
   c.teamCodes??={};c.teamCaptain??={};team.ids.push(actor);c.slot[actor]=team.n;c.teamCodes[code]=team.n;c.teamCaptain[team.n]=actor;
  }else if(act==='cupTeamJoin'&&lobby){
   if(c.size===1)fail(409,'Este torneio é individual.');
   if(!c.ids.includes(actor))fail(403,'Inscreva-se primeiro no torneio.');
   if(c.slot[actor]!=null)fail(409,'Você já está em uma equipe.');
   const code=String(body.code||'').trim().toUpperCase(),slot=c.teamCodes?.[code],team=c.teams[slot];
   if(!code||!team||team.ids.length>=c.size)fail(404,'Código inválido ou equipe completa.');
   team.ids.push(actor);c.slot[actor]=slot;
   if(team.ids.length>=c.size)delete c.teamCodes[code];
  }else if(act==='cupLeave'&&lobby){
   const slot=c.slot[actor],t=c.teams[slot];
   if(t){
    t.ids=t.ids.filter(id=>id!==actor);
    if(c.teamCaptain?.[slot]===actor){
     for(const id of [...t.ids]){delete c.slot[id]}
     t.ids=[];
     for(const [code,n] of Object.entries(c.teamCodes||{}))if(n===slot)delete c.teamCodes[code];
     delete c.teamCaptain[slot];
    }else if(!t.ids.length){
     for(const [code,n] of Object.entries(c.teamCodes||{}))if(n===slot)delete c.teamCodes[code];
     delete c.teamCaptain[slot];
    }else if(c.teamCaptain?.[slot]&&t.ids.includes(c.teamCaptain[slot])&&t.ids.length<c.size){
     for(const [code,n] of Object.entries(c.teamCodes||{}))if(n===slot)delete c.teamCodes[code];
     let code;do{code=hex(3).toUpperCase()}while(Object.hasOwn(c.teamCodes||{},code));
     c.teamCodes??={};c.teamCodes[code]=slot;
    }
   }
   c.ids=c.ids.filter(id=>id!==actor);delete c.people[actor];delete c.slot[actor]
  }else if(act==='cupCancel'&&lobby){delete db.cup;return {cup:null}}
  else if(act==='cupStart'&&!lobby&&c.startedAt){
   // Repetir o pedido após timeout é seguro: o primeiro pedido já iniciou o torneio.
  }else if(act==='cupStart'&&lobby){
   if(!startCup41(db,c,now))fail(409,'Inscreva pelo menos uma pessoa antes de iniciar.');
  }else if(act==='cupPlay'){
   const m=pickMatch(c,actor);
   if(!m||m.win!=null)fail(409,'Você não tem uma partida aguardando.');
   if(m.starts)return cupView(c,actor,body);
   if(now>(m.readyBy||0)){fail(409,'O prazo de 3 minutos terminou. Você perdeu por W.O.');}
   m.ready??={};m.ready[actor]=now;
   const humans=m.ids.filter(human),ready=humans.filter(id=>m.ready[id]);
   if(ready.length===humans.length){m.starts=now+5000;m.ends=Math.min(c.phaseEndsAt||now+90000, m.starts+90000);}
  }else if(act==='cupSync'||act==='cupForfeit'){
   const m=pickMatch(c,actor);
   if(m&&m.key===body.key){
    if(!m.starts&&act==='cupSync')return cupView(c,actor,{action:'cupStatus'});
    key=m.key;played=m;
    if(act==='cupForfeit'){c.withdrawn[actor]=true;eliminate(db,m,actor,now,false)}
    else{
     frames=await exchange(store,key,db,m.ids,actor,body,now,m.driver);
     ingest41(db,c,m,actor,frames,now)
    }
    advance(db,c,now)
   }
  }else if(act==='cupLeave'&&!lobby&&c.ids.includes(actor)){c.withdrawn[actor]=true;advance(db,c,now)}
  else fail(409,'A fase mudou. Confira a chave.')
 }
 if(act==='cupStatus'){
  const active=pickMatch(c,actor);
  if(active&&active.starts&&active.starts<=now){
   key=active.key;frames=await exchange(store,key,db,active.ids,actor,{},now,active.driver)
  }
 }
 const result=cupView(c,actor,body,frames,key);if(!result.delta)result.history=(db.cupHistory||[]).slice(-3).reverse();
 if(played&&played.win!=null)result.knocked=played.ids.filter(id=>played.seats[id].out);
 if(played&&played.win!=null)result.victory=played.win===c.slot[actor];
 return result
}

async function run(db,body,who,cookies,store){
 const {action}=body,now=Date.now(),ip=ident(db,'ip',who.ip),dev=ident(db,'device',who.dev);
 let u=sessionUser(db,who);
 function seen(x){
  if(ip)x.ips=[...new Set([ip,...(x.ips||[])])].slice(0,10);
  x.devs=[...new Set([dev,...(x.devs||[])])].slice(0,10);x.seen=now
 }
 function closeSession(){
  if(who.token){delete db.sessions[who.token];delete db.expiry[who.token]}
 }
 function start(x){
  closeSession();
  for(const [token,expires] of Object.entries(db.expiry))if(expires<=now){delete db.sessions[token];delete db.expiry[token]}
  const raw=hex(32),token=sha(raw);db.sessions[token]=String(x.id);db.expiry[token]=now+30*day;
  cookies.push(['sid',raw,30*86400]);seen(x);u=x
 }
 function reply(list=false){
  const role=roleOf(db,u);
  const value={me:view(u),role,moderation:2,build:50,spinDate47:u.spinDate47||'',wallet:inventory(u),enrolled:registered(db.cup,String(u.id))};
  if(list&&role){
   value.vega=members(db).find(x=>namedRole50(db,x)==='vega')?.id||'';
   value.list=members(db).map(x=>{
    const block=db.blocks[x.id],banned=live(block,now);
    return {...view(x),assistant50:!!namedRole50(db,x),gems:fixedRole(u.id)?gemCount(x):undefined,online:!banned&&now-x.seen<60000,banned,until:banned?block.until:0,
      reason:banned?block.reason:'',byDevice:banned&&!!block.devs.length,byIP:banned&&!!block.ips.length}
   }).sort((a,b)=>Number(b.online)-Number(a.online)||a.name.localeCompare(b.name,'pt-BR'))
  }
  return value
 }
 if(action==='signout'||action==='logout'){
  closeSession();cookies.push(['sid','',0]);return {signedOut:true}
 }
 if(action==='register'||action==='signin'){
  const bucket=ip||dev;
  for(const [k,t] of Object.entries(db.tries))if(now-t.at>900000)delete db.tries[k];
  const tries=db.tries[bucket];
  if(tries?.n>=10)fail(429,'Muitas tentativas. Aguarde 15 minutos.');
  const name=username(body.name),pass=typeof body.pass==='string'?body.pass:'';
  if(pass.length<6||pass.length>64)fail(400,'Use de 6 a 64 caracteres na senha.');
  const found=members(db).find(x=>normalize(x.name).toLowerCase()===name.toLowerCase());
  if(action==='register'){
   if(denied(db,null,ip,dev,now))deny();
   if(found)fail(409,'Esse nome já existe. Escolha outro ou entre na sua conta.');
   let id;
   do{id=String(randomInt(100000,1000000))}while(fixedRole(id)||db.users[id]||db.blocks[id]||id===db.helper);
   const salt=hex(16),hash=(await hashPass(pass,salt,32,{N:32768,r:8,p:3,maxmem:67108864})).toString('hex');
   db.users[id]={id,name,salt,hash,version:2,tag:'',skin:0,best:0,ips:[],devs:[],seen:0};if(admins50.has(name.toLowerCase()))db.users[id].review50=true;start(db.users[id])
  }else{
   const options=found&&found.version!==2?{}:{N:32768,r:8,p:3,maxmem:67108864};
   const key=await hashPass(pass,found?.salt||hex(16),32,options);
   const expected=Buffer.from(found?.hash||'','hex');
   if(!found||key.length!==expected.length||!timingSafeEqual(key,expected)){
    db.tries[bucket]={n:(tries?.n||0)+1,at:now};
    return {error:'Nome ou senha incorretos.',status:401}
   }
   // O dono só é reconhecido depois de validar a senha da conta.
   if(denied(db,found,ip,dev,now))deny();
   start(found)
  }
  delete db.tries[bucket];return reply()
 }
 if(!u)fail(401,'Entre na sua conta.');
 if(denied(db,u,ip,dev,now))deny();
 if(String(u.id)!==String(db.sessions[who.token]))fail(401,'Entre novamente.');
 seen(u);
 const actor=String(u.id),role=roleOf(db,u);
 if(action==='current'){advance(db,db.cup,now);return reply()}
 const participating=()=>registered(db.cup,actor);
 if(action==='soloStart'){
  advance(db,db.cup,now);
  if(participating()||await inGroup(u,store,now))fail(409,'Saia do torneio ou da sala antes de jogar solo.');
  u.solo={key:hex(16),at:now,hits:{},dead:[]};return {...reply(),run:u.solo.key}
 }
 if(action==='strike'||action==='ko'){
  const earned=scoreSolo(u,body,now);return {...reply(),earned}
 }
 if(action==='glove'){
  const k=body.glove;
  if(typeof k!=='string'||!Object.hasOwn(prices,k))fail(400,'Luva inválida.');
  const w=inventory(u),owned=w.owned.includes(k);
  if(!owned&&body.buy!==true)fail(409,'Confirme a compra.');
  if(!owned&&w.gems<prices[k])fail(409,'Gemas insuficientes.');
  if(!owned)u.gloves=[...w.owned,k];
  if(!owned||w.glove!==k)credit(u,owned?0:-prices[k]);
  u.glove=k;return reply()
 }
 if(action==='donate'){
  if(!fixedRole(actor))fail(403,'Sem permissão para doar gemas.');
  const id=String(body.id??''),to=/^\d{6}$/.test(id)?db.users[id]:null;
  if(!to||!validAmount(body.amount)||!/^[a-f0-9]{32}$/.test(body.op||''))fail(400,'Confira a conta e a quantidade.');
  u.gifts??=[];
  if(!u.gifts.some(g=>g.op===body.op)){
   credit(to,body.amount);u.gifts.push({op:body.op,at:now,id,amount:body.amount});u.gifts=u.gifts.slice(-128)
  }
  return reply(true)
 }
 if(action.startsWith('cup')){
  const result=await tournament(db,u,body,now,store);
  return {...reply(),...result}
 }
 if(action==='dailySpin'){
 const date=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
 if(u.spinDate47===date)fail(409,'Você já girou hoje. Volte amanhã.');
 const roll=randomInt(1000),reward=roll<400?25:roll<680?50:roll<850?100:roll<950?200:roll<995?500:1000;
 credit(u,reward);u.spinDate47=date;return {...reply(),reward};
 }
 // O cliente passa o código do produto. Só a transação no banco decide o preço, a posse e o saldo.
 if(action==='purchase'){
  const w=inventory(u),item=body.item,sku=body.sku;
  let ids=[],price=0,isGlove=false;
  if(item==='bundle'&&sku==='football-beta'){ids=football48.filter(n=>!w.skins.includes(n));price=unitFootball50*ids.length}
  else if(item==='skin'&&football48.includes(sku)){ids=[sku];price=unitFootball50}
  else if(item==='skin'&&Number.isInteger(sku)&&sku>=1&&sku<skinPrices.length){ids=[sku];price=skinPrices[sku]}
  else if(item==='glove'&&typeof sku==='string'&&Object.hasOwn(itemPrices48,sku)){
   isGlove=true;price=itemPrices48[sku]
  }else fail(400,'Item inválido.');
  const owned=isGlove?w.owned.includes(sku):ids.every(i=>w.skins.includes(i));
  if(owned)return {...reply(),debited:0};
  if(w.gems<price)fail(409,'Gemas insuficientes.');
  credit(u,-price);
  if(isGlove)u.gloves=[...new Set(w.owned.concat(sku))];
  else u.skins=[...new Set(w.skins.concat(ids))];
  return {...reply(),debited:price}
 }
 if(action==='tone'){
  const t=body.tone;
  if(!Number.isInteger(t)||t<0||t>6)fail(400,'Tom de pele inválido.');
  u.tone=t;return reply()
 }
 if(action==='skin'){
  const k=body.skin,w=inventory(u);
  if(!Number.isInteger(k)||k<0||k>11)fail(400,'Skin inválida.');
  const own=w.skins.includes(k);
  if(!own&&(body.buy!==true||k>=skinPrices.length))fail(409,'Adquira este item na loja.');
  if(!own&&gemCount(u)<skinPrices[k])fail(409,'Gemas insuficientes.');
  u.skins=own?w.skins:w.skins.concat(k);
  if(!own||u.skin!==k)credit(u,own?0:-skinPrices[k]);
  u.skin=k;return reply()
 }
 if(action==='best'){u.best=Math.max(u.best||0,Math.min(1e6,Math.trunc(body.best)||0));return reply()}
 if(action==='rename'){
  const n=username(body.name);
  if(members(db).some(x=>x!==u&&normalize(x.name).toLowerCase()===n.toLowerCase()))fail(409,'Esse nome já existe.');
  if(staffName50(u)!==n.toLowerCase()){
   if(admins50.has(n.toLowerCase())&&!fixedRole(actor))u.review50=true;
   else delete u.review50
  }
  u.name=n;return reply()
 }
 if(!role)fail(403,'Sem permissão.');
 if(action==='list')return reply(true);
 if(action==='grant'&&body.id===''){
  if(role!=='owner')fail(403,'Somente o OWNER pode alterar o acesso.');
  for(const item of members(db))if(staffName50(item)==='vega')item.adminOff50=true;db.helper='';return reply(true)
 }
 const id=String(body.id??''),x=/^\d{6}$/.test(id)?db.users[id]:null;
 if(!x||String(x.id)!==id)fail(404,'Conta não encontrada.');
 if(action==='ban'||action==='unban'){
  if(!allowed(actor,role,id))fail(403,'Esta conta é protegida.');
  if(action==='unban'){
   delete db.blocks[id]
  }else{
   if(live(db.blocks[id],now))fail(409,'A conta já está suspensa.');
   const hours=body.hours??24;
   if(![1,24,168,0].includes(hours))fail(400,'Duração inválida.');
   const reason=String(body.reason||'').replace(/[\p{Cc}\p{Cf}<>]/gu,'').trim().slice(0,90);
   const protectedAccounts=members(db).filter(y=>String(y.id)!==id&&(fixedRole(y.id)||String(y.id)===actor));
   const exclusive=key=>(x[key]||[]).slice(0,1).filter(v=>v&&!protectedAccounts.some(y=>y[key]?.includes(v)));
   db.blocks[id]={by:actor,when:now,until:hours?now+hours*3600000:0,reason,
    ips:body.ip===false?[]:exclusive('ips'),devs:body.device===false?[]:exclusive('devs')};
   if(db.helper===id)db.helper='';
   x.seen=0;revoke(db,id)
  }
 }else if(action==='tag'){
  if(fixedRole(id))fail(403,'As tags OWNER e CO-OWNER são fixas.');
  if(body.tag==='rgb'&&role!=='owner')fail(403,'Somente o OWNER pode conceder esta tag.');
  if(!['','red','goat','pro','rgb'].includes(body.tag))fail(400,'Tag inválida.');
  x.tagOverride=body.tag;x.tag=body.tag
 }else if(action==='addW'){
  if(role!=='owner')fail(403,'Somente o OWNER pode adicionar W.');
  if(!Number.isSafeInteger(x.wins||0)||(x.wins||0)>=Number.MAX_SAFE_INTEGER)fail(400,'Limite atingido.');
  x.wins=(x.wins||0)+1
 }else if(action==='grant'){
  if(role!=='owner'||fixedRole(id)||live(db.blocks[id],now)||!admins50.has(staffName50(x)))fail(403,'Sem permissão para conceder este acesso.');
  x.adminOff50=body.enabled===false;x.review50=false;
  if(staffName50(x)==='vega')db.helper=x.adminOff50?'':id
 }else fail(400,'Ação inválida.');
 return reply(true)
}

// Cada sala tem seu próprio registro. Os quadros da partida não alteram o cadastro.
const codeChars='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const num=(n,l,h)=>Math.max(l,Math.min(h,Number.isFinite(n)?n:0));
// Evidência de contato no instante do impacto, independente de quando a mensagem chegar.
// Protocolo 48. Milésimos de unidade, campos em ordem fixa e cauda opcional.
// Os dados passam pela mesma validação do servidor após a decodificação.
const fields48=['x','y','z','vx','vy','vz','yaw','rag','punch','dive','ground','land','phase','roll','tilt','belly','kick','rising','groove','aim'];
function compress48(f){
 if(!f||Array.isArray(f))return f;
 const flags=+!!f.up|+!!f.dance<<1|+!!f.out<<2|+!!f.laser<<3|+!!f.bomb<<4;
 return [flags,f.tick48||0,f.swing||0,f.hit||'',f.waves||0,...fields48.map(k=>Math.round((Number(f[k])||0)*1000)),f.breaks||[],f.pose||0,f.contact48||0]
}
function expand48(a){
 if(!Array.isArray(a))return a;
 if(a.length!==28||!a.slice(5,25).every(Number.isFinite))throw Error('Pacote de movimento inválido.');
 const flags=a[0],f={up:!!(flags&1),dance:!!(flags&2),out:!!(flags&4),laser:!!(flags&8),bomb:!!(flags&16),tick48:a[1],swing:a[2],hit:a[3],waves:a[4],breaks:a[25],pose:a[26]||undefined,contact48:a[27]||undefined};
 fields48.forEach((k,i)=>f[k]=a[i+5]/1000);return f
}

function centerHit48(a){
 if(!Array.isArray(a)||a.length!==10||!a.every(Number.isFinite))return false;
 const [x,y,z,tx,ty,tz,dir,speed,dive,age]=a;
 const dx=tx-x,dz=tz-z,r=Math.hypot(dx,dz),fx=Math.sin(dir),fz=Math.cos(dir);
 return age>=0&&age<=.46&&speed>=6.25&&speed<=15&&dive>=.075&&dive<=.55&&
  Math.abs(ty-y)<=.71&&r<=1.145&&r>.04&&dx*fx+dz*fz>=r*.94&&Math.abs(dx*fz-dz*fx)<=.315
}

function pack(f,admin){
 if(!f||typeof f!=='object')fail(400,'Movimento inválido.');
 const r={};
 for(const [key,n] of Object.entries({x:18,y:24,z:26,vx:30,vy:35,vz:30,yaw:9999,rag:1.55,punch:.4,dive:.57,ground:10,land:.2,phase:99,roll:9,tilt:9,belly:.7,kick:.34,rising:.36,groove:33,aim:9999})){
  r[key]=Math.round(num(f[key],-n,n)*1000)/1000
 }
 r.tick48=Math.max(0,Math.min(21600000,f.tick48|0));
 const a=f.contact48;
 r.bomb=f.bomb===true&&centerHit48(a)&&Math.hypot(r.x-a[0],r.z-a[2])<4.6&&Math.abs(r.y-a[1])<3.2&&Math.abs(r.aim-a[6])<.06;
 if(r.bomb)r.contact48=a.slice();
 r.dance=!!f.dance;r.up=!!f.up;r.out=!!f.out;r.laser=!!f.laser;
 if(r.laser&&r.out&&Array.isArray(f.pose)&&f.pose.length===78){
  r.pose=f.pose.map((v,i)=>Math.round(num(v,i<3?-16000:i<6?6000:-10000,i<6?16000:10000)))
 }
 r.breaks=Array.isArray(f.breaks)?f.breaks.filter(t=>Number.isSafeInteger(t)&&t>=0&&t<1e8).slice(-42):[];
 r.hit=typeof f.hit==='string'&&/^\d{6}$/.test(f.hit)?f.hit:'';
 r.swing=Math.floor(num(f.swing,0,1000000));
 r.waves=Math.min(1000,Math.max(0,f.waves|0));return r
}
async function roomAction(store,db,body,who,pendingRoom){
 const u=sessionUser(db,who);
 if(!u)fail(401,'Entre novamente.');
 if(denied(db,u,ident(db,'ip',who.ip),ident(db,'device',who.dev),Date.now()))deny();
 const id=String(u.id),{action}=body;
 for(let attempt=0;attempt<9;attempt++){
  const now=Date.now(),isNew=action==='create';
  const code=isNew?Array.from({length:6},()=>codeChars[randomInt(codeChars.length)]).join(''):String(body.code||'').trim().toUpperCase();
  if(!/^[A-Z2-9]{6}$/.test(code))fail(400,'Digite o código da sala.');
  const key='rooms/'+code;
  const prior=isNew?null:attempt===0&&pendingRoom?await pendingRoom:await read48(store,key);
  if(!isNew&&!prior?.data)fail(410,'Sala encerrada.');
  const r=prior?.data||{code,host:id,round:0,starts:0,seed:0,players:[]};
  let dirty=action!=='sync',snap={};
  if(r.starts){
   const ok=action==='sync'&&body.round===r.round;
   snap=await exchange(store,code+'-'+r.round,db,r.players.map(p=>p.id),id,ok?body:{},now,'')
  }
  for(const p of r.players){
   const s=snap[p.id];
   if(s)p.seen=Math.max(p.seen,s.seen);
   if(!p.done&&s?.frame.out){p.done=true;p.frame=s.frame;dirty=true}
  }
  const n=r.players.length;
  r.players=r.players.filter(p=>p.seen>=now-19000&&db.users[p.id]&&!live(db.blocks[p.id],now));
  if(n!==r.players.length)dirty=true;
  let p=r.players.find(p=>p.id===id);
  if(action==='leave'){
   if(!p)return {left:true};
   r.players=r.players.filter(p=>p.id!==id)
  }else{
   if(action==='join'&&!r.players.length)fail(410,'Sala encerrada.');
   if(!p){
    if(!isNew&&action!=='join')fail(410,'Você saiu da sala.');
    if(r.starts||r.players.length>=6)fail(409,'Sala cheia ou em jogo.');
    p={id,seen:now,frame:null,done:false};r.players.push(p)
   }
   if(!r.starts||p.done){if(now-p.seen>4200)dirty=true}
   p.seen=now
  }
  if(!r.players.some(p=>p.id===r.host))r.host=r.players[0]?.id||'';
  if(action==='start'){
   if(id!==r.host||r.starts||r.players.length<2||r.round!==body.round)fail(409,'Aguarde o líder e pelo menos dois jogadores.');
   r.winner='';r.starts=now+3500;r.seed=randomInt(4294967296);r.round++;r.total=r.players.length;
   for(const s of r.players)Object.assign(s,{frame:null,done:false,seen:now})
  }
  if(r.starts&&r.players.filter(p=>!p.done).length<2){
   const last=r.players.find(p=>!p.done);r.winner=last?.id||'';r.starts=0;
   for(const s of r.players){s.done=true;s.seen=now}
   dirty=true
  }
  if(dirty){
   const saved=await write48(store,key,r,prior?{onlyIfMatch:prior.etag}:{onlyIfNew:true});
   if(!saved.modified){await new Promise(r=>setTimeout(r,randomInt(8,34)));continue}
  }
  if(action==='leave')return {left:true};
  const {players,...room}=r;
  return {room,players:players.map(s=>({...view(db.users[s.id]),seen:snap[s.id]?.seen||s.seen,seq:snap[s.id]?.seq||0,frame:s.frame||snap[s.id]?.frame||null,done:s.done}))}
 }
 fail(503,'Sala ocupada. Tente de novo.')
}

export async function tickScheduledTournament(){
 const store=getStore();
 for(let i=0;i<24;i++){
  const old=await read48(store,'db');if(!old?.data)return {started:false};
  const db=old.data;prepare(db);const c=db.cup,now=Date.now();
  if(!c||c.v!==41||c.stage==='done')return {started:false};
  const starting=c.stage==='lobby';
  if(starting){
   if(!c.startAt||now<c.startAt)return {started:false};
   if(!startCup41(db,c,now))return {started:false,reason:'no-entrants'}
  }else{
   const due=now>=c.phaseEndsAt||c.matches.some(m=>m.win==null&&now>=(m.starts?m.ends:m.readyBy));
   if(!due)return {started:false};
   const was=JSON.stringify(c);advance(db,c,now);
   if(was===JSON.stringify(c))return {started:false}
  }
  const saved=await write48(store,'db',db,{onlyIfMatch:old.etag});
  if(saved.modified)return {started:starting,cup:c.id,stage:c.stage};
 }
 throw new Error('Could not lock tournament database for scheduled start');
}

export default async (req,context)=>{
 const cookies=[];
 let compressed48=false;
 const send=(data,status=200,write=true)=>{
  if(compressed48&&status===200){
   const players=data.players||data.match?.players;
   if(players){data.codec=48;for(const p of players)if(p.frame)p.frame=compress48(p.frame)}
  }
  const h=new Headers({'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  if(write)for(const [k,v,age] of cookies)h.append('Set-Cookie',k+'='+v+'; Path=/; Max-Age='+age+'; HttpOnly; Secure; SameSite=Strict');
  return new Response(JSON.stringify({...data,now:Date.now()}),{status,headers:h})
 };
 try{
  if(req.method!=='POST')fail(405,'Use POST.');
  if(req.headers.get('x-tumble')!=='11'||req.headers.get('sec-fetch-site')==='cross-site')fail(403,'Origem inválida.');
  const text=await req.text();if(text.length>64000)fail(413,'Pedido muito grande.');
  let body;try{body=JSON.parse(text)}catch{fail(400,'Pedido inválido.')}
  if(!body||typeof body.action!=='string')fail(400,'Ação inválida.');
  compressed48=body.codec===48;
  if(compressed48){
   try{
    body.frame=expand48(body.frame);
    if(body.bots)body.bots=Object.fromEntries(Object.entries(body.bots).map(([id,x])=>[id,expand48(x)]))
   }catch{fail(400,'Pacote de movimento inválido.')}
  }
  const jar=Object.fromEntries((req.headers.get('cookie')||'').split(/;\s*/).map(c=>c.split('=')));
  const dev=/^[a-f0-9]{32}$/.test(jar.dev)?jar.dev:hex(16);
  if(dev!==jar.dev)cookies.push(['dev',dev,63072000]);
  const who={ip:isIP(context?.ip||'')?context.ip:'',dev,token:/^[a-f0-9]{64}$/.test(jar.sid)?sha(jar.sid):''};
  if(body.action==='current'&&!who.token)return send({error:'Entre na sua conta.',code:'no_session'},401);
  const store=getStore();
  const base=cookies.length;
  const pendingRoom=body.action==='sync'&&/^[A-Z2-9]{6}$/.test(body.code)&&who.token?read48(store,'rooms/'+body.code).catch(()=>null):null;
  let groupReply;
  for(let i=0;i<12;i++){
   cookies.length=base;
   const old=await (['sync','start','signal'].includes(body.action)?store.getWithMetadata('db',{type:'json'}):read48(store,'db'));
   const db=old?.data||initial();prepare(db);
   let out;
   if(body.action==='signal')return send(await signal(store,db,body,who));
   if(['create','join','start','sync','leave'].includes(body.action)){
    const player=sessionUser(db,who);
    if(!player)fail(401,'Entre na sua conta.');
    if(body.action!=='leave'){
     const id=String(player.id),c=db.cup;
     if(registered(c,id))fail(409,'Saia do torneio para jogar em grupo.');
     if(body.action==='sync'||body.action==='start'){
      if(player.group!==body.code)fail(410,'Entre novamente na sala.');
      return send(await roomAction(store,db,body,who,pendingRoom))
     }
    }
    if(!groupReply)groupReply=await roomAction(store,db,body,who);
    if(groupReply.left){if(player.group===body.code)delete player.group}
    else{player.group=groupReply.room.code;delete player.solo}
    out=groupReply
   }else{
    const check=['cupStatus','cupSync'].includes(body.action)&&old?.data?.indexSecret;
    // Os pacotes de posição nunca são copiados para o cadastro.
    const stamp=c=>c?.v===41?[c.id,c.stage,c.num,c.matches.filter(x=>x.key).map(m=>JSON.stringify([m.win,m.driver,m.starts,m.seats])).join('+')].join('/'):'';
    const prior=check&&stamp(db.cup);
    out=await run(db,body,who,cookies,store);
    if(check&&stamp(db.cup)===prior)return send(out)
   }
   const w=await write48(store,'db',db,old?{onlyIfMatch:old.etag}:{onlyIfNew:true});
   if(w.modified)return send(out,out.status||200);
   await new Promise(r=>setTimeout(r,randomInt(8,28)*Math.min(i+1,8)))
  }
  fail(503,'Servidor ocupado. Tente novamente.')
 }catch(e){
  if(e.expose)return send({error:e.message,code:e.code},e.status,false);
  console.error('[Block Tumble] Pedido falhou',e?.name,e?.code||e?.status||'internal',String(e?.stack||'').split('\n')[1]?.slice(0,155));
  return send({error:'Falha interna do jogo. Tente novamente e informe o código BT50-500 ao dono.',code:'BT50-500'},500,false)
 }
};
