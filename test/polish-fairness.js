// Track F: Fairness, Late-Season Catch-Up, First Week Wallet Uncoupling,
// Dynasty Crown Endgame Cash Sink, and Client Polish wiring.
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.BLEED_OUT_MS = '0';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';
import { opsCoach } from '../src/ops.ts';
import { maybeCallback } from '../src/callbacks.ts';
import { SLEEP_WINDOW, CATCHUP, catchupMultOf, DYNASTY_CROWN, dynastyCrownCost } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;
const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body });
  return { code: res.statusCode, body: res.json() };
};
const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const me = (await call('GET', '/v1/me', { token })).body.character;
  return { token, id: me.id, name };
};
const seed = (id, sql) => pool.query(`UPDATE characters SET ${sql} WHERE id='${id}'`);
const acctOf = async (id) => (await pool.query('SELECT account_id a FROM characters WHERE id=$1', [id])).rows[0].a;

// ════════════ 1 · FREE OFFLINE SLEEP WINDOW ════════════
{
  const sleeper = await mk('SleepySam');
  const hunter = await mk('NightHunter');
  await seed(sleeper.id, "respect=1000, cash=50000, energy=100, health=100, loc='docks'");
  await seed(hunter.id, "respect=25000, cash=5000000, cb=10, energy=100, ammo=5000, health=100, muscle=500, loc='docks'");
  await call('POST', '/v1/armory/gun/lastresort/buy', { token: hunter.token });
  await recordPlayerIntel(pool, await acctOf(hunter.id), { id: sleeper.id, account_id: await acctOf(sleeper.id), name: sleeper.name, loc: 'docks' });

  // Go off the clock
  const s1 = await call('POST', '/v1/streets/sleep', { token: sleeper.token });
  assert.equal(s1.code, 200, `enter sleep: ${JSON.stringify(s1.body)}`);
  assert.equal(s1.body.sleeping, true);
  assert.equal(s1.body.sleepSeconds, Math.round(SLEEP_WINDOW.MS / 1000));

  // Hunter's fire and npcHit are refused with 'sleeping'
  await call('POST', `/v1/streets/${sleeper.id}/search`, { token: hunter.token });
  const fR = await call('POST', `/v1/streets/${sleeper.id}/fire`, { token: hunter.token, body: { rounds: 100 } });
  assert.equal(fR.body.error, 'sleeping', 'fire refused while target is off the clock');
  const nR = await call('POST', `/v1/streets/${sleeper.id}/npchit`, { token: hunter.token, body: { tier: 'legbreaker' } });
  assert.equal(nR.body.error, 'sleeping', 'npcHit refused while target is off the clock');

  // Acting ends the sleep window automatically
  await call('POST', '/v1/bank/deposit', { token: sleeper.token, body: { amount: 100 } });
  const meAfterAct = (await call('GET', '/v1/me', { token: sleeper.token })).body.character;
  assert.equal(meAfterAct.sleepSeconds, 0, 'acting auto-ends the sleep window');
  assert.equal(meAfterAct.sleepReady, false, 'once per UTC day');

  // Second sleep on same UTC day refused
  const s2 = await call('POST', '/v1/streets/sleep', { token: sleeper.token });
  assert.equal(s2.body.error, 'used', 'sleep window is once per UTC day');
}

// ════════════ 2 · LATE-SEASON RESPECT CATCH-UP ════════════
{
  assert.equal(catchupMultOf(5, 40, 5), 1, 'no catch-up before MIN_SEASON_DAY');
  assert.equal(catchupMultOf(35, 40, 30), 1, 'no catch-up within GAP_LEVELS');
  const mid = catchupMultOf(15, 35, 30); // gap = 20 -> 1 + (20-10)*0.05 = 1.5
  assert.equal(mid, 1.5, 'catch-up scales +0.05 per level beyond gap');
  assert.equal(catchupMultOf(1, 100, 60), CATCHUP.MAX_MULT, 'catch-up caps at MAX_MULT');
}

// ════════════ 3 · FIRST WEEK WALLET UNCOUPLED FROM CAPSTONE ════════════
{
  const p = await mk('NonCryptoPlayer');
  await seed(p.id, "respect=2500, cash=500000, lc_crime=1, gta_at=now(), bank=1000, path='enforcer'");
  const gR = await call('POST', '/v1/gangs', { token: p.token, body: { name: 'CoreWeekFam', tag: 'CWF' } });
  assert.equal(gR.code, 200);

  const ob = (await call('GET', '/v1/onboard', { token: p.token })).body;
  const walletTask = ob.tasks.find((t) => t.id === 'ob_wallet');
  assert.equal(walletTask?.optional, true, 'ob_wallet marked optional');

  // Claim all core tasks (excluding ob_wallet) -> capstone triggers on the final core task
  let sawCapstone = false;
  for (const t of ob.tasks.filter((x) => x.id !== 'ob_wallet')) {
    const r = await call('POST', `/v1/onboard/${t.id}/claim`, { token: p.token });
    assert.equal(r.code, 200, `claim ${t.id}: ${JSON.stringify(r.body)}`);
    if (r.body.capstone) sawCapstone = true;
  }
  assert.equal(sawCapstone, true, 'First Week capstone paid without linking a wallet');
}

