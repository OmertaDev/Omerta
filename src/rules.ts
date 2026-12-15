// THE RULES — the game's numbers, in two halves that are deliberately separate files.
import { DAILY_POOL as BASE_DAILY_POOL, FAMILY_TASKS as BASE_FAMILY_TASKS } from './rules.generated.ts';
import { EXTENDED_DAILY_POOL, EXTENDED_FAMILY_TASKS, type DailyContractDef, type FamilyTaskDef } from './rules.tail.ts';

export * from './rules.generated.ts';
export * from './rules.tail.ts';
export const DAILY_POOL: readonly DailyContractDef[] = [
  ...(BASE_DAILY_POOL as readonly DailyContractDef[]),
  ...EXTENDED_DAILY_POOL,
];
export const FAMILY_TASKS: readonly FamilyTaskDef[] = [
  ...(BASE_FAMILY_TASKS as readonly FamilyTaskDef[]),
  ...EXTENDED_FAMILY_TASKS,
];
