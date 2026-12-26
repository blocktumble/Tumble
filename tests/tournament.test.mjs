import assert from 'node:assert/strict';
import {tournamentTest41 as t} from '../game.mjs';
const now=Date.now();
function make(idsA=['111111'],idsB=['222222'],size=1){
 const c={v:41,size,groups:2,cap:8,matchesPerGroup:1,stage:'r1',stageLabel:'Rodada 1',num:1,teams:[{n:0,ids:idsA.slice(),pts:0,w:0,l:0,ko:0,diff:0,rank:1},{n:1,ids:idsB.slice(),pts:0,w:0,l:0,ko:0,diff:0,rank:2}],people:{},withdrawn:{},matches:[],history:[],knockoutStages:[{key:'r1',teams:2}],placements:{},payouts:[],prize:0,ids:[...idsA,...idsB],slot:{},log:{}};
 for(const id of [...idsA,...idsB]){c.people[id]={id,name:id};c.slot[id]=idsA.includes(id)?0:1}
 const m=t.newMatch41(c,0,1,now);c.matches=[m];
 const db={users:Object.fromEntries([...idsA,...idsB].map(id=>[id,{id,name:id,gems:0}])),blocks:{},cupHistory:[]};
 return {c,m,db};
}
{
 const {c,m,db}=make();t.advance(db,c,now+180001);
 assert.equal(m.doubleWO,true);assert.equal(c.stage,'done');assert.equal(c.champ,null);
}
{
 const {c,m,db}=make();m.ready['111111']=true;t.advance(db,c,now+180001);
 assert.equal(c.stage,'done');assert.equal(c.champ,0);
}
{
 const {c,m,db}=make();m.ready['111111']=true;m.ready['222222']=true;t.advance(db,c,now+1000);
 assert.equal(c.stage,'r1');assert.equal(m.countdownAt,now+6000);
 t.advance(db,c,now+6001);assert.equal(m.win,null);
}
{
 const {c,m,db}=make(['111111','111112'],['222222','222223'],2);m.ready['111111']=true;m.ready['222222']=true;m.ready['222223']=true;t.advance(db,c,now+180001);
 assert.equal(c.stage,'done');assert.equal(c.champ,1);
}
{
 const {c,m,db}=make();c.stage='groups';c.groups=1;c.cap=8;c.matchesPerGroup=2;c.qualify=2;c.num=1;c.draw=[Array.from({length:8},(_,i)=>i)];
 c.teams=Array.from({length:8},(_,n)=>({n,ids:n<2?[n===0?'111111':'222222']:[],pts:0,w:0,l:0,ko:0,diff:0,rank:n}));
 c.people={'111111':{id:'111111',name:'A'},'222222':{id:'222222',name:'B'}};c.slot={'111111':0,'222222':1};
 const match=t.newMatch41(c,0,1,now);c.matches=[match];t.advance(db,c,now+180001);
 assert.equal(c.eliminated?.['111111'],undefined);assert.equal(c.eliminated?.['222222'],undefined);
}
assert.deepEqual(t.knockoutPlan(17).map(x=>x.label),['Rodada 1','Oitavas','Quartas','Semifinais','Grande final']);
console.log('Tournament tests passed: double W.O., single-side W.O., 5s countdown, team confirmation, group double-W.O. and 17-player bracket.');
