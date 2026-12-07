import type { DomainValue } from './types.ts';
// ── src/emission.js — THE STREET WAGE, RETIRED (economy v3 step 1: kill the faucet) ──
import { GameError } from './game.ts';

export function wageBoard(..._rest: DomainValue[]) {
  throw new GameError('retired',
    'The game does not print $OMR. Every $OMR in the city was bought, or '
    + 'taken from somebody who bought it. Earn cash on the street, and take theirs.');
}
