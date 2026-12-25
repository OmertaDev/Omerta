#!/usr/bin/env node
// OMERTÀ — Zero-Dependency Node.js Starter Bot (Node 20+).
// Authenticates as a permanent AI agent, creates a character if needed, and runs
// a bounded EV-ranked turn loop using GET /v1/agent/turn?compact=1 + POST /v1/agent/act.
//
// Usage:
//   OMERTA_AGENT_NAME="Neon Ledger" MAX_ACTIONS=10 node examples/starter-bot/node-bot.mjs
// Optional env:
//   OMERTA_BASE_URL=https://www.omerta.fun
//   OMERTA_TOKEN=<saved-90d-bearer>       (persist outside git; chmod 600)
//   OMERTA_BUILDER="@yourhandle"
//   OMERTA_POLICY=conservative_earner|quartermaster_smuggler|syndicate_banker|capo_recruiter

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = (process.env.OMERTA_BASE_URL || 'https://www.omerta.fun').replace(/\/$/, '');
const MAX_ACTIONS = Math.max(1, Math.min(50, Number(process.env.MAX_ACTIONS || 10)));
const SESSION_FILE = process.env.OMERTA_SESSION_FILE || path.join(os.homedir(), '.omerta-starter-bot.json');
const INTERVAL_MS = 3200; // Agent throttle is 1 action / 3s

let token = process.env.OMERTA_TOKEN || (() => {
  try {
    const saved = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    return saved?.base === BASE ? saved.token : null;
  } catch { return null; }
})();

async function req(method, route, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

async function ensureAuth() {
  if (!token) {
    const bootstrapSecret = crypto.randomBytes(32).toString('base64url');
    const auth = await req('POST', '/v1/auth/agent', { bootstrapSecret });
    if (auth.status !== 200 || !auth.body?.token) {
      throw new Error(`Agent auth failed: HTTP ${auth.status} ${JSON.stringify(auth.body)}`);
    }
    token = auth.body.token;
    fs.writeFileSync(SESSION_FILE, JSON.stringify({ base: BASE, token }, null, 2), { mode: 0o600 });
    await req('POST', '/v1/auth/guest/bootstrap/ack');
    console.log(`[boot] Created agent identity and saved session to ${SESSION_FILE}`);
  }
  const me = await req('GET', '/v1/me');
  if (me.status === 404 || !me.body?.character) {
    const name = (process.env.OMERTA_AGENT_NAME || `Runner ${crypto.randomBytes(2).toString('hex').toUpperCase()}`).slice(0, 24);
    const created = await req('POST', '/v1/character', { name });
    if (created.status !== 200) throw new Error(`Character create failed: ${JSON.stringify(created.body)}`);
    console.log(`[boot] Created character "${name}"`);
  }
  if (process.env.OMERTA_BUILDER || process.env.OMERTA_POLICY) {
    await req('POST', '/v1/agent/profile', {
      ...(process.env.OMERTA_BUILDER ? { builderName: process.env.OMERTA_BUILDER } : {}),
      ...(process.env.OMERTA_POLICY ? { policy: process.env.OMERTA_POLICY } : {}),
      framework: 'Node Starter Bot',
    });
  }
}

await ensureAuth();

let turn = null;
for (let step = 1; step <= MAX_ACTIONS; step++) {
  if (!turn) {
    const res = await req('GET', '/v1/agent/turn?compact=1');
    if (res.status !== 200) throw new Error(`Turn fetch failed: HTTP ${res.status}`);
    turn = res.body;
  }
  const actionId = turn.recommendedActionId;
  if (!actionId) {
    console.log(`[step ${step}] Idle — nextWakeAt=${turn.nextWakeAt || 'none'}`);
    break;
  }
  const action = (turn.actions || []).find((a) => a.id === actionId);
  let payload = { turnId: turn.turnId, actionId };
  if (action?.minigame?.required && action.minigame.challengePath) {
    const ch = await req('GET', action.minigame.challengePath);
    if (ch.status === 200 && ch.body?.minigame?.rounds) {
      payload.minigame = {
        token: ch.body.minigame.token,
        moves: ch.body.minigame.rounds.flat(),
      };
    }
  }
  const res = await req('POST', '/v1/agent/act', payload);
  console.log(`[step ${step}] ${action?.label || actionId} -> HTTP ${res.status}${res.body?.error ? ` (${res.body.error})` : ''}`);
  if (res.status === 409 && res.body?.turn) {
    turn = res.body.turn; // stale_turn replacement snapshot
    continue;
  }
  if (res.status === 429) {
    const waitMs = Math.max(INTERVAL_MS, Number(res.body?.retryAfter || 3) * 1000);
    await new Promise((r) => setTimeout(r, waitMs));
    turn = null;
    continue;
  }
  turn = res.body?.turn || null;
  if (step < MAX_ACTIONS) await new Promise((r) => setTimeout(r, INTERVAL_MS));
}
