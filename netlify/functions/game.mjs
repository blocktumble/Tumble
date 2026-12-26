import {getStore} from '@netlify/blobs';
import {createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';
import {promisify} from 'node:util';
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

const OWNER_ID='719614',COOWNER_ID='890106';
const day=86400000, hashPass=promisify(scrypt);
const hex=n=>randomBytes(n).toString('hex');
const sha=s=>createHash('sha256').update(s).digest('hex');
const fail=(status,message,code='')=>{throw Object.assign(new Error(message),{status,code,expose:true})};
const fixedRole=id=>String(id)===OWNER_ID?'owner':String(id)===COOWNER_ID?'coowner':'';
const roleOf=(db,x)=>fixedRole(x.id)||(String(db.helper)===String(x.id)?'vega':'');
const view=x=>({id:String(x.id),name:x.name,tag:fixedRole(x.id)?'rgb':(x.tagOverride??(x.tag==='rgb'?'':x.tag||'')),wins:x.wins||0,tone:x.tone||0,skin:x.skin||0,best:x.best||0,glove:inventory(x).glove,badge:fixedRole(x.id)==="coowner"?"CO-OWNER":fixedRole(x.id)?"OWNER":""});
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
const football48=[9,10,11],footPrice48=900;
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
 if(!c||c.v!==41||c.stage==='done'||!c.ids.includes(id)||c.withdrawn[id])return false;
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
 return sort41(c,Array.from({length:c.cap},(_,i)=>g*c.cap+i))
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
 const m={a,b,win:null,ids,starts:c.starts,ends:c.ends};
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
 for(let i=t.length-1;i;i--){const j=randomInt(i+1);[t[i],t[j]]=[t[j],t[i]]}
 return t
}
function stage41(c,stage,num,active,now){
 c.stage=stage;c.num=num;c.active=active;c.starts=now+(num===1&&stage==='groups'?5500:8400);
 c.ends=c.starts+(stage==='groups'?65000:90000);c.matches=[];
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
 for(const id of c.teams[c.champ].ids){
  const u=db.users[id];
  if(!u||!human(id)||c.withdrawn[id]||live(db.blocks[id],now))continue;
  const amount=Math.min(Number.MAX_SAFE_INTEGER-gemCount(u),c.prize);
  credit(u,amount);c.paid[id]=amount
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
 for(let guard=0;guard<16&&c.matches.length;guard++){
  for(const m of c.matches){
   if(m.win!=null)continue;
   for(const id of m.ids)if(human(id)&&(c.withdrawn[id]||!db.users[id]||live(db.blocks[id],now))){c.withdrawn[id]=true;eliminate(db,m,id,now,false)}
   resolve41(db,c,m,now)
  }
  if(c.matches.some(m=>m.win==null))break;
  finish41(db,c,now)
 }
}
function ingest41(db,c,m,actor,frames,now){
 if(now<m.starts)return;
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
function cupView(c,actor,body,packets={},requestedKey=''){
 if(!c||c.v!==41)return {cup:null};
 const m=pickMatch(c,actor);
 let match=null;
 if(m){
  const frames=m.key===requestedKey?packets:{};
  match={key:m.key,number:c.num,stage:c.stage,starts:m.starts,ends:m.ends,seed:m.seed,driver:m.driver,seq:frames[actor]?.seq||0,
   players:m.ids.map(id=>{
    const s=m.seats[id],f=frames[id];
    return {...c.people[id],team:s.team,seen:f?.seen||0,seq:f?.seq||0,frame:s.out?s.last||{out:true}:f?.frame||null,done:s.out}
   })}
 }
 if(body.action==='cupSync'&&m&&m.key===body.key)return {match,delta:true};
 const mine=c.slot[actor]??-1;
 const group=Number.isInteger(body.group)&&body.group>=0&&body.group<c.groups?body.group:Math.max(0,Math.floor(mine/c.cap));
 const order=c.stage==='lobby'?Array.from({length:c.cap},(_,i)=>group*c.cap+i):table41(c,group);
 const counts=Array.from({length:c.groups},(_,g)=>c.teams.slice(g*c.cap,g*c.cap+c.cap).reduce((s,t)=>s+t.ids.length,0));
 const names={},label=n=>{if(n!=null&&n>=0)names[n]=title41(c,n)};
 const rows=order.map(n=>{
  label(n);const t=c.teams[n];
  return {n,p:t.pts,w:t.w,l:t.l,d:t.diff,k:t.ko,members:t.ids.map(id=>c.people[id].name)}
 });
 const pairs=c.matches.filter(x=>c.stage!=='groups'||x.a===mine||x.b===mine).map(({a,b,win,sim})=>({a,b,win,sim:!!sim}));
 const bracket=[...c.history];if(!['groups','lobby','done'].includes(c.stage))bracket.push({stage:c.stage,num:c.num,pairs});
 for(const e of bracket)for(const m of e.pairs){label(m.a);label(m.b)}
 const log=c.log[mine]||[];
 for(const m of log)label(m.vs);
 label(mine);label(c.champ);
 const rank=mine>=0?table41(c,Math.floor(mine/c.cap)).indexOf(mine)+1:0;
 const cup={id:c.id,title:c.title,size:c.size,prize:c.prize,stage:c.stage,num:c.num,starts:c.starts,ends:c.ends,
  groups:c.groups,cap:c.cap,counts,group,rows,names,rank,mine,log,bracket,pairs:c.stage==='groups'?pairs:[],enrolled:registered(c,actor),qual:c.qualified?.includes(mine),
  left:c.matches.filter(m=>m.win==null).length,champ:c.champ,awarded:c.paid?.[actor]||0,won:c.champ===mine};
 return {cup,match}
}
async function tournament(db,u,body,now,store){
 const actor=String(u.id),staff=fixedRole(actor),act=body.action;
 let c=db.cup,frames={},key='',played;
 if(['cupCreate','cupStart','cupCancel'].includes(act)&&!staff)fail(403,'Apenas OWNER e CO-OWNER podem organizar torneios.');
 if(c?.v!==41)c=null;
 advance(db,c,now);
 if(act==='cupCreate'){
  if(c&&c.stage!=='done')fail(409,'Já existe um torneio aberto.');
  const title=normalize(body.title).replace(/[\p{Cc}\p{Cf}<>]/gu,'').trim().slice(0,28);
  const size=body.size??1;
  if(![1,2,3,4].includes(size)||!title||!validAmount(body.prize,0))fail(400,'Confira nome, formato e prêmio.');
  db.cup=c={v:41,id:hex(10),title,prize:body.prize,size,groups:8,cap:size===1?64:32,host:actor,stage:'lobby',ids:[],people:{},withdrawn:{},slot:{},active:[],log:{},history:[],matches:[]};
  c.teams=teams41(c)
 }else if(act!=='cupStatus'){
  if(!c||c.id!==body.cup)fail(409,'O torneio mudou. Confira a lista.');
  const lobby=c.stage==='lobby';
  if(act==='cupJoin'){
   if(!lobby)fail(409,'Inscrições encerradas.');
   if(await inGroup(u,store,now))fail(409,'Saia da sala privada para participar.');
   const g=body.group??0;
   if(!Number.isInteger(g)||g<0||g>=c.groups)fail(400,'Grupo inválido.');
   const slot=body.team??c.teams.find(t=>Math.floor(t.n/c.cap)===g&&t.ids.length<c.size)?.n;
   const team=c.teams[slot];
   if(!Number.isInteger(slot)||Math.floor(slot/c.cap)!==g||!team||team.ids.length>=c.size)fail(409,'Sem vagas. Escolha outra opção.');
   if(c.ids.includes(actor))fail(409,'Você já está na lista.');
   team.ids.push(actor);c.slot[actor]=slot;c.ids.push(actor);c.people[actor]=view(u);delete u.solo
  }else if(act==='cupLeave'&&lobby){
   const t=c.teams[c.slot[actor]];if(t)t.ids=t.ids.filter(id=>id!==actor);
   c.ids=c.ids.filter(id=>id!==actor);delete c.people[actor];delete c.slot[actor]
  }else if(act==='cupCancel'&&lobby){delete db.cup;return {cup:null}}
  else if(act==='cupStart'&&lobby){
   c.ids=c.ids.filter(id=>db.users[id]&&!live(db.blocks[id],now));
   if(!c.ids.length)fail(409,'Inscreva pelo menos uma pessoa.');
   for(const id of c.ids){delete db.users[id].solo;c.people[id]=view(db.users[id])}
   for(const t of c.teams){
    t.ids=t.ids.filter(id=>c.ids.includes(id));
    while(t.ids.length<c.size)t.ids.push(bot41(c,t.n,t.ids.length))
   }
   c.draw=Array.from({length:c.groups},(_,g)=>{
    const a=Array.from({length:c.cap},(_,i)=>g*c.cap+i);
    const humans=a.filter(n=>c.teams[n].ids.some(human));
    const others=shuffle41(a.filter(n=>!humans.in
