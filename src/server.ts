import { createDb } from '@ima-jin/db/server';
import * as schema from './db/schema';
import { setDatabase } from './db';
import { serverConfig } from './lib/self-secrets';

// This module is evaluated only inside createVaultBoot.start's delayed import.
// Module-load consumers see initialized config, never process.env credentials.
const config = serverConfig();

export function start(): void {
  setDatabase(createDb(schema, { url: config.DATABASE_URL, allocation: 1 }));
}
