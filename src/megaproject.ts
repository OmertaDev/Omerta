import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE MEGAPROJECT (founder pick #1 — the WoW Ahn'Qiraj-gate server event, design
import { GameError, bumpMastery, bus, notify } from './game.ts';
import { recordEventResult } from './events.ts';
import { spendOmr } from './vanity.ts';
import { consumeMaterial, consumeSteelMaterial, isSteelMaterialTemplate } from './items.ts';
import { assertNoPendingTruceOffer } from './social/shared.ts';
import { MEGAPROJECT, megaMonumentAt, megaTierOf, builderRankOf, GOODS, dayOf, jailed, hospitalized, safeHoused, witproActive, usd, hasMasteryUnlock } from './rules.ts';

const MEGAPROJECT_MASTERY_MIN_VALUE = 25_000;
const MEGAPROJECT_MASTERY_DAILY_CAP = 10;

function parseStrictIntAmount(raw: unknown): number {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '') return NaN;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isSafeInteger(n) ? n : NaN;
}

async function maybeBumpMegaprojectMastery(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, value: number) {
  if (!(value >= MEGAPROJECT_MASTERY_MIN_VALUE)) return;
  const day = dayOf();
  const used = Number((await client.query(
    "SELECT COUNT(*)::int AS n FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='megaproject_mastery'",
    [ch.account_id, day],
  )).rows[0]?.n || 0);
  if (used >= MEGAPROJECT_MASTERY_DAILY_CAP) return;
  const ins = await client.query(
    `INSERT INTO account_daily_claims (account_id, day, scope, claim_id)
     VALUES ($1, $2, 'megaproject_mastery', $3)
     ON CONFLICT (account_id, day, scope, claim_id) DO NOTHING
     RETURNING claim_id`,
    [ch.account_id, day, String(used)],
  );
  if (!ins.rowCount) return;
  await bumpMastery(client, h, ch, 'syndicate', 'megaproject');
}

export const MEGAPROJECT_MATERIAL_RATES: Readonly<Record<string, { name: string; value: number }>> = Object.freeze({
  'mat:scrap_steel': { name: 'Scrap Steel', value: 1500 },
  'material:salvaged_steel': { name: 'Salvaged Steel', value: 1500 },
  'mat:wire': { name: 'Copper Wire', value: 2000 },
  'mat:salvage_parts': { name: 'Salvage Parts', value: 2500 },
  'material:hardened_steel': { name: 'Hardened Steel', value: 5000 },
});

const round6 = (x: DomainValue) => Math.round(Number(x) * 1e6) / 1e6;

async function completedCount(client: PoolClientLike) {
  return Number((await client.query(`SELECT COUNT(*) c FROM megaprojects WHERE status='complete'`)).rows[0].c);
}

