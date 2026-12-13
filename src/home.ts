import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE HOME AGGREGATE — one read for the screen a returning player lands on.
import { runBoards } from './aggregate.ts';
import * as W from './growth.ts';
import * as Career from './career.ts';
import * as Book from './book.ts';
import * as Crew from './crew.ts';
import * as Discovery from './discovery.ts';
import * as Streak from './streak.ts';
import * as Collision from './collision.ts';
import * as Explore from './explore.ts';
import * as Prime from './primetime.ts';
import * as Day from './day.ts';
import * as Payroll from './payroll.ts';
import * as Qualification from './qualification.ts';
import * as Callbacks from './callbacks.ts';
import * as People from './people.ts';
import { cityEventBoard, resultsBoard } from './events.ts';

export const HOME_BOARDS = [
  ['onboard',   '/v1/onboard',   (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.onboardBoard(ch, h, client)],
  ['social',    '/v1/social',    (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => W.socialBoard(client, h.accountId, ch)],
  ['career',    '/v1/career',    (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Career.careerBoard(ch, client, h)],
  ['book',      '/v1/book',      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Book.bookBoard(ch, client, h)],
  ['people',    '/v1/people',    (ch: CharacterRecord, client: PoolClientLike) => People.peopleBoard(client, ch)],
  ['paper',     '/v1/paper',     (ch: CharacterRecord, client: PoolClientLike) => People.paperBoard(client, ch)],
  ['crew',      '/v1/crew',      (ch: CharacterRecord, client: PoolClientLike) => Crew.crewBoard(ch, client)],
  ['discovery', '/v1/discovery', (ch: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue) =>
    Discovery.discoveryBoard(ch, client, ctx.online, { district: null, nofam: false, online: false })],
  ['cityEvents', '/v1/events',   (ch: CharacterRecord, client: PoolClientLike) => cityEventBoard(client)],
  ['streak',    '/v1/streak',    (ch: CharacterRecord, client: PoolClientLike) => Streak.streakBoard(ch, client)],
  ['results',   '/v1/results',   async (ch: CharacterRecord, client: PoolClientLike) => ({ results: await resultsBoard(client) })],
  ['explore',   '/v1/explore',   (ch: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue) =>
    Explore.exploreBoard(client, ch, h.acct, h.owned, { onlineAccounts: ctx.onlineAccounts || [] })],
  ['primetime', '/v1/primetime', (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Prime.primeTimeBoard(client, ch, h)],
  ['day',       '/v1/day',       (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Day.dayBoard(client, ch, h)],
  ['live',      '/v1/live',      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue) => Collision.collisionBoard(client, ch, ctx.online)],
  ['payroll',   '/v1/payroll',   (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Payroll.payrollBoard(ch, client, h)],
  ['qualification', '/v1/qualification', (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Qualification.qualificationBoard(client, ch, h)],
  ['dilemma', '/v1/callbacks/dilemma', (ch: CharacterRecord, client: PoolClientLike) => Callbacks.dilemmaState(client, ch)],
];

export const homeBoard = (ch: CharacterRecord, client: PoolClientLike, h: ActionContext, ctx: DomainValue = {}) => runBoards(HOME_BOARDS, ch, client, h, ctx);
