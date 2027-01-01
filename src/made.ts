import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE MADE MAN — the recurring $OMR subscription that buys STANDING (economy v3 step 5, design §5 i
import { GameError, bus } from './game.ts';
import { MADE, MADE_LADDER, ACCESS_STAKE, isMade, madeSeconds, inHole, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { queuePaymentReceipt } from './payment-receipts.ts';

async function setMadeUntil(client: PoolClientLike, h: ActionContext, until: DomainValue) {
  await client.query('UPDATE account_persistent SET made_until=$2 WHERE account_id=$1', [h.accountId, until]);
  h.acct.made_until = until;
}

export async function payDues(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You can't be made from solitary.");
  if (jailed(ch)) throw new GameError('jailed', "You can't be made from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp', "You can't be made from a hospital bed.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before paying Made Man dues.');
  if (witproActive(ch)) throw new GameError('witpro', "You can't be made under witness protection.");
  const now = Date.now();
  const from = isMade(h.acct, now) ? new Date(h.acct.made_until).getTime() : now;
  await spendOmr(client, h, MADE.OMR, 'made:dues');
  const until = new Date(from + MADE.MS);
  await setMadeUntil(client, h, until);
  await h.track(client, ch.account_id, 'made_dues', { omr: MADE.OMR });
  await queuePaymentReceipt(client, h.accountId, { kind: 'made', amount: MADE.OMR, durationSeconds: MADE.MS / 1000 });
  bus.emit('me', { account: h.accountId, type: 'made' });
  return { ok: true, omr: MADE.OMR, made: true, madeSeconds: madeSeconds(h.acct, now),
    until: until.toISOString(),
    message: from > now ? 'Another thirty days on the book.' : "You're made. The room knows your name." };
}

export function madeBoard(ch: CharacterRecord, h: ActionContext) {
  const now = Date.now();
  return {
    made: isMade(h.acct, now),
    madeSeconds: madeSeconds(h.acct, now),
    dues: MADE.OMR,
    days: Math.round(MADE.MS / 86400000),
    omr: Number(h.acct.omr || 0),
    opens: [
      { id: 'badge', what: 'The badge', note: 'Your name reads MADE everywhere it is shown.' },
      { id: 'estate', what: `The upper compound (tier ${MADE.ESTATE_TIER} and above)`,
        note: 'The Country Estate and beyond are for men with standing.' },
      { id: 'upkeep', what: 'The pad pays itself', note: 'Your fronts settle their own cash upkeep when you touch them — the same money, one less thing to remember.' },
      { id: 'speakeasy', what: 'A house of your own', note: 'Only a made man opens a club.' },
      { id: 'table', what: 'The high-stakes room',
        note: `With ${ACCESS_STAKE.HIGH_OMR} $OMR staked. Bigger limits at the same odds — a faster way to lose it, not a better one.` },
      { id: 'ladder', what: `${MADE_LADDER.MADE_RUNGS} rung up the ladder`,
        note: 'The ladder runs on $OMR you HOLD. Dues climb it — they never raise its ceiling.' },
    ],
    ceiling: { topRung: MADE_LADDER.RUNGS[MADE_LADDER.RUNGS.length - 1].min,
      note: `Everything dues unlock has a ceiling, and holding ${MADE_LADDER.RUNGS[MADE_LADDER.RUNGS.length - 1].min} $OMR reaches it without paying a subscription.` },
    buysPower: 'Dues buy standing, access and a rung on the ladder. There IS a ceiling and it is reachable without paying — and nothing on the ladder helps you fight. A free man runs the whole city, and can still hunt you for your $OMR.',
  };
}
