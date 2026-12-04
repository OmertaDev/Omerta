// Questing-profile entrypoint reusing the enterprise native Postgres runner.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENTERPRISE_NATIVE_PROOFS, runEnterpriseNative } from './enterprise-native.js';

export const QUESTING_ENTERPRISE_PROOFS = ENTERPRISE_NATIVE_PROOFS;

export async function runQuestingEnterpriseNative() {
  return runEnterpriseNative();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runQuestingEnterpriseNative();
}