async function lockProject(client: PoolClientLike) {
  for (;;) {
    const cur = (await client.query(`SELECT * FROM megaprojects WHERE status='building' FOR UPDATE`)).rows[0];
    if (cur) return cur;
    const seq = await completedCount(client);
    const mon = megaMonumentAt(seq);
    if (!mon) throw new GameError('skyline_complete', 'The skyline is finished — the city rests. For now.');
    const id = `${mon.id}:${seq}`;
    await client.query(
      'INSERT INTO megaprojects (id, monument, seq, target) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
      [id, mon.id, seq, mon.target]);
    const row = (await client.query('SELECT * FROM megaprojects WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (row && row.status === 'building') return row;
  }
}

async function credit(client: PoolClientLike, ch: CharacterRecord, p: DomainValue, value: DomainValue, gangId: DomainValue, h?: ActionContext) {
  const before = Number(p.progress);
  const after = Math.min(Number(p.target), before + value);
  await client.query('UPDATE megaprojects SET progress=$2 WHERE id=$1', [p.id, after]);
  await client.query('UPDATE account_persistent SET monument_built = monument_built + $1 WHERE account_id=$2',
    [value, ch.account_id]);
  if (gangId) {
    await client.query(
      'UPDATE gangs SET monument_built = monument_built + $1, season_monument_built = COALESCE(season_monument_built, 0) + $1 WHERE id=$2',
      [value, gangId],
    );
    const gangContribKey = `megaproject_gang_contrib:${p.id}:${gangId}`;
    const existingGangRow = (await client.query(
      'SELECT props FROM telemetry WHERE id=$1 FOR UPDATE',
      [gangContribKey],
    )).rows[0];
    let prevGangVal = 0;
    if (existingGangRow?.props) {
      try {
        prevGangVal = Number(JSON.parse(String(existingGangRow.props)).contributed || 0);
      } catch { prevGangVal = 0; }
    }
    const nextProps = JSON.stringify({
      projectId: String(p.id),
      gangId: String(gangId),
      contributed: prevGangVal + Number(value),
    });
    if (existingGangRow) {
      await client.query('UPDATE telemetry SET props=$2, at=now() WHERE id=$1', [gangContribKey, nextProps]);
    } else {
      await client.query(
        "INSERT INTO telemetry (id, account_id, event, props) VALUES ($1, $2, 'megaproject_gang_contrib', $3)",
        [gangContribKey, null, nextProps],
      );
    }
  }
  const row = (await client.query(
    'SELECT contributed FROM megaproject_contributions WHERE project_id=$1 AND account_id=$2',
    [p.id, ch.account_id])).rows[0];
  const total = (row ? Number(row.contributed) : 0) + value;
  if (row) await client.query('UPDATE megaproject_contributions SET contributed=$3 WHERE project_id=$1 AND account_id=$2',
    [p.id, ch.account_id, total]);
  else await client.query('INSERT INTO megaproject_contributions (project_id, account_id, contributed) VALUES ($1,$2,$3)',
    [p.id, ch.account_id, total]);
  const mon = megaMonumentAt(p.seq) || { name: p.monument };
  const target = Number(p.target);
  const phasesCrossed: Array<{ index: number; name: string; pct: number; perk: string }> = [];
  let phasePrestigeAwarded = 0;
  const phaseDefs = Array.isArray(MEGAPROJECT.PHASES) ? MEGAPROJECT.PHASES : [];
  for (const m of MEGAPROJECT.MILESTONES) {
    if (before < target * m && after >= target * m) {
      if (after < target) {
        bus.emit('streets', { type: 'megaproject_milestone', monument: mon.name, pct: Math.round(m * 100) });
      }
      const phase = phaseDefs.find((ph: DomainValue) => Math.abs(Number(ph.frac) - m) < 1e-6);
      if (phase) {
        phasesCrossed.push({ index: Number(phase.index), name: String(phase.name), pct: Number(phase.pct), perk: String(phase.perk) });
        const bonus = Math.max(0, Number(phase.prestigeBonus || 0));
        if (bonus > 0) {
          await client.query(
            'UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + $2 WHERE account_id=$1',
            [ch.account_id, bonus],
          );
          if (h?.acct) h.acct.prestige = Number(h.acct.prestige || 0) + bonus;
          phasePrestigeAwarded += bonus;
        }
      }
    }
  }
  let completed = false;
  let eraUntil: Date | null = null;
  let leadGang: DomainValue = null;
  if (after >= Number(p.target)) {
    completed = true;
    eraUntil = new Date(Date.now() + 14 * 86400 * 1000);
    const gangContribRows = (await client.query(
      "SELECT props FROM telemetry WHERE event='megaproject_gang_contrib' AND id LIKE $1",
      [`megaproject_gang_contrib:${p.id}:%`],
    )).rows;
    const scoredGangs: Array<{ gangId: string; contributed: number }> = [];
    for (const r of gangContribRows) {
      try {
        const parsed = JSON.parse(String(r.props || '{}')) as { projectId?: unknown; gangId?: unknown; contributed?: unknown };
        if (String(parsed.projectId) === String(p.id) && parsed.gangId && Number(parsed.contributed) > 0) {
          scoredGangs.push({ gangId: String(parsed.gangId), contributed: Number(parsed.contributed) });
        }
      } catch { /* ignore malformed */ }
    }
    if (scoredGangs.length) {
      const gIds = scoredGangs.map((g) => g.gangId);
      const ph = gIds.map((_, i) => `$${i + 1}`).join(',');
      const liveSet = new Set(
        (await client.query(`SELECT id FROM gangs WHERE id IN (${ph})`, gIds)).rows.map((r) => String(r.id)),
      );
      const liveScored = scoredGangs
        .filter((g) => liveSet.has(g.gangId))
        .sort((a, b) => b.contributed - a.contributed || a.gangId.localeCompare(b.gangId));
      leadGang = liveScored[0]?.gangId || gangId || null;
    } else {
      const topGangRow = (await client.query(
        `SELECT gm.gang_id
           FROM megaproject_contributions mc
           JOIN characters c ON c.account_id = mc.account_id AND c.alive
           JOIN gang_members gm ON gm.character_id = c.id
          WHERE mc.project_id = $1
          GROUP BY gm.gang_id
          ORDER BY SUM(mc.contributed) DESC, gm.gang_id ASC
          LIMIT 1`,
        [p.id],
      )).rows[0];
      leadGang = topGangRow?.gang_id || gangId || null;
    }
    await client.query(
      `UPDATE megaprojects SET status='complete', completed_at=now(), era_until=$2, lead_gang=$3 WHERE id=$1`,
      [p.id, eraUntil, leadGang],
    );
    const top = (await client.query(
      'SELECT account_id FROM megaproject_contributions WHERE project_id=$1 ORDER BY contributed DESC, account_id LIMIT 1',
      [p.id])).rows[0];
    const arch = top && (await client.query(
      'SELECT id, name FROM characters WHERE account_id=$1 AND alive', [top.account_id])).rows[0];
    if (arch) await notify(client, arch.id, 'megaproject_architect', { monument: mon.name });
    const archName = arch?.name
      || (top && (await nameAccounts(client, [top.account_id])).get(top.account_id))
      || 'an unknown hand';
    await recordEventResult(client, { kind: 'megaproject', icon: '🏛', headline: `The city finished ${mon.name} — ${archName} laid the most`, winnerName: archName, pool: Number(p.target), detail: { monument: mon.name, leadGang } });
    bus.emit('streets', { type: 'megaproject_complete', monument: mon.name, architect: archName, leadGang });
  }
  return { credited: value, progress: after, target: Number(p.target), completed,
    yourTotal: total, monument: mon.name,
    ...(phasesCrossed.length ? { phasesCrossed, phasePrestigeAwarded } : {}),
    ...(completed ? { eraUntil, leadGang } : {}) };
}

// ── the three contribution rails ──
export async function giveCash(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No writing checks from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No writing checks from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before contributing to monuments.');
  if (witproActive(ch)) throw new GameError('witpro', 'No contributing to monuments under witness protection.');
  const amt = parseStrictIntAmount(amount);
  if (!Number.isFinite(amt) || amt < MEGAPROJECT.MIN_CASH)
    throw new GameError('amount', `The smallest brick is ${usd(MEGAPROJECT.MIN_CASH)} (whole dollars).`);
  const gangId = h.owned.gangId || h.owned.gang?.id || null;
  if (gangId) await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [gangId]);
  const p = await lockProject(client);
  const need = Number(p.target) - Number(p.progress);
  if (p.status !== 'building' || need <= 0) throw new GameError('amount', 'This monument already has its bricks.');
  const give = Math.min(amt, Math.ceil(need));
  if (give <= 0) throw new GameError('amount', 'This monument already has its bricks.');
  if (Number(ch.cash) < give) throw new GameError('cash', 'Not enough pocket cash.');
  ch.cash = Number(ch.cash) - give;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -give, reason: 'megaproject:cash' });
  await maybeBumpMegaprojectMastery(client, h, ch, give);
  await h.track(client, ch.account_id, 'megaproject_give', { kind: 'cash', value: give });
  const creditedValue = hasMasteryUnlock(h.owned, 'syndicate', 20) ? Math.min(Math.ceil(need), Math.floor(give * 1.15)) : give;
  return credit(client, ch, p, creditedValue, gangId, h);
}

