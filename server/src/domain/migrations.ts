export type SpeciesSeed = {
  species: string;
  habitat: string;
  maxCareerDays: number;
  lifeStages: unknown;
  ageCurve: unknown;
  retireThreshold: number;
  targetPoolSize: number;
  baseRanges: unknown;
};

export type SpeciesAffinity = { surfaceAffinity?: unknown; segmentAffinity?: unknown };

const VERSION = /^(\d+)_[\w.-]+\.sql$/;

export function migrationVersion(file: string): number {
  const match = VERSION.exec(file);
  if (!match?.[1]) throw new Error(`migration ${file} must be named <number>_<name>.sql`);
  return Number(match[1]);
}

export function migrationOrder(files: readonly string[]): string[] {
  const migrations = files.filter((file) => file.endsWith('.sql'));
  const owners = new Map<number, string>();
  for (const file of migrations) {
    const version = migrationVersion(file);
    const owner = owners.get(version);
    if (owner !== undefined) throw new Error(`migrations ${owner} and ${file} share version ${version}`);
    owners.set(version, file);
  }
  return migrations.toSorted((a, b) => migrationVersion(a) - migrationVersion(b));
}

export function pendingMigrations(files: readonly string[], applied: ReadonlySet<string>): string[] {
  const ordered = migrationOrder(files);
  const latest = Math.max(0, ...ordered.filter((file) => applied.has(file)).map(migrationVersion));
  const pending = ordered.filter((file) => !applied.has(file));
  const stale = pending.find((file) => migrationVersion(file) < latest);
  if (stale !== undefined)
    throw new Error(`migration ${stale} sorts before already applied migration ${latest}; give it a new number`);
  return pending;
}

type SpeciesColumn = { column: string; value: (seed: SpeciesSeed, affinity: SpeciesAffinity) => unknown };

const SPECIES_COLUMNS: readonly SpeciesColumn[] = [
  { column: 'species', value: (seed) => seed.species },
  { column: 'max_career_days', value: (seed) => seed.maxCareerDays },
  { column: 'life_stages', value: (seed) => JSON.stringify(seed.lifeStages) },
  { column: 'age_curve', value: (seed) => JSON.stringify(seed.ageCurve) },
  { column: 'surface_affinity', value: (_seed, affinity) => JSON.stringify(affinity.surfaceAffinity ?? {}) },
  { column: 'segment_affinity', value: (_seed, affinity) => JSON.stringify(affinity.segmentAffinity ?? {}) },
  { column: 'retire_threshold', value: (seed) => seed.retireThreshold },
  { column: 'target_pool_size', value: (seed) => seed.targetPoolSize },
  { column: 'base_ranges', value: (seed) => JSON.stringify(seed.baseRanges) },
  { column: 'habitat', value: (seed) => seed.habitat },
];

export const ADMIN_OWNED_SPECIES_COLUMNS: ReadonlySet<string> = new Set(['species', 'target_pool_size']);

export function speciesUpsert(seed: SpeciesSeed, affinity: SpeciesAffinity): { sql: string; values: unknown[] } {
  const columns = SPECIES_COLUMNS.map((entry) => entry.column);
  const refreshed = columns.filter((column) => !ADMIN_OWNED_SPECIES_COLUMNS.has(column));
  const placeholders = columns.map((_column, index) => `$${index + 1}`);
  const updates = refreshed.map((column) => `${column} = EXCLUDED.${column}`);
  return {
    sql: `INSERT INTO stable.species (${columns.join(', ')}) VALUES (${placeholders.join(', ')}) ON CONFLICT (species) DO UPDATE SET ${updates.join(', ')}`,
    values: SPECIES_COLUMNS.map((entry) => entry.value(seed, affinity)),
  };
}
