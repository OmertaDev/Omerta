import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE MENTOR (omerta-first-contact-and-events-design.md, MOVE 1) — the positive first interaction.
import { GameError, gainRespect, notify, notifyOnce } from './game.ts';
import { MENTOR, MENTOR_GRADUATE_BONUS, mentorRankOf, levelOf, usd , coolLeft, coolWait, nerveCapOf, ladderFx, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { seekingMentorNewcomers } from './optin-directory.ts';
import { requireKnownPlayer } from './playerintel.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';

const MENTOR_GRADUATION_LVL = MENTOR.MILESTONES.find((m: { graduate?: boolean; lvl: number }) => m.graduate)?.lvl ?? 20;

function assertMentorState(ch: CharacterRecord, label: string) {
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${label} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${label}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Surface from the safehouse before you ${label}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${label} while in protective custody.`);
}

async function sharedFamilyOrCrewScope(
  client: PoolClientLike,
  mentorAccountId: string,
  protegeAccountId: string,
): Promise<'family' | 'crew' | null> {
  const sharedGang = (await client.query<{ gang_id: string }>(
    `SELECT gm1.gang_id
       FROM gang_members gm1
       JOIN characters c1 ON c1.id = gm1.character_id AND c1.alive
       JOIN gang_members gm2 ON gm2.gang_id = gm1.gang_id
       JOIN characters c2 ON c2.id = gm2.character_id AND c2.alive
      WHERE c1.account_id=$1 AND c2.account_id=$2
      LIMIT 1`,
    [mentorAccountId, protegeAccountId],
  )).rows[0];
  if (sharedGang?.gang_id) return 'family';
  const sharedCrew = (await client.query<{ crew_id: string }>(
    `SELECT cm1.crew_id
       FROM crew_members cm1
       JOIN crew_members cm2 ON cm2.crew_id = cm1.crew_id
      WHERE cm1.account_id=$1 AND cm2.account_id=$2
      LIMIT 1`,
    [mentorAccountId, protegeAccountId],
  )).rows[0];
  if (sharedCrew?.crew_id) return 'crew';
  return null;
}

async function maybeAwardMentorRecruitBonus(
  client: PoolClientLike,
  mentorAccountId: string,
  protegeAccountId: string,
  protegeName: string,
  opts: { mentorCh?: CharacterRecord; mentorH?: ActionContext } = {},
): Promise<{ respect: number; scope: 'family' | 'crew' } | null> {
  if (!mentorAccountId || !protegeAccountId || mentorAccountId === protegeAccountId) return null;
  const scope = await sharedFamilyOrCrewScope(client, mentorAccountId, protegeAccountId);
  if (!scope) return null;
  const mentorChar = opts.mentorCh
    ? { id: String(opts.mentorCh.id) }
    : (await client.query<{ id: string }>(
        `SELECT c.id FROM characters c
           JOIN account_persistent ap ON ap.account_id = c.account_id
          WHERE c.account_id=$1 AND c.alive AND NOT c.is_npc AND NOT ap.agent_flag
          LIMIT 1`,
        [mentorAccountId],
      )).rows[0];
  if (!mentorChar?.id) return null;
  const claimed = await takeAccountDailyClaim(client, mentorAccountId, 0, 'mentor_family_recruit', protegeAccountId);
  if (!claimed) return null;
  const baseRep: number = MENTOR_GRADUATE_BONUS.FAMILY_RECRUIT_RESPECT;
  let awarded: number = baseRep;
  if (opts.mentorCh && opts.mentorH) {
    awarded = gainRespect(opts.mentorH, opts.mentorCh, baseRep);
  } else {
    const updM = (await client.query(
      'UPDATE characters SET respect = respect + $2 WHERE id=$1 AND alive RETURNING id, alive, respect',
      [mentorChar.id, baseRep],
    )).rows[0];
    if (updM) await recordDeedBenefitEligibility(client, updM);
  }
  await notify(client, mentorChar.id, 'mentor_recruit_bonus', {
    protege: protegeName,
    respect: awarded,
    scope,
  }).catch(() => {});
  return { respect: awarded, scope };
}

const lvlOf = (respect: DomainValue) => levelOf(Number(respect));
async function whoIs(client: PoolClientLike, charId: DomainValue) {
  const r = (await client.query(
    `SELECT c.account_id, c.name, c.respect, c.is_npc, c.seeking_mentor, c.seeking_mentor_at, a.agent_flag
       FROM characters c JOIN account_persistent a ON a.account_id=c.account_id
      WHERE c.id=$1 AND c.alive`, [charId])).rows[0];
  return r
    ? {
        account_id: r.account_id,
        name: r.name,
        respect: r.respect,
        seeking_mentor: !!r.seeking_mentor,
        seeking_mentor_at: r.seeking_mentor_at,
        human: !r.is_npc && !r.agent_flag,
      }
    : null;
}
const hasMentor = async (client: PoolClientLike, acct: DomainValue) =>
  !!(await client.query('SELECT 1 FROM mentorships WHERE protege_account=$1', [acct])).rows[0];

// ── SEEKING A MENTOR — the newcomer flags they're open to a wing (the LFG pattern: a boolean + a
export async function seekMentor(ch: CharacterRecord, on: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMentorState(ch, 'seek a mentor');
  if (h?.acct?.agent_flag || ch.is_npc) throw new GameError('no', 'Not available.');
  if (lvlOf(ch.respect) > MENTOR.PROTEGE_MAX_LVL) throw new GameError('too_high', `Only players level ${MENTOR.PROTEGE_MAX_LVL} and under can seek a mentor.`);
  if (await hasMentor(client, ch.account_id)) throw new GameError('have_mentor', 'You already have a mentor.');
  const flag = !!on;
  await client.query('UPDATE characters SET seeking_mentor=$2, seeking_mentor_at = CASE WHEN $2 THEN now() ELSE seeking_mentor_at END WHERE id=$1', [ch.id, flag]);
  return { ok: true, mentor: flag ? 'seeking' : 'not_seeking', seeking: flag };
}

// ── OFFER TO MENTOR — a veteran puts a word in for a specific newcomer. A pending offer row (the
export async function offerMentor(ch: CharacterRecord, targetCharId: DomainValue, client: PoolClientLike, _h: ActionContext) {
  assertMentorState(ch, 'offer mentorship');
  if (lvlOf(ch.respect) < MENTOR.MIN_LVL) throw new GameError('level', `You must be level ${MENTOR.MIN_LVL} to take on a protégé.`);
  const me = await whoIs(client, ch.id);
  if (!me || !me.human) throw new GameError('no', 'Not available.');   // agents don't mentor
  const t = await whoIs(client, targetCharId);
  if (t && t.account_id === ch.account_id) throw new GameError('self', "You can't mentor yourself.");
  const seekingNow = Boolean(
    t?.seeking_mentor
    && t.seeking_mentor_at
    && Date.now() - new Date(t.seeking_mentor_at).getTime() < MENTOR.SEEKING_TTL_MS,
  );
  if (!seekingNow) await requireKnownPlayer(client, ch, targetCharId);
  if (!t) throw new GameError('gone', 'No such player.');
  if (!t.human) throw new GameError('not_human', 'You can only mentor a real newcomer.');
  if (lvlOf(t.respect) > MENTOR.PROTEGE_MAX_LVL) throw new GameError('too_high', `${t.name} is past level ${MENTOR.PROTEGE_MAX_LVL} — no longer a newcomer.`);
  if (await hasMentor(client, t.account_id)) throw new GameError('taken', `${t.name} already has a mentor.`);
  const active = Number((await client.query('SELECT COUNT(*) n FROM mentorships WHERE mentor_account=$1 AND NOT graduated', [ch.account_id])).rows[0].n);
  if (active >= MENTOR.ACTIVE_MAX) throw new GameError('full', `You already have ${MENTOR.ACTIVE_MAX} protégés under your wing.`);
  const offerCutoff = new Date(Date.now() - MENTOR.OFFER_TTL_MS);
  await client.query(
    `INSERT INTO mentor_offers (mentor_account, protege_account, from_name) VALUES ($1,$2,$3)
     ON CONFLICT (mentor_account, protege_account) DO UPDATE
       SET from_name = EXCLUDED.from_name, at = now()
     WHERE mentor_offers.at <= $4`,
    [ch.account_id, t.account_id, ch.name, offerCutoff],
  );
  await notifyOnce(client, targetCharId, 'mentor_offer', { from: ch.name }).catch(() => {});
  return { ok: true, mentor: 'offered', to: t.name };
}

export async function acceptMentor(ch: CharacterRecord, mentorCharId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMentorState(ch, 'accept a mentor');
  if (h?.acct?.agent_flag || ch.is_npc) throw new GameError('no', 'Not available.');
  if (await hasMentor(client, ch.account_id)) throw new GameError('have_mentor', 'You already have a mentor.');
  if (lvlOf(ch.respect) > MENTOR.PROTEGE_MAX_LVL) throw new GameError('too_high', 'You are past the newcomer window.');
  const m = await whoIs(client, mentorCharId);
  if (!m) throw new GameError('gone', 'That mentor is no longer around.');
  if (m.account_id === ch.account_id) throw new GameError('self', "You can't mentor yourself.");
  if (!m.human) throw new GameError('no', 'Not available.');
  // Serialize concurrent acceptMentor calls for the same mentor via mentor_offers lock (domain table, canonical lock order)
  await client.query('SELECT protege_account FROM mentor_offers WHERE mentor_account=$1 ORDER BY protege_account FOR UPDATE', [m.account_id]);
  const offerCutoff = new Date(Date.now() - MENTOR.OFFER_TTL_MS);
  const offer = (await client.query(
    'SELECT 1 FROM mentor_offers WHERE mentor_account=$1 AND protege_account=$2 AND at > $3',
    [m.account_id, ch.account_id, offerCutoff],
  )).rows[0];
  if (!offer) throw new GameError('no_offer', 'They have to offer first.');
  const activeCount = Number((await client.query('SELECT COUNT(*) n FROM mentorships WHERE mentor_account=$1 AND NOT graduated', [m.account_id])).rows[0].n);
  if (activeCount >= MENTOR.ACTIVE_MAX) {
    throw new GameError('full', `${m.name} already has ${MENTOR.ACTIVE_MAX} protégés under their wing.`);
  }
  if (lvlOf(m.respect) < MENTOR.MIN_LVL) {
    throw new GameError('level', 'That mentor is no longer eligible to take a protégé.');
  }
  const ins = await client.query('INSERT INTO mentorships (protege_account, mentor_account) VALUES ($1,$2) ON CONFLICT (protege_account) DO NOTHING RETURNING protege_account', [ch.account_id, m.account_id]);
  if (!ins.rows[0]) throw new GameError('have_mentor', 'You already have a mentor.');
  await client.query('DELETE FROM mentor_offers WHERE protege_account=$1', [ch.account_id]);   // all pending offers void
  await client.query('UPDATE characters SET seeking_mentor=false WHERE id=$1', [ch.id]);
  const ms = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [m.account_id])).rows[0];
  if (ms) await notify(client, ms.id, 'mentor_accepted', { protege: ch.name });
  return { ok: true, mentor: m.name };
}

export async function claimMentor(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertMentorState(ch, 'claim mentor milestones');
  const ms = (await client.query('SELECT * FROM mentorships WHERE protege_account=$1 FOR UPDATE', [ch.account_id])).rows[0];
  if (!ms) throw new GameError('no_mentor', 'You have no mentor.');
  if (h?.acct?.agent_flag) throw new GameError('agent', 'Machines do not draw a newcomer\'s stake.');
  const lvl = lvlOf(ch.respect);
  let mask = Number(ms.claimed_mask), cash = 0, graduated = false;
  const hit: number[] = [];
  for (let i = 0; i < MENTOR.MILESTONES.length; i++) {
    const mDef = MENTOR.MILESTONES[i];
    if (lvl < mDef.lvl || (mask & (1 << i))) continue;   // not reached, or already claimed
    mask |= (1 << i);
    cash += mDef.cash;
    hit.push(mDef.lvl);
    if (mDef.graduate && !ms.graduated) graduated = true;
  }
  const postGradHit: number[] = [];
  let postGradRespect = 0;
  for (const pm of MENTOR_GRADUATE_BONUS.POST_GRAD_MILESTONES) {
    if (lvl < pm.lvl) continue;
    const claimedPg = await takeAccountDailyClaim(client, String(ch.account_id), 0, 'mentor_postgrad', String(pm.lvl));
    if (!claimedPg) continue;
    postGradHit.push(pm.lvl);
    postGradRespect += pm.respect;
  }
  const isGraduated = Boolean(ms.graduated) || graduated || lvl >= MENTOR_GRADUATION_LVL;
  const recruitBonus = isGraduated
    ? await maybeAwardMentorRecruitBonus(
        client,
        String(ms.mentor_account),
        String(ch.account_id),
        String(ch.name || ''),
      )
    : null;
  if (!hit.length && !postGradHit.length && !recruitBonus) {
    throw new GameError('nothing', 'Nothing to claim yet — keep climbing.');
  }
  if (cash > 0) {
    ch.cash = Number(ch.cash) + cash;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: 'mentor:protege' });
    if (!h?.acct?.agent_flag) {
      const mentorChar = (await client.query(
        `SELECT c.id FROM characters c
           JOIN account_persistent ap ON ap.account_id = c.account_id
          WHERE c.account_id=$1 AND c.alive AND NOT c.is_npc AND NOT ap.agent_flag
          LIMIT 1`,
        [ms.mentor_account],
      )).rows[0];
      const mentorBonus = Math.floor(cash * 0.25);
      const mentorRespect = 10 * hit.length;
      if (mentorChar && mentorChar.id !== ch.id && mentorBonus > 0) {
        const paidM = await client.query(
          'UPDATE characters SET cash = cash + $2, respect = respect + $3 WHERE id=$1 AND alive RETURNING id, alive, respect',
          [mentorChar.id, mentorBonus, mentorRespect],
        );
        if (paidM.rowCount) {
          await recordDeedBenefitEligibility(client, paidM.rows[0]);
          await h.ledger(client, {
            characterId: mentorChar.id,
            currency: 'cash',
            amount: mentorBonus,
            reason: 'mentor:kickback',
            counterparty: ch.id,
          });
        }
      }
    }
  }
  let postGradRespectGained = 0;
  if (postGradRespect > 0) {
    postGradRespectGained = gainRespect(h, ch, postGradRespect);
    const mentorChar = (await client.query<{ id: string }>(
      `SELECT c.id FROM characters c
         JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.account_id=$1 AND c.alive AND NOT c.is_npc AND NOT ap.agent_flag
        LIMIT 1`,
      [ms.mentor_account],
    )).rows[0];
    if (mentorChar && mentorChar.id !== ch.id) {
      const updPgM = (await client.query(
        'UPDATE characters SET respect = respect + $2 WHERE id=$1 AND alive RETURNING id, alive, respect',
        [mentorChar.id, postGradRespect],
      )).rows[0];
      if (updPgM) await recordDeedBenefitEligibility(client, updPgM);
      await notify(client, mentorChar.id, 'protege_milestone', { protege: ch.name, lvl: Math.max(...postGradHit), respect: postGradRespect }).catch(() => {});
    }
  }
  if (hit.length) {
    await client.query('UPDATE mentorships SET claimed_mask=$2, graduated = graduated OR $3 WHERE protege_account=$1', [ch.account_id, mask, graduated]);
    if (graduated) {
      await client.query('UPDATE account_persistent SET proteges_raised = proteges_raised + 1 WHERE account_id=$1', [ms.mentor_account]);
      const mch = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [ms.mentor_account])).rows[0];
      if (mch) await notify(client, mch.id, 'protege_graduated', { protege: ch.name }).catch(() => {});
    } else {
      const mch = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [ms.mentor_account])).rows[0];
      if (mch && hit.length) await notify(client, mch.id, 'protege_milestone', { protege: ch.name, lvl: Math.max(...hit) }).catch(() => {});
    }
  }
  return {
    ok: true,
    cash,
    milestones: [...hit, ...postGradHit],
    graduated,
    ...(postGradHit.length ? { postGradMilestones: postGradHit, respectGained: postGradRespectGained } : {}),
    ...(recruitBonus ? { familyRecruitBonus: recruitBonus } : {}),
  };
}

export async function mentorGift(ch: CharacterRecord, protege: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMentorState(ch, 'send a care package');
  if (h?.acct?.agent_flag || ch.is_npc) throw new GameError('no', 'Not available.');
  if (h?.victimAcct?.agent_flag || protege.is_npc) throw new GameError('not_human', 'You can only send a care package to a real protégé.');
  if (jailed(protege) || hospitalized(protege) || safeHoused(protege) || witproActive(protege)) {
    throw new GameError('unavailable', `${protege.name} cannot receive a care package right now.`);
  }
  const ms = (await client.query('SELECT * FROM mentorships WHERE mentor_account=$1 AND protege_account=$2 FOR UPDATE',
    [ch.account_id, protege.account_id])).rows[0];
  if (!ms) throw new GameError('not_mentor', "They're not your protégé.");
  if (ms.graduated || lvlOf(protege.respect) >= MENTOR_GRADUATION_LVL) {
    throw new GameError('graduated', `${protege.name} has graduated — they're on their own now.`);
  }
  const giftCool = coolLeft(new Date(ms.gift_at).getTime() + MENTOR.GIFT_CD_MS);
  if (giftCool) throw new GameError('cooldown', `You sent a care package recently — one a day, ${coolWait(giftCool)} to go.`, { cooldownSeconds: giftCool });
  const amt = MENTOR.GIFT_CASH;
  if (Number(ch.cash) < amt) throw new GameError('cash', `A care package is ${usd(amt)}.`);
  ch.cash = Number(ch.cash) - amt;
  protege.cash = Number(protege.cash) + amt;
  const pLvl = lvlOf(protege.respect);
  const maxN = nerveCapOf(pLvl, h?.victimOwned?.disciplines, ladderFx(h?.victimAcct, 'nerve'))
    + (h?.victimOwned?.curator100?.has?.('crimes') ? 2 : 0);
  const nerveBefore = Number(protege.nerve || 0);
  const nextNerve = Math.max(nerveBefore, Math.min(maxN, nerveBefore + 10));
  const nerveRestored = Math.max(0, Math.round(nextNerve - nerveBefore));
  protege.nerve = nextNerve;
  await client.query('UPDATE characters SET nerve=$2 WHERE id=$1', [protege.id, nextNerve]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'mentor:gift', counterparty: protege.id });
  await h.ledger(client, { characterId: protege.id, currency: 'cash', amount: amt, reason: 'mentor:gift', counterparty: ch.id });
  await client.query('UPDATE mentorships SET gift_at=now() WHERE mentor_account=$1 AND protege_account=$2', [ch.account_id, protege.account_id]);
  await notify(client, protege.id, 'mentor_gift', { from: ch.name, amount: amt }).catch(() => {});
  return { ok: true, gifted: amt, to: protege.name, nerveRestored };
}

