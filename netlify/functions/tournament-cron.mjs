import {tickScheduledTournament} from './game.mjs';

export default async () => {
  const result = await tickScheduledTournament();
  return new Response(JSON.stringify(result), {
    headers: {'content-type': 'application/json; charset=utf-8'}
  });
};
