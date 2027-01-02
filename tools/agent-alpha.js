#!/usr/bin/env node
// A finite, conservative Agent Turn client. Identity state is deliberately local and reports are
// deliberately lossy: the session owns the bearer token while telemetry owns no sensitive values.
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';

const SESSION_VERSION = 1;
const MIN_INTERVAL_MS = 3100;
const IN_PROGRESS_RECONCILE_GRACE_MS = 15_000;
const POLICY = Object.freeze({
  cashReserve: 1000,
  minArbitrageProfit: 25,
  allowPvP: false,
  allowBorrowing: false,
});
const ALLOWED_KINDS = new Set([
  'onboard_claim', 'daily_claim', 'career_claim', 'book_claim', 'pass_claim', 'skill_diary_claim',
  'business_collect', 'territory_collect', 'kitchen_collect', 'convoy_collect', 'speakeasy_collect', 'sov_collect',
  'convoy_travel', 'market_fill', 'arbitrage_buy', 'arbitrage_sell',
  'arbitrage_travel', 'restock_buy', 'restock_travel', 'hustle_travel', 'loan_repay', 'crew_recruiting', 'crime',
  'depot_restock', 'depot_receive', 'depot_travel',
  'business_buy', 'business_upkeep', 'business_upgrade', 'business_stock', 'business_stock_ally', 'business_produce',
  'delivery_accept', 'delivery_buy', 'delivery_depot_buy', 'delivery_travel', 'delivery_deliver',
  'gym_train', 'hospital_heal', 'shop_buy_asset', 'shop_buy_gun', 'shop_buy_ammo',
  'garage_getaway', 'flashpoint_claim', 'flashpoint_coop_join', 'flashpoint_travel', 'syndicate_claim', 'syndicate_rounds',
  'retainer_fulfill', 'retainer_travel', 'heist_join', 'heist_commit', 'heist_standby', 'cellblock_work',
  'pen_work', 'pen_cards', 'kitchen_cook', 'kitchen_deal', 'convoy_depart', 'bank_deposit', 'crew_create', 'crew_accept',
  'loan_offer', 'loan_collect', 'loan_fund_request', 'loan_buy_paper', 'garage_manage', 'empire_growth',
  'hotloot_milestone', 'hotloot_equip', 'hotloot_activate', 'hotloot_salvage', 'hotloot_salvage_bulk',
  'hotloot_upgrade', 'hotloot_market_buy', 'hotloot_insure',
  'hustle_advance', 'corner_claim', 'turf_skirmish', 'speakeasy_stock',
  'sov_fortify', 'sov_upkeep', 'territory_op', 'territory_establish', 'territory_upgrade',
  'law_bribe', 'law_retainer', 'caper_start', 'caper_play', 'caper_cashout',
  'gang_charter', 'gang_tribute', 'gang_war_action', 'commission_vote', 'commission_ordinance', 'commission_stipend',
  'referendum_vote', 'megaproject_cash', 'megaproject_treasury', 'dynasty_crown', 'estate_upgrade', 'estate_gala',
  'cash_auction_bid', 'workshop_craft_mod', 'workshop_catalyst',
  'worldgraph_craft', 'worldgraph_repair', 'worldgraph_mystery_step',
  'wg_market_list', 'wg_market_buy', 'wg_market_tool_list', 'wg_market_tool_buy', 'wg_market_fill',
  'boxing_train', 'boxing_exhibition', 'stable_train', 'stable_circuit',
  'clue_solve', 'underworld_errand', 'city_encounter_start', 'city_encounter_act',
  'world_raid_join', 'primetime_siege_join', 'ally_rescue', 'favor_run',
]);
const ACTION_ROLES = {
  general: ALLOWED_KINDS,
  progression: new Set([
    'crime', 'onboard_claim', 'daily_claim', 'career_claim',
    'gym_train', 'hospital_heal', 'garage_manage', 'empire_growth', 'flashpoint_claim', 'flashpoint_coop_join', 'cellblock_work',
  ]),
  business: new Set(['depot_restock', 'depot_receive', 'depot_travel', 'business_buy', 'business_upkeep', 'business_upgrade', 'business_collect']),
  supplier: new Set(['delivery_accept', 'delivery_buy', 'delivery_depot_buy', 'delivery_travel', 'delivery_deliver', 'market_fill']),
};

const defaultSleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const execFileAsync = promisify(execFile);
const windowsSecurityContext = new AsyncLocalStorage();

const WINDOWS_ACL_CHECK = `
  $ErrorActionPreference = 'Stop'
  $target = $env:OMERTA_ALPHA_ACL_TARGET
  $kind = $env:OMERTA_ALPHA_ACL_KIND
  $userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $sections = [System.Security.AccessControl.AccessControlSections]::Access -bor
    [System.Security.AccessControl.AccessControlSections]::Owner
  if ($kind -eq 'directory') {
    $item = New-Object System.IO.DirectoryInfo($target)
  } else {
    $item = New-Object System.IO.FileInfo($target)
  }
  if (-not $item.Exists) { exit 20 }
  $acl = $item.GetAccessControl($sections)
  $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  if ($ownerSid -ne $userSid) { exit 21 }
  if ($kind -eq 'directory' -and -not $acl.AreAccessRulesProtected) { exit 25 }
  # SYSTEM and Administrators are the Windows security boundary: administrators can take ownership
  # regardless of an ACE, while ordinary local users/groups must have no allow rule at all.
  $trusted = @($userSid, 'S-1-5-18', 'S-1-5-32-544')
  $ownerFullControl = $false
  $rules = $acl.GetAccessRules(
    $true,
    $true,
    [System.Security.Principal.SecurityIdentifier]
  )
  foreach ($rule in $rules) {
    $sid = $rule.IdentityReference.Value
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
      exit 22
    }
    if ($trusted -notcontains $sid) { exit 23 }
    if ($sid -eq $userSid) {
      $rights = [int64]$rule.FileSystemRights
      $full = [int64][System.Security.AccessControl.FileSystemRights]::FullControl
      if (($rights -band $full) -eq $full) { $ownerFullControl = $true }
    }
  }
  if (-not $ownerFullControl) { exit 24 }
`;

const WINDOWS_CREATE_PRIVATE_FILE = `
  $ErrorActionPreference = 'Stop'
  $target = $env:OMERTA_ALPHA_ACL_TARGET
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
  $admins = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
  $security = New-Object System.Security.AccessControl.FileSecurity
  $security.SetOwner($user)
  $security.SetAccessRuleProtection($true, $false)
  foreach ($sid in @($user, $system, $admins)) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $sid,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      [System.Security.AccessControl.AccessControlType]::Allow
    )
    [void]$security.AddAccessRule($rule)
  }
  $stream = New-Object System.IO.FileStream(
    $target,
    [System.IO.FileMode]::CreateNew,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    [System.IO.FileShare]::None,
    4096,
    [System.IO.FileOptions]::WriteThrough,
    $security
  )
  $stream.Dispose()
`;

function windowsPowerShell() {
  return process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
}