export async function mentorWelcome(ch: CharacterRecord, protege: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMentorState(ch, 'send a welcome envelope');
  if (h?.acct?.agent_flag || ch.is_npc) throw new GameError('no', 'Not available.');
  if (h?.victimAcct?.agent_flag || protege.is_npc) throw new GameError('not_human', 'You can only welcome a real protégé.');
  if (jailed(protege) || hospitalized(protege) || safeHoused(protege) || witproActive(protege)) {
    throw new GameError('unavailable', `${protege.name} cannot receive a welcome envelope right now.`);
  }
  const ms = (await client.query('SELECT * FROM mentorships WHERE mentor_account=$1 AND protege_account=$2 FOR UPDATE',
    [ch.account_id, protege.account_id])).rows[0];
  if (!ms) throw new GameError('not_mentor', "They're not your protégé.");
  if (ms.graduated || lvlOf(protege.respect) >= MENTOR_GRADUATION_LVL) {
    throw new GameError('graduated', `${protege.name} has graduated — they're on their own now.`);
  }
  if (ms.welcome_at) throw new GameError('already', `You already sent ${protege.name} a welcome envelope.`);
  const amt = MENTOR.WELCOME_CASH;
  if (Number(ch.cash) < amt) throw new GameError('cash', `A welcome envelope is ${usd(amt)}.`);
  ch.cash = Number(ch.cash) - amt;
  protege.cash = Number(protege.cash) + amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'mentor:welcome', counterparty: protege.id });
  await h.ledger(client, { characterId: protege.id, currency: 'cash', amount: amt, reason: 'mentor:welcome', counterparty: ch.id });
  const respect = gainRespect(h, ch, MENTOR.WELCOME_RESPECT);
  await client.query('UPDATE mentorships SET welcome_at=now() WHERE mentor_account=$1 AND protege_account=$2', [ch.account_id, protege.account_id]);
  await notify(client, protege.id, 'mentor_welcome', { from: ch.name, amount: amt }).catch(() => {});
  return { ok: true, welcomed: amt, to: protege.name, respect };
}

