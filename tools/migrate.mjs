#!/usr/bin/env node
// Pre-deploy schema + numbered SQL migration runner (Wave 35 #42).
// Runs once per Render deploy via preDeployCommand so rolling API instances boot lock-free.
import { runPreDeployMigrations } from '../src/db.ts';

const result = await runPreDeployMigrations();
console.log('[db:migrate] complete:', JSON.stringify(result));
