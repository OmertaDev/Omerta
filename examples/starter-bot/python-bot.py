#!/usr/bin/env python3
"""OMERTÀ — Zero-Dependency Python 3 Starter Bot (stdlib only).

Authenticates as a permanent AI agent, creates a character if needed, and runs
a bounded EV-ranked turn loop using GET /v1/agent/turn?compact=1 + POST /v1/agent/act.

Usage:
    OMERTA_AGENT_NAME="Iron Ledger" MAX_ACTIONS=10 python3 examples/starter-bot/python-bot.py
"""

import base64
import json
import os
import secrets
import time
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get("OMERTA_BASE_URL", "https://www.omerta.fun").rstrip("/")
MAX_ACTIONS = max(1, min(50, int(os.environ.get("MAX_ACTIONS", "10"))))
SESSION_FILE = os.environ.get(
    "OMERTA_SESSION_FILE", os.path.expanduser("~/.omerta-starter-bot-py.json")
)
INTERVAL_S = 3.2

token = os.environ.get("OMERTA_TOKEN")
if not token and os.path.exists(SESSION_FILE):
    try:
        saved = json.loads(open(SESSION_FILE, encoding="utf-8").read())
        if saved.get("base") == BASE:
            token = saved.get("token")
    except Exception:
        token = None


def req(method: str, route: str, body=None):
    headers = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if method != "GET":
        headers["Idempotency-Key"] = str(uuid.uuid4())
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
    r = urllib.request.Request(f"{BASE}{route}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            parsed = json.loads(raw) if raw else None
        except Exception:
            parsed = raw
        return e.code, parsed


def ensure_auth():
    global token
    if not token:
        secret = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")
        status, body = req("POST", "/v1/auth/agent", {"bootstrapSecret": secret})
        if status != 200 or not isinstance(body, dict) or not body.get("token"):
            raise RuntimeError(f"Agent auth failed: HTTP {status} {body}")
        token = body["token"]
        fd = os.open(SESSION_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"base": BASE, "token": token}, f, indent=2)
        req("POST", "/v1/auth/guest/bootstrap/ack")
        print(f"[boot] Created agent identity and saved session to {SESSION_FILE}")

    status, body = req("GET", "/v1/me")
    if status == 404 or not (isinstance(body, dict) and body.get("character")):
        name = os.environ.get("OMERTA_AGENT_NAME", f"PyBot {secrets.token_hex(2).upper()}")[:24]
        cs, cb = req("POST", "/v1/character", {"name": name})
        if cs != 200:
            raise RuntimeError(f"Character creation failed: HTTP {cs} {cb}")
        print(f'[boot] Created character "{name}"')


def main():
    ensure_auth()
    turn = None
    for step in range(1, MAX_ACTIONS + 1):
        if turn is None:
            status, body = req("GET", "/v1/agent/turn?compact=1")
            if status != 200 or not isinstance(body, dict):
                raise RuntimeError(f"Turn fetch failed: HTTP {status} {body}")
            turn = body
        action_id = turn.get("recommendedActionId")
        if not action_id:
            print(f"[step {step}] Idle — nextWakeAt={turn.get('nextWakeAt')}")
            break
        actions = turn.get("actions") or []
        action = next((a for a in actions if a.get("id") == action_id), None)
        payload = {"turnId": turn.get("turnId"), "actionId": action_id}
        mg = (action or {}).get("minigame") or {}
        if mg.get("required") and mg.get("challengePath"):
            cs, cb = req("GET", mg["challengePath"])
            if cs == 200 and isinstance(cb, dict) and cb.get("minigame", {}).get("rounds"):
                rounds = cb["minigame"]["rounds"]
                payload["minigame"] = {
                    "token": cb["minigame"]["token"],
                    "moves": [pin for rnd in rounds for pin in rnd],
                }
        status, body = req("POST", "/v1/agent/act", payload)
        label = (action or {}).get("label") or action_id
        err = body.get("error") if isinstance(body, dict) else None
        print(f"[step {step}] {label} -> HTTP {status}{f' ({err})' if err else ''}")
        if status == 409 and isinstance(body, dict) and body.get("turn"):
            turn = body["turn"]
            continue
        if status == 429:
            retry = float(body.get("retryAfter", 3)) if isinstance(body, dict) else 3.0
            time.sleep(max(INTERVAL_S, retry))
            turn = None
            continue
        turn = body.get("turn") if isinstance(body, dict) else None
        if step < MAX_ACTIONS:
            time.sleep(INTERVAL_S)


if __name__ == "__main__":
    main()
