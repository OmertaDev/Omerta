import type { CharacterRecord, DomainValue } from './types.ts';
// §7.1 of the spec — lazy accrual. Runs inside the caller's transaction,
import { CONSTANTS, LAW, levelOf, rankIdxOf, cityEventOf, cityLawEventOf, dayOf,
         assetIncome, assetEnergyCap, drugOf, crewCold, envelopeActive, foundationBleedMult , seasonModOf, KITCHEN, M4, PACING, pathFx, racketIncomeLeveled,
         energyCapOf, nerveCapOf, nerveRegenRateOf, ladderFx, witproActive, racketOverheadOf, bankVaultFeeOf, wealthScrutinyRateOf } from './rules.ts';

function bankAfterInterest(principal: DomainValue, eligibleMs: DomainValue) {
  const elapsedPeriods = eligibleMs / CONSTANTS.BANK_PERIOD_MS;
  if (!(principal > 0) || !(elapsedPeriods > 0) || !(CONSTANTS.BANK_RATE > 0)) return principal;

  const threshold = CONSTANTS.BANK_TAPER_ABOVE;
  const keep = CONSTANTS.BANK_TAPER_KEEP;
  const belowBase = 1 + CONSTANTS.BANK_RATE;
  const above = (bank: DomainValue, periods: DomainValue) => {
    if (!(periods > 0)) return bank;
    if (!(keep > 0)) return bank + threshold * CONSTANTS.BANK_RATE * periods;
    const anchor = threshold * (1 - keep) / keep;
    return (bank + anchor) * Math.pow(1 + CONSTANTS.BANK_RATE * keep, periods) - anchor;
  };

  if (!(threshold > 0) || principal >= threshold) return above(principal, elapsedPeriods);
  const periodsToThreshold = Math.log(threshold / principal) / Math.log(belowBase);
  if (elapsedPeriods <= periodsToThreshold) return principal * Math.pow(belowBase, elapsedPeriods);
  return above(threshold, elapsedPeriods - periodsToThreshold);
}