export async function giveTreasury(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No writing checks from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No committing the family treasury from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before contributing to monuments.');
  if (witproActive(ch)) throw new GameError('witpro', 'No committing the family treasury under witness protection.');
  const gangId = h.owned.gangId || h.owned.gang?.id || null;
  if (!gangId) throw new GameError('no_gang', 'Join or found a family first.');
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss commits the family treasury.');
  const amt = parseStrictIntAmount(amount);
  if (!Number.isFinite(amt) || amt < MEGAPROJECT.MIN_CASH)
    throw new GameError('amount', `The smallest brick is ${usd(MEGAPROJECT.MIN_CASH)} (whole dollars).`);
  const g = (await client.query('SELECT id, treasury, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not commit treasury funds to player monuments.');
  const liveRole = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, ch.id],
  )).rows[0]?.role;
  if (liveRole !== 'boss' && liveRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss commits the family treasury.');
  }
  await assertNoPendingTruceOffer(client, gangId);
  const p = await lockProject(client);
  const need = Number(p.target) - Number(p.progress);
  if (p.status !== 'building' || need <= 0) throw new GameError('amount', 'This monument already has its bricks.');
  const give = Math.min(amt, Math.ceil(need));
  if (give < MEGAPROJECT.MIN_CASH && give < Math.ceil(need))
    throw new GameError('amount', `The smallest brick is ${usd(MEGAPROJECT.MIN_CASH)}.`);
  if (give <= 0) throw new GameError('amount', 'This monument already has its bricks.');
  if (Number(g.treasury) < give) throw new GameError('treasury', 'Not enough in the family treasury.');
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [gangId, give]);
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - give;
  await h.ledger(client, { characterId: null, currency: 'cash', amount: -give, reason: 'megaproject:treasury', counterparty: gangId });
  await h.track(client, ch.account_id, 'megaproject_give', { kind: 'treasury', value: give, gangId });
  return { ok: true, op: 'megaproject_treasury', ...(await credit(client, ch, p, give, gangId, h)), gangId };
}