export async function alertMentor(client: PoolClientLike, protegeAccount: DomainValue, protegeName: DomainValue, aggressorName: DomainValue, what: DomainValue) {
  const run = async () => {
    const m = (await client.query(
      `SELECT c.id FROM mentorships ms JOIN characters c ON c.account_id=ms.mentor_account AND c.alive
        WHERE ms.protege_account=$1`, [protegeAccount])).rows[0];
    if (m) await notify(client, m.id, 'protege_attacked', { protege: protegeName, from: aggressorName, what });
  };
  try {
    let sp = true;
    try { await client.query('SAVEPOINT mentor_alert'); } catch { sp = false; }
    if (!sp) { await run(); return; }
    try { await run(); await client.query('RELEASE SAVEPOINT mentor_alert'); }
    catch { await client.query('ROLLBACK TO SAVEPOINT mentor_alert').catch(() => {}); }
  } catch { /* an alert must never break the strike */ }
}

export async function mentorBoard(ch: CharacterRecord, client: PoolClientLike) {
  const acct = ch.account_id, lvl = lvlOf(ch.respect);
  const mine = (await client.query(
    `SELECT m.mentor_account, m.claimed_mask, m.graduated, c.id AS char_id, c.name, c.respect, ap.proteges_raised
       FROM mentorships m
       LEFT JOIN characters c ON c.account_id=m.mentor_account AND c.alive
       LEFT JOIN account_persistent ap ON ap.account_id=m.mentor_account
      WHERE m.protege_account=$1`, [acct])).rows[0];
  let claimable = 0;
  let postGradClaimable: number[] = [];
  if (mine) {
    const mask = Number(mine.claimed_mask);
    MENTOR.MILESTONES.forEach((mDef: DomainValue, i: DomainValue) => { if (lvl >= mDef.lvl && !(mask & (1 << i))) claimable += mDef.cash; });
    const pgClaimed = new Set(
      (await client.query<{ claim_id: string }>(
        "SELECT claim_id FROM account_daily_claims WHERE account_id=$1 AND day=0 AND scope='mentor_postgrad'",
        [acct],
      )).rows.map((r) => String(r.claim_id)),
    );
    postGradClaimable = MENTOR_GRADUATE_BONUS.POST_GRAD_MILESTONES
      .filter((pm) => lvl >= pm.lvl && !pgClaimed.has(String(pm.lvl)))
      .map((pm) => pm.lvl);
  }
  const mentor = mine ? {
    name: mine.name || 'a fallen mentor', charId: mine.char_id || null,
    rank: mentorRankOf(Number(mine.proteges_raised || 0)).name, graduated: !!mine.graduated, claimable,
    postGradClaimable,
  } : null;
  const recruitClaimedSet = new Set(
    (await client.query<{ claim_id: string }>(
      "SELECT claim_id FROM account_daily_claims WHERE account_id=$1 AND day=0 AND scope='mentor_family_recruit'",
      [acct],
    )).rows.map((r) => String(r.claim_id)),
  );
  const rawProteges = (await client.query(
    `SELECT c.id AS char_id, c.account_id AS protege_account, c.name, c.respect, m.graduated, m.gift_at, m.welcome_at
       FROM mentorships m JOIN characters c ON c.account_id=m.protege_account AND c.alive
      WHERE m.mentor_account=$1 ORDER BY m.started_at DESC LIMIT 24`, [acct])).rows;
  const proteges = await Promise.all(rawProteges.map(async (r: Record<string, unknown>) => {
    const pAcct = String(r.protege_account || '');
    const sharedScope = await sharedFamilyOrCrewScope(client, String(acct), pAcct);
    return {
      charId: r.char_id,
      name: r.name,
      level: lvlOf(r.respect),
      graduated: !!r.graduated || lvlOf(r.respect) >= MENTOR_GRADUATION_LVL,
      giftReady: !r.graduated && lvlOf(r.respect) < MENTOR_GRADUATION_LVL && (!r.gift_at || Date.now() - new Date(String(r.gift_at)).getTime() >= MENTOR.GIFT_CD_MS),
      welcomeReady: !r.graduated && lvlOf(r.respect) < MENTOR_GRADUATION_LVL && !r.welcome_at,
      inMyFamilyOrCrew: Boolean(sharedScope),
      recruitBonusClaimed: recruitClaimedSet.has(pAcct),
    };
  }));
  const offerCutoff = new Date(Date.now() - MENTOR.OFFER_TTL_MS);
  const offers = (await client.query(
    `SELECT o.from_name, o.mentor_account, c.id AS char_id, ap.proteges_raised
       FROM mentor_offers o
       LEFT JOIN characters c ON c.account_id=o.mentor_account AND c.alive
       LEFT JOIN account_persistent ap ON ap.account_id=o.mentor_account
      WHERE o.protege_account=$1 AND o.at > $2 ORDER BY o.at DESC LIMIT 12`, [acct, offerCutoff]))
    .rows.map((r: DomainValue) => ({ name: r.from_name, charId: r.char_id, rank: mentorRankOf(Number(r.proteges_raised || 0)).name }));
  const activeCount = Number((await client.query(
    'SELECT COUNT(*) n FROM mentorships WHERE mentor_account=$1 AND NOT graduated', [acct])).rows[0].n);
  const canMentor = lvl >= MENTOR.MIN_LVL && activeCount < MENTOR.ACTIVE_MAX;
  const seekingNewcomers = canMentor ? await seekingMentorNewcomers(client, ch) : [];
  return {
    me: {
      level: lvl,
      canSeek: !mine && lvl <= MENTOR.PROTEGE_MAX_LVL,
      seeking: !!ch.seeking_mentor,
      canMentor,
      atCap: activeCount >= MENTOR.ACTIVE_MAX,
      protegeMaxLvl: MENTOR.PROTEGE_MAX_LVL, minLvl: MENTOR.MIN_LVL, activeMax: MENTOR.ACTIVE_MAX,
      giftCash: MENTOR.GIFT_CASH, welcomeCash: MENTOR.WELCOME_CASH,
    },
    mentor, proteges, offers, seekingNewcomers,
    milestones: MENTOR.MILESTONES.map((m: DomainValue) => ({ lvl: m.lvl, cash: m.cash, graduate: !!m.graduate })),
    graduateBonus: {
      familyRecruitRespect: MENTOR_GRADUATE_BONUS.FAMILY_RECRUIT_RESPECT,
      postGradMilestones: MENTOR_GRADUATE_BONUS.POST_GRAD_MILESTONES.map((pm) => ({
        lvl: pm.lvl,
        title: pm.title,
        respect: pm.respect,
      })),
    },
  };
}

export async function mentorLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT ap.account_id, ap.proteges_raised, c.name
       FROM account_persistent ap
       LEFT JOIN characters c ON c.account_id=ap.account_id AND c.alive
      WHERE ap.proteges_raised > 0 AND NOT ap.agent_flag AND NOT ap.npc_flag
      ORDER BY ap.proteges_raised DESC LIMIT 25`)).rows;
  return rows.map((r: DomainValue) => ({ name: r.name || 'a retired don', raised: Number(r.proteges_raised), rank: mentorRankOf(Number(r.proteges_raised)).name }));
}

export async function sweepMentorOffers(pool: DbPool) {
  await pool.query(`DELETE FROM mentor_offers WHERE at < now() - ($1 || ' milliseconds')::interval`, [String(MENTOR.OFFER_TTL_MS)]).catch(() => {});
  await pool.query(`UPDATE characters SET seeking_mentor=false WHERE seeking_mentor AND seeking_mentor_at < now() - ($1 || ' milliseconds')::interval`, [String(MENTOR.SEEKING_TTL_MS)]).catch(() => {});
}