export function accrue(ch: CharacterRecord, acct: DomainValue = null, ctx: DomainValue = {}, now: DomainValue = new Date(Date.now())) {
  if (Number(ch.bank_intransit) > 0 && ch.bank_intransit_at
      && now - new Date(ch.bank_intransit_at).getTime() >= CONSTANTS.BANK_CLEAR_MS) {
    ch.bank_intransit = 0; ch.bank_intransit_at = null;
  }
  if (acct && Number(acct.unbonding) > 0 && acct.unbond_at && now >= new Date(acct.unbond_at)) {
    acct.omr = Number(acct.omr) + Number(acct.unbonding);
    acct.unbonding = 0; acct.unbond_at = null;
  }

  const last: DomainValue = new Date(ch.last_accrued_at);
  const dtMs = Math.max(0, now - last);
  if (dtMs < 1000) return ch;
  const dtMin = dtMs / 60000;
  const lvl = levelOf(Number(ch.respect));
  const rIdx = rankIdxOf(lvl);
  const assets = ctx.assets || [];
  const rackets = ctx.rackets || [];
  const ev = cityEventOf(dayOf());
  const lawEv = cityLawEventOf(dayOf());

  const held = ctx.held || [];
  const deedActiveMs = ctx.deedActiveFrom == null ? dtMs
    : Math.max(0, Math.min(dtMs, now - new Date(ctx.deedActiveFrom).getTime()));
  const cathedralBonusMs = held.includes('cathedral') ? dtMs
    : (ctx.deedHeld || []).includes('cathedral') ? deedActiveMs : 0;
  const maxEnergy = energyCapOf(lvl, assetEnergyCap(assets), ctx.disciplines, ladderFx(acct, 'energy'));
  const maxNerve = nerveCapOf(lvl, ctx.disciplines, ladderFx(acct, 'nerve')) + (Number(ctx.curatorNerveBonus) || 0);
  // Autonomous 24/7 agents keep their Capo cadence perk without regenerating more energy/nerve per minute than human players.
  const capoRegenMult = 1;
  const curE = Number(ch.energy);
  const curN = Number(ch.nerve);
  ch.energy = Math.max(curE, Math.min(maxEnergy, curE + (PACING.ENERGY_REGEN_PER_MIN + (rIdx >= 2 ? PACING.ENERGY_REGEN_RANK_BONUS : 0)) * capoRegenMult * dtMin)); // Runner+ regen bump
  const boostNerveMult = Number.isFinite(Number(ctx.nerveRegenMult)) && Number(ctx.nerveRegenMult) > 0 ? Number(ctx.nerveRegenMult) : 1;
  const nerveRate = nerveRegenRateOf(lvl) * capoRegenMult * boostNerveMult; // Progressive L20+ + Capo (L80) + Crew Momentum regen bump
  ch.nerve = Math.max(curN, Math.min(maxNerve, curN + nerveRate * ((dtMs + cathedralBonusMs * PACING.CATHEDRAL_NERVE_BONUS) / 60000)));
  ch.health = Math.min(100, Number(ch.health) + 20 * dtMin);

  const capped = Math.min(dtMs, CONSTANTS.OFFLINE_CAP_MS);
  const bankRefillPerMs = CONSTANTS.BANK_DAILY_CAP_MS / 86400000;
  let bankCredit = Math.min(CONSTANTS.OFFLINE_CAP_MS, Number(ch.bank_credit_ms ?? CONSTANTS.OFFLINE_CAP_MS) + dtMs * bankRefillPerMs);
  const bankEligibleMs = Math.min(capped, bankCredit);
  bankCredit -= bankEligibleMs;
  ch.bank_credit_ms = Math.round(bankCredit);
  const bankBefore = Number(ch.bank);
  const bankWithInterest = bankAfterInterest(bankBefore, bankEligibleMs);
  const bankInterest = bankWithInterest - bankBefore;
  const vaultFee = bankVaultFeeOf(bankBefore, capped, bankInterest);
  ch.bank = Math.max(0, bankWithInterest - vaultFee);
  ch._bankInterest = bankInterest;
  ch._bankVaultFee = vaultFee;

  const refillPerMs = CONSTANTS.RACKET_DAILY_CAP_MS / 86400000;
  const burst = CONSTANTS.OFFLINE_CAP_MS;
  let credit = Math.min(burst, Number(ch.racket_credit_ms ?? burst) + dtMs * refillPerMs);
  const eligibleMs = Math.min(capped, credit); // income-eligible time this accrual
  credit -= eligibleMs;
  ch.racket_credit_ms = Math.round(credit);
  const rlv = ctx.racketLevels || {};
  const incPerMin = (rackets.reduce((a: DomainValue, id: DomainValue) => a + racketIncomeLeveled(id, rlv[id]), 0) + assetIncome(assets))
    * (ev.racketMult || 1)
    * pathFx(ch, 'racketIncome') * (rIdx >= 7 ? 1.1 : 1); // PATHS v2 — the ternary → the matrix (ledger keeps its exact 1.1)
  const neonBonusMs = held.includes('neon') ? eligibleMs
    : (ctx.deedHeld || []).includes('neon') ? Math.min(eligibleMs, deedActiveMs) : 0;
  const income = Math.floor(incPerMin * ((eligibleMs + neonBonusMs * 0.15) / 60000));
  const overhead = racketOverheadOf(income, incPerMin * 60, lvl);
  ch._accruedIncome = income;                 // surfaced so the caller ledgers it
  ch._racketOverhead = overhead;              // progressive street overhead on >$50k/hr empires (Lv25+)
  if (income - overhead > 0) ch.cash = Number(ch.cash) + (income - overhead);

  ch.heat = Math.max(0, Number(ch.heat || 0) - 1 * dtMin * (ev.heatDecay || 1));

  const stash = ctx.stash || [];
  const cappedMin = capped / 60000;
  const crew = Number(ch.crew || 0);
  const stashTotal = stash.reduce((a: DomainValue, s: DomainValue) => a + Number(s.qty), 0);
  const nowMs = +now, lastMs = +last;
  const rawPaidAtMs = ch.crew_paid_at ? +new Date(ch.crew_paid_at) : Number.NaN;
  const paidAtMs = Number.isFinite(rawPaidAtMs) ? rawPaidAtMs : null;
  const coldAtMs: DomainValue = paidAtMs == null ? null : paidAtMs + M4.CREW_WAGE_COLD_MS;
  const crewEligibleMs = paidAtMs == null ? 0 : Math.min(capped,
    Math.max(0, Math.min(nowMs, coldAtMs) - Math.max(lastMs, paidAtMs)));
  const crewIsCold = crewCold(ch, nowMs);
  if (crew > 0 && stashTotal > 0 && crewEligibleMs > 0) {
    const workMs = Number(ch.crew_sale_credit_ms || 0) + crew * crewEligibleMs;
    const availableUnits = Math.floor(workMs / 60000);
    let toSell = Math.min(stashTotal, availableUnits);
    ch.crew_sale_credit_ms = availableUnits >= stashTotal || crewIsCold ? 0 : workMs % 60000;
    let proceeds = 0, moved = 0, heatAdd = 0;
    const byPrice = [...stash].sort((a: DomainValue, b: DomainValue) => (drugOf(a.drug_id)?.base || 0) - (drugOf(b.drug_id)?.base || 0));
    for (const s of byPrice) {
      if (toSell <= 0) break;
      const d = drugOf(s.drug_id);
      if (!d || Number(s.qty) <= 0) continue;
      const n = Math.min(Number(s.qty), toSell);
      toSell -= n; moved += n;
      proceeds += Math.floor(n * d.base * Number(s.quality || 1) * 0.8);
      heatAdd += d.heat * n * 0.1 * (ev.drugHeat || 1) * pathFx(ch, 'dealHeat'); // PATHS v2 (kitchen keeps its exact 0.75)
      s.qty = Number(s.qty) - n;
    }
    ch.cash = Number(ch.cash) + proceeds;
    ch.trade_rep = Number(ch.trade_rep || 0) + proceeds;
    ch.heat = Math.min(100, Number(ch.heat) + heatAdd);
    ch._crewSale = { units: moved, proceeds };            // caller ledgers the faucet
  } else ch.crew_sale_credit_ms = 0;

  const raidHeat = Math.min(100, Number(ch.heat));
  if (!ctx.preview && raidHeat > 60 && stash.reduce((a: DomainValue, s: DomainValue) => a + Number(s.qty), 0) > 0) {
    const p = ((raidHeat - 60) / 2000) * Math.max(0, 1 - Number(ch.lab_stealth || 0) * KITCHEN.MODULES.stealth.step);
    const pWindow = 1 - Math.pow(1 - p, cappedMin);
    const roll = Math.random();
    if (roll < pWindow) {
      const keep = 0.30 + Math.random() * 0.30;           // stash ×= uniform(0.30, 0.60)
      let lost = 0;
      for (const s of stash) {
        const kept = Math.floor(Number(s.qty) * keep);
        lost += Number(s.qty) - kept;
        s.qty = kept;
      }
      if (!witproActive(ch, now.getTime())) {
        const raidUntil = now.getTime() + (60 + Math.floor(Math.random() * 61)) * 1000; // 60–120 s
        const curJail = ch.jail_until ? new Date(ch.jail_until).getTime() : 0;
        ch.jail_until = new Date(Math.max(Number.isFinite(curJail) ? curJail : 0, raidUntil));
      }
      ch.heat = Math.max(0, raidHeat - 40);
      ch._raid = { roll, pWindow, lost, keepPct: Math.round(keep * 100) };  // caller notifies + logs
    }
  }
  ch.heat = Math.min(100, Number(ch.heat));

  {
    const hv = Number(ch.heat);
    const evMult = LAW.EXPOSURE_EVENT[lawEv.id] ?? 1;
    const enveloped = envelopeActive(ch, now.getTime());
    const heatGain = Math.max(0, hv - LAW.WATCH) * cappedMin * LAW.EXPOSURE_RATE;
    const liquidWealth = Number(ch.cash || 0) + Number(ch.bank || 0);
    const wealthGain = wealthScrutinyRateOf(lvl, liquidWealth) * cappedMin;
    const gain = (heatGain + wealthGain) * evMult * (enveloped ? LAW.ENVELOPE_GAIN_MULT : 1)
      * (seasonModOf().lawGainMult || 1);
    const bleedMult = (enveloped ? LAW.ENVELOPE_BLEED_MULT : 1) * foundationBleedMult(ctx.foundationTier || 0);
    const bleed = dtMin * LAW.EXPOSURE_DECAY * bleedMult;
    ch.heat_exposure = Math.max(0, Number(ch.heat_exposure || 0) + gain - bleed);
    if (ch.heat_exposure >= LAW.INDICT_AT && !ch.indicted_at) {
      ch.indicted_at = now;
      ch._indicted = true; // caller notifies + telemeters (§10.4-free — no value moves at indictment)
    }
  }

  ch.last_accrued_at = now;
  return ch;
}
