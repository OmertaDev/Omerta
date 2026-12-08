import type { DomainValue } from '../types.ts';
import * as Push from '../push.ts';
import * as Dispatch from '../dispatch.ts';
import { alertChannelBodySchema } from '../schemas.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  app.post('/v1/push/subscribe', { preHandler: auth }, async (req: DomainValue) =>
    Push.saveSubscription(pool, req.user.sub, req.body?.subscription || req.body));
  app.post('/v1/push/unsubscribe', { preHandler: auth }, async (req: DomainValue) =>
    Push.removeSubscription(pool, req.user.sub, req.body?.endpoint));
  app.get('/v1/alerts/channels', { preHandler: auth }, async (req: DomainValue) =>
    Push.listAlertChannels(pool, req.user.sub));
  app.post('/v1/alerts/channels', { preHandler: auth, schema: { body: alertChannelBodySchema } }, async (req: DomainValue) =>
    Push.saveAlertChannel(pool, req.user.sub, req.body));
  app.delete('/v1/alerts/channels/:kind', { preHandler: auth }, async (req: DomainValue) =>
    Push.removeAlertChannel(pool, req.user.sub, req.params.kind));
  app.get('/v1/digest', { preHandler: auth }, async (req: DomainValue) => Dispatch.getDigestPrefs(pool, req.user.sub));
  app.post('/v1/digest', { preHandler: auth }, async (req: DomainValue) =>
    Dispatch.setDigestPrefs(pool, req.user.sub, { email: req.body?.email, optin: req.body?.optin }));
  app.get('/v1/digest/confirm', async (req: DomainValue, reply: DomainValue) => {
    const ok = (await Dispatch.confirmEmail(pool, req.query?.a, req.query?.e, req.query?.t)).ok;
    return reply.type('text/html').send(`<!doctype html><meta charset="utf-8"><title>OMERTÀ</title>
      <body style="background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif;text-align:center;padding:64px 24px">
      <h1 style="color:${ok ? '#c9a24a' : '#b02a30'}">${ok ? "You're on the list." : 'That link is no longer valid.'}</h1>
      <p style="color:#a89e90">${ok ? "We'll write when the city moves without you. One click to stop, any time."
        : 'The address may have changed since it was sent. Set it again in the game.'}</p>
      <p><a href="/" style="color:#c9a24a">← back to OMERTÀ</a></p></body>`);
  });
  app.get('/v1/digest/unsubscribe', async (req: DomainValue, reply: DomainValue) => {
    const ok = (await Dispatch.unsubscribe(pool, req.query?.a, req.query?.t)).ok;
    return reply.type('text/html').send(`<!doctype html><meta charset="utf-8"><title>OMERTÀ</title>
      <body style="background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif;text-align:center;padding:64px 24px">
      <h1 style="color:${ok ? '#c9a24a' : '#b02a30'}">${ok ? "You're unsubscribed." : 'That link is no longer valid.'}</h1>
      <p style="color:#a89e90">${ok ? "You won't get the digest again. The city will still be here." : 'You may already be unsubscribed.'}</p>
      <p><a href="/" style="color:#c9a24a">← back to OMERTÀ</a></p></body>`);
  });
}
