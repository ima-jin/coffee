import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './db/schema';
import { setDatabase } from './db';
import { serverConfig } from './lib/self-secrets';

// This module is evaluated only inside createVaultBoot.start's delayed import.
// Module-load consumers see initialized config, never process.env credentials.
const config = serverConfig();

export function start(): void {
  const client = postgres(config.DATABASE_URL, { max: 1 });
  setDatabase(drizzle(client, { schema }));
}