// ════════════ 4 · DYNASTY CROWN ENDGAME CASH SINK ════════════
{
  const don = await mk('CrownDon');
  const cost1 = dynastyCrownCost(0);
  // Below MIN_LVL refused
  await seed(don.id, `respect=100, cash=${cost1 + 1000}`);
  assert.equal((await call('POST', '/v1/dynasty/crown', { token: don.token })).body.error, 'level');

  // At L40+ burns pocket cash, grants permanent prestige + title, zero OMR minted
  await seed(don.id, `respect=20000, cash=${cost1 + 5000}`);
  const c1 = await call('POST', '/v1/dynasty/crown', { token: don.token });
  assert.equal(c1.code, 200, `crown dynasty: ${JSON.stringify(c1.body)}`);
  assert.equal(c1.body.tier, 1);
  assert.equal(c1.body.title, DYNASTY_CROWN.TITLES[0]);
  assert.equal(c1.body.cost, cost1);
  assert.equal(c1.body.prestigeGained, DYNASTY_CROWN.PRESTIGE_GAIN);
  const meAfter = (await call('GET', '/v1/me', { token: don.token })).body.character;
  assert.equal(meAfter.dynastyCrown.tier, 1);
  assert.equal(meAfter.prestige, DYNASTY_CROWN.PRESTIGE_GAIN);
  assert.equal(meAfter.omr, 0, 'zero OMR minted');
}

// ════════════ 5 · CLIENT POLISH WIRING ════════════
{
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(html.includes('function showAllyBleedingBanner'), 'ally bleeding rescue banner wired');
  assert(html.includes('async function openBookDrawer'), 'interactive Book drawer wired');
  assert(html.includes('btn-open-book'), 'Open The Book button present in HUD');
  assert(html.includes('HOT TODAY'), 'hot crime badge present on crime cards');
  assert(html.includes('POST /v1/streets/sleep'), 'Off the Clock button present on Streets');
  assert(html.includes('window.__omertaSession?.recordOutcome'), 'session recap records act() outcomes');
  assert(html.includes('id="dyn-crown-go"') && html.includes("'/v1/dynasty/crown'"), 'Dynasty Crown card wired');
  assert(html.includes('id="hj-async"') && html.includes('body.asyncWindow = true'), '48h async heist checkbox wired');
  assert(html.includes('id="fv-family"') && html.includes('>FAMILY<'), 'Family-only favor checkbox and badge wired');
  assert(html.includes('data-mwelcome=') && html.includes("'/v1/mentor/welcome/'"), 'Mentor welcome envelope button wired');
  assert(html.includes('id="crew-autoinvite"') && html.includes("'/v1/crew/autoinvite'"), 'Starter crew autoinvite toggle wired');
  const adminHtml = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  assert(adminHtml.includes('Safety, Async &amp; Sink KPIs'), 'admin ops coach renders Garon KPIs');
  assert(html.includes('chapter-unlock-modal'), 'chapter-unlock story beat modal wired');
  assert(html.includes('start-dilemma-card') && html.includes("'/v1/callbacks/dilemma'"), 'Chapter 1 dilemma card wired');
  assert(html.includes('id="crew-ai-starter"') && html.includes("'/v1/crew/ai-starter'"), 'AI starter crew fallback wired');
}

// ════════════ 6 · AGENT TURN ALLY RESCUE & OPS KPI READOUT ════════════
{
  const ally = await mk('AgentMedic');
  const victim = await mk('DownedMate');
  const killer = await mk('ColdTrigger');
  await seed(ally.id, 'respect=500, cash=50000, energy=100, health=100');
  await seed(victim.id, 'respect=500, cash=50000, energy=100, health=100');
  // Put ally & victim in the same crew
  const cr = await call('POST', '/v1/crew', { token: ally.token, body: { name: 'MedicCrew' } });
  assert.equal(cr.code, 200);
  await call('POST', '/v1/crew/invite', { token: ally.token, body: { name: victim.name } });
  await call('POST', `/v1/crew/accept/${cr.body.id}`, { token: victim.token });
  // Put victim into active bleeding-out state
  const victimAcct = await acctOf(victim.id);
  const killerAcct = await acctOf(killer.id);
  await pool.query(
    `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, started_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,'bleeding',now(),now() + interval '90 seconds')`,
    [victim.id, victimAcct, killer.id, killerAcct, killer.name],
  );
  // Agent turn should surface rescue:<victim.id> as an executable action
  const turnRes = await call('GET', '/v1/agent/turn', { token: ally.token });
  assert.equal(turnRes.code, 200);
  const rescueAct = turnRes.body.actions.find((a) => a.id === `rescue:${victim.id}`);
  assert(rescueAct, 'agent turn surfaces urgent ally_rescue action');
  assert.equal(rescueAct.kind, 'ally_rescue');
  // Executing via POST /v1/agent/act rescues the ally
  const actRes = await call('POST', '/v1/agent/act', {
    token: ally.token,
    body: { turnId: turnRes.body.turnId, actionId: rescueAct.id },
  });
  assert.equal(actRes.code, 200, `agent rescue failed: ${JSON.stringify(actRes.body)}`);
  assert.equal(actRes.body.result.rescued, true);

  // Ops coach KPI readout reflects sleep window, dynasty crown, and bleed-out rescue
  const coach = await opsCoach(pool);
  assert(coach.kpis, 'opsCoach exposes kpis');
  assert(coach.kpis.bleedOuts.rescued >= 1, 'opsCoach counts rescued bleed-outs');
  assert(coach.kpis.sleepWindows7d >= 1, 'opsCoach counts 7d sleep windows');
  assert(coach.kpis.dynastyCrowns.count >= 1 && coach.kpis.dynastyCrowns.cashBurned >= dynastyCrownCost(0), 'opsCoach counts dynasty crown burns');
}

