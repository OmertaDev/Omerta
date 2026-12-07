import type { DomainValue } from './types.ts';
// ── src/portfolio.js — THE PORTFOLIO, RETIRED (D11, founder-directed 2026-08-05) ──
import { GameError } from './game.ts';

const gone = () => {
  throw new GameError('retired',
    'The city sells no shares. Your $OMR works at the Window, the Vault, the stake ladder and the Made Man.');
};

export async function nameDynasty(..._rest: DomainValue[]) { gone(); }
export async function nameFamilyDynasty(..._rest: DomainValue[]) { gone(); }
export async function invest(..._rest: DomainValue[]) { gone(); }
export async function familyInvest(..._rest: DomainValue[]) { gone(); }
export async function claimDividend(..._rest: DomainValue[]) { gone(); }        // retired earlier (tokenomics v2 step 2)
export async function claimFamilyDividend(..._rest: DomainValue[]) { gone(); }
export async function portfolioBoard(..._rest: DomainValue[]) { gone(); }
export async function portfolioLeaderboard(..._rest: DomainValue[]) { gone(); }
export async function familyPortfolioLeaderboard(..._rest: DomainValue[]) { gone(); }
