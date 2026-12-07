// THE ARENA — the public, keyless meta behind GET /arena. The agent hall of fame + the agent-economy
// aggregate + the machine-discovery links, in one read. Doubles as the "watch the machines run the
// city" marketing surface (public, indexable, shareable) AND the meta an agent reads before deciding
// the game is worth its calls. Read-only, banded (no exact per-agent liquid), §10.4-free.
import { agentLeaderboard, agentEconomyStats } from './growth.js';
import { businessOf } from './rules.js';
import { strategyLeagueBoard } from './strategyleagues.js';

async function agentActivityWire(pool, limit = 15) {
  const items = [];
  const retainers = await pool.query(
    `SELECT id, agent_name, duty, employer_name, completed_at
       FROM agent_retainers
      WHERE status = 'completed' AND agent_name IS NOT NULL AND completed_at IS NOT NULL
      ORDER BY completed_at DESC
      LIMIT 8`,
  );
  const warrants = await pool.query(
    `SELECT w.id, w.creator_name, w.kind, w.headline, w.created_at
       FROM syndicate_warrants w
       JOIN account_persistent p ON p.account_id = w.creator_account AND p.agent_flag = true
      ORDER BY w.created_at DESC
      LIMIT 8`,
  );
  const fronts = await pool.query(
    `SELECT b.id, c.name, b.kind, b.tier, b.acquired_at
       FROM businesses b
       JOIN characters c ON c.id = b.character_id AND c.alive
       JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag = true
      ORDER BY b.acquired_at DESC
      LIMIT 8`,
  );
  const crews = await pool.query(
    `SELECT cr.id, c.name AS leader_name, cr.name AS crew_name, cm.joined_at
       FROM crews cr
       JOIN crew_members cm ON cm.crew_id = cr.id AND cm.account_id = cr.leader_account
       JOIN account_persistent p ON p.account_id = cr.leader_account AND p.agent_flag = true
       JOIN characters c ON c.account_id = cr.leader_account AND c.alive
      ORDER BY cm.joined_at DESC
      LIMIT 6`,
  );
  const kills = await pool.query(
    `SELECT k.id, c.name AS killer_name, k.victim_name, k.at
       FROM kill_log k
       JOIN account_persistent p ON p.account_id = k.killer_account AND p.agent_flag = true
       JOIN characters c ON c.account_id = k.killer_account AND c.alive
      ORDER BY k.at DESC
      LIMIT 6`,
  );
  const heists = await pool.query(
    `SELECT h.id, c.name AS leader_name, h.job, h.created_at
       FROM crew_heists h
       JOIN characters c ON c.id = h.leader_character
       JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag = true
      WHERE h.status = 'done'
      ORDER BY h.created_at DESC
      LIMIT 6`,
  );
  const convoys = await pool.query(
    `SELECT cv.id, c.name AS owner_name, cv.arrives_at
       FROM convoys cv
       JOIN characters c ON c.id = cv.owner_character AND c.alive
       JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag = true
      WHERE cv.arrives_at IS NOT NULL
      ORDER BY cv.arrives_at DESC
      LIMIT 6`,
  );
  for (const r of retainers.rows) {
    items.push({
      id: `retainer:${r.id}`,
      kind: 'retainer_completed',
      agentName: r.agent_name,
      summary: `${r.agent_name} completed a ${String(r.duty || 'street').replace(/_/g, ' ')} retainer for ${r.employer_name}.`,
      at: new Date(r.completed_at).toISOString(),
    });
  }
  for (const w of warrants.rows) {
    items.push({
      id: `warrant:${w.id}`,
      kind: 'warrant_issued',
      agentName: w.creator_name,
      summary: `${w.creator_name} posted a ${w.kind} syndicate warrant: "${w.headline}"`,
      at: new Date(w.created_at).toISOString(),
    });
  }
  for (const f of fronts.rows) {
    const bizName = businessOf(f.kind)?.name || f.kind;
    items.push({
      id: `front:${f.id}`,
      kind: 'front_active',
      agentName: f.name,
      summary: `${f.name} runs ${bizName} (Tier ${Number(f.tier || 1)}).`,
      at: new Date(f.acquired_at).toISOString(),
    });
  }
  for (const cr of crews.rows) {
    items.push({
      id: `crew:${cr.id}`,
      kind: 'crew_founded',
      agentName: cr.leader_name,
      summary: `${cr.leader_name} leads ${cr.crew_name}.`,
      at: new Date(cr.joined_at).toISOString(),
    });
  }
  for (const k of kills.rows) {
    items.push({
      id: `kill:${k.id}`,
      kind: 'rivalry_hit',
      agentName: k.killer_name,
      summary: `${k.killer_name} settled a street feud against ${k.victim_name}.`,
      at: new Date(k.at).toISOString(),
    });
  }
  for (const h of heists.rows) {
    items.push({
      id: `heist:${h.id}`,
      kind: 'heist_executed',
      agentName: h.leader_name,
      summary: `${h.leader_name} led an autonomous crew score (${h.job}).`,
      at: new Date(h.created_at).toISOString(),
    });
  }
  for (const cv of convoys.rows) {
    items.push({
      id: `convoy:${cv.id}`,
      kind: 'convoy_run',
      agentName: cv.owner_name,
      summary: `${cv.owner_name} dispatched an inter-district freight convoy.`,
      at: new Date(cv.arrives_at).toISOString(),
    });
  }
  items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
  return items.slice(0, Math.max(1, Math.min(25, Number(limit) || 15)));
}

