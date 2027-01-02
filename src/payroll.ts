import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// ── THE PAYROLL — every crew you owe, on one page, in one vocabulary ──
import { businessesOf } from './business.ts';
import { territoryOf } from './territory.ts';
import { sovBoard } from './sov.ts';
import { staffWagesOf } from './estate.ts';
import { M4, crewWageOwed, crewRehireDebt, crewCold } from './rules.ts';

const num = (v: DomainValue) => Number(v || 0);

export async function payrollBoard(ch: CharacterRecord, client: PoolClientLike, h: DomainValue) {
  const items: DomainValue[] = [];

  const crew = num(ch.crew);
  const now = Date.now();
  const activeCrewDebt = crewWageOwed(ch, now), deferredCrewDebt = crewRehireDebt(ch, now);
  if (crew > 0 || deferredCrewDebt > 0) {
    items.push({
      id: 'crew', label: crew > 0 ? 'The kitchen crew' : 'The former kitchen crew', flavor: 'the nut', tab: 'kitchen', currency: 'cash',
      perHr: crew * M4.CREW_WAGE_PER_HR, perDay: null, owed: activeCrewDebt + deferredCrewDebt,
      cold: crewCold(ch, now), coldCount: 0,
      coldSeconds: crew > 0 && ch.crew_paid_at
        ? Math.max(0, Math.ceil((new Date(ch.crew_paid_at).getTime() + M4.CREW_WAGE_COLD_MS - now) / 1000)) : null,
      coldWord: 'downed tools',
      pay: crew > 0 ? 'POST /v1/kitchen/crew/wages' : 'POST /v1/kitchen/crew/hire',
      how: crew > 0 ? 'all at once, from pocket cash' : 'settled with the next hire, from pocket cash',
      canPay: crew > 0,
    });
  }

  let fronts: DomainValue[];
  let hh: DomainValue;
  let ops: DomainValue[] = [];
  let sov: DomainValue = { structures: [] };
  if (h?.readOnly) {
    const [fRes, hhRes, opsRes, sovRes] = await Promise.all([
      businessesOf(client, ch.id),
      staffWagesOf(client, ch.account_id),
      h.owned.gangId ? territoryOf(client, h.owned.gangId) : Promise.resolve([]),
      h.owned.gangId ? sovBoard(client, h) : Promise.resolve({ structures: [] }),
    ]);
    fronts = fRes;
    hh = hhRes;
    ops = opsRes;
    sov = sovRes;
  } else {
    fronts = await businessesOf(client, ch.id);
    hh = await staffWagesOf(client, ch.account_id);
    if (h.owned.gangId) {
      ops = await territoryOf(client, h.owned.gangId);
      sov = await sovBoard(client, h);
    }
  }
  if (fronts.length) {
    const owed = fronts.reduce((a: DomainValue, b: DomainValue) => a + num(b.upkeepOwed), 0);
    const coldN = fronts.filter((b: DomainValue) => b.cold).length;
    const clocks = fronts.map((b: DomainValue) => b.coldSeconds).filter((s: DomainValue) => s != null && s > 0);
    items.push({
      id: 'fronts', label: `The fronts (${fronts.length})`, flavor: 'the pad', tab: 'empire', currency: 'cash',
      perHr: fronts.reduce((a: DomainValue, b: DomainValue) => a + num(b.upkeepPerHr), 0), perDay: null, owed,
      cold: coldN > 0, coldCount: coldN,
      coldSeconds: clocks.length ? Math.min(...clocks) : null, coldWord: 'gone cold',
      pay: 'POST /v1/business/upkeep', how: 'whatever you can cover, front by front', canPay: true,
    });
  }

  if (hh.staffCount > 0) {
    items.push({
      id: 'household', label: `The household (${hh.staffCount})`, flavor: 'staff wages', tab: 'estate', currency: 'omr',
      perHr: null, perDay: hh.perDay, owed: hh.owed,
      cold: Boolean(hh.walked), coldCount: hh.walked ? hh.staffCount : 0, coldSeconds: hh.walkInSeconds, coldWord: 'they walk',
      pay: 'POST /v1/estate/wages', how: 'all at once, in $OMR', canPay: true,
    });
  }

  if (h.owned.gangId) {
    const canPaySov = ['boss', 'underboss'].includes(h.owned.gangRole);
    const canPayTerritory = ['boss', 'underboss'].includes(h.owned.gangRole);
    if (ops.length) {
      const owed = ops.reduce((a: DomainValue, o: DomainValue) => a + num(o.upkeepOwed), 0);
      const coldN = ops.filter((o: DomainValue) => o.cold).length;
      if (owed > 0 || coldN > 0) items.push({
        id: 'territory', label: `The territory (${ops.length} operation${ops.length === 1 ? '' : 's'})`,
        flavor: 'upkeep', tab: 'family', currency: 'treasury',
        perHr: ops.reduce((a: DomainValue, o: DomainValue) => a + num(o.upkeepPerHr), 0), perDay: null, owed,
        cold: coldN > 0, coldCount: coldN, coldSeconds: null, coldWord: 'gone cold',
        pay: 'POST /v1/territory/upkeep', how: 'from the family treasury (boss/underboss)', canPay: canPayTerritory,
      });
    }
    const mine = (sov.structures || []).filter((s: DomainValue) => s.mine && (num(s.upkeepOwed) > 0 || s.crumbling));
    const crumblingN = mine.filter((s: DomainValue) => s.crumbling).length;
    if (mine.length) items.push({
      id: 'sov', label: `The strongholds (${mine.length})`, flavor: 'upkeep', tab: 'family', currency: 'treasury',
      perHr: null, perDay: null, owed: mine.reduce((a: DomainValue, s: DomainValue) => a + num(s.upkeepOwed), 0),
      cold: crumblingN > 0, coldCount: crumblingN, coldSeconds: null, coldWord: 'crumbling',
      pay: 'POST /v1/sov/upkeep', how: 'from the family treasury (boss/underboss)', canPay: canPaySov,
    });
  }

  return {
    items,
    owedCash: items.filter((i: DomainValue) => i.currency === 'cash').reduce((a: DomainValue, i: DomainValue) => a + num(i.owed), 0),
    owedOmr: items.filter((i: DomainValue) => i.currency === 'omr').reduce((a: DomainValue, i: DomainValue) => a + num(i.owed), 0),
    owedTreasury: items.filter((i: DomainValue) => i.currency === 'treasury').reduce((a: DomainValue, i: DomainValue) => a + num(i.owed), 0),
    anyCold: items.some((i: DomainValue) => i.cold),
  };
}
