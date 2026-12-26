import {tickScheduledTournament} from './game.mjs';
export const config={schedule:'* * * * *'};
export default async()=>{
 try{
  const result=await tickScheduledTournament();
  return new Response(JSON.stringify(result),{status:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}})
 }catch{
  return new Response(JSON.stringify({error:'Tournament scheduler failed'}),{status:500,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}})
 }
};
