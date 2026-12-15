// Depth Wave 4 Worker B verification suite:
// - Populated Consigliere capabilities: get_territory_events, get_known_clues, get_group_resources (crew),
//   get_season_rank_context (liveRank), get_mystery_context (choices), get_active_missions,
//   get_opportunities & get_actionable_context (crew/family/territory buckets), Market V2 stack awareness
//   on get_protocol_state / get_bond_context / get_pol_context (and honest unavailable on RBS / liquidity turf).
// - Expanded Consigliere event topics: family.operation.available, territory.control.changed,
//   mystery.state.changed, mission.available, season.milestone.near (keeping operation.ready unsupported
//   and private notification payloads redacted).
// - Unified prepared action target dispatch in actions.ts (no split dispatch in service.ts).
// - Curated delegated /mcp allowlist (<= 20 tools including newly populated safe read capabilities)
//   and consigliere.js scope badges + live event topics UI metadata.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.STANDING_CACHE_MS = '0';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const { buildServer } = await import('./server-fixture.js');
const { adultAuthFixture } = await import('./auth-fixture.js');
const { SCOPES } = await import('../src/gateway/security.ts');
const { actionTarget } = await import('../src/gateway/actions.ts');
const { createEventGateway } = await import('../src/gateway/events.ts');
const { createContextGateway } = await import('../src/gateway/context.ts');

assert(!process.env.DATABASE_URL, 'Wave 4 Worker B test requires isolated pg-mem/PGlite.');

const app = await buildServer();
const pool = app.pool;

function guardedReadOnlyPool(targetPool) {
  return {
    async query(statement, ...args) {
      const sql = (typeof statement === 'string' ? statement : statement.text)
        .replace(/--[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/FOR\s+UPDATE\b/gi, '');
      assert(
        !/\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP)\b/i.test(sql),
        'Read capability attempted a durable DB write: ' + sql.slice(0, 160),
      );
      return targetPool.query(statement, ...args);
    },
  };
}

async function inject(method, url, token = null, payload = undefined, headers = {}) {
  const res = await app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: adultAuthFixture(method, url, payload) } : {}),
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' && url !== '/v1/gateway/connections' && url !== '/mcp' ? { 'idempotency-key': crypto.randomUUID() } : {}),
      ...headers,
    },
  });
  let body = null;
  try { body = res.json(); } catch { body = res.body; }
  return { status: res.statusCode, body, headers: res.headers };
}

async function callGw(token, capability, args = {}) {
  return inject('POST', '/v1/gateway/call', token, {
    capability,
    arguments: args,
    requestId: crypto.randomUUID(),
  });
}

async function rpc(body, token) {
  return inject('POST', '/mcp', token, body, { 'content-type': 'application/json' });
}

