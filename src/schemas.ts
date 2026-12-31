// Reusable Fastify Ajv JSON Schemas for core mutation endpoints (Wave 35 #49).
// Strict additionalProperties: false validation rejects unexpected keys & oversized payloads before DB locks.

export const emailAuthStartBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    email: { type: 'string', maxLength: 320 },
    inviteCode: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 128 }] },
  },
} as const;

export const emailAuthVerifyBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    email: { type: 'string', maxLength: 320 },
    code: { type: 'string', maxLength: 16 },
  },
} as const;

export const alertChannelBodySchema = {
  type: 'object',
  additionalProperties: false,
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
  additionalProperties: false,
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

export const createCharacterBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { anyOf: [{ type: 'string', maxLength: 128 }, { type: 'null' }] },
    referralCode: {},
  },
} as const;

export const amountBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    amount: {},
  },
} as const;

export const goodsTradeBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goodId: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
    qty: {},
  },
} as const;

export const modBanBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accountId: { type: 'string', maxLength: 128 },
    reason: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
  },
} as const;

export const modRevokeBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accountId: { type: 'string', maxLength: 128 },
  },
} as const;

export const modKillBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    characterId: { type: 'string', maxLength: 128 },
    reason: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
  },
} as const;

export const modConfiscateBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    characterId: { type: 'string', maxLength: 128 },
    amount: {},
  },
} as const;

export const convoyRigSellBodySchema = {
  anyOf: [{ type: 'object', additionalProperties: false, properties: {} }, { type: 'null' }],
} as const;

export const sovFortifyBodySchema = {
  anyOf: [{ type: 'object', additionalProperties: false, properties: {} }, { type: 'null' }],
} as const;

export const diplomacyAllianceBodySchema = {
  anyOf: [{ type: 'object', additionalProperties: false, properties: {} }, { type: 'null' }],
} as const;

export const cityHomeStoreBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', maxLength: 128 },
    homeKey: { anyOf: [{ type: 'string', maxLength: 128 }, { type: 'null' }] },
  },
} as const;

export const cityHomeRetrieveBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', maxLength: 128 },
  },
} as const;

export const wgMarketListBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    templateId: { type: 'string', maxLength: 64 },
    qty: { type: 'integer', minimum: 1, maximum: 9999 },
    price: { type: 'integer', minimum: 100, maximum: 50_000_000 },
  },
} as const;

export const wgMarketEmptyBodySchema = {
  anyOf: [{ type: 'object', additionalProperties: false, properties: {} }, { type: 'null' }],
} as const;

export const wgMaterialOrderBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    templateId: { type: 'string', maxLength: 64 },
    qty: { type: 'integer', minimum: 1, maximum: 999 },
    unitPrice: { type: 'integer', minimum: 50, maximum: 5_000_000 },
  },
} as const;

export const wgMaterialFillBodySchema = {
  anyOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        qty: { type: 'integer', minimum: 1, maximum: 999 },
      },
    },
    { type: 'null' },
  ],
} as const;

export const wgToolListBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', minLength: 1, maxLength: 128 },
    price: { type: 'integer', minimum: 100, maximum: 50_000_000 },
  },
} as const;