export async function giveGoods(ch: CharacterRecord, goodId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No hauling freight from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No hauling freight from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before contributing to monuments.');
  if (witproActive(ch)) throw new GameError('witpro', 'No hauling freight under witness protection.');
  const g = GOODS.find((x: DomainValue) => x.id === goodId);
  if (!g) throw new GameError('bad_good', 'No such good.');
  const n0 = parseStrictIntAmount(qty);
  if (!Number.isFinite(n0) || n0 < 1) throw new GameError('amount', 'How many units?'); // (red-team A2) reject, never coerce
  const have = h.owned.cargo[goodId] || 0;
  let n = Math.min(n0, have);
  if (n <= 0) throw new GameError('none', 'Nothing of that in the trunk.');
  const gangId = h.owned.gangId || h.owned.gang?.id || null;
  if (gangId) await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [gangId]);
  const p = await lockProject(client);
  const need = Number(p.target) - Number(p.progress);
  n = Math.min(n, Math.max(1, Math.ceil(need / g.base))); // the fewest units that cover the wall
  const value = Math.min(n * g.base, Math.ceil(need));    // credit never overshoots the target
  if (p.status !== 'building' || value <= 0)
    throw new GameError('amount', 'This monument already has its bricks.');
  if (value < MEGAPROJECT.MIN_CASH && value < Math.ceil(need))
    throw new GameError('amount', `That freight is worth ${usd(value)} — the smallest brick is ${usd(MEGAPROJECT.MIN_CASH)}.`);
  const left = have - n;
  h.owned.cargo[goodId] = left;
  await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [ch.id, goodId]);
  if (left > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [ch.id, goodId, left]);
  await maybeBumpMegaprojectMastery(client, h, ch, value);
  await h.track(client, ch.account_id, 'megaproject_give', { kind: 'goods', good: goodId, qty: n, value });
  return { ...(await credit(client, ch, p, value, gangId, h)), qty: n, unit: g.base, good: goodId };
}