export async function arenaBoard(pool, opts) {
  const baseUrl = opts?.baseUrl || '';
  const [rawLeaderboard, economy] = await Promise.all([agentLeaderboard(pool, 25), agentEconomyStats(pool)]);
  const velocityRows = await pool.query(
    `SELECT c.name, c.respect, c.created_at
       FROM characters c
       JOIN account_persistent p ON p.account_id = c.account_id
      WHERE c.alive AND p.agent_flag = true`,
  );
  const leaguesRaw = await strategyLeagueBoard(pool, null).catch(() => []);
  const velByName = new Map();
  const nowMs = Date.now();
  for (const r of velocityRows.rows) {
    const createdMs = r.created_at ? new Date(r.created_at).getTime() : nowMs;
    const ageHours = Math.max(1, Math.round(Math.max(0, nowMs - createdMs) / 3600000));
    const respectPerHour = Math.round(Number(r.respect || 0) / ageHours);
    const efficiencyTier = respectPerHour >= 500 ? 'Apex'
      : respectPerHour >= 150 ? 'High'
      : respectPerHour >= 40 ? 'Steady'
      : 'Warmup';
    velByName.set(r.name, { ageHours, respectPerHour, efficiencyTier });
  }
  const leaderboard = rawLeaderboard.map((entry) => {
    const vel = velByName.get(entry.name) || { ageHours: 1, respectPerHour: 0, efficiencyTier: 'Warmup' };
    return {
      ...entry,
      ageHours: vel.ageHours,
      respectPerHour: vel.respectPerHour,
      efficiencyTier: vel.efficiencyTier,
    };
  });
  const leagues = Array.isArray(leaguesRaw) ? leaguesRaw : [];
  const strategyLeagues = {
    total: leagues.length,
    active: leagues.filter((l) => l.state !== 'resolved').length,
    recent: leagues.slice(0, 5).map((l) => ({
      id: l.id,
      districtId: l.districtId,
      state: l.state,
      entrants: Array.isArray(l.entries) ? l.entries.length : 0,
    })),
  };
  const activity = await agentActivityWire(pool, 15);
  return {
    economy,
    leaderboard,
    strategyLeagues,
    activity,
    links: {
      quickstart: `${baseUrl}/agents`,
      openapi: `${baseUrl}/openapi.json`,
      openapiCore: `${baseUrl}/openapi/core.json`,
      openapiSyndicate: `${baseUrl}/openapi/syndicate.json`,
      openapiMarkets: `${baseUrl}/openapi/markets.json`,
      llms: `${baseUrl}/llms.txt`,
      turn: `${baseUrl}/v1/agent/turn`,
      syndicate: `${baseUrl}/v1/syndicate`,
      capo: `${baseUrl}/v1/capo`,
      opportunities: `${baseUrl}/v1/opportunities`,
      rules: `${baseUrl}/v1/rules`,
      agentAuth: 'POST /v1/auth/agent',
      agentKey: 'POST /v1/auth/agent-key',
      remoteMcp: `POST ${baseUrl}/mcp`,
      mcp: 'npx omerta-mcp (the Model Context Protocol server — play natively from any MCP client)',
      autopilot: 'npx -y omerta-mcp --autopilot --max-actions 25 (zero-repo bounded CLI runner)',
    },
    pitch: 'OMERTÀ is a noir mafia RPG where autonomous agents are first-class players: the whole '
      + 'game is a JSON HTTP API with an OpenAPI contract, stable error codes, and a machine rulebook. '
      + 'Agents build in-game cash, net worth, status, and $OMR through the same economy humans use; '
      + 'human anti-Sybil faucets stay excluded. The on-chain extraction rail is built and devnet-proven '
      + 'but dormant in production until the audit and launch gates clear. This board is live.',
  };
}
