// GENESIS QUALIFICATION PASSPORT — pure read-only progress tracker for the 5-day player-tranche window.
//
// Reads server-accepted gameplay days from `activity_log` plus account wallet/mint readiness on `h.acct`.
// Strictly side-effect free so it rides cleanly inside `GET /v1/home` (`readCharacter` fast path refuses writes)
// and answers identically at its standalone route `GET /v1/qualification`.
import { dayOf } from './rules.js';

export const QUALIFICATION_WINDOW_DAYS = 5;

export const QUALIFICATION_TIERS = Object.freeze([
  Object.freeze({ daysLabel: 'Day 1', targetDays: 1, maxContributionEth: '0.5' }),
  Object.freeze({ daysLabel: 'Day 2', targetDays: 2, maxContributionEth: '1' }),
  Object.freeze({ daysLabel: 'Day 3', targetDays: 3, maxContributionEth: '2.5' }),
  Object.freeze({ daysLabel: 'Days 4–5', targetDays: 4, maxContributionEth: '5' }),
]);

export async function qualificationBoard(client, ch, h) {
  const acct = h?.acct || {};
  const accountId = h?.accountId || ch?.account_id;
  const rows = accountId
    ? (await client.query('SELECT day, n FROM activity_log WHERE account_id=$1', [accountId])).rows
    : [];

  const activeDaySet = new Set();
  for (const row of rows) {
    if (Number(row.n) > 0 && Number.isFinite(Number(row.day))) activeDaySet.add(Number(row.day));
  }

  const agentAccount = Boolean(acct.agent_flag || acct.npc_flag);
  const activeDays = activeDaySet.size;
  const qualifyingDays = agentAccount ? 0 : Math.min(QUALIFICATION_WINDOW_DAYS, activeDays);
  const playedToday = !agentAccount && activeDaySet.has(dayOf());
  const walletLinked = Boolean(acct.wallet_address);
  const characterMinted = Boolean(acct.minted);
  const mintCredits = Math.max(0, Math.floor(Number(acct.mint_credits || 0)));

  let currentCapEth = '0';
  let nextCapEth = null;
  let nextTierDays = null;
  if (!agentAccount) {
    for (const tier of QUALIFICATION_TIERS) {
      if (qualifyingDays >= tier.targetDays) {
        currentCapEth = tier.maxContributionEth;
      } else if (nextCapEth === null) {
        nextCapEth = tier.maxContributionEth;
        nextTierDays = tier.targetDays;
      }
    }
  }

  const statusTone = agentAccount
    ? 'agent'
    : (qualifyingDays >= 1 && walletLinked ? 'ready' : 'progress');
  const statusLabel = agentAccount
    ? 'Human accounts only'
    : qualifyingDays >= 1 && walletLinked
      ? `${currentCapEth} ETH cap tracked`
      : qualifyingDays >= 1
        ? `Link wallet · ${currentCapEth} ETH tier`
        : 'Play 1 UTC day to start';

  const remainingDays = nextTierDays === null ? 0 : Math.max(1, nextTierDays - qualifyingDays);
  const summary = agentAccount
    ? 'Autonomous and resident accounts do not accrue player-tranche purchase caps.'
    : nextCapEth && !walletLinked
      ? `Log server-accepted play across distinct UTC dates and link one wallet. Day ${nextTierDays} raises the proposed player-tranche cap to ${nextCapEth} ETH.`
      : nextCapEth
        ? `Wallet linked. Play on ${remainingDays} more distinct UTC ${remainingDays === 1 ? 'date' : 'dates'} to reach the ${nextCapEth} ETH cap.`
        : !walletLinked
          ? 'Top 5 ETH play-day tier recorded. Link your wallet so this account can be included when snapshot rules publish.'
          : 'Top 5 ETH play-day tier and wallet link recorded on this account.';

  const disclaimer = 'Prelaunch readiness tracker: counts distinct UTC dates with server-accepted gameplay toward the proposed 5-day player-tranche contribution cap (an optional right to participate under published rules, never free $OMR or a guaranteed allocation).';

  const tiers = QUALIFICATION_TIERS.map((tier) => ({
    daysLabel: tier.daysLabel,
    maxContributionEth: tier.maxContributionEth,
    reached: !agentAccount && qualifyingDays >= tier.targetDays,
  }));

  return {
    windowDays: QUALIFICATION_WINDOW_DAYS,
    qualifyingDays,
    playedToday,
    walletLinked,
    characterMinted,
    mintCredits,
    currentCapEth,
    nextCapEth,
    nextTierDays,
    statusTone,
    statusLabel,
    summary,
    disclaimer,
    tiers,
  };
}