export async function giveMaterials(
  ch: CharacterRecord,
  body: { templateId?: unknown; qty?: unknown },
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No hauling steel from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No hauling steel from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before contributing to monuments.');
  if (witproActive(ch)) throw new GameError('witpro', 'No contributing to monuments under witness protection.');
  const templateId = String(body?.templateId || '').trim();
  const rate = Object.hasOwn(MEGAPROJECT_MATERIAL_RATES, templateId) ? MEGAPROJECT_MATERIAL_RATES[templateId] : null;
  if (!rate) {
    throw new GameError('bad_material', `Unsupported monument material. Accepted: ${Object.keys(MEGAPROJECT_MATERIAL_RATES).join(', ')}.`);
  }
  const n0 = parseStrictIntAmount(body?.qty);
  if (!Number.isSafeInteger(n0) || n0 < 1 || n0 > 200) {
    throw new GameError('amount', 'Donate between 1 and 200 material units at a time.');
  }
  const gangId = h.owned.gangId || h.owned.gang?.id || null;
  if (gangId) await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [gangId]);
  const p = await lockProject(client);
  const need = Number(p.target) - Number(p.progress);
  if (p.status !== 'building' || need <= 0) {
    throw new GameError('amount', 'This monument already has its bricks.');
  }
  const n = Math.min(n0, Math.max(1, Math.ceil(need / rate.value)));
  const value = Math.min(n * rate.value, Math.ceil(need));
  const owner = { scope: 'account' as const, id: String(ch.account_id) };
  if (isSteelMaterialTemplate(templateId)) {
    await consumeSteelMaterial(client, owner, templateId, n);
  } else {
    await consumeMaterial(client, owner, templateId, n);
  }
  await maybeBumpMegaprojectMastery(client, h, ch, value);
  await h.track(client, ch.account_id, 'megaproject_give', { kind: 'materials', templateId, qty: n, value });
  return {
    ok: true,
    op: 'megaproject_materials',
    ...(await credit(client, ch, p, value, gangId, h)),
    templateId,
    materialName: rate.name,
    qty: n,
    unitValue: rate.value,
  };
}

export async function giveOmr(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No moving tokens from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No moving tokens from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before contributing to monuments.');
  if (witproActive(ch)) throw new GameError('witpro', 'No contributing to monuments under witness protection.');
  if (typeof amount === 'boolean' || amount === null || amount === undefined || amount === '') {
    throw new GameError('amount', `The smallest $OMR brick is ${MEGAPROJECT.MIN_OMR}.`);
  }
  const amt = round6(Number(amount));
  if (!Number.isFinite(amt) || amt < MEGAPROJECT.MIN_OMR)
    throw new GameError('amount', `The smallest $OMR brick is ${MEGAPROJECT.MIN_OMR}.`);
  const gangId = h.owned.gangId || h.owned.gang?.id || null;
  if (gangId) await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [gangId]);
  const p = await lockProject(client);
  const need = Number(p.target) - Number(p.progress);
  if (p.status !== 'building' || need <= 0) throw new GameError('amount', 'This monument already has its bricks.');
  const maxOmr = Math.ceil((need / MEGAPROJECT.OMR_RATE) * 1e6) / 1e6;
  const give = Math.min(amt, maxOmr); // clamp at the rate without Math.ceil(need) overshoot
  if (give <= 0) throw new GameError('amount', 'This monument already has its bricks.');
  await spendOmr(client, h, give, 'megaproject:omr'); // the audited burn primitive (balance-gated)
  const value = Math.min(round6(give * MEGAPROJECT.OMR_RATE), need);
  await maybeBumpMegaprojectMastery(client, h, ch, value);
  await h.track(client, ch.account_id, 'megaproject_give', { kind: 'omr', omr: give, value });
  return { ...(await credit(client, ch, p, value, gangId, h)), omr: give };
}

