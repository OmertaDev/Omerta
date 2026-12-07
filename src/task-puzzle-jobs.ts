import type { CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// Trusted adapters: callers supply only a public task selector, never occurrence keys.
import { GameError } from './game.ts';
import { CRIMES, dayOf } from './rules.ts';
import { issueTaskPuzzle, readTaskPuzzle } from './task-puzzles.ts';
import { crimeRequiresMinigame } from './crime-minigame.ts';

export const REQUIRED_PUZZLE_MISSIONS = Object.freeze(['m2', 'm11', 'm12']);
export const missionPuzzle = (id: DomainValue) => REQUIRED_PUZZLE_MISSIONS.includes(id)
  ? { required: true, scope: 'mission', targetId: id } : null;
export const hustlePuzzle = () => ({ required: true, scope: 'hustle', targetId: 'legwork', step: 1 });
export const crimePuzzle = (id: DomainValue) => ({ required: crimeRequiresMinigame(id), scope: 'crime', targetId: id, benefit: 'success_odds',
  kind: 'signal-lock', challengePath: `/v1/crimes/${id}/challenge` });
const invalid = () => { throw new GameError('task_puzzle_context', 'The task context is invalid. Reopen the task to recover.'); };

export async function taskPuzzleContext(ch: CharacterRecord, selector: DomainValue, client: PoolClientLike) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector) ||
    Object.keys(selector).sort().join(',') !== 'scope,targetId') invalid();
  const { scope, targetId } = selector;
  if (scope === 'mission' && REQUIRED_PUZZLE_MISSIONS.includes(targetId))
    return { scope, targetId, contextKey: 'once' };
  if (scope === 'hustle' && targetId === 'legwork') {
    const day = dayOf();
    const row = (await client.query('SELECT step FROM hustles WHERE character_id=$1 AND day=$2', [ch.id, day])).rows[0];
    if (!row || Number(row.step) < 1) throw new GameError('hustle_step', 'Meet the Hustle contact before opening the legwork puzzle.');
    return { scope, targetId, contextKey: `day:${day}:step:1` };
  }
  if (scope === 'crime' && CRIMES.some((crime: DomainValue) => crime.id === targetId)) {
    const row = (await client.query('SELECT crime_puzzle_revision FROM characters WHERE id=$1', [ch.id])).rows[0];
    if (!row) invalid();
    return { scope, targetId, contextKey: `attempt:${row.crime_puzzle_revision}` };
  }
  invalid();
}

export async function jobTaskPuzzle(ch: CharacterRecord, selector: DomainValue, client: PoolClientLike, issue = false) {
  const context = await taskPuzzleContext(ch, selector, client);
  return { puzzle: await (issue ? issueTaskPuzzle : readTaskPuzzle)(ch, context, client) };
}
