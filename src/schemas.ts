// Reusable Fastify Ajv JSON Schemas for core mutation endpoints.
// Additive runtime type/length validation before hitting DB locks.

export const emailAuthStartBodySchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    email: { type: 'string', maxLength: 320 },
    inviteCode: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 128 }] },
  },
} as const;

export const emailAuthVerifyBodySchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    email: { type: 'string', maxLength: 320 },
    code: { type: 'string', maxLength: 16 },
  },
} as const;

export const alertChannelBodySchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    kind: { type: 'string', maxLength: 24 },
    webhookUrl: { type: 'string', maxLength: 400 },
    url: { type: 'string', maxLength: 400 },
    botToken: { type: 'string', maxLength: 120 },
    chatId: { type: 'string', maxLength: 64 },
  },
} as const;

export const broadcastSharedBodySchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    kind: { type: 'string', maxLength: 32 },
  },
} as const;

export const screensBodySchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    // Legacy screen compatibility endpoint intentionally remains a 200 no-op for oversized/malformed batches.
    screens: {},
    screen: { type: 'string', maxLength: 64 },
    tab: { type: 'string', maxLength: 64 },
  },
} as const;

export const optionalEmptyBodySchema = {
  anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
} as const;