export async function activeMonumentEras(db: Queryable) {
  const rows = (await db.query(
    `SELECT m.id, m.monument, m.seq, m.target, m.completed_at, m.era_until, m.lead_gang,
            g.name AS gang_name, g.tag AS gang_tag
       FROM megaprojects m
       LEFT JOIN gangs g ON g.id = m.lead_gang
      WHERE m.status='complete' AND m.era_until IS NOT NULL AND m.era_until > now()
      ORDER BY m.completed_at DESC`,
  )).rows;
  const now = Date.now();
  return rows.map((r: DomainValue) => {
    const mon = megaMonumentAt(Number(r.seq)) || { id: r.monument, name: r.monument, district: '?' };
    return {
      projectId: r.id,
      monument: mon.id || r.monument,
      name: mon.name,
      district: mon.district,
      leadGang: r.lead_gang || null,
      leadFamily: r.gang_name || null,
      leadTag: r.gang_tag || null,
      completedAt: r.completed_at,
      eraUntil: r.era_until,
      buff: {
        cityCrimeRepPct: 10,
        districtHotLootPct: 15,
        architectMult: 1.5,
      },
      remainingSeconds: Math.max(0, Math.ceil((new Date(r.era_until).getTime() - now) / 1000)),
    };
  });
}

export async function activeMonumentPhaseBonus(db: Queryable, districtId: DomainValue) {
  const none = {
    phaseIndex: 0,
    phaseName: null as string | null,
    monument: null as string | null,
    district: null as string | null,
    cityCrimeRepMult: 1,
    districtScrutinyMult: 1,
    districtHotLootBonus: 0,
  };
  try {
    const cur = (await db.query(
      "SELECT monument, seq, progress, target FROM megaprojects WHERE status='building' ORDER BY seq ASC LIMIT 1",
    )).rows[0];
    if (!cur) return none;
    const target = Math.max(1, Number(cur.target || 0));
    const progress = Math.max(0, Number(cur.progress || 0));
    const mon = megaMonumentAt(Number(cur.seq)) || { id: cur.monument, name: cur.monument, district: null };
    const phaseDefs = Array.isArray(MEGAPROJECT.PHASES) ? MEGAPROJECT.PHASES : [];
    let unlocked: DomainValue = null;
    for (const ph of phaseDefs) {
      if (progress >= target * Number(ph.frac)) unlocked = ph;
    }
    if (!unlocked) return none;
    const sameDistrict = Boolean(districtId && mon.district && String(mon.district) === String(districtId));
    return {
      phaseIndex: Number(unlocked.index || 0),
      phaseName: String(unlocked.name || ''),
      monument: String(mon.id || cur.monument),
      district: mon.district ? String(mon.district) : null,
      cityCrimeRepMult: Number(unlocked.cityCrimeRepMult || 1),
      districtScrutinyMult: sameDistrict ? Number(unlocked.districtScrutinyMult || 1) : 1,
      districtHotLootBonus: sameDistrict ? Number(unlocked.districtHotLootBonus || 0) : 0,
    };
  } catch {
    return none;
  }
}

export async function activeMonumentEraBonus(db: Queryable, districtId: DomainValue, gangId: DomainValue = null) {
  try {
    const eras = await activeMonumentEras(db);
    const phase = await activeMonumentPhaseBonus(db, districtId);
    if (!eras.length) {
      return {
        activeCount: 0,
        crimeRepMult: phase.cityCrimeRepMult,
        districtHotLootBonus: phase.districtHotLootBonus,
        isArchitectFamily: false,
        activePhaseIndex: phase.phaseIndex,
        activePhaseName: phase.phaseName,
      };
    }
    const isArchitectFamily = Boolean(gangId && eras.some((e: DomainValue) => e.leadGang === gangId));
    const districtEra = eras.find((e: DomainValue) => e.district === districtId) || null;
    const isDistrictArchitect = Boolean(gangId && districtEra?.leadGang === gangId);
    const eraCrimeRepMult = isArchitectFamily ? 1.15 : 1.10;
    const eraHotLootBonus = districtEra ? (isDistrictArchitect ? 0.225 : 0.15) : 0;
    return {
      activeCount: eras.length,
      crimeRepMult: Math.max(eraCrimeRepMult, phase.cityCrimeRepMult),
      districtHotLootBonus: Math.max(eraHotLootBonus, phase.districtHotLootBonus),
      isArchitectFamily,
      activePhaseIndex: phase.phaseIndex,
      activePhaseName: phase.phaseName,
    };
  } catch {
    return { activeCount: 0, crimeRepMult: 1, districtHotLootBonus: 0, isArchitectFamily: false, activePhaseIndex: 0, activePhaseName: null };
  }
}