// ════════════ 7 · CHAPTER 1 DILEMMA -> L25-35 CALLBACK, BOOK ENDGAME SINKS, AI STARTER CREW ════════════
{
  // Book Ch 7-9 include Dynasty Crown & Clean Hands Seal milestones
  const p = await mk('DilemmaVic');
  const bk = (await call('GET', '/v1/book', { token: p.token })).body;
  const ch7Goals = bk.chapters[6].milestones.flatMap((m) => m.missions.flatMap((mi) => mi.goals.map((g) => g.id)));
  const ch8Goals = bk.chapters[7].milestones.flatMap((m) => m.missions.flatMap((mi) => mi.goals.map((g) => g.id)));
  const ch9Goals = bk.chapters[8].milestones.flatMap((m) => m.missions.flatMap((mi) => mi.goals.map((g) => g.id)));
  assert(ch7Goals.includes('g_crown_1') && ch7Goals.includes('g_rico_seal_1'), 'Ch 7 includes Dynasty Crown Tier 1 & Clean Hands Seal');
  assert(ch8Goals.includes('g_crown_3'), 'Ch 8 includes Dynasty Crown Tier 3');
  assert(ch9Goals.includes('g_crown_5'), 'Ch 9 includes Dynasty Crown Tier 5');

  // Dilemma gated at L3, latches once, pays off at L25-35 via maybeCallback
  const dLow = await call('POST', '/v1/callbacks/dilemma', { token: p.token, body: { choice: 'spare' } });
  assert.equal(dLow.body.error, 'level');
  await seed(p.id, 'respect=100');
  const dState = (await call('GET', '/v1/callbacks/dilemma', { token: p.token })).body;
  assert.equal(dState.available, true);
  const dOk = await call('POST', '/v1/callbacks/dilemma', { token: p.token, body: { choice: 'spare' } });
  assert.equal(dOk.code, 200);
  assert.equal(dOk.body.choice, 'spare');
  const dDup = await call('POST', '/v1/callbacks/dilemma', { token: p.token, body: { choice: 'lean' } });
  assert.equal(dDup.body.error, 'already');
  await seed(p.id, 'respect=6500');
  const cb = await maybeCallback(pool, await acctOf(p.id));
  assert(cb && cb.payload?.id === 'dilemma_spare_echo', `expected dilemma_spare_echo callback, got ${JSON.stringify(cb)}`);

  // Opt-in labelled [AI CREW] starter pack fallback
  const solo = await mk('ColdStartSolo');
  const cbBefore = (await call('GET', '/v1/crew', { token: solo.token })).body;
  assert.equal(cbBefore.aiStarterAvailable, true);
  const aiRes = await call('POST', '/v1/crew/ai-starter', { token: solo.token, body: {} });
  assert.equal(aiRes.code, 200, `ai-starter failed: ${JSON.stringify(aiRes.body)}`);
  assert(aiRes.body.name.startsWith('[AI CREW]'), 'AI starter crew is clearly labelled');
  assert.equal(aiRes.body.isAiStarter, true);
  const cbAfter = (await call('GET', '/v1/crew', { token: solo.token })).body;
  assert.equal(cbAfter.crew.isAiStarter, true);
}

// Ledger invariants check (non-seeded checks)
const inv = await runLedgerInvariants(pool, { alert: false });
for (const c of inv.checks) {
  if (c.name === 'character cash' || c.name === 'ammo conservation' || c.name === 'cb conservation') continue;
  assert.equal(Number(c.drift), 0, `ledger invariant ${c.name} drift must be 0 (got ${c.drift})`);
}

console.log('✓ polish-fairness (sleep window, catch-up, First Week wallet uncoupling, dynasty crown sink, client polish) passed');
await app.close();
