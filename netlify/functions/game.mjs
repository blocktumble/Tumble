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
const view=x=>({id:String(x.id),name:x.name,tag:fixedRole(x.id)?'rgb':(x.tagOverride??(x.tag==='rgb'?'':x.tag||'')),wins:x.wins||0,tone:x.tone||0,skin:x.skin||0,title:x.title||'',best:x.best||0,glove:inventory(x).glove,badge:fixedRole(x.id)==="coowner"?"CO-OWNER":fixedRole(x.id)?"OWNER":""});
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
function knockoutPlan(total){
 const plan=[];let left=2**Math.ceil(Math.log2(Math.max(2,total))),pre=1;
 while(left>16){plan.push({key:'pre'+pre,label:'Rodada '+pre,teams:left});left/=2;pre++}
 const labels={16:'Oitavas',8:'Quartas',4:'Semifinais',2:'Grande final'};
 while(left>=2){plan.push({key:labels[left].toLowerCase().replaceAll(' ','_'),label:labels[left],teams:left});left/=2}
 return plan
}
const pickMatch=(c,id)=>c?.matches?.find(m=>m.win==null&&m.ids.includes(id)&&!m.seats[id].out);
function registered(c,id){
 if(!c||c.v!==41||c.stage==='done'||!c.ids.includes(id)||c.withdrawn[id]||c.eliminated?.[id])return false;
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
 return sort41(c,Array.from({length:c.cap},(_,i)=>g*c.cap+i).filter(n=>c.teams[n]?.ids?.length&&!c.teams[n].disqualified))
}
function bot41(c,n,j){
 const k=n*4+j+1,id=String(k).padStart(6,'0');
 c.people[id]={id,bot:true,name:names41[k%16]+' '+(1+Math.floor(k/16))+' · Bot',skin:(k*3)%8,glove:'normal'};
 return id
}
function title41(c,n){
 const names=c.teams[n].ids.map(id=>{const p=c.people[id];return (p?.title?'['+p.title+'] ':'')+(p?.name||'Bot')});
 return c.size===1?names[0]||'Vaga livre':('Time '+String(n+1).padStart(2,'0'))
}
function newMatch41(c,a,b,now){
 const A=c.teams[a],B=c.teams[b],ids=[...A.ids,...B.ids];
 const hasA=A.ids.length>0&&!A.disqualified,hasB=B.ids.length>0&&!B.disqualified;
 if(!hasA||!hasB){
  if(!hasA&&!hasB)return {a,b,win:-1,doubleWO:true,sim:true,kills:[0,0],margin:0,ids:[],ready:{}};
  const winner=hasA?a:b;return {a,b,win:winner,bye:true,sim:true,kills:[0,0],margin:1,ids:[],ready:{}};
 }
 const driver=ids.find(id=>human(id)&&!c.withdrawn[id]);
 const m={a,b,win:null,ids,checkinEnds:now+180000,starts:0,countdownAt:0,ready:{},ends:0};
 if(!driver){
  m.sim=true;
  const dq=t=>c.teams[t].ids.filter(human).length>0&&c.teams[t].ids.filter(id=>human(id)).every(id=>c.withdrawn[id]);
  m.win=dq(a)!==dq(b)?(dq(a)?b:a):randomInt(2)?a:b;m.kills=[randomInt(c.size+1),randomInt(c.size+1)];
  m.margin=1+randomInt(c.size);delete m.ids;return m
 }
 m.driver=driver;m.key=hex(10);m.seed=randomInt(4294967296);m.seats={};
 for(const id of ids)m.seats[id]={out:false,ko:0,team:A.ids.includes(id)?a:b};
 return m
}
function shuffle41(t){
 for(let i=t.length-1;i;i--){const j=randomInt(i+1);[t[i],t[j]]=[t[j],t[i]]}
 return t
}
function stage41(c,stage,num,active,now){
 c.stage=stage;c.stageLabel=stage==='groups'?'Fase de grupos':(c.stageNames?.[stage]||({r1:'1ª rodada',r2:'2ª rodada',oitavas:'Oitavas',quartas:'Quartas',semi:'Semifinais',sideFinal:'Final do lado',final:'Grande final'}[stage]||stage));c.num=num;c.active=active;c.starts=now+(num===1&&stage==='groups'?5500:8400);
 c.ends=c.starts+(stage==='groups'?65000:90000);c.matches=[];
 const add=(a,b)=>c.matches.push(newMatch41(c,a,b,now));
 if(stage==='groups'){
  // Emparelhamento circular: sete oponentes diferentes em cada grupo.
  for(let group=0;group<c.groups;group++){
   const t=c.draw[group].slice();
   for(let j=1;j<num;j++)t.splice(1,0,t.pop());
   for(let j=0;j<c.cap/2;j++)add(t[j],t[c.cap-1-j])
  }
 }else {for(let i=0;i<active.length;i+=2){if(i+1<active.length)add(active[i],active[i+1]);else c.matches.push({a:active[i],b:null,win:active[i],bye:true,sim:true,kills:[0,0],margin:1,ids:[],ready:{}})}}
}
function finish41(db,c,now){
 const wins=[];
 for(const m of c.matches){
  if(m.bye){wins.push(m.win);if(c.stage==='groups'&&m.win!=null){const t=c.teams[m.win];t.w++;t.pts+=3;t.diff++}continue}
  const a=c.teams[m.a],b=c.teams[m.b];
  if(m.doubleWO||m.win===-1){wins.push(null);if(c.stage==='groups'){a.l++;b.l++}continue}
  const aw=m.win===m.a,w=aw?a:b,l=aw?b:a;wins.push(m.win);
  if(c.stage==='groups'){w.w++;l.l++;w.pts+=3;w.diff+=m.margin;l.diff-=m.margin;a.ko+=(m.kills?.[0]||0);b.ko+=(m.kills?.[1]||0)}
 }
 const pairs=c.matches.map(({a,b,win,sim,doubleWO,bye})=>({a,b,win,sim:!!sim,doubleWO:!!doubleWO,bye:!!bye}));
 if(c.stage==='groups'){
  for(const p of pairs)for(const t of [p.a,p.b])if(Number.isInteger(t)&&c.teams[t]?.ids.some(human)){
   (c.log[t]??=[]).push({vs:p.a===t?p.b:p.a,win:p.win===t})
  }
  if(c.num<c.matchesPerGroup){stage41(c,'groups',c.num+1,c.active,now);return}
  c.qualified=Array.from({length:c.groups},(_,g)=>table41(c,g).slice(0,c.qualify)).flat();
  const qualifiedSet=new Set(c.qualified);c.eliminated??={};
  for(let g=0;g<c.groups;g++){
   const ranked=table41(c,g);
   ranked.slice(c.qualify).forEach((n,i)=>{const place=c.groups*c.qualify+1+i*c.groups;for(const id of c.teams[n].ids)if(human(id)){c.eliminated[id]=true;c.earlyPlacements??={};c.earlyPlacements[id]={from:place,to:place+c.groups-1}}});
   for(let i=0;i<c.cap;i++){const n=g*c.cap+i,t=c.teams[n];if(t?.disqualified)for(const id of t.ids)if(human(id)){c.eliminated[id]=true;c.earlyPlacements??={};c.earlyPlacements[id]={from:c.groups*c.cap,to:c.groups*c.cap}}}
  }
  if((c.phaseIndex||0)+1<(c.phases||[]).length){
   const selected=shuffle41(c.qualified.map(n=>c.teams[n]));
   c.phaseIndex++;
   Object.assign(c,c.phases[c.phaseIndex]);
   c.teams=selected;
   while(c.teams.length<c.groups*c.cap)c.teams.push({n:c.teams.length,ids:[],pts:0,w:0,l:0,ko:0,diff:0,rank:randomInt(2147483647)});
   c.teams=c.teams.slice(0,c.groups*c.cap);
   c.teams.forEach((t,i)=>{t.n=i;t.pts=0;t.w=0;t.l=0;t.ko=0;t.diff=0;t.disqualified=false;t.rank=randomInt(2147483647);for(const id of t.ids)c.slot[id]=i});
   c.draw=Array.from({length:c.groups},(_,g)=>Array.from({length:c.cap},(_,i)=>g*c.cap+i));
   c.draw.forEach(a=>shuffle41(a));
   stage41(c,'groups',1,c.teams.map(t=>t.n),now);return
  }
  for(let g=0;g<c.groups;g++)table41(c,g).slice(c.qualify).forEach((n,i)=>{
   const place=c.groups*c.qualify+1+i*c.groups;
   for(const id of c.teams[n].ids)if(human(id)){c.earlyPlacements??={};c.earlyPlacements[id]={from:place,to:place+c.groups-1}}
  });
  c.knockoutStages=knockoutPlan(c.qualified.length);
  c.stageNames=Object.fromEntries(c.knockoutStages.map(x=>[x.key,x.label]));
  const seeds=shuffle41(c.qualified.slice());
  const bracketSize=2**Math.ceil(Math.log2(Math.max(2,seeds.length)));
  while(seeds.length<bracketSize){const n=c.teams.length;c.teams.push({n,ids:[],pts:0,w:0,l:0,ko:0,diff:0,rank:randomInt(2147483647)});seeds.push(n)}
  for(let i=0;i<c.teams.length;i++)c.teams[i].n=i;
  if(seeds.length<2){finishCup41(db,c,seeds[0]??null,now);return}
  stage41(c,c.knockoutStages[0].key,1,seeds,now);return
 }
 c.history.push({stage:c.stage,label:c.stageLabel,num:c.num,pairs});
 const step=(c.knockoutStages||[]).findIndex(x=>x.key===c.stage);
 if(step>=0){
  const total=c.knockoutStages[step].teams,lo=total/2+1,hi=total;
  for(const m of c.matches){if(m.bye)continue;if(m.doubleWO||m.win===-1){(c.placements??={})[m.a]={from:lo,to:hi};(c.placements??={})[m.b]={from:lo,to:hi}}else{const loser=m.win===m.a?m.b:m.a;(c.placements??={})[loser]={from:lo,to:hi}}}
 }
 const survivors=wins.filter(Number.isInteger);
 if(step>=0&&step<c.knockoutStages.length-1&&survivors.length>=2){const next=c.knockoutStages[step+1];stage41(c,next.key,1,survivors,now);return}
 finishCup41(db,c,survivors.length===1?survivors[0]:null,now);return
}
function finishCup41(db,c,champ,now){
 c.stage='done';c.active=[];c.matches=[];c.champ=champ;c.paid={};c.placements??={};if(champ!=null)c.placements[champ]={from:1,to:1};
  if(!c.historySaved){
  c.historySaved=true;
  db.cupHistory=Array.isArray(db.cupHistory)?db.cupHistory:[];
  const championIds=c.champ==null?[]:(c.teams[c.champ]?.ids||[]);
  db.cupHistory.unshift({id:c.id,title:c.title,finishedAt:now,champion:championIds.map(id=>c.people[id]?.name||'Jogador').join(' / '),prize:c.prize,size:c.size});
  db.cupHistory=db.cupHistory.slice(0,3);
 }
 const pay41=(id,place,champion=false)=>{
  const u=db.users[id];if(!u||!human(id)||c.withdrawn[id]||live(db.blocks[id],now)||c.paid[id])return;
  const rules=Array.isArray(c.payouts)?c.payouts.filter(r=>place.from>=r.from&&place.to<=r.to):[];
  let gems=0;
  for(const r of rules){gems+=r.gems||0;if(r.title){u.title=r.title;if(c.people[id])c.people[id].title=r.title}if(r.skins?.length)u.skins=[...new Set([...(u.skins||[]),...r.skins])]}
  if(champion)gems+=c.prize;
  gems=Math.min(Number.MAX_SAFE_INTEGER-gemCount(u),gems);if(gems>0)credit(u,gems);c.paid[id]={gems,title:u.title||''}
 };
 for(const [team,place] of Object.entries(c.placements))for(const id of c.teams[Number(team)]?.ids||[])pay41(id,place,Number(team)===c.champ);
 for(const [id,place] of Object.entries(c.earlyPlacements||{}))pay41(id,place,false);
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
function teamReady41(c,m,team){
 const people=m.ids.filter(id=>human(id)&&m.seats[id]?.team===team);
 return people.length===0||people.every(id=>!!m.ready?.[id]);
}
function advance(db,c,now){
 if(!c||c.v!==41||['lobby','done'].includes(c.stage))return;
 for(let guard=0;guard<16&&c.matches.length;guard++){
  for(const m of c.matches){
   if(m.win!=null||m.bye||m.doubleWO)continue;
   const readyA=teamReady41(c,m,m.a),readyB=teamReady41(c,m,m.b);
   if(!m.countdownAt&&readyA&&readyB){m.countdownAt=now+5000;m.starts=m.countdownAt;m.ends=m.starts+90000;continue}
   if(!m.countdownAt&&now>=m.checkinEnds){
    if(readyA&&!readyB){m.win=m.a;m.sim=true;m.kills=[0,0];m.margin=0;continue}
    if(readyB&&!readyA){m.win=m.b;m.sim=true;m.kills=[0,0];m.margin=0;continue}
    if(!readyA&&!readyB){m.win=-1;m.doubleWO=true;m.sim=true;m.kills=[0,0];m.margin=0;continue}
   }
   if(!m.countdownAt||now<m.starts)continue;
   for(const id of m.ids)if(human(id)&&(c.withdrawn[id]||!db.users[id]||live(db.blocks[id],now))){c.withdrawn[id]=true;eliminate(db,m,id,now,false)}
   resolve41(db,c,m,now)
  }
  if(c.matches.some(m=>m.win==null))break;
  finish41(db,c,now)
 }
}
export const tournamentTest41={newMatch41,advance,teamReady41,knockoutPlan};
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
function cupView(db,c,actor,body,packets={},requestedKey=''){
 const history=Array.isArray(db.cupHistory)?db.cupHistory.slice(0,3):[];
 // Torneio encerrado já está no histórico. Não renderize o mesmo evento
 // simultaneamente como torneio atual e como um dos três anteriores.
 if(!c||c.v!==41||c.stage==='done')return {cup:null,history};
 const m=pickMatch(c,actor);
 let match=null;
 if(m){
  const frames=m.key===requestedKey?packets:{};
  match={key:m.key,number:c.num,stage:c.stage,stageLabel:c.stageLabel,starts:m.starts,checkinEnds:m.checkinEnds,countdownAt:m.countdownAt||0,ready:!!m.ready?.[actor],readyCount:Object.values(m.ready||{}).filter(Boolean).length,required:m.ids.filter(id=>human(id)).length,ends:m.ends,seed:m.seed,driver:m.driver,seq:frames[actor]?.seq||0,
   players:(m.ids||[]).map(id=>{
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
 const pairs=c.matches.filter(x=>c.stage!=='groups'||x.a===mine||x.b===mine).map(({a,b,win,sim,doubleWO,bye})=>({a,b,win,sim:!!sim,doubleWO:!!doubleWO,bye:!!bye}));
 const bracket=[...c.history];if(!['groups','lobby','done'].includes(c.stage))bracket.push({stage:c.stage,label:c.stageLabel,num:c.num,pairs});
 for(const e of bracket)for(const m of e.pairs){label(m.a);label(m.b)}
 const log=c.log[mine]||[];
 for(const m of log)label(m.vs);
 label(mine);label(c.champ);
 const rank=mine>=0?table41(c,Math.floor(mine/c.cap)).indexOf(mine)+1:0;
 const cup={id:c.id,title:c.title,size:c.size,prize:c.prize,payouts:c.payouts||[],openAt:c.openAt,closeAt:c.closeAt,startAt:c.startAt,botFill:!!c.botFill,scheduleError:c.scheduleError||'',stage:c.stage,stageLabel:c.stageLabel,num:c.num,starts:c.starts,ends:c.ends,
  groups:c.groups,cap:c.cap,matchesPerGroup:c.matchesPerGroup,qualify:c.qualify,openAt:c.openAt,closeAt:c.closeAt,startAt:c.startAt,botFill:!!c.botFill,phaseIndex:c.phaseIndex||0,phaseCount:c.phases?.length||1,counts,group,rows,names,rank,mine,log,bracket,pairs:c.stage==='groups'?pairs:[],enrolled:registered(c,actor),qual:c.qualified?.includes(mine),
  left:c.matches.filter(m=>m.win==null).length,champ:c.champ,awarded:c.paid?.[actor]||{gems:0,title:''},won:c.champ===mine};
 return {cup,match,history}
}
function migrateCup41(c,now){
 if(c?.v!==41)return;
 c.eliminated??={};c.earlyPlacements??={};
 if(c.stage==='lobby'&&!Number.isSafeInteger(c.startAt)){
  c.openAt=now;c.closeAt=now+1800000;c.startAt=c.closeAt;c.botFill=true
 }
 for(const m of c.matches||[])if(m.key)m.ready??={};
}
function startCup41(c,db,now){
 c.ids=c.ids.filter(id=>db.users[id]&&!live(db.blocks[id],now));c.eliminated??={};
 if(!c.ids.length)fail(409,'Inscreva pelo menos uma pessoa.');
 for(const id of c.ids){delete db.users[id].solo;c.people[id]=view(db.users[id])}
 for(const t of c.teams){
  t.ids=t.ids.filter(id=>c.ids.includes(id));
  if(c.botFill)while(t.ids.length<c.size)t.ids.push(bot41(c,t.n,t.ids.length))
 }
 if(!c.botFill){
  for(let g=0;g<c.groups;g++)if(table41(c,g).length<c.qualify)fail(409,'Ainda não há participantes suficientes em cada grupo para preencher as vagas classificatórias. Ative completar com bots ou aguarde inscrições.');
 }
 c.draw=Array.from({length:c.groups},(_,g)=>{
  const a=Array.from({length:c.cap},(_,i)=>g*c.cap+i),active=a.filter(n=>c.teams[n].ids.length),empty=a.filter(n=>!c.teams[n].ids.length);
  const ds=shuffle41(active).concat(shuffle41(empty));
  return ds.filter((_,i)=>!(i%2)).concat(ds.filter((_,i)=>i%2).reverse())
 });
 stage41(c,'groups',1,c.teams.map(t=>t.n),now)
}
async function tournament(db,u,body,now,store){
 const actor=String(u.id),staff=fixedRole(actor),act=body.action;
 let c=db.cup,frames={},key='',played;
 if(['cupCreate','cupStart','cupCancel'].includes(act)&&!staff)fail(403,'Apenas OWNER e CO-OWNER podem organizar torneios.');
 if(c?.v!==41)c=null;
 migrateCup41(c,now);
 advance(db,c,now);
 if(c?.stage==='lobby'&&now>=c.startAt){try{startCup41(c,db,now);delete c.scheduleError}catch(e){c.scheduleError=String(e?.message||'Não foi possível iniciar o torneio.').slice(0,180)}}
 if(act==='cupCreate'){
  if(c&&c.stage!=='done')fail(409,'Já existe um torneio aberto.');
  const title=normalize(body.title).replace(/[\p{Cc}\p{Cf}<>]/gu,'').trim().slice(0,28);
  const size=body.size??1,groups=body.groups??8,cap=body.cap??(size===1?64:32),matchesPerGroup=body.matchesPerGroup??7,qualify=body.qualify??16;
  const openAt=Number.isSafeInteger(body.openAt)?body.openAt:now,closeAt=Number.isSafeInteger(body.closeAt)?body.closeAt:now+1800000,startAt=Number.isSafeInteger(body.startAt)?body.startAt:closeAt;
  const phases=Array.isArray(body.phases)&&body.phases.length?body.phases.slice(0,6).map((p,i)=>({groups:Math.trunc(p.groups),cap:Math.trunc(p.cap),matchesPerGroup:Math.trunc(p.matchesPerGroup),qualify:Math.trunc(p.qualify)})):[{groups,cap,matchesPerGroup,qualify}];
  const bracket=phases[phases.length-1].groups*phases[phases.length-1].qualify;
  const phasesValid=phases.every(p=>Number.isInteger(p.groups)&&p.groups>=2&&p.groups<=16&&Number.isInteger(p.cap)&&p.cap>=8&&p.cap<=128&&p.cap%2===0&&Number.isInteger(p.matchesPerGroup)&&p.matchesPerGroup>=1&&p.matchesPerGroup<=Math.min(7,p.cap-1)&&Number.isInteger(p.qualify)&&p.qualify>=1&&p.qualify<=p.cap)&&phases.every((p,i)=>i===phases.length-1||p.groups*p.qualify===phases[i+1].groups*phases[i+1].cap);
  const payouts=Array.isArray(body.payouts)?body.payouts.slice(0,32).map(r=>({from:Math.max(1,Math.min(256,Math.trunc(r.from)||1)),to:Math.max(1,Math.min(256,Math.trunc(r.to)||1)),gems:Math.max(0,Math.min(1000000,Math.trunc(r.gems)||0)),title:typeof r.title==='string'?normalize(r.title).slice(0,16):'',skins:Array.isArray(r.skins)?r.skins.filter(x=>Number.isInteger(x)&&x>=0&&x<=11).slice(0,12):[]})).filter(r=>r.to>=r.from&&(r.gems||r.title||r.skins.length)) : [];
  if(![1,2,3,4].includes(size)||!title||!validAmount(body.prize,0)||!Number.isSafeInteger(openAt)||!Number.isSafeInteger(closeAt)||!Number.isSafeInteger(startAt)||closeAt<=now||closeAt<=openAt||startAt<closeAt||!Number.isInteger(groups)||groups<2||groups>16||!Number.isInteger(cap)||cap<8||cap>128||cap%2!==0||!Number.isInteger(matchesPerGroup)||matchesPerGroup<1||matchesPerGroup>Math.min(7,cap-1)||!Number.isInteger(qualify)||qualify<1||qualify>cap||!phasesValid||phases[0].groups!==groups||phases[0].cap!==cap||bracket<2||bracket>256||(bracket&(bracket-1))!==0)fail(400,'Configuração inválida. Grupos × classificados precisa formar uma chave de 2 a 256 vagas, em potência de 2.');
  db.cup=c={v:41,id:hex(10),title,prize:body.prize,size,groups,cap,matchesPerGroup,qualify,phases,phaseIndex:0,payouts,openAt,closeAt,startAt,botFill:body.botFill===true,host:actor,stage:'lobby',ids:[],people:{},withdrawn:{},slot:{},active:[],log:{},history:[],matches:[]};
  c.teams=teams41(c)
 }else if(act!=='cupStatus'){
  if(!c||c.id!==body.cup)fail(409,'O torneio mudou. Confira a lista.');
  const lobby=c.stage==='lobby';
  if(act==='cupJoin'){
   if(!lobby||now<c.openAt||now>=c.closeAt)fail(409,now<c.openAt?'As inscrições ainda não abriram.':'Inscrições encerradas.');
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
   if(now<c.startAt)fail(409,'O torneio ainda não chegou ao horário agendado.');
   startCup41(c,db,now)
  }else if(act==='cupReady'){
   const m=pickMatch(c,actor);if(!m||m.win!=null)fail(409,'Você não tem uma partida aguardando confirmação.');
   if(now>m.checkinEnds||m.countdownAt)fail(409,'O prazo de PLAY terminou ou a partida já foi confirmada.');
   m.ready??={};m.ready[actor]=true;
   const readyA=teamReady41(c,m,m.a),readyB=teamReady41(c,m,m.b);
   if(readyA&&readyB){m.countdownAt=now+5000;m.starts=m.countdownAt;m.ends=m.starts+90000}
  }else if(act==='cupSync'||act==='cupForfeit'){
   const m=pickMatch(c,actor);
   if(m&&m.key===body.key){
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
  if(active&&active.countdownAt&&active.starts<=now){
   key=active.key;frames=await exchange(store,key,db,active.ids,actor,{},now,active.driver)
  }
 }
 const result=cupView(db,c,actor,body,frames,key);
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
  const value={me:view(u),role,moderation:2,build:48,wallet:inventory(u),enrolled:registered(db.cup,String(u.id))};
  if(list&&role){
   value.vega=db.helper||'';
   value.list=members(db).map(x=>{
    const block=db.blocks[x.id],banned=live(block,now);
    return {...view(x),gems:fixedRole(u.id)?gemCount(x):undefined,online:!banned&&now-x.seen<60000,banned,until:banned?block.until:0,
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
   db.users[id]={id,name,salt,hash,version:2,tag:'',skin:0,best:0,ips:[],devs:[],seen:0};start(db.users[id])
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
  if(item==='bundle'&&sku==='football-beta'){ids=football48;price=footPrice48}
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
  u.name=n;return reply()
 }
 if(!role)fail(403,'Sem permissão.');
 if(action==='list')return reply(true);
 if(action==='grant'&&body.id===''){
  if(role!=='owner')fail(403,'Somente o OWNER pode alterar o acesso.');
  db.helper='';return reply(true)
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
  if(role!=='owner'||fixedRole(id)||live(db.blocks[id],now)||x.name.trim().toLowerCase()!=='vega')fail(403,'Sem permissão para conceder este acesso.');
  db.helper=id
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
 const store=getStore({name:'tumble-v2',consistency:'strong'});
 for(let attempt=0;attempt<8;attempt++){
  const old=await read48(store,'db');if(!old?.data)return {updated:false,reason:'database-empty'};
  const db=old.data;prepare(db);const now=Date.now(),c=db.cup;
  if(c?.v!==41||c.stage==='done')return {updated:false,reason:'no-active-tournament'};
  migrateCup41(c,now);
  const before=JSON.stringify([c.stage,c.num,c.scheduleError||'',c.matches.map(m=>[m.win,m.starts,m.checkinEnds,m.countdownAt,m.seats])]);
  advance(db,c,now);
  if(c.stage==='lobby'&&now>=c.startAt){
   try{startCup41(c,db,now);delete c.scheduleError}
   catch(e){c.scheduleError=String(e?.message||'Não foi possível iniciar o torneio.').slice(0,180)}
  }
  const after=JSON.stringify([c.stage,c.num,c.scheduleError||'',c.matches.map(m=>[m.win,m.starts,m.checkinEnds,m.countdownAt,m.seats])]);
  if(before===after)return {updated:false,reason:'not-due',stage:c.stage};
  const saved=await write48(store,'db',db,{onlyIfMatch:old.etag});
  if(saved.modified)return {updated:true,stage:db.cup?.stage||'none'}
  await new Promise(resolve=>setTimeout(resolve,12+attempt*17));
 }
 throw new Error('Não foi possível atualizar o torneio agendado após várias tentativas.');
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
  const store=getStore({name:'tumble-v2',consistency:'strong'});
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
    const stamp=c=>c?.v===41?[c.id,c.stage,c.num,c.scheduleError||'',c.matches.filter(x=>x.key).map(m=>JSON.stringify([m.win,m.driver,m.seats])).join('+')].join('/') :'';
    const prior=check&&stamp(db.cup);
    out=await run(db,body,who,cookies,store);
    if(check&&stamp(db.cup)===prior)return send(out)
   }
   const w=await write48(store,'db',db,old?{onlyIfMatch:old.etag}:{onlyIfNew:true});
   if(w.modified)return send(out,out.status||200);
   await new Promise(r=>setTimeout(r,randomInt(4,18)*(i+1)))
  }
  fail(503,'Servidor ocupado. Tente novamente.')
 }catch(e){
  if(e.expose)return send({error:e.message,code:e.code},e.status,false);
  return send({error:'O servidor não conseguiu concluir o pedido. Tente novamente.'},500,false)
 }
};