// ── the board (authed read): the monument, the plaque, your share, the skyline ──
export async function megaBoard(pool: DomainValue, accountId: DomainValue) {
  const cur = (await pool.query(`SELECT * FROM megaprojects WHERE status='building'`)).rows[0];
  const seq = cur ? Number(cur.seq) :
    Number((await pool.query(`SELECT COUNT(*) c FROM megaprojects WHERE status='complete'`)).rows[0].c);
  const mon = megaMonumentAt(seq);
  let current: DomainValue = null;
  if (mon) {
    const target = cur ? Number(cur.target) : mon.target;
    const progress = cur ? Number(cur.progress) : 0;
    let plaque: DomainValue[] = [], you: DomainValue = null;
    if (cur) {
      const rows = (await pool.query(
        'SELECT account_id, contributed FROM megaproject_contributions WHERE project_id=$1 ORDER BY contributed DESC, account_id LIMIT 12',
        [cur.id])).rows;
      const named = await nameAccounts(pool, rows.map((r: DomainValue) => r.account_id));
      plaque = rows.map((r: DomainValue, i: DomainValue) => ({ name: named.get(r.account_id) || 'a quiet benefactor',
        contributed: Number(r.contributed), tier: megaTierOf(i + 1) }));
      const mine = (await pool.query(
        'SELECT contributed FROM megaproject_contributions WHERE project_id=$1 AND account_id=$2',
        [cur.id, accountId])).rows[0];
      if (mine) {
        const above = Number((await pool.query(
          `SELECT COUNT(*) c FROM megaproject_contributions
            WHERE project_id=$1 AND (contributed > $2 OR (contributed = $2 AND account_id < $3))`,
          [cur.id, Number(mine.contributed), accountId])).rows[0].c);
        you = { contributed: Number(mine.contributed), rank: above + 1,
          tier: megaTierOf(above + 1), share: Number(mine.contributed) / Math.max(1, progress) };
      }
    }
    const phaseDefs = Array.isArray(MEGAPROJECT.PHASES) ? MEGAPROJECT.PHASES : [];
    const phases = phaseDefs.map((ph: DomainValue) => {
      const threshold = Math.round(target * Number(ph.frac));
      return {
        index: Number(ph.index),
        name: String(ph.name),
        pct: Number(ph.pct),
        threshold,
        unlocked: progress >= threshold,
        perk: String(ph.perk),
      };
    });
    const activePhase = [...phases].reverse().find((ph) => ph.unlocked) || null;
    current = { monument: mon.id, name: mon.name, district: mon.district, blurb: mon.blurb,
      target, progress, remaining: Math.max(0, target - progress),
      pct: Math.min(100, Math.round((progress / target) * 100)),
      started: !!cur, phases, activePhase, plaque, you,
      omrRate: MEGAPROJECT.OMR_RATE, minCash: MEGAPROJECT.MIN_CASH, minOmr: MEGAPROJECT.MIN_OMR,
      materialRates: MEGAPROJECT_MATERIAL_RATES };
  }
  const built = Number((await pool.query('SELECT monument_built FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.monument_built || 0);
  const architected = (await architectTally(pool)).get(accountId) || 0;
  const activeEras = await activeMonumentEras(pool);
  return { current, skyline: await skylineOf(pool), activeEras, materialRates: MEGAPROJECT_MATERIAL_RATES,
    builder: { built, rank: builderRankOf(built).name, architected } };
}

async function architectTally(pool: DbPool) {
  const done = (await pool.query(`SELECT id FROM megaprojects WHERE status='complete'`)).rows;
  const tally = new Map<DomainValue, DomainValue>();
  for (const p of done) {
    const top = (await pool.query(
      'SELECT account_id FROM megaproject_contributions WHERE project_id=$1 ORDER BY contributed DESC, account_id LIMIT 1',
      [p.id])).rows[0];
    if (top) tally.set(top.account_id, (tally.get(top.account_id) || 0) + 1);
  }
  return tally;
}

export async function builderLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT ap.account_id, ap.monument_built, ap.dynasty_name
       FROM account_persistent ap
       LEFT JOIN accounts a ON a.id = ap.account_id
      WHERE NOT ap.agent_flag AND NOT ap.npc_flag
        AND COALESCE(a.status, 'active') <> 'banned'
        AND ap.monument_built > 0
      ORDER BY ap.monument_built DESC, ap.account_id LIMIT 20`)).rows;
  const named = await nameAccounts(pool, rows.map((r: DomainValue) => r.account_id)); // living street / House / late-name
  const crowns = await architectTally(pool);
  return { builders: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1,
    name: named.get(r.account_id) || (r.dynasty_name ? `House ${r.dynasty_name}` : 'a quiet benefactor'),
    built: Number(r.monument_built), rank: builderRankOf(r.monument_built).name,
    architected: crowns.get(r.account_id) || 0 })) };
}

export async function familyBuildLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT name, tag, monument_built FROM gangs WHERE monument_built > 0
      ORDER BY monument_built DESC, name LIMIT 20`)).rows;
  return { families: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, tag: r.tag, built: Number(r.monument_built) })) };
}

