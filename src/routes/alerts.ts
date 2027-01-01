import type { DomainValue } from '../types.ts';
import * as Push from '../push.ts';
import * as Dispatch from '../dispatch.ts';
import { GameError } from '../game.ts';
import { checkEmailProbeLimit, rateLimitsEnabled } from '../ratelimit.ts';
import { alertChannelBodySchema } from '../schemas.ts';

function validatePushSubscription(raw: DomainValue) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GameError('bad_sub', 'Invalid push subscription.');
  }
  const endpoint = raw.endpoint;
  const keys = raw.keys;
  if (typeof endpoint !== 'string' || !endpoint.trim() || endpoint.length > 2048) {
    throw new GameError('bad_sub', 'Invalid push subscription endpoint.');
  }
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    throw new GameError('bad_sub', 'Invalid push subscription keys.');
  }
  if (typeof keys.p256dh !== 'string' || !keys.p256dh.trim() || keys.p256dh.length > 512) {
    throw new GameError('bad_sub', 'Invalid push subscription p256dh key.');
  }
  if (typeof keys.auth !== 'string' || !keys.auth.trim() || keys.auth.length > 512) {
    throw new GameError('bad_sub', 'Invalid push subscription auth key.');
  }
  return { ...raw, endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  app.post('/v1/push/subscribe', { preHandler: auth }, async (req: DomainValue) =>
    Push.saveSubscription(pool, req.user.sub, validatePushSubscription(req.body?.subscription ?? req.body)));
  app.post('/v1/push/unsubscribe', { preHandler: auth }, async (req: DomainValue) => {
    const endpoint = req.body?.endpoint;
    if (endpoint !== undefined && endpoint !== null && (typeof endpoint !== 'string' || !endpoint.trim() || endpoint.length > 2048)) {
      throw new GameError('bad_sub', 'Invalid push subscription endpoint.');
    }
    return Push.removeSubscription(pool, req.user.sub, endpoint?.trim() ?? null);
  });
  app.get('/v1/alerts/channels', { preHandler: auth }, async (req: DomainValue) =>
    Push.listAlertChannels(pool, req.user.sub));
  app.post('/v1/alerts/channels', { preHandler: auth, schema: { body: alertChannelBodySchema } }, async (req: DomainValue) =>
    Push.saveAlertChannel(pool, req.user.sub, req.body));
  app.delete('/v1/alerts/channels/:kind', { preHandler: auth }, async (req: DomainValue) => {
    const kind = String(req.params.kind || '').trim().toLowerCase();
    if (!['discord', 'telegram'].includes(kind)) {
      throw new GameError('bad_channel', 'Supported alert channels: discord, telegram.');
    }
    return Push.removeAlertChannel(pool, req.user.sub, kind);
  });
  app.get('/v1/digest', { preHandler: auth }, async (req: DomainValue) => Dispatch.getDigestPrefs(pool, req.user.sub));
  app.post('/v1/digest', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    const email = req.body?.email;
    const optin = req.body?.optin;
    if (optin !== undefined && typeof optin !== 'boolean') {
      throw new GameError('bad_optin', 'optin must be a boolean.');
    }
    if (email !== undefined && email !== null && (typeof email !== 'string' || email.trim().length > 254)) {
      throw new GameError('bad_email', 'email must be a valid string (max 254 characters).');
    }
    if (rateLimitsEnabled() && typeof email === 'string' && email.trim() !== '') {
      const limited = await checkEmailProbeLimit({
        ip: String(req.clientIp || req.ip || 'unknown'),
        accountId: String(req.user.sub),
      });
      if (limited) {
        return reply.code(429).header('retry-after', limited.retryAfter).send({
          error: 'rate_limited',
          retryAfter: limited.retryAfter,
          message: 'Too many email updates — wait a few minutes and try again.',
        });
      }
    }
    return Dispatch.setDigestPrefs(pool, req.user.sub, { email, optin });
  });
  app.get('/v1/digest/confirm', async (req: DomainValue, reply: DomainValue) => {
    const ok = (await Dispatch.confirmEmail(pool, req.query?.a, req.query?.e, req.query?.t)).ok;
    return reply
      .header('cache-control', 'private, no-store')
      .header('referrer-policy', 'no-referrer')
      .type('text/html')
      .send(`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>OMERTÀ</title>
      <body style="background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif;text-align:center;padding:64px 24px">
      <h1 style="color:${ok ? '#c9a24a' : '#b02a30'}">${ok ? "You're on the list." : 'That link is no longer valid.'}</h1>
      <p style="color:#a89e90">${ok ? "We'll write when the city moves without you. One click to stop, any time."
        : 'The address may have changed since it was sent. Set it again in the game.'}</p>
      <p><a href="/" style="color:#c9a24a">← back to OMERTÀ</a></p></body>`);
  });
  app.get('/v1/digest/unsubscribe', async (req: DomainValue, reply: DomainValue) => {
    const ok = (await Dispatch.unsubscribe(pool, req.query?.a, req.query?.t)).ok;
    return reply
      .header('cache-control', 'private, no-store')
      .header('referrer-policy', 'no-referrer')
      .type('text/html')
      .send(`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>OMERTÀ</title>
      <body style="background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif;text-align:center;padding:64px 24px">
      <h1 style="color:${ok ? '#c9a24a' : '#b02a30'}">${ok ? "You're unsubscribed." : 'That link is no longer valid.'}</h1>
      <p style="color:#a89e90">${ok ? "You won't get the digest again. The city will still be here." : 'You may already be unsubscribed.'}</p>
      <p><a href="/" style="color:#c9a24a">← back to OMERTÀ</a></p></body>`);
  });
}