try {
  // ── Seed human players, crew, family, territory, mysteries, clues, heists, ops, and season pass ──
  const aliceAcct = crypto.randomUUID();
  const bobAcct = crypto.randomUUID();
  const rivalAcct = crypto.randomUUID();
  const aliceChar = `${aliceAcct}-ch`;
  const bobChar = `${bobAcct}-ch`;
  const rivalChar = `${rivalAcct}-ch`;

  for (const [acct, ch, name, respect, cash, loc, kills, heistCount] of [
    [aliceAcct, aliceChar, 'Don Lucia', 25000, 350000, 'docks', 12, 5],
    [bobAcct, bobChar, 'Vito Peer', 40000, 909090, 'docks', 25, 10],
    [rivalAcct, rivalChar, 'Rival Marco', 5000, 120000, 'foundry', 1, 0],
  ]) {
    await pool.query("INSERT INTO accounts(id,auth_provider,auth_subject) VALUES($1,'test',$1)", [acct]);
    await pool.query(
      'INSERT INTO account_persistent(account_id, kills, heists_pulled, tycoon_earned, wallet_address) VALUES($1,$2,$3,$4,$5)',
      [acct, kills, heistCount, kills * 50000, `WALLET_SECRET_${acct.slice(0, 8)}`],
    );
    await pool.query(
      'INSERT INTO characters(id,account_id,name,season,cash,respect,muscle,cunning,speed,energy,nerve,loc) VALUES($1,$2,$3,1,$4,$5,30,30,30,100,50,$6)',
      [ch, acct, name, cash, respect, loc],
    );
  }
  // Give Alice a gun so higher missions can also qualify
  await pool.query("INSERT INTO character_guns(character_id, gun_id) VALUES($1, 'broom')", [aliceChar]);
  await pool.query("UPDATE characters SET gun='broom' WHERE id=$1", [aliceChar]);

  // Peer private car that must NEVER leak via Crew resources
  await pool.query("INSERT INTO cars(id,character_id,model_id,trim_id,dmg) VALUES('PEER_SECRET_CAR',$1,'junker','stock',0)", [bobChar]);

  // Crew + WorldGraph operation + active Crew Heist (with ratted flag that must NEVER leak!)
  const crewId = 'crew-wave4b';
  await pool.query("INSERT INTO crews(id,name,leader_account) VALUES($1,'Pier Nine Syndicate',$2)", [crewId, aliceAcct]);
  await pool.query("INSERT INTO crew_members(crew_id,account_id,name) VALUES($1,$2,'Don Lucia'),($1,$3,'Vito Peer')", [crewId, aliceAcct, bobAcct]);

  const heistId = 'heist-wave4b-1';
  await pool.query(
    "INSERT INTO crew_heists(id,job,leader_character,status,open_to_agents,created_at) VALUES($1,'jewel',$2,'planning',true,now())",
    [heistId, bobChar],
  );
  await pool.query(
    "INSERT INTO crew_heist_members(heist_id,character_id,role,ratted) VALUES($1,$2,'brains',true)",
    [heistId, bobChar],
  );

  const worldOpId = 'op-wave4b-pier';
  await pool.query(
    `INSERT INTO world_operations(id,graph_id,graph_version,operation_node_id,crew_id,opened_by_account_id,status,created_at,updated_at)
     VALUES($1,'quiet-pier-run',1,'op:quiet-pier-run',$2,$3,'forming',now(),now())`,
    [worldOpId, crewId, aliceAcct],
  );

  // Family + Vassal NPC gang + Rival gang + Diplomacy + War + Territory + Sov structure + Sealed Bid
  const famId = 'fam-lucia';
  const rivalFamId = 'fam-rival';
  const allyFamId = 'fam-ally';
  const vassalFamId = 'fam-vassal-npc';
  await pool.query(
    "INSERT INTO gangs(id,name,tag,treasury,ammo_bank,omr_reserve,war_with,war_until,war_score_us,war_score_them,weekly_week,weekly_progress,weekly_done) VALUES($1,'Lucia Crime Family','LUC',500000,250,42,$2,now() + interval '6 hours',7,4,10,2,false)",
    [famId, rivalFamId],
  );
  await pool.query("INSERT INTO gangs(id,name,tag) VALUES($1,'Rival Outfit','RIV'),($2,'Harbor Allies','HBR')", [rivalFamId, allyFamId]);
  await pool.query(
    "INSERT INTO gangs(id,name,tag,npc_flag,held_by_gang,held_since,tribute_at) VALUES($1,'Dockside Vassals','VAS',true,$2,now() - interval '6 hours',now() - interval '5 hours')",
    [vassalFamId, famId],
  );
  await pool.query("INSERT INTO gang_members(gang_id,character_id,role) VALUES($1,$2,'boss')", [famId, aliceChar]);
  await pool.query(
    "INSERT INTO gang_relations(gang_a,gang_b,kind,proposed_by,accepted) VALUES($1,$2,'pact',$2,false)",
    [famId, allyFamId],
  );

  // Territory: seized district, active contest with secret sealed bid, sovereignty structure, and owned racket with pending income + upkeep + specialist ready
  const seizedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const contestUntil = new Date(Date.now() + 2 * 3600_000).toISOString();
  await pool.query(
    "INSERT INTO districts(id,holder_gang,seized_at,contest_until) VALUES('docks',$1,$2,$3) ON CONFLICT (id) DO UPDATE SET holder_gang=EXCLUDED.holder_gang, seized_at=EXCLUDED.seized_at, contest_until=EXCLUDED.contest_until",
    [famId, seizedAt, contestUntil],
  );
  await pool.query(
    "INSERT INTO district_bids(district_id,gang_id,amount) VALUES('docks',$1,777666555)",
    [rivalFamId],
  );
  await pool.query(
    "INSERT INTO sov_structures(district_id,gang_id,tier,window_hour,built_at,upkeep_at) VALUES('docks',$1,2,18,now() - interval '5 minutes',now())",
    [famId],
  );
  await pool.query(
    `INSERT INTO territory_rackets(district_id,owner_gang,tier,kind,last_income_at,upkeep_at,scrutiny,scrutiny_at,fortitude,specialist,spec_power,op_at)
     VALUES('docks',$1,2,'smuggling',now() - interval '4 hours',now() - interval '3 hours',10,now(),1,$2,60,now() - interval '12 hours')`,
    [famId, aliceChar],
  );

  // Active Clue Scroll (with secret salt that must NEVER leak!)
  await pool.query(
    "INSERT INTO clue_scrolls(character_id,salt,step,steps,tier) VALUES($1,'SECRET_CLUE_SALT_999',1,3,'medium')",
    [aliceChar],
  );

  // Started WorldGraph mystery ('property-investigation') with discovered choice + discovered evidence
  const mystInstId = 'myst-wave4b-prop';
  await pool.query(
    `INSERT INTO mystery_instances(id,owner_scope,owner_id,authority_account_id,graph_id,graph_version,status,created_at,updated_at)
     VALUES($1,'character',$2,$3,'property-investigation',1,'active',now() - interval '5 minutes',now() - interval '4 minutes')`,
    [mystInstId, aliceChar, aliceAcct],
  );
  await pool.query(
    `INSERT INTO mystery_node_state(instance_id,node_id,state,discovered_at,completed_at,updated_at) VALUES
     ($1,'mystery:property-briefing','completed',now() - interval '5 minutes',now() - interval '4 minutes',now() - interval '4 minutes'),
     ($1,'mystery:property-ledger','completed',now() - interval '4 minutes',now() - interval '3 minutes',now() - interval '3 minutes'),
     ($1,'choice:property-approach','discovered',now() - interval '3 minutes',NULL,now() - interval '3 minutes'),
     ($1,'evidence:property-occupancy','discovered',now() - interval '2 minutes',NULL,now() - interval '2 minutes')`,
    [mystInstId],
  );

  // Activate Season Pass so pass claim + season.milestone.near are active
  await pool.query(
    "UPDATE account_persistent SET pass_until = now() + interval '20 days', pass_tier = 0, pass_at = NULL WHERE account_id = $1",
    [aliceAcct],
  );

  // Issue human JWT + delegated Consigliere tokens (full scopes & player-only scopes)
  const aliceJwt = app.jwt.sign({ sub: aliceAcct, tv: 0 });
  const fullScopes = SCOPES.filter((s) => s !== 'omerta.actions.commit');
  const fullConn = (await inject('POST', '/v1/gateway/connections', aliceJwt, {
    provider: 'claude',
    label: 'Wave4B Full Adviser',
    scopes: fullScopes,
    expiresInSeconds: 3600,
  })).body;
  assert.ok(fullConn.token?.startsWith('ogw_'), 'Created full Consigliere token');

  const worldOnlyConn = (await inject('POST', '/v1/gateway/connections', aliceJwt, {
    provider: 'mcp',
    label: 'World Only',
    scopes: ['omerta.world.read'],
    expiresInSeconds: 3600,
  })).body;

  const playerOnlyConn = (await inject('POST', '/v1/gateway/connections', aliceJwt, {
    provider: 'mcp',
    label: 'Player Only',
    scopes: ['omerta.player.read'],
    expiresInSeconds: 3600,
  })).body;

  // ── 1. Verify zero DB writes on ALL upgraded read capabilities via guarded pool ──
  {
    const guardedCtx = createContextGateway({ pool: guardedReadOnlyPool(pool) });
    const allCtx = { scopes: fullScopes };
    for (const [cap, args] of [
      ['get_territory_events', {}],
      ['get_known_clues', {}],
      ['get_group_resources', { group: 'crew' }],
      ['get_group_resources', { group: 'family' }],
      ['get_season_rank_context', {}],
      ['get_mystery_context', { graphId: 'property-investigation' }],
      ['get_active_missions', {}],
      ['get_opportunities', {}],
      ['get_actionable_context', {}],
      ['get_protocol_state', {}],
      ['get_bond_context', {}],
      ['get_pol_context', {}],
      ['get_rbs_context', {}],
      ['get_liquidity_turf_context', {}],
    ]) {
      await guardedCtx.execute(cap, aliceAcct, args, allCtx);
    }
  }

  // ── 2. get_territory_events (public vs family scoped, never sealed bids) ──
  {
    const worldRes = await callGw(worldOnlyConn.token, 'get_territory_events');
    assert.equal(worldRes.status, 200, JSON.stringify(worldRes.body));
    const wd = worldRes.body.data;
    assert.equal(wd.available, true, 'get_territory_events is available');
    assert.ok(wd.events.some((e) => e.type === 'territory.control.changed' && e.district === 'docks'), 'Includes district seizure');
    assert.ok(wd.events.some((e) => e.type === 'territory.contest.active' && e.district === 'docks'), 'Includes active contest');
    assert.ok(wd.events.some((e) => e.type === 'territory.sovereignty.structure' && e.district === 'docks' && e.tier === 2), 'Includes sovereignty structure');
    assert.equal(wd.events.some((e) => e.scope === 'family'), false, 'World-only token does not see family-scoped racket events');
    assert.equal(JSON.stringify(wd).includes('777666555'), false, 'Sealed bid amounts never leak');

    const fullRes = await callGw(fullConn.token, 'get_territory_events');
    assert.equal(fullRes.status, 200);
    assert.ok(fullRes.body.data.events.some((e) => e.type === 'territory.operation.completed' && e.scope === 'family'), 'Full token sees own family territory op event');
    assert.equal(JSON.stringify(fullRes.body.data).includes('777666555'), false, 'Sealed bid amounts still never leak');
  }

  // ── 3. get_known_clues (active clue scroll + discovered WorldGraph evidence, never salt/solutions) ──
  {
    const res = await callGw(fullConn.token, 'get_known_clues');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const d = res.body.data;
    assert.ok(d.scroll && d.scroll.tier === 'medium' && d.scroll.riddle, 'Returns active clue scroll riddle');
    assert.ok(d.clues.some((c) => c.source === 'clue_scroll' && c.tier === 'medium'), 'clues[] includes active clue scroll');
    const mystClue = d.clues.find((c) => c.source === 'mystery' && c.nodeId === 'evidence:property-occupancy');
    assert.ok(mystClue && mystClue.evidence.some((e) => e.includes('north frontage wall')), 'clues[] includes discovered WorldGraph mystery evidence');
    assert.equal(JSON.stringify(d).includes('SECRET_CLUE_SALT_999'), false, 'Clue salt never leaks');
    assert.equal(JSON.stringify(d).includes('answerId'), false, 'Clue solution answerId never leaks');
  }

  // ── 4. get_group_resources (group: 'crew' populated, member inventories & ratted stay private) ──
  {
    const res = await callGw(fullConn.token, 'get_group_resources', { group: 'crew' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const d = res.body.data;
    assert.equal(d.available, true, 'Crew group resources is available');
    assert.equal(d.crew?.id, crewId, 'Returns real Crew membership');
    assert.equal(d.crew?.memberCount, 2);
    assert.equal(d.activeHeist?.id, heistId, 'Returns active planning Crew Heist');
    assert.ok(d.activeHeist.openRoles.length >= 1, 'Includes open heist roles');
    assert.ok(d.operations.active.some((o) => o.operationId === worldOpId && o.graphId === 'quiet-pier-run'), 'Returns live WorldGraph Crew Operation');
    assert.equal(d.sharedInventory, null, 'Member inventories remain private');
    const serialized = JSON.stringify(d);
    assert.equal(serialized.includes('PEER_SECRET_CAR'), false, 'Peer private car never leaks');
    assert.equal(serialized.includes('909090'), false, 'Peer private cash never leaks');
    assert.equal(serialized.includes('ratted'), false, 'Silent ratted flag never leaks');

    const famRes = await callGw(fullConn.token, 'get_group_resources', { group: 'family' });
    assert.equal(famRes.status, 200);
    assert.equal(famRes.body.data.resources.cash, 500000);
  }

  // ── 5. get_season_rank_context (liveRank rank + percentile from standing.ts) ──
  {
    const res = await callGw(playerOnlyConn.token, 'get_season_rank_context');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const lr = res.body.data.liveRank;
    assert.ok(lr && lr.rank === 2 && lr.of === 3, `Expected Alice rank 2 of 3, got ${JSON.stringify(lr)}`);
    assert.ok(typeof lr.percentile === 'number' && lr.percentile > 0 && lr.percentile <= 100, 'Computed real standing percentile');
    assert.ok(lr.standing > 0 && typeof lr.title === 'string', 'Computed real standing score and title');
    assert.ok(Array.isArray(lr.leaders) && lr.leaders[0].name === 'Vito Peer', 'Includes top City Standing leaders');
  }

  // ── 6. get_mystery_context (choices before and after committing mystery_choices) ──
  {
    const before = await callGw(fullConn.token, 'get_mystery_context', { graphId: 'property-investigation' });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    const chBefore = before.body.data.choices.find((c) => c.nodeId === 'choice:property-approach');
    assert.ok(chBefore, 'Exposes discovered choice node');
    assert.equal(chBefore.committedChoiceId, null);
    assert.equal(chBefore.options.length, 2);

    await pool.query(
      "INSERT INTO mystery_choices(instance_id,node_id,choice_id,result_json,committed_at) VALUES($1,'choice:property-approach','witness','{}',now())",
      [mystInstId],
    );
    await pool.query(
      "UPDATE mystery_node_state SET state='completed', completed_at=now(), updated_at=now() WHERE instance_id=$1 AND node_id='choice:property-approach'",
      [mystInstId],
    );

    const after = await callGw(fullConn.token, 'get_mystery_context', { graphId: 'property-investigation' });
    assert.equal(after.status, 200);
    const chAfter = after.body.data.choices.find((c) => c.nodeId === 'choice:property-approach');
    assert.equal(chAfter.committedChoiceId, 'witness', 'Reflects committed mystery choice');
    assert.ok(chAfter.committedAt, 'Includes committedAt timestamp');
    assert.equal(chAfter.options.find((o) => o.id === 'witness').chosen, true, 'Marks chosen option');
  }

  // ── 7. get_active_missions (real next/ready missions from MISSIONS + missions_done) ──
  {
    const res1 = await callGw(playerOnlyConn.token, 'get_active_missions');
    assert.equal(res1.status, 200, JSON.stringify(res1.body));
    assert.ok(res1.body.data.active.length > 0, 'active[] is populated with real missions');
    assert.ok(res1.body.data.active.some((m) => m.id === 'm1' && m.status === 'ready'), 'm1 is active & ready');
    assert.equal('publishedBaseRewards' in res1.body.data.active[0], false, 'player.read-only does not expose economic reward breakdown');

    await pool.query("INSERT INTO missions_done(character_id,mission_id) VALUES($1,'m1')", [aliceChar]);
    const res2 = await callGw(playerOnlyConn.token, 'get_active_missions');
    assert.equal(res2.status, 200);
    assert.ok(res2.body.data.completed.includes('m1'), 'm1 recorded in completed');
    assert.equal(res2.body.data.active.some((m) => m.id === 'm1'), false, 'Completed m1 leaves active[]');
  }

  // ── 8. get_opportunities & get_actionable_context (crew, family, territory buckets + scope isolation) ──
  {
    const playerOnlyAct = await callGw(playerOnlyConn.token, 'get_actionable_context');
    assert.equal(playerOnlyAct.status, 200);
    assert.deepEqual(playerOnlyAct.body.data.crew, [], 'player.read-only keeps crew bucket empty');
    assert.deepEqual(playerOnlyAct.body.data.family, [], 'player.read-only keeps family bucket empty');
    assert.deepEqual(playerOnlyAct.body.data.territory, [], 'player.read-only keeps territory bucket empty');

    const fullAct = await callGw(fullConn.token, 'get_actionable_context', { limit: 50 });
    assert.equal(fullAct.status, 200, JSON.stringify(fullAct.body));
    const b = fullAct.body.data;
    assert.ok(b.crew.some((x) => x.subtype === 'crew_heist' && x.heistId === heistId), 'crew bucket includes open crew heist');
    assert.ok(b.crew.some((x) => x.subtype === 'world_operation' && x.operationId === worldOpId), 'crew bucket includes Quiet Pier Run operation');
    assert.ok(b.family.some((x) => x.subtype === 'vassal_tribute'), 'family bucket includes vassal tribute');
    assert.ok(b.family.some((x) => x.subtype === 'family_war'), 'family bucket includes active family war');
    assert.ok(b.family.some((x) => x.subtype === 'alliance_proposal'), 'family bucket includes incoming alliance proposal');
    assert.ok(b.territory.some((x) => x.subtype === 'territory_collect' && x.district === 'docks'), 'territory bucket includes racket collect');
    assert.ok(b.territory.some((x) => x.subtype === 'territory_upkeep' && x.district === 'docks'), 'territory bucket includes racket upkeep');
    assert.ok(b.territory.some((x) => x.subtype === 'territory_op' && x.district === 'docks'), 'territory bucket includes ready territory op');
    assert.ok(b.territory.some((x) => x.subtype === 'territory_contest' && x.district === 'docks'), 'territory bucket includes active contest');
  }

  // ── 9. Market V2 stack awareness on protocol / bond / pol & honest unavailable on RBS / liquidity turf ──
  {
    for (const cap of ['get_protocol_state', 'get_bond_context', 'get_pol_context']) {
      const res = await callGw(fullConn.token, cap);
      assert.equal(res.status, 200, `${cap}: ${JSON.stringify(res.body)}`);
      const d = res.body.data;
      assert.equal(d.stack, 'market-v2', `${cap} reports stack: 'market-v2'`);
      assert.equal(d.feePolicyBps, 400, `${cap} reports feePolicyBps: 400`);
      assert.equal(d.ethStaking?.contract, 'OmertaEthStakingV2', `${cap} includes ethStaking`);
      assert.equal(d.ethStaking?.rewardCurrency, 'ETH');
      assert.equal(d.inventoryBond?.contract, 'OmertaInventoryBondV2', `${cap} includes inventoryBond`);
    }
    const rbs = await callGw(fullConn.token, 'get_rbs_context');
    assert.equal(rbs.status, 200);
    assert.equal(rbs.body.data.available, false, 'get_rbs_context stays honestly unavailable');
    const liqTurf = await callGw(fullConn.token, 'get_liquidity_turf_context');
    assert.equal(liqTurf.status, 200);
    assert.equal(liqTurf.body.data.territoryLinkage.available, false, 'get_liquidity_turf_context stays honestly unavailable');
    assert.equal(liqTurf.body.data.protocol.stack, 'market-v2', 'Embedded protocol carries Market V2 awareness');
  }

  // ── 10. 5 new Consigliere event topics + cursor dedupe + privacy + unsupported operation.ready ──
  {
    const bus = new EventEmitter();
    const evGw = createEventGateway({
      pool,
      bus,
      authorize: async (p) => p,
    });
    const alicePrincipal = { accountId: aliceAcct, connectionId: fullConn.connection.id, scopes: [...fullScopes] };
    const playerOnlyPrincipal = { accountId: aliceAcct, connectionId: playerOnlyConn.connection.id, scopes: ['omerta.player.read'] };
    const rivalPrincipal = { accountId: rivalAcct, connectionId: crypto.randomUUID(), scopes: [...fullScopes] };
    await pool.query(
      "INSERT INTO agent_gateway_connections(id, account_id, provider, label, token_hash, scopes_json, token_version, expires_at) VALUES($1, $2, 'mcp', 'Rival', $1, '[]', 0, now() + interval '1 day')",
      [rivalPrincipal.connectionId, rivalAcct],
    );

    const pCatalog = await evGw.catalog(playerOnlyPrincipal);
    assert.deepEqual(pCatalog.topics.map((t) => t.topic), ['player.notification'], 'player.read-only catalog preserves exact legacy topic set');
    assert.ok(pCatalog.unavailable.some((u) => u.topic === 'operation.ready'), 'operation.ready stays in unavailable');

    const fCatalog = await evGw.catalog(alicePrincipal);
    const newTopics = [
      'family.operation.available',
      'territory.control.changed',
      'mystery.state.changed',
      'mission.available',
      'season.milestone.near',
    ];
    for (const topic of newTopics) {
      assert.ok(fCatalog.topics.some((t) => t.topic === topic), `Full catalog advertises ${topic}`);
    }
    await assert.rejects(() => evGw.subscribe(alicePrincipal, { topics: ['operation.ready'] }), (err) => err.code === 'unsupported_event_topic');

    // Insert private notification to confirm payload never leaks
    await pool.query(
      "INSERT INTO notifications(id,character_id,type,payload,created_at) VALUES('notif-priv-w4b',$1,'secret_internal',$2,now())",
      [aliceChar, JSON.stringify({ secret: 'NEVER_LEAK_WAVE4B' })],
    );

    const sub = await evGw.subscribe(alicePrincipal, { topics: [...newTopics, 'player.notification'] });
    const page1 = await evGw.read(alicePrincipal, { subscriptionId: sub.id, limit: 100 });
    const gotTopics = new Set(page1.events.map((e) => e.topic));
    for (const topic of newTopics) {
      assert.ok(gotTopics.has(topic), `Read delivered live ${topic} event (got: ${[...gotTopics].join(', ')})`);
    }
    assert.equal(JSON.stringify(page1.events).includes('NEVER_LEAK_WAVE4B'), false, 'Private notifications never leak');
    assert.equal(JSON.stringify(page1.events).includes('777666555'), false, 'Sealed bids never leak in territory events');

    // Cursor replay yields zero duplicates
    const page2 = await evGw.read(alicePrincipal, { subscriptionId: sub.id, after: page1.nextCursor, limit: 100 });
    assert.equal(page2.events.length, 0, 'Subsequent read with nextCursor yields zero duplicate events');

    // Rival account cannot see Alice's mysteries or family operations
    const rivalSub = await evGw.subscribe(rivalPrincipal, { topics: ['mystery.state.changed', 'family.operation.available'] });
    const rivalPage = await evGw.read(rivalPrincipal, { subscriptionId: rivalSub.id, limit: 50 });
    assert.equal(rivalPage.events.length, 0, 'Foreign account cannot see Alice mysteries or crew/family operations');
  }

  // ── 11. Unified prepared action dispatch in actions.ts (zero split dispatch in service.ts) ──
  {
    assert.deepEqual(actionTarget('prepare_transaction', { action: 'concession_bid', concessionId: '10:harbor_charter', amount: 50000 }), {
      url: '/v1/concessions/10%3Aharbor_charter/bid',
      body: { amount: 50000 },
    });
    assert.deepEqual(actionTarget('prepare_transaction', { action: 'concession_refund' }), {
      url: '/v1/concessions/claim-refund',
      body: {},
    });
    assert.deepEqual(actionTarget('prepare_transaction', { action: 'b2b_fill', orderId: 'ord-1' }), {
      url: '/v1/business/b2b/ord-1/fill',
      body: {},
    });
    assert.deepEqual(actionTarget('prepare_transaction', { action: 'convoy_escort', convoyId: 'cv-1' }), {
      url: '/v1/convoy/cv-1/escort',
      body: {},
    });
    assert.deepEqual(actionTarget('prepare_transaction', { action: 'city_intel', sourceId: 'docks-wire' }), {
      url: '/v1/syndicate/city-intel',
      body: { sourceId: 'docks-wire' },
    });
    const serviceSrc = fs.readFileSync(new URL('../src/gateway/service.ts', import.meta.url), 'utf8');
    assert.equal(serviceSrc.includes('resolveGatewayTarget'), false, 'service.ts has no split resolveGatewayTarget dispatch');
    assert.equal(serviceSrc.includes('concession_bid'), false, 'service.ts delegates all prepare_transaction routes to actions.ts');
  }

  // ── 12. Curated delegated /mcp allowlist (<= 20 tools + 4 newly populated read capabilities) & consigliere.js ──
  {
    const mcpList = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, fullConn.token);
    assert.equal(mcpList.status, 200);
    const tools = mcpList.body.result.tools;
    assert.ok(tools.length >= 10 && tools.length <= 20, `Curated MCP tools stay within 10–20 (got ${tools.length})`);
    for (const name of ['get_territory_events', 'get_known_clues', 'get_season_rank_context', 'get_active_missions']) {
      assert.ok(tools.some((t) => t.name === name), `Curated delegated /mcp exposes ${name}`);
    }

    const mcpRank = await rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_season_rank_context', arguments: {} },
    }, fullConn.token);
    assert.equal(mcpRank.status, 200);
    assert.equal(mcpRank.body.result.isError, undefined);
    const rankPayload = JSON.parse(mcpRank.body.result.content[0].text);
    assert.equal(rankPayload.gameData.data.liveRank.rank, 2, 'Delegated /mcp call to get_season_rank_context returns live rank');

    const scopesRes = await inject('GET', '/v1/gateway/scopes', aliceJwt);
    assert.equal(scopesRes.status, 200);
    assert.ok(Array.isArray(scopesRes.body.eventTopics) && scopesRes.body.eventTopics.length === 10, 'GET /v1/gateway/scopes exposes all 10 live event topics');

    const consigliereJs = fs.readFileSync(new URL('../public/consigliere.js', import.meta.url), 'utf8');
    assert.match(consigliereJs, /SCOPE_META/, 'consigliere.js defines SCOPE_META badges/descriptions');
    assert.match(consigliereJs, /live-event-topics/, 'consigliere.js renders live event topics');
    assert.match(consigliereJs, /territory\.control\.changed/, 'consigliere.js lists new live event topics');
  }

  console.log('✅ depth-wave-4-worker-b: PASS — all populated Consigliere capabilities, Market V2 awareness, 5 new event topics, unified actions.ts dispatch, curated /mcp allowlist & consigliere.js metadata verified');
} finally {
  await app.close();
}