async function runWindowsSecurityScript(script, path, kind) {
  const context = windowsSecurityContext.getStore();
  if (context) {
    context.worker ||= windowsSecurityWorker();
    return context.worker.check(script === WINDOWS_ACL_CHECK ? 'check' : 'create', path, kind);
  }
  await execFileAsync(windowsPowerShell(), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
  ], {
    env: {
      ...process.env,
      OMERTA_ALPHA_ACL_TARGET: path,
      OMERTA_ALPHA_ACL_KIND: kind,
    },
    timeout: 10000,
    windowsHide: true,
    maxBuffer: 1024,
  });
}

// Keep the existing ACL and private-file checks, but avoid starting PowerShell for every check.
// Only operation names and paths cross this pipe; bearer/session bytes remain in the Node process.
// The worker is scoped to one finite invocation and closes with it, including on failed checks.
function windowsSecurityWorker() {
  const script = `
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    $check = { ${WINDOWS_ACL_CHECK} }
    $create = { ${WINDOWS_CREATE_PRIVATE_FILE} }
    while ($null -ne ($line = [Console]::ReadLine())) {
      try {
        $request = ConvertFrom-Json $line
        $env:OMERTA_ALPHA_ACL_TARGET = $request.path
        $env:OMERTA_ALPHA_ACL_KIND = $request.kind
        if ($request.operation -eq 'check') { & $check }
        elseif ($request.operation -eq 'create') { & $create }
        else { throw 'Unknown security operation' }
        [Console]::WriteLine('ok')
      } catch { [Console]::WriteLine('error') }
      [Console]::Out.Flush()
    }
  `;
  const child = spawn(windowsPowerShell(), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = [];
  let buffer = '';
  let failure;
  let closed = false;
  const fail = () => {
    failure ||= new Error('Agent Alpha Windows security check failed');
    for (const item of pending.splice(0)) { clearTimeout(item.timer); item.reject(failure); }
  };
  const exit = new Promise((resolveExit) => {
    child.once('error', () => { fail(); resolveExit(); });
    child.once('exit', () => { closed = true; fail(); resolveExit(); });
  });
  child.stdin.on('error', fail);
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      const item = pending.shift();
      if (!item) { fail(); child.kill(); return; }
      clearTimeout(item.timer);
      if (line === 'ok') item.resolve();
      else item.reject(new Error('Agent Alpha Windows security check failed'));
    }
  });
  return {
    check(operation, path, kind) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolveCheck, reject) => {
        const timer = setTimeout(() => { fail(); child.kill(); }, 10000);
        pending.push({ resolve: resolveCheck, reject, timer });
        child.stdin.write(`${JSON.stringify({ operation, path, kind })}\n`);
      });
    },
    async close() {
      if (!closed) child.stdin.end();
      await exit;
    },
  };
}

async function assertWindowsPrivateAcl(path, kind) {
  try {
    await runWindowsSecurityScript(WINDOWS_ACL_CHECK, path, kind);
  } catch {
    throw new Error('Agent Alpha credential storage ACL is not user-private');
  }
}

async function createWindowsPrivateEmptyFile(path) {
  try {
    await runWindowsSecurityScript(WINDOWS_CREATE_PRIVATE_FILE, path, 'file');
  } catch {
    throw new Error('Agent Alpha could not create private credential storage');
  }
}

async function assertPrivateStateParent(sessionFile) {
  if (process.platform === 'win32') {
    await assertWindowsPrivateAcl(dirname(sessionFile), 'directory');
  }
}

function sameFileIdentity(left, right) {
  return left && right && BigInt(left.dev) === BigInt(right.dev) &&
    BigInt(left.ino) !== 0n && BigInt(left.ino) === BigInt(right.ino);
}

async function pathIdentity(path) {
  return lstat(path, { bigint: true });
}

async function assertPrivateStateHandle(handle, path) {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile()) throw new Error('Agent Alpha credential state must be a regular file');
  if (opened.nlink !== 1n) throw new Error('Agent Alpha credential state must have one physical link');
  if (process.platform === 'win32') {
    await assertWindowsPrivateAcl(path, 'file');
  } else {
    if (typeof process.geteuid !== 'function' || opened.uid !== BigInt(process.geteuid())) {
      throw new Error('Agent Alpha credential state is owned by another principal');
    }
    if ((opened.mode & 0o77n) !== 0n) {
      throw new Error('Agent Alpha credential state permissions are not owner-private');
    }
  }
  const named = await pathIdentity(path);
  const after = await handle.stat({ bigint: true });
  if (!sameFileIdentity(opened, named) || !sameFileIdentity(opened, after)) {
    throw new Error('Agent Alpha credential state identity changed during verification');
  }
  return opened;
}

async function assertStableStateParent(stateParent) {
  const opened = await stateParent.handle.stat({ bigint: true });
  if (!opened.isDirectory() || !sameFileIdentity(opened, stateParent.identity)) {
    throw new Error('Agent Alpha credential parent identity is invalid');
  }
  const namedBefore = await pathIdentity(stateParent.path);
  if (!namedBefore.isDirectory() || !sameFileIdentity(opened, namedBefore)) {
    throw new Error('Agent Alpha credential parent was replaced');
  }
  if (process.platform === 'win32') {
    await assertWindowsPrivateAcl(stateParent.path, 'directory');
  } else {
    if (typeof process.geteuid !== 'function' || opened.uid !== BigInt(process.geteuid())) {
      throw new Error('Agent Alpha credential parent is owned by another principal');
    }
    if ((opened.mode & 0o22n) !== 0n) {
      throw new Error('Agent Alpha credential parent is writable by another principal');
    }
  }
  const namedAfter = await pathIdentity(stateParent.path);
  if (!sameFileIdentity(opened, namedAfter)) {
    throw new Error('Agent Alpha credential parent changed during verification');
  }
}

async function openStateParent(sessionFile) {
  const path = dirname(sessionFile);
  const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  try {
    const identity = await handle.stat({ bigint: true });
    const stateParent = { path, handle, identity };
    await assertStableStateParent(stateParent);
    return stateParent;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function waitForCadence(timing, intervalMs) {
  const startedAt = timing.now();
  let previous = startedAt;
  for (;;) {
    const elapsed = timing.now() - startedAt;
    if (elapsed >= intervalMs) return;
    await timing.sleep(intervalMs - elapsed);
    const current = timing.now();
    if (current < previous) throw new Error('Agent Alpha monotonic clock moved backwards');
    if (current === previous) throw new Error('Agent Alpha cadence clock did not advance');
    previous = current;
  }
}

function productionTiming(advisorySleep) {
  return {
    now: () => performance.now(),
    sleep: async (ms) => {
      const startedAt = performance.now();
      if (advisorySleep) await advisorySleep(ms);
      const remaining = ms - (performance.now() - startedAt);
      if (remaining > 0) await defaultSleep(remaining);
    },
  };
}

function originOf(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Agent Alpha base URL must be an HTTP(S) origin');
  }
  return url.origin;
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function atomicJsonWrite(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let handle;
  let renamed = false;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, path);
    renamed = true;
    await syncDirectory(dirname(path));
  } catch (error) {
    await handle?.close().catch(() => {});
    if (!renamed) await unlink(temporary).catch((cleanupError) => {
      if (cleanupError?.code !== 'ENOENT') throw cleanupError;
    });
    throw error;
  }
}