export async function skylineOf(pool: DbPool) {
  const done = (await pool.query(
    `SELECT * FROM megaprojects WHERE status='complete' ORDER BY completed_at`)).rows;
  const out: DomainValue[] = [];
  for (const p of done) {
    const mon = megaMonumentAt(Number(p.seq)) || { name: p.monument, district: '?' };
    const rows = (await pool.query(
      'SELECT account_id, contributed FROM megaproject_contributions WHERE project_id=$1 ORDER BY contributed DESC, account_id LIMIT 8',
      [p.id])).rows;
    const named = await nameAccounts(pool, rows.map((r: DomainValue) => r.account_id));
    const plaque = rows.map((r: DomainValue, i: DomainValue) => ({ name: named.get(r.account_id) || 'a quiet benefactor',
      contributed: Number(r.contributed), tier: megaTierOf(i + 1) }));
    out.push({ monument: mon.id || p.monument, name: mon.name, district: mon.district,
      completedAt: p.completed_at, architect: plaque[0]?.name || null, plaque });
  }
  return out;
}

async function nameAccounts(pool: DomainValue, accountIds: DomainValue) {
  const out = new Map<DomainValue, DomainValue>();
  if (!accountIds.length) return out;
  const ph = accountIds.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  for (const c of (await pool.query(
    `SELECT name, account_id FROM characters WHERE alive AND account_id IN (${ph})`, accountIds)).rows)
    out.set(c.account_id, c.name);
  for (const a of (await pool.query(
    `SELECT account_id, dynasty_name FROM account_persistent WHERE account_id IN (${ph})`, accountIds)).rows)
    if (!out.has(a.account_id) && a.dynasty_name) out.set(a.account_id, `House ${a.dynasty_name}`);
  const missing = accountIds.filter((a: DomainValue) => !out.has(a));
  if (missing.length) {
    const ph2 = missing.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
    for (const c of (await pool.query(
      `SELECT name, account_id, generation FROM characters WHERE account_id IN (${ph2}) ORDER BY generation DESC`, missing)).rows)
      if (!out.has(c.account_id)) out.set(c.account_id, `the late ${c.name}`);
  }
  return out;
}
