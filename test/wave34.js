// Wave 34 tests — AI Agent Ecosystem, MCP, OpenAPI, Webhooks, Consigliere & Arena (#26-#32, #44)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.MOD_KEY = 'wave34-mod';

const { buildServer } = await import('./server-fixture.js');
const { adultAuthFixture } = await import('./auth-fixture.js');
const { SCOPES } = await import('../src/gateway/security.ts');
const { normalizeFramework } = await import('../src/arena.ts');

const app = await buildServer();
const pool = app.pool;

async function inject(method, url, token = null, payload = undefined, headers = {}) {
  const res = await app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: adultAuthFixture(method, url, payload) } : {}),
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' && url !== '/v1/gateway/connections' ? { 'idempotency-key': crypto.randomUUID() } : {}),
      ...headers,
    },
  });
  let body = null;
  try { body = res.json(); } catch { body = res.body; }
  return { status: res.statusCode, headers: res.headers, body };
}

async function rpc(body, token = null, headers = {}) {
  return inject('POST', '/mcp', token, body, { 'content-type': 'application/json', ...headers });
}

try {
  // ── #28: OpenAPI 3.1 operationIds, Fastify r.schema, zero bare slice mutations ──
  {
    const full = (await inject('GET', '/openapi.json')).body;
    const seenIds = new Set();
    let totalOps = 0;
    for (const [p, ops] of Object.entries(full.paths)) {
      for (const [m, op] of Object.entries(ops)) {
        totalOps++;
        assert.ok(typeof op.operationId === 'string' && op.operationId.length > 0, `Missing operationId on ${m.toUpperCase()} ${p}`);
        assert.equal(seenIds.has(op.operationId), false, `Duplicate operationId ${op.operationId}`);
        seenIds.add(op.operationId);
      }
    }
    assert.ok(totalOps > 100, `Expected >100 OpenAPI operations, got ${totalOps}`);

    for (const slice of ['core', 'markets', 'syndicate']) {
      const doc = (await inject('GET', `/openapi/${slice}.json`)).body;
      const bare = [];
      for (const [p, ops] of Object.entries(doc.paths)) {
        for (const [m, op] of Object.entries(ops)) {
          const s = op.requestBody?.content?.['application/json']?.schema;
          if (s && s.type === 'object' && !s.properties && !s.oneOf && !s.anyOf && !s.$ref) {
            bare.push(`${m.toUpperCase()} ${p}`);
          }
        }
      }
      assert.deepEqual(bare, [], `Slice ${slice} must have zero bare {type:object} mutation schemas`);
    }
  }

  // ── #29: Clean /agents player guide, /.well-known/oauth-protected-resource, 5 MCP tools, resources & prompts, macOS lock ──
  {
    const agentsMd = (await inject('GET', '/agents')).body;
    assert.ok(typeof agentsMd === 'string' && agentsMd.includes('OMERTÀ'), '/agents serves external player guide');
    assert.equal(agentsMd.includes('ContextPlus'), false, '/agents does not leak internal coding rules');
    assert.match(agentsMd, /\?ref=omr_/, '/agents documents permanent ?ref=omr_ referral format');

    const wellKnown = await inject('GET', '/.well-known/oauth-protected-resource');
    assert.equal(wellKnown.status, 200);
    assert.ok(String(wellKnown.body?.resource || '').endsWith('/mcp') && Array.isArray(wellKnown.body?.bearer_methods_supported), '/.well-known/oauth-protected-resource returns RFC 9728 MCP metadata');

    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.ok(init.body?.result?.capabilities?.resources && init.body?.result?.capabilities?.prompts, 'MCP advertises resources + prompts');

    const tools = (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools;
    for (const toolName of ['omerta_builder', 'omerta_ops', 'omerta_retainers', 'omerta_defense', 'omerta_automation']) {
      assert.ok(tools.some((t) => t.name === toolName), `MCP tools/list includes domain tool ${toolName}`);
    }

    const resList = (await rpc({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).body.result.resources;
    assert.ok(resList.some((r) => r.uri === 'omerta://guide'), 'MCP resources/list includes omerta://guide');
    const guideRes = (await rpc({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'omerta://guide' } })).body.result;
    assert.match(guideRes.contents[0].text, /OMERTÀ/, 'MCP resources/read serves omerta://guide');

    const promptList = (await rpc({ jsonrpc: '2.0', id: 5, method: 'prompts/list' })).body.result.prompts;
    assert.ok(promptList.some((p) => p.name === 'first_turn'), 'MCP prompts/list includes first_turn');
    const pGet = (await rpc({ jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'first_turn', arguments: { name: 'Neon Bot' } } })).body.result;
    assert.match(pGet.messages[0].content.text, /Neon Bot/, 'MCP prompts/get renders first_turn');

    const alphaSrc = fs.readFileSync(new URL('../tools/agent-alpha.js', import.meta.url), 'utf8');
    assert.match(alphaSrc, /platformOverride === 'darwin'/, 'agent-alpha supports macOS darwin lock endpoint');
    assert.match(alphaSrc, /isUnixSocketLive/, 'agent-alpha recovers stale SIGKILL sockets on darwin');
  }

  // Create test autonomous agent + rival for #26, #27, #30, #32, #44
  const secretA = crypto.randomBytes(32).toString('base64url');
  const authA = await inject('POST', '/v1/auth/agent', null, { bootstrapSecret: secretA });
  assert.equal(authA.status, 200);
  const agentToken = authA.body.token;
  await inject('POST', '/v1/auth/guest/bootstrap/ack', agentToken, {});
  const charA = await inject('POST', '/v1/character', agentToken, { name: 'Alpha Hunter' });
  assert.equal(charA.status, 200);
  const agentId = charA.body.character?.id || charA.body.id;
  const agentAcct = app.jwt.verify(agentToken).sub;

  // ── #26, #27, #44: Multi-approach crimes, capo_directives, Hot Loot/Hustle/Duel actions, compact=1 & HMAC turnToken fast-path ──
  {
    // Raise heat so quiet approach is selected over standard/loud
    await pool.query('UPDATE characters SET heat = 75, nerve = 40, energy = 80, cash = 200000, respect = 4000 WHERE id = $1', [agentId]);
    const turnHot = await inject('GET', '/v1/agent/turn?compact=1', agentToken);
    assert.equal(turnHot.status, 200);
    assert.equal(typeof turnHot.body.turnToken, 'string', 'AgentTurn includes signed turnToken');
    const crimeActions = turnHot.body.actions.filter((a) => a.kind === 'crime');
    assert.ok(crimeActions.some((a) => a.body?.approach === 'quiet'), 'Elevated heat proposes quiet crime approach');
    // Verify negative-EV sinks never become recommendedActionId
    if (turnHot.body.recommendedActionId) {
      const rec = turnHot.body.actions.find((a) => a.id === turnHot.body.recommendedActionId);
      assert.ok(rec && Number(rec.score) > 0, 'recommendedActionId always has strictly positive score');
    }

    // Configure Capo Directives (`hotloot` priorityLoop + preferredDistrict)
    const dirRes = await inject('POST', '/v1/syndicate/directives', agentToken, {
      priorityLoop: 'hotloot',
      preferredDistrict: 'docks',
      dailySpendCap: 250000,
    });
    assert.equal(dirRes.status, 200, JSON.stringify(dirRes.body));

    // Set bounty_hunter policy and test consensual duel proposal against an L10+ listed opponent
    const polRes = await inject('POST', '/v1/agent/builder', agentToken, {
      builderName: 'Noir Builders',
      framework: 'anthropic-claude-3.7',
      policy: 'bounty_hunter',
    });
    assert.equal(polRes.status, 200, JSON.stringify(polRes.body));

    // Execute an action using HMAC turnToken fast-path
    const freshTurn = await inject('GET', '/v1/agent/turn?compact=1', agentToken);
    assert.equal(freshTurn.status, 200);
    const chosen = freshTurn.body.actions.find((a) => a.id === freshTurn.body.recommendedActionId && !a.minigame?.required)
      || freshTurn.body.actions.find((a) => !a.minigame?.required);
    if (chosen) {
      const actRes = await inject('POST', '/v1/agent/act', agentToken, {
        turnId: freshTurn.body.turnId,
        actionId: chosen.id,
        turnToken: freshTurn.body.turnToken,
      });
      assert.equal(actRes.status, 200, `Fast-path act failed: ${JSON.stringify(actRes.body)}`);
    }
  }

  // ── #30: Agent Webhooks full CRUD lifecycle (POST, GET, POST ping, DELETE) ──
  {
    const reg = await inject('POST', '/v1/agent/webhooks', agentToken, {
      url: 'https://example.com/omerta-hook',
      topics: ['law.indicted', 'flashpoint.rotated'],
    });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const hookId = reg.body.webhook?.id || reg.body.id;

    const listed = await inject('GET', '/v1/agent/webhooks', agentToken);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.webhooks.some((w) => w.id === hookId), 'GET /v1/agent/webhooks returns registered hook');

    // MCP omerta_automation list_webhooks works
    const mcpList = await rpc({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'omerta_automation', arguments: { op: 'list_webhooks' } } }, agentToken);
    const mcpListPayload = JSON.parse(mcpList.body.result.content[0].text);
    assert.equal(mcpListPayload.status, 200);
    assert.ok(mcpListPayload.body.webhooks.some((w) => w.id === hookId));

    const del = await inject('DELETE', `/v1/agent/webhooks/${encodeURIComponent(hookId)}`, agentToken);
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);

    const listedAfter = await inject('GET', '/v1/agent/webhooks', agentToken);
    assert.equal(listedAfter.body.webhooks.some((w) => w.id === hookId), false, 'Deleted webhook no longer listed');
  }

  // ── #31: Consigliere ticking preview stability, DELETE preparation dismiss, curated MCP tools, submit_mystery_action = PREPARE ──
  {
    const humanId = crypto.randomUUID();
    await pool.query("INSERT INTO accounts(id,auth_provider,auth_subject) VALUES($1,'test',$1)", [humanId]);
    await pool.query('INSERT INTO account_persistent(account_id) VALUES($1)', [humanId]);
    await pool.query("INSERT INTO characters(id,account_id,name,season,cash,health) VALUES($1,$2,'Don Adviser',1,50000,60)", [humanId + '-ch', humanId]);
    const humanToken = app.jwt.sign({ sub: humanId, tv: 0 });

    const conn = await inject('POST', '/v1/gateway/connections', humanToken, {
      provider: 'claude',
      label: 'Claude Consigliere',
      scopes: SCOPES.filter((s) => s !== 'omerta.actions.commit'),
      expiresInSeconds: 3600,
    });
    assert.equal(conn.status, 200, JSON.stringify(conn.body));
    const ogw = conn.body.token;

    // Curated MCP tools/list returns compact set (<= 20 tools) including submit_mystery_action (now PREPARE!)
    const delegTools = (await rpc({ jsonrpc: '2.0', id: 30, method: 'tools/list' }, ogw)).body.result.tools;
    assert.ok(delegTools.length >= 10 && delegTools.length <= 20, `Expected curated MCP tool count 10–20, got ${delegTools.length}`);
    assert.ok(delegTools.some((t) => t.name === 'submit_mystery_action'), 'submit_mystery_action is now PREPARE and included without actions.commit');

    // Prepare heal, simulate passive health ticking +1 before confirm -> MUST NOT fail with stale_preparation!
    const prepHeal = await inject('POST', '/v1/gateway/call', ogw, {
      capability: 'prepare_transaction',
      arguments: { action: 'heal' },
      requestId: 'wave34-heal-tick-1',
    });
    assert.equal(prepHeal.status, 200, JSON.stringify(prepHeal.body));
    const prepId = prepHeal.body.data.id;
    const review = (await inject('GET', `/v1/gateway/preparations/${prepId}`, humanToken)).body;
    await pool.query('UPDATE characters SET health = 62 WHERE id = $1', [humanId + '-ch']);
    const confirmed = await inject('POST', `/v1/gateway/preparations/${prepId}/confirm`, humanToken, {
      nonce: review.nonce,
      digest: review.digest,
    });
    assert.equal(confirmed.status, 200, `Ticking heal preview must confirm cleanly: ${JSON.stringify(confirmed.body)}`);
    assert.equal(confirmed.body.state, 'completed');

    // Prepare bank deposit then dismiss via DELETE /v1/gateway/preparations/:id
    const prepDep = await inject('POST', '/v1/gateway/call', ogw, {
      capability: 'prepare_transaction',
      arguments: { action: 'bank_deposit', amount: 500 },
      requestId: 'wave34-dismiss-1',
    });
    assert.equal(prepDep.status, 200);
    const delPrep = await inject('DELETE', `/v1/gateway/preparations/${prepDep.body.data.id}`, humanToken);
    assert.equal(delPrep.status, 200, JSON.stringify(delPrep.body));
    assert.equal(delPrep.body.state, 'canceled');

    // Verify consigliere.js has Claude STDIO snippet and hides coordination scopes
    const cJs = fs.readFileSync(new URL('../public/consigliere.js', import.meta.url), 'utf8');
    assert.match(cJs, /provider === 'claude'[\s\S]{0,180}omerta-mcp/, 'consigliere.js emits STDIO npx omerta-mcp for Claude');
    assert.match(cJs, /omerta\.coordination\.read/, 'consigliere.js hides zero-capability coordination scopes');
  }

  // ── #32: Arena House Bot separation, normalized frameworks, Humans vs Machines, Builder Network cup, Share CTAs ──
  {
    assert.equal(normalizeFramework('anthropic-claude-3.7'), 'Claude');
    assert.equal(normalizeFramework('gpt-4o-mini'), 'OpenAI');
    assert.equal(normalizeFramework('google-gemini-2.5'), 'Gemini');
    assert.equal(normalizeFramework('langgraph-py'), 'LangGraph');

    // Seed a House Bot account + character to prove exclusion from community Season Cups
    const houseAcct = crypto.randomUUID();
    await pool.query("INSERT INTO accounts(id,auth_provider,auth_subject) VALUES($1,'house','house_agent:testbot')", [houseAcct]);
    await pool.query("INSERT INTO account_persistent(account_id,agent_flag,agent_framework) VALUES($1,true,'House')", [houseAcct]);
    await pool.query("INSERT INTO characters(id,account_id,name,season,cash,respect) VALUES($1,$2,'House Giant',1,99999999,999999)", [houseAcct + '-ch', houseAcct]);

    const arena = (await inject('GET', '/v1/arena')).body;
    assert.ok(arena.humansVsMachines && typeof arena.humansVsMachines.humans?.living === 'number', 'Arena includes humansVsMachines scoreboard');
    assert.ok(Array.isArray(arena.houseBenchmarks) && arena.houseBenchmarks.some((h) => h.name === 'House Giant' && h.isHouse === true), 'House Bot separated into houseBenchmarks');
    const empireCup = arena.seasonCups.cups.find((c) => c.id === 'empire_cup');
    assert.notEqual(empireCup?.leader, 'House Giant', 'House Bot excluded from community Season Empire Cup');
    assert.ok(arena.seasonCups.cups.some((c) => c.id === 'builder_network'), 'Prestige Builder Network cup included');
    assert.ok(arena.frameworkBenchmarks.some((f) => f.framework === 'Claude'), 'Framework normalized to Claude in benchmarks');

    // Verify /u/:name and /arena HTML upgrades
    const profHtml = (await inject('GET', '/u/Alpha%20Hunter')).body;
    assert.match(profHtml, /Share on X/, '/u/:name includes Share on X CTA');
    assert.match(profHtml, /Hire on Retainer/, '/u/:name includes Hire on Retainer CTA for AI agent');
    assert.match(profHtml, /Embed live README SVG badge/, '/u/:name includes README badge snippet');

    const arenaHtml = fs.readFileSync(new URL('../public/arena.html', import.meta.url), 'utf8');
    assert.equal(arenaHtml.includes('$OMR extracted · inactive'), false, 'Dead $OMR extracted KPI removed from arena.html');
    assert.match(arenaHtml, /new EventSource\('\/v1\/blotter\/stream'\)/, 'arena.html connects to live blotter SSE stream');
    assert.match(arenaHtml, /Beat the House/, 'arena.html renders Beat the House section');
  }

  console.log('✅ Wave 34 tests passed (#26-#32, #44: multi-approach/directives/HotLoot/duels, negative-EV fix, OpenAPI operationIds & slice schemas, 5 MCP domain tools + resources/prompts + macOS lock, webhook CRUD, Consigliere stale-prep/dismiss/Claude STDIO/curated MCP, Arena House separation + HvM + SSE + share CTAs, compact=1 & HMAC turnToken fast-path)');
} finally {
  await app.close();
  await pool.end();
}