async function syncDirectory(directory) {
  let handle;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch (error) {
    // Windows does not expose directory fsync through Node on every filesystem. The temp file is
    // still flushed before rename there; POSIX hosts fail closed unless the directory entry syncs.
    const windowsUnsupported = process.platform === 'win32' &&
      ['EBADF', 'EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM'].includes(error?.code);
    if (!windowsUnsupported) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function currentIdentity(path) {
  try { return await pathIdentity(path); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function assertReportAuthority(reportStore) {
  await assertStableStateParent(reportStore.parent);
  const reportIdentity = await assertPrivateStateHandle(reportStore.handle, reportStore.path);
  if (!sameFileIdentity(reportIdentity, reportStore.identity)) {
    throw new Error('Agent Alpha report file identity changed');
  }
  const sessionIdentity = await currentIdentity(reportStore.stateStore.path);
  if (sameFileIdentity(reportIdentity, sessionIdentity)) {
    throw new Error('Agent Alpha report aliases credential state');
  }
  const lockIdentity = await currentIdentity(reportStore.lock.path);
  if (!sameFileIdentity(lockIdentity, reportStore.lock.identity)) {
    throw new Error('Agent Alpha lock identity changed before report append');
  }
  if (sameFileIdentity(reportIdentity, lockIdentity) ||
      sameFileIdentity(reportIdentity, reportStore.stateStore.activeTempIdentity)) {
    throw new Error('Agent Alpha report aliases protected runner state');
  }
}

async function openReportStore(path, stateStore, lock) {
  const appendFlags = fsConstants.O_WRONLY | fsConstants.O_APPEND |
    (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
  let parent;
  let handle;
  try {
    parent = await openStateParent(path);
    try {
      handle = await open(path, appendFlags);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (process.platform === 'win32') {
        await createWindowsPrivateEmptyFile(path);
        handle = await open(path, appendFlags);
      } else {
        handle = await open(path,
          fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT |
            fsConstants.O_EXCL | (fsConstants.O_NONBLOCK || 0) |
            (fsConstants.O_NOFOLLOW || 0),
          0o600);
      }
    }
    const identity = await assertPrivateStateHandle(handle, path);
    const reportStore = { path, parent, handle, identity, stateStore, lock };
    await assertReportAuthority(reportStore);
    return reportStore;
  } catch (error) {
    await handle?.close().catch(() => {});
    await parent?.handle.close().catch(() => {});
    throw new Error(`Agent Alpha report target is unsafe: ${error?.message || 'invalid target'}`);
  }
}

async function appendReport(reportStore, event) {
  await assertReportAuthority(reportStore);
  await reportStore.handle.writeFile(`${JSON.stringify(event)}\n`, 'utf8');
  await reportStore.handle.sync();
  await assertReportAuthority(reportStore);
}

async function requestJson(fetchImpl, base, path, { token, method = 'GET', body, idempotencyKey } = {}) {
  const headers = {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
  };
  const request = {
    method,
    headers,
    redirect: 'manual',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  for (let retries = 0; ; retries += 1) {
    const response = await fetchImpl(`${base}${path}`, request);
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      throw new Error('Agent Alpha API redirects are forbidden by origin binding');
    }
    if (response.url && originOf(response.url) !== base) {
      throw new Error('Agent Alpha response escaped its bound origin');
    }
    let payload = null;
    try { payload = await response.json(); }
    catch { throw new Error(`Agent Alpha received non-JSON response (${response.status})`); }
    const timing = windowsSecurityContext.getStore()?.timing;
    const retryAfter = Number(payload?.retryAfter ?? response.headers.get('retry-after'));
    if (path !== '/v1/agent/act' && response.status === 429 && payload?.error === 'rate_limited' && retries < 2 &&
        timing && Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 60) {
      // A definitive pre-handler refusal is safe to retry with the exact same body/key.
      await waitForCadence(timing, Math.min(60000, retryAfter * 1000 + 100));
      continue;
    }
    if (!response.ok) {
      const error = new Error(`Agent Alpha request failed (${response.status})`);
      error.status = response.status;
      error.code = typeof payload?.error === 'string' ? payload.error : 'http_error';
      error.payload = payload;
      throw error;
    }
    return payload;
  }
}

function validName(name) {
  return typeof name === 'string' && name.trim() === name &&
    name.length >= 2 && name.length <= 24 && /^[\w .,'&-]+$/.test(name);
}

async function safeRemovePrivateTemp(stateStore, temporary, identity) {
  try {
    await assertStableStateParent(stateStore.parent);
    const named = await pathIdentity(temporary);
    if (sameFileIdentity(named, identity)) await unlink(temporary);
  } catch { /* a missing/replaced name is not authority to unlink anything else */ }
}

async function atomicPrivateJsonWrite(stateStore, value) {
  const { path, parent } = stateStore;
  await assertStableStateParent(parent);
  await stateStore.credentialBoundary?.('before_temp_create');
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let handle;
  let tempIdentity;
  let published = false;
  try {
    if (process.platform === 'win32') {
      // FileSecurity is supplied to CreateNew, so even a directory swap cannot expose a permissively
      // inherited empty file long enough for another principal to retain a readable handle.
      await createWindowsPrivateEmptyFile(temporary);
      handle = await open(temporary, fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW || 0));
    } else {
      handle = await open(temporary,
        fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL |
          (fsConstants.O_NOFOLLOW || 0),
        0o600);
    }
    tempIdentity = await assertPrivateStateHandle(handle, temporary);
    stateStore.activeTempIdentity = tempIdentity;
    await stateStore.credentialBoundary?.('after_temp_verified');
    await assertStableStateParent(parent);

    // Secret bytes go only through the handle whose identity, owner, links and ACL were verified.
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
    await handle.sync();
    await stateStore.credentialBoundary?.('after_secret_fsync');
    await assertPrivateStateHandle(handle, temporary);
    await assertStableStateParent(parent);
    await handle.close();
    handle = null;

    const named = await pathIdentity(temporary);
    if (!sameFileIdentity(named, tempIdentity)) {
      throw new Error('Agent Alpha credential temporary identity changed before publish');
    }
    await assertStableStateParent(parent);
    await rename(temporary, path);
    published = true;
    await stateStore.credentialBoundary?.('after_publish');
    await assertStableStateParent(parent);
    await syncDirectory(parent.path);
    await assertStableStateParent(parent);

    const finalHandle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    try {
      const finalIdentity = await assertPrivateStateHandle(finalHandle, path);
      if (!sameFileIdentity(finalIdentity, tempIdentity)) {
        throw new Error('Agent Alpha credential publish changed file identity');
      }
    } finally {
      await finalHandle.close();
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    if (!published && tempIdentity) await safeRemovePrivateTemp(stateStore, temporary, tempIdentity);
    throw error;
  } finally {
    if (sameFileIdentity(stateStore.activeTempIdentity, tempIdentity)) {
      stateStore.activeTempIdentity = null;
    }
  }
}

async function writeIdentityState(stateStore, value) {
  await atomicPrivateJsonWrite(stateStore, value);
}

function validBootstrapSecret(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === value;
}

function validInviteCode(value) {
  return value === null || (typeof value === 'string' && value.length > 0 && value.length <= 128);
}

async function readSession(stateStore) {
  await assertStableStateParent(stateStore.parent);
  let handle;
  let session;
  try {
    handle = await open(stateStore.path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    await assertPrivateStateHandle(handle, stateStore.path);
    session = JSON.parse(await handle.readFile('utf8'));
    await assertPrivateStateHandle(handle, stateStore.path);
    await assertStableStateParent(stateStore.parent);
  } catch {
    throw new Error('Agent Alpha session is corrupt or credential storage changed');
  } finally {
    await handle?.close().catch(() => {});
  }
  const exactKeys = (value, keys) => value &&
    Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
  const pendingKeys = ['operationId', 'turnId', 'actionId', 'startedAt',
    ...(session?.pending?.decisionCallId !== undefined ? ['decisionCallId'] : []),
    ...(session?.pending?.minigame !== undefined ? ['minigame'] : [])];
  const pendingValid = session?.pending === null || (
    session?.pending &&
    exactKeys(session.pending, pendingKeys) &&
    (session.pending.decisionCallId === undefined || (typeof session.pending.decisionCallId === 'string'
      && /^[A-Za-z0-9_-]{1,128}$/.test(session.pending.decisionCallId))) &&
    (session.pending.minigame === undefined || validCrimeMinigame(session.pending.minigame)) &&
    typeof session.pending.operationId === 'string' && session.pending.operationId &&
    typeof session.pending.turnId === 'string' && session.pending.turnId &&
    typeof session.pending.actionId === 'string' && session.pending.actionId &&
    typeof session.pending.startedAt === 'string' && session.pending.startedAt
  );
  const bootstrapKeys = [
    'version', 'base', 'phase', 'bootstrapSecret', 'inviteCode', 'characterName', 'pending',
  ];
  const bootstrapValid = session?.phase === 'bootstrap' &&
    ((session.bootstrapKind === 'agent' && exactKeys(session, [...bootstrapKeys, 'bootstrapKind'])) ||
      (session.bootstrapKind === undefined && exactKeys(session, bootstrapKeys))) &&
    validBootstrapSecret(session.bootstrapSecret) && validInviteCode(session.inviteCode) &&
    session.pending === null;
  const bearerValid = [
    'guest_bootstrap_ack_pending', 'guest', 'initial_character_pending', 'agent',
  ].includes(session?.phase) &&
    exactKeys(session, ['version', 'base', 'phase', 'token', 'characterName', 'pending']) &&
    typeof session.token === 'string' && !!session.token && pendingValid;
  if (!session || session.version !== SESSION_VERSION || typeof session.base !== 'string' ||
      !validName(session.characterName) || (!bootstrapValid && !bearerValid)) {
    throw new Error('Agent Alpha session is corrupt or missing required identity state');
  }
  return session;
}

function physicalPathKey(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

async function canonicalTarget(path, { rejectLink = false } = {}) {
  const lexical = resolve(path);
  await mkdir(dirname(lexical), { recursive: true });
  const physicalParent = await realpath(dirname(lexical));
  const candidate = join(physicalParent, basename(lexical));
  let info;
  try {
    info = await lstat(candidate);
  } catch (error) {
    if (error?.code === 'ENOENT') return candidate;
    throw error;
  }
  if (info.nlink > 1) {
    throw new Error('Agent Alpha target has ambiguous hard-link identity');
  }
  if (info.isSymbolicLink()) {
    if (rejectLink) throw new Error('Agent Alpha lock target cannot be a link');
    const physical = await realpath(candidate);
    if ((await stat(physical)).nlink > 1) {
      throw new Error('Agent Alpha target has ambiguous hard-link identity');
    }
    return physical;
  }
  return realpath(candidate);
}

async function canonicalRunnerPaths(sessionFile, reportFile) {
  if (!reportFile) throw new Error('Agent Alpha requires a report file');
  const session = await canonicalTarget(sessionFile);
  const report = await canonicalTarget(reportFile, { rejectLink: true });
  const lock = await canonicalTarget(`${session}.lock`, { rejectLink: true });
  const keys = [session, report, lock].map(physicalPathKey);
  if (new Set(keys).size !== keys.length) {
    throw new Error('Agent Alpha session, report, and lock targets must be physically distinct');
  }
  if (keys[1].startsWith(`${keys[0]}.`) && keys[1].endsWith('.tmp')) {
    throw new Error('Agent Alpha report target aliases the credential temporary namespace');
  }
  await assertPrivateStateParent(session);
  const stateParent = await openStateParent(session);
  return {
    sessionFile: session,
    reportFile: report,
    lockFile: lock,
    stateStore: { path: session, parent: stateParent },
  };
}

function lockEndpoint(sessionFile, platformOverride = process.platform) {
  const digest = crypto.createHash('sha256').update(physicalPathKey(sessionFile)).digest('hex');
  if (platformOverride === 'win32') return `\\\\.\\pipe\\omerta-agent-alpha-${digest}`;
  if (platformOverride === 'linux') return `\0omerta-agent-alpha-${digest}`;
  if (platformOverride === 'darwin') return join(tmpdir(), `omerta-alpha-${digest.slice(0, 24)}.sock`);
  throw new Error('Agent Alpha cannot provide a crash-releasing session lock on this platform');
}

async function isUnixSocketLive(endpoint) {
  return new Promise((resolveProbe) => {
    const client = createConnection({ path: endpoint });
    let settled = false;
    const finish = (live) => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolveProbe(live);
    };
    client.once('connect', () => finish(true));
    client.once('error', (err) => {
      if (err?.code === 'ECONNREFUSED' || err?.code === 'ENOENT') finish(false);
      else finish(true);
    });
    client.setTimeout(500, () => finish(true));
  });
}

async function listenForLock(server, endpoint) {
  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.off('listening', onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ path: endpoint, exclusive: true });
  });
}

async function closeLockServer(server, endpoint = null) {
  if (server.listening) {
    await new Promise((resolveClose, rejectClose) => server.close((error) =>
      error ? rejectClose(error) : resolveClose()));
  }
  if (process.platform === 'darwin' && typeof endpoint === 'string' && endpoint.endsWith('.sock')) {
    await unlink(endpoint).catch(() => {});
  }
}

const DARWIN_RECOVER_STALE_MS = 15_000;

async function acquireDarwinRecoveryGuard(recoverPath) {
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW || 0);
  try {
    return await open(recoverPath, flags, 0o600);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const stale = await lstat(recoverPath, { bigint: true }).catch(() => null);
    if (!stale || !stale.isFile() || (Date.now() - Number(stale.mtimeMs)) <= DARWIN_RECOVER_STALE_MS) {
      throw new Error('Agent Alpha session is locked by another live runner');
    }
    const recheck = await lstat(recoverPath, { bigint: true }).catch(() => null);
    if (!recheck || !sameFileIdentity(stale, recheck)) {
      throw new Error('Agent Alpha session is locked by another live runner');
    }
    await unlink(recoverPath).catch(() => {});
    try {
      return await open(recoverPath, flags, 0o600);
    } catch (retryError) {
      if (retryError?.code === 'EEXIST') {
        throw new Error('Agent Alpha session is locked by another live runner');
      }
      throw retryError;
    }
  }
}

async function recoverStaleDarwinLock(server, endpoint) {
  const recoverPath = `${endpoint}.recover`;
  const guardHandle = await acquireDarwinRecoveryGuard(recoverPath);
  try {
    const before = await lstat(endpoint, { bigint: true }).catch(() => null);
    if (before) {
      if (!before.isSocket()) {
        throw new Error('Agent Alpha session is locked by another live runner');
      }
      const live = await isUnixSocketLive(endpoint);
      if (live) throw new Error('Agent Alpha session is locked by another live runner');
      const after = await lstat(endpoint, { bigint: true }).catch(() => null);
      if (after) {
        if (!after.isSocket() || !sameFileIdentity(before, after)) {
          throw new Error('Agent Alpha session is locked by another live runner');
        }
        await unlink(endpoint).catch(() => {});
      }
    }
    try {
      await listenForLock(server, endpoint);
    } catch (retryError) {
      if (retryError?.code === 'EADDRINUSE') {
        throw new Error('Agent Alpha session is locked by another live runner');
      }
      throw retryError;
    }
  } finally {
    await guardHandle.close().catch(() => {});
    await unlink(recoverPath).catch(() => {});
  }
}

async function acquireLock(sessionFile, path, stateStore) {
  await mkdir(dirname(sessionFile), { recursive: true });
  const endpoint = lockEndpoint(sessionFile);
  const server = createServer((socket) => socket.destroy());
  server.unref();
  try {
    await listenForLock(server, endpoint);
  } catch (error) {
    if (error?.code === 'EADDRINUSE' && process.platform === 'darwin') {
      await recoverStaleDarwinLock(server, endpoint);
    } else if (error?.code === 'EADDRINUSE') {
      throw new Error('Agent Alpha session is locked by another live runner');
    } else {
      throw error;
    }
  }

  try {
    const nonce = crypto.randomUUID();
    // The kernel-owned loopback lease is released on hard process death. Once it is acquired, any
    // leftover metadata is necessarily orphaned and can be replaced without PID-reuse/delete races.
    await atomicJsonWrite(path, {
      version: 1,
      sessionHash: crypto.createHash('sha256').update(physicalPathKey(sessionFile)).digest('hex'),
      lease: 'os-owned-session-endpoint',
      pid: process.pid,
      nonce,
    });
    await assertStableStateParent(stateStore.parent);
    await stateStore.lockBoundary?.('after_metadata_publish', { path });
    const identity = await pathIdentity(path);
    if (!identity.isFile() || identity.nlink !== 1n) {
      throw new Error('Agent Alpha lock metadata is not a single regular file');
    }
    return { path, nonce, server, endpoint, identity, stateStore };
  } catch (error) {
    await closeLockServer(server, endpoint).catch(() => {});
    throw error;
  }
}

async function releaseLock(lock) {
  let handle;
  try {
    await assertStableStateParent(lock.stateStore.parent);
    handle = await open(lock.path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const opened = await handle.stat({ bigint: true });
    const named = await pathIdentity(lock.path);
    if (!opened.isFile() || opened.nlink !== 1n || !sameFileIdentity(opened, lock.identity) ||
        !sameFileIdentity(opened, named)) {
      throw new Error('Agent Alpha lock identity changed before release');
    }
    const current = JSON.parse(await handle.readFile('utf8'));
    await handle.close();
    handle = null;
    if (current?.nonce === lock.nonce) {
      await assertStableStateParent(lock.stateStore.parent);
      if (!sameFileIdentity(await pathIdentity(lock.path), lock.identity)) {
        throw new Error('Agent Alpha lock identity changed before unlink');
      }
      await unlink(lock.path);
      await syncDirectory(dirname(lock.path));
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  } finally {
    await handle?.close().catch(() => {});
    await closeLockServer(lock.server, lock.endpoint);
  }
}

async function recoverGuestBootstrap({ base, stateStore, session, fetchImpl }) {
  // Older bootstrap journals retain their original recovery domain and identity.
  const route = session.bootstrapKind === 'agent' ? '/v1/auth/agent' : '/v1/auth/guest';
  const guest = await requestJson(fetchImpl, base, route, {
    method: 'POST',
    body: {
      bootstrapSecret: session.bootstrapSecret,
      ...(session.inviteCode === null ? {} : { inviteCode: session.inviteCode }),
    },
  });
  if (typeof guest?.token !== 'string' || !guest.token) {
    throw new Error('Guest creation returned no token');
  }
  const bearerSession = {
    version: SESSION_VERSION,
    base,
    phase: 'guest_bootstrap_ack_pending',
    token: guest.token,
    characterName: session.characterName,
    pending: null,
  };
  await writeIdentityState(stateStore, bearerSession);
  return bearerSession;
}

async function acknowledgeGuestBootstrap({ base, stateStore, session, fetchImpl }) {
  await requestJson(fetchImpl, base, '/v1/auth/guest/bootstrap/ack', {
    method: 'POST', token: session.token,
  });
  const acknowledged = { ...session, phase: 'guest' };
  await writeIdentityState(stateStore, acknowledged);
  return acknowledged;
}

async function createIdentity({ base, stateStore, name, inviteCode, fetchImpl }) {
  if (!validName(name)) throw new Error('Explicit creation requires a valid 2-24 character name');
  const storedInvite = inviteCode ?? null;
  if (!validInviteCode(storedInvite)) {
    throw new Error('Agent Alpha invite code must be a non-empty string of at most 128 characters');
  }
  let session = {
    version: SESSION_VERSION,
    base,
    phase: 'bootstrap',
    bootstrapKind: 'agent',
    bootstrapSecret: crypto.randomBytes(32).toString('base64url'),
    inviteCode: storedInvite,
    characterName: name,
    pending: null,
  };
  await writeIdentityState(stateStore, session);
  session = await recoverGuestBootstrap({ base, stateStore, session, fetchImpl });
  session = await acknowledgeGuestBootstrap({ base, stateStore, session, fetchImpl });

  const agent = await requestJson(fetchImpl, base, '/v1/auth/agent-key', {
    method: 'POST', token: session.token,
    idempotencyKey: operationKey(`agent-key\0${base}\0${session.token}`),
  });
  if (typeof agent?.token !== 'string' || !agent.token) {
    throw new Error('Agent-key creation returned no token');
  }
  session = { ...session, phase: 'initial_character_pending', token: agent.token };
  await writeIdentityState(stateStore, session);

  await requestJson(fetchImpl, base, '/v1/character', {
    method: 'POST', token: session.token, body: { name },
    idempotencyKey: operationKey(`character\0${base}\0${session.token}\0${name}`),
  });
  return session;
}

async function ensureIdentity({ base, fetchImpl, stateStore, session, requestedName }) {
  if (session.phase === 'bootstrap') {
    session = await recoverGuestBootstrap({ base, fetchImpl, stateStore, session });
  }
  if (session.phase === 'guest_bootstrap_ack_pending') {
    session = await acknowledgeGuestBootstrap({ base, fetchImpl, stateStore, session });
  }
  let probe = await requestJson(fetchImpl, base, '/v1/session', { token: session.token });
  if (!probe?.authed) throw new Error('Agent Alpha could not verify its bound session');

  if (session.phase === 'guest') {
    if (probe.hasCharacter) {
      throw new Error('Agent Alpha guest phase conflicts with an existing character');
    }
    const agent = await requestJson(fetchImpl, base, '/v1/auth/agent-key', {
      method: 'POST',
      token: session.token,
      idempotencyKey: operationKey(`agent-key\0${base}\0${session.token}`),
    });
    if (typeof agent?.token !== 'string' || !agent.token) {
      throw new Error('Agent-key creation returned no token');
    }
    session = { ...session, phase: 'initial_character_pending', token: agent.token };
    await writeIdentityState(stateStore, session);
    probe = { ...probe, agent: true, hasCharacter: false, character: null };
  }

  if (!probe.agent) throw new Error('Agent Alpha session is not flagged as an agent');
  if (session.phase === 'initial_character_pending') {
    if (probe.hasCharacter) {
      if (probe.character?.name !== session.characterName) {
        throw new Error('Initial character does not match its pending bound name');
      }
      session = { ...session, phase: 'agent' };
      await writeIdentityState(stateStore, session);
      return session;
    }
    if (requestedName !== undefined) {
      if (!validName(requestedName)) {
        throw new Error('Initial character name must use letters, numbers, and simple punctuation');
      }
      if (requestedName !== session.characterName) {
        session = { ...session, characterName: requestedName };
        await writeIdentityState(stateStore, session);
      }
    }
    await requestJson(fetchImpl, base, '/v1/character', {
      method: 'POST',
      token: session.token,
      idempotencyKey: operationKey(
        `character\0${base}\0${session.token}\0${session.characterName}`),
      body: { name: session.characterName },
    });
    const confirmed = await requestJson(fetchImpl, base, '/v1/session', { token: session.token });
    if (!confirmed?.authed || !confirmed.agent || !confirmed.hasCharacter ||
        confirmed.character?.name !== session.characterName) {
      throw new Error('Initial character could not be confirmed under its bound name');
    }
    session = { ...session, phase: 'agent' };
    await writeIdentityState(stateStore, session);
    return session;
  }

  if (!probe.hasCharacter) {
    throw new Error('Final agent has no living character; replacement is forbidden');
  }
  if (probe.character?.name !== session.characterName) {
    throw new Error('Agent Alpha session character does not match its bound identity');
  }
  return session;
}

const ARCHETYPE_POLICIES = new Map([
  ['syndicate_banker', { cashReserve: 2500, minArbitrageProfit: 25 }],
  ['quartermaster_smuggler', { cashReserve: 500, minArbitrageProfit: 15 }],
  ['capo_recruiter', { cashReserve: 1000, minArbitrageProfit: 25 }],
]);
function policyIsConservative(policy) {
  if (!policy || policy.allowPvP !== false || policy.allowBorrowing !== false) return false;
  if (typeof policy.archetype === 'string' && ARCHETYPE_POLICIES.has(policy.archetype)) {
    const spec = ARCHETYPE_POLICIES.get(policy.archetype);
    return policy.cashReserve === spec.cashReserve && policy.minArbitrageProfit === spec.minArbitrageProfit;
  }
  return Object.entries(POLICY).every(([key, value]) => policy[key] === value);
}

function supplierContinuation(turn) {
  const id = turn.state?.identity?.id;
  const observed = typeof turn.observedAt === 'string' ? Date.parse(turn.observedAt) : NaN;
  if (typeof id !== 'string' || !id || !Number.isFinite(observed)
      || !Array.isArray(turn.deliveries) || !Array.isArray(turn.actions)) return null;
  const progressId = (action, commitmentId) => {
    if (action?.executable !== true) return false;
    const prefix = `delivery:${commitmentId}:`;
    if (typeof action.id !== 'string' || !action.id.startsWith(prefix)) return false;
    const suffix = action.id.slice(prefix.length);
    if (action.kind === 'delivery_deliver') return suffix === 'deliver';
    if (action.kind === 'delivery_buy') return suffix === 'buy';
    if (action.kind === 'delivery_travel') return ['travel_to_buy', 'travel_to_deliver'].includes(suffix);
    return action.kind === 'delivery_depot_buy' && /^depot:[A-Za-z0-9_-]{1,128}:buy$/.test(suffix);
  };
  let best = null;
  for (const commitment of turn.deliveries) {
    if (!commitment || commitment.status !== 'accepted' || commitment.supplierId !== id
        || typeof commitment.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(commitment.id)
        || !Number.isSafeInteger(commitment.remaining) || commitment.remaining <= 0
        || typeof commitment.deadline !== 'string') continue;
    const deadline = Date.parse(commitment.deadline);
    if (!Number.isFinite(deadline) || deadline <= observed) continue;
    const index = turn.actions.findIndex((action) => progressId(action, commitment.id));
    if (index < 0) continue;
    if (!best || deadline < best.deadline || (deadline === best.deadline && index < best.index))
      best = { deadline, index, action: turn.actions[index] };
  }
  return best?.action || null;
}

export function recommendationOf(turn, role = 'general') {
  if (!Object.hasOwn(ACTION_ROLES, role)) throw new Error('Unknown Agent Alpha role');
  const allowed = ACTION_ROLES[role];
  if (!allowed) throw new Error('Unknown Agent Alpha role');
  if (!turn?.recommendedActionId) return { action: null, errorCode: null };
  const action = (role === 'supplier' ? supplierContinuation(turn) : null) || (Array.isArray(turn.actions)
    ? turn.actions.find((candidate) => role === 'general' ? candidate?.id === turn.recommendedActionId
      : candidate?.executable === true && allowed.has(candidate.kind))
    : null);
  if (role !== 'general' && !action) return { action: null, errorCode: null };
  if (!action || action.executable !== true || !ALLOWED_KINDS.has(action.kind)) {
    return { action: null, candidate: action, errorCode: 'unsafe_action' };
  }
  if (!policyIsConservative(turn.policy)) {
    return { action: null, candidate: action, errorCode: 'policy_mismatch' };
  }
  if (action.decisionCall !== undefined) {
    const decision = action.decisionCall;
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)
        || Object.keys(decision).sort().join(',') !== 'actionId,callId,turnId'
        || typeof decision.callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(decision.callId)
        || decision.turnId !== turn.turnId || decision.actionId !== action.id)
      return { action: null, candidate: action, errorCode: 'unsafe_decision' };
  }
  return { action, errorCode: null };
}

function operationKey(operationId) {
  return crypto.createHash('sha256').update(operationId).digest('hex');
}

function validCrimeMinigame(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === 'moves,token'
    && typeof value.token === 'string' && value.token.length > 0 && value.token.length <= 2048
    && Array.isArray(value.moves) && value.moves.length <= 64
    && value.moves.every(move => Number.isInteger(move) && move >= 0 && move <= 3);
}

async function prepareCrimeMinigame({ base, fetchImpl, session, action }) {
  if (action.kind !== 'crime' || action.minigame?.required !== true) return null;
  const path = action.minigame.challengePath;
  if (action.minigame.kind !== 'signal-lock' || typeof path !== 'string'
    || !/^\/v1\/crimes\/[a-z0-9_-]+\/challenge(?:\?approach=(?:quiet|standard|loud))?$/.test(path))
    throw new Error('Agent Alpha received an unsupported crime minigame');
  const { minigame } = await requestJson(fetchImpl, base, path, { token: session.token });
  const forgiveMistakes = minigame?.forgiveMistakes == null ? 0 : minigame.forgiveMistakes;
  if (minigame?.kind !== 'signal-lock'
    || !Number.isInteger(forgiveMistakes) || forgiveMistakes < 0 || forgiveMistakes > 2
    || !Number.isInteger(minigame.maxMistakes) || minigame.maxMistakes !== 3 + forgiveMistakes
    || !Array.isArray(minigame.rounds) || minigame.rounds.length !== 3
    || !minigame.rounds.every((round, index) => Array.isArray(round) && round.length === index + 3)
    || !Number.isFinite(Date.parse(minigame.expiresAt)) || Date.parse(minigame.expiresAt) <= Date.now())
    throw new Error('Agent Alpha received an invalid crime minigame');
  // The public signal is the agent's input. Persist its complete trace before
  // executing the issued action, so a lost acknowledgement cannot reroll it.
  const submission = { token: minigame.token, moves: minigame.rounds.flat() };
  if (!validCrimeMinigame(submission)) throw new Error('Agent Alpha received an invalid crime minigame');
  return submission;
}

async function settlePending({ base, fetchImpl, reportStore, stateStore, session, actionKind }) {
  const pending = session.pending;
  let result;
  try {
    result = await requestJson(fetchImpl, base, '/v1/agent/act', {
      method: 'POST',
      token: session.token,
      idempotencyKey: operationKey(pending.operationId),
      body: { turnId: pending.turnId, actionId: pending.actionId,
        ...(pending.decisionCallId !== undefined ? { decisionCallId: pending.decisionCallId } : {}),
        ...(pending.minigame !== undefined ? { minigame: pending.minigame } : {}) },
    });
  } catch (error) {
    const staleTurn = error?.status === 409 && error?.code === 'stale_turn';
    const terminalRejection = error?.status === 400;
    const inProgress = error?.status === 409 && error?.code === 'in_progress';
    if (inProgress) {
      const startedMs = Date.parse(pending.startedAt);
      const elapsedMs = Number.isFinite(startedMs)
        ? Math.max(0, Date.now() - startedMs)
        : IN_PROGRESS_RECONCILE_GRACE_MS;
      if (elapsedMs < IN_PROGRESS_RECONCILE_GRACE_MS) throw error;
      // Per AGENTS.md Rule #5: a 409 in_progress persisting past the grace window indicates a server
      // interruption between commit and receipt persistence; read authoritative state and resume cleanly.
      const reconciledTurn = await requestJson(fetchImpl, base, '/v1/agent/turn', {
        token: session.token,
      }).catch(() => null);
      session = { ...session, pending: null };
      await writeIdentityState(stateStore, session);
      await appendReport(reportStore, {
        timestamp: new Date().toISOString(),
        status: 'reconciled',
        errorCode: 'in_progress',
        actionId: pending.actionId,
        ...(actionKind ? { actionKind } : {}),
      });
      return { session, status: 'stale', turn: reconciledTurn };
    }
    if (!staleTurn && !terminalRejection) throw error;
    session = { ...session, pending: null };
    await writeIdentityState(stateStore, session);
    await appendReport(reportStore, {
      timestamp: new Date().toISOString(),
      status: 'stale',
      errorCode: error.code || 'bad_request',
      actionId: pending.actionId,
      ...(actionKind ? { actionKind } : {}),
    });
    return { session, status: 'stale', turn: error.payload?.turn || null };
  }

  session = { ...session, pending: null };
  await writeIdentityState(stateStore, session);
  await appendReport(reportStore, {
    timestamp: new Date().toISOString(),
    status: 'executed',
    actionId: pending.actionId,
    ...(actionKind ? { actionKind } : {}),
  });
  return { session, status: 'executed', turn: result?.turn || null };
}

async function runUnlocked(options, timing) {
  const role = options.role ?? 'general';
  if (!Object.hasOwn(ACTION_ROLES, role)) throw new Error('Agent Alpha role must be general, progression, business or supplier');
  const base = originOf(options.baseUrl);
  const sessionFile = options.sessionFile;
  const reportStore = options.reportStore;
  const stateStore = options.stateStore;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const maxActions = options.maxActions ?? 1;
  const stopAtLevel = options.stopAtLevel;
  if (stopAtLevel !== undefined && (!Number.isSafeInteger(stopAtLevel) || stopAtLevel < 1)) {
    throw new Error('Agent Alpha stopAtLevel must be a positive safe integer');
  }
  const intervalMs = options.intervalMs ?? MIN_INTERVAL_MS;
  if (!Number.isInteger(maxActions) || maxActions < 1 || maxActions > 50) {
    throw new Error('Agent Alpha maxActions must be an integer from 1 to 50');
  }
  if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
    throw new Error(`Agent Alpha production cadence must be at least ${MIN_INTERVAL_MS}ms`);
  }

  let session;
  if (await pathExists(sessionFile)) {
    session = await readSession(stateStore);
  } else {
    if (options.create !== true) {
      throw new Error('Agent Alpha session is missing; explicit --create is required');
    }
    session = await createIdentity({
      base, stateStore, name: options.name, inviteCode: options.inviteCode, fetchImpl,
    });
  }

  if (session.base !== base) throw new Error('Agent Alpha session belongs to a different origin');
  if (session.pending && role !== 'general' && !session.pending.operationId.startsWith(`${role}:`))
    throw new Error('Resolve the pending operation under its original role before switching to a restricted role');
  session = await ensureIdentity({
    base, fetchImpl, stateStore, session, requestedName: options.name,
  });

  let actions = 0;
  let attempts = 0;
  let currentTurn = null;
  if (session.pending) {
    await waitForCadence(timing, intervalMs);
    attempts += 1;
    const settled = await settlePending({
      base, fetchImpl, reportStore, stateStore, session,
    });
    session = settled.session;
    currentTurn = settled.turn;
    if (settled.status === 'executed') actions += 1;
    if (settled.status === 'stale' && attempts >= maxActions) {
      await appendReport(reportStore, {
        timestamp: new Date().toISOString(),
        status: 'attempt_limit',
        errorCode: 'max_attempts',
      });
      return { status: 'attempt_limit', actions };
    }
  }
  while (attempts < maxActions) {
    if (stopAtLevel !== undefined && Number(currentTurn?.state?.identity?.level) >= stopAtLevel) {
      return { status: 'level_reached', actions, level: Number(currentTurn.state.identity.level) };
    }
    // Do not spend a turn's authority window on cadence or repeated shell startup.
    const returnedRecommendation = currentTurn && recommendationOf(currentTurn, role);
    if (returnedRecommendation && !returnedRecommendation.action && !returnedRecommendation.errorCode) break;
    await waitForCadence(timing, intervalMs);
    let turn = await requestJson(fetchImpl, base, '/v1/agent/turn', { token: session.token });
    currentTurn = null;
    if (stopAtLevel !== undefined && Number(turn?.state?.identity?.level) >= stopAtLevel) {
      return { status: 'level_reached', actions, level: Number(turn.state.identity.level) };
    }
    const recommendation = recommendationOf(turn, role);
    let action = recommendation.action;
    if (!action) {
      if (recommendation.errorCode) {
        await appendReport(reportStore, {
          timestamp: new Date().toISOString(),
          status: 'refused',
          errorCode: recommendation.errorCode,
          ...(typeof recommendation.candidate?.kind === 'string'
            ? { actionKind: recommendation.candidate.kind } : {}),
          ...(typeof recommendation.candidate?.id === 'string'
            ? { actionId: recommendation.candidate.id } : {}),
        });
        return { status: 'refused', actions };
      }
      break;
    }
    const minigame = await prepareCrimeMinigame({ base, fetchImpl, session, action });
    if (minigame) {
      // The challenge shares the action's hard cadence. Observe final authority
      // after that wait, before creating any durable or dispatched operation.
      await waitForCadence(timing, intervalMs);
      const fresh = await requestJson(fetchImpl, base, '/v1/agent/turn', { token: session.token });
      const owner = turn.state?.identity, current = fresh.state?.identity;
      const sameActor = typeof owner?.id === 'string' && owner.id.length > 0
        && Number.isSafeInteger(owner.generation) && owner.generation >= 1
        && owner.id === current?.id && owner.generation === current?.generation;
      if (sameActor && stopAtLevel !== undefined && Number(current.level) >= stopAtLevel)
        return { status: 'level_reached', actions, level: Number(current.level) };
      const selected = recommendationOf(fresh, role), next = selected.action;
      if (!sameActor || !next || !isDeepStrictEqual(
        [action.id, action.kind, action.method, action.path, action.body, action.cost, action.minigame],
        [next.id, next.kind, next.method, next.path, next.body, next.cost, next.minigame])) {
        await appendReport(reportStore, { timestamp: new Date().toISOString(), status: 'refused',
          errorCode: selected.errorCode || 'crime_action_changed', actionKind: 'crime', actionId: action.id });
        return { status: 'refused', actions };
      }
      turn = fresh; action = next;
    }
    const operationId = role === 'general' ? crypto.randomUUID() : `${role}:${crypto.randomUUID()}`;
    session = {
      ...session,
      pending: {
        operationId,
        turnId: turn.turnId,
        actionId: action.id,
        startedAt: new Date().toISOString(),
        ...(action.decisionCall !== undefined ? { decisionCallId: action.decisionCall.callId } : {}),
        ...(minigame ? { minigame } : {}),
      },
    };
    await writeIdentityState(stateStore, session);
    attempts += 1;
    const settled = await settlePending({
      base, fetchImpl, reportStore, stateStore, session, actionKind: action.kind,
    });
    session = settled.session;
    currentTurn = settled.turn;
    if (settled.status === 'executed') actions += 1;
    if (settled.status === 'stale' && attempts >= maxActions) {
      await appendReport(reportStore, {
        timestamp: new Date().toISOString(),
        status: 'attempt_limit',
        errorCode: 'max_attempts',
      });
      return { status: 'attempt_limit', actions };
    }
  }

  if (stopAtLevel !== undefined && Number(currentTurn?.state?.identity?.level) >= stopAtLevel) {
    return { status: 'level_reached', actions, level: Number(currentTurn.state.identity.level) };
  }
  return { status: 'complete', actions };
}

async function runWithSession(options, timing) {
  if (!options.sessionFile) throw new Error('Agent Alpha requires a session file');
  const paths = await canonicalRunnerPaths(options.sessionFile, options.reportFile);
  paths.stateStore.credentialBoundary = timing.credentialBoundary;
  paths.stateStore.lockBoundary = timing.lockBoundary;
  let lock;
  let reportStore;
  try {
    lock = await acquireLock(paths.sessionFile, paths.lockFile, paths.stateStore);
    reportStore = await openReportStore(paths.reportFile, paths.stateStore, lock);
    return await runUnlocked({ ...options, ...paths, reportStore }, timing);
  } finally {
    await reportStore?.handle.close().catch(() => {});
    await reportStore?.parent.handle.close().catch(() => {});
    try {
      if (lock) await releaseLock(lock);
    } finally {
      await paths.stateStore.parent.handle.close().catch(() => {});
    }
  }
}

async function runWithTiming(options, timing) {
  const context = { timing };
  return windowsSecurityContext.run(context, async () => {
    try { return await runWithSession(options, timing); }
    finally { await context.worker?.close(); }
  });
}

export async function runAgentAlpha(options = {}) {
  return runWithTiming(options, productionTiming(options.sleep));
}

// This conspicuously named constructor is the only fast-clock seam. Production callers using
// runAgentAlpha always receive the monotonic elapsed-time backstop above, even with an advisory
// sleeper. Tests must opt into a clock whose sleep advances time rather than merely returning.
export function createAgentAlphaTestRunner({ now, sleep, credentialBoundary, lockBoundary }) {
  if (typeof now !== 'function' || typeof sleep !== 'function') {
    throw new Error('Agent Alpha test timing requires now and sleep functions');
  }
  if (credentialBoundary !== undefined && typeof credentialBoundary !== 'function') {
    throw new Error('Agent Alpha credential boundary test seam must be a function');
  }
  if (lockBoundary !== undefined && typeof lockBoundary !== 'function') {
    throw new Error('Agent Alpha lock boundary test seam must be a function');
  }
  return (options = {}) => runWithTiming(options, {
    now, sleep, credentialBoundary, lockBoundary,
  });
}

function cliOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextArg = () => {
      if (index + 1 >= argv.length) throw new Error(`Missing value for Agent Alpha option ${arg}`);
      index += 1;
      return argv[index];
    };
    if (arg === '--create') options.create = true;
    else if (arg === '--name') options.name = nextArg();
    else if (arg === '--max-actions') options.maxActions = Number(nextArg());
    else if (arg === '--stop-at-level') options.stopAtLevel = Number(nextArg());
    else if (arg === '--session') options.sessionFile = nextArg();
    else if (arg === '--report') options.reportFile = nextArg();
    else if (arg === '--role') options.role = nextArg();
    else throw new Error('Unknown Agent Alpha option');
  }
  return options;
}

async function main() {
  const options = cliOptions(process.argv.slice(2));
  options.baseUrl = process.env.OMERTA_BASE_URL || 'https://www.omerta.fun';
  options.sessionFile ||= process.env.OMERTA_ALPHA_SESSION;
  options.reportFile ||= process.env.OMERTA_ALPHA_REPORT;
  if (!options.sessionFile || !options.reportFile) {
    throw new Error('Agent Alpha requires --session and --report');
  }
  const summary = await runAgentAlpha(options);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write('agent_alpha_error\n');
    process.exitCode = 1;
  });
}
