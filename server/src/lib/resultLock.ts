import type { Client } from './db.ts';

export const resultLockKey = (raceId: string): string => `market-result:${raceId}`;

export async function lockRaceResults(client: Client, raceId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [resultLockKey(raceId)]);
}

export async function holdRaceResults(client: Client, raceIds: readonly string[]): Promise<void> {
  for (const raceId of [...new Set(raceIds)].toSorted())
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtext($1))', [resultLockKey(raceId)]);
}
