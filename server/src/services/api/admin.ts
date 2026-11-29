import { sha256 } from '../../lib/crypto.ts';
import { page } from '../../lib/cursor.ts';
import { many, one, tx, type Client, type Row } from '../../lib/db.ts';
import { accepted, ApiError, found, pathId, v, type Ctx, type Router } from '../../lib/http.ts';
import { newId } from '../../lib/ids.ts';
import { walletApi } from '../../lib/internal.ts';
import { payload, Topics, type Payload } from '../../lib/kafka.ts';
import { enqueue, enqueueRaw } from '../../lib/outbox.ts';
import { activeSeason, seasonJson, type SeasonRow } from '../../lib/seasons.ts';
import { iso } from '../../lib/time.ts';
import { ADMIN_POINT_KINDS } from '../../domain/adminPoints.ts';
import { DEFAULT_LIFESAVER_GRANT } from '../../domain/lifesaver.ts';
import { validateTemplate } from '../../domain/markets.ts';
import { validateProgramme } from '../../domain/scheduler.ts';
import { SPECIES, SPECIES_HABITAT, SURFACES, surfaceHabitat } from '../../domain/species.ts';
import { animalSummary } from '../../read/animals.ts';
import { venueJson } from './catalog.ts';
import { ledgerJson, paging, requireAdmin, type Deps } from './context.ts';
import { scriptBytes } from './races.ts';
import { userWithProviders } from './auth.ts';

const CLASSES = ['SPRINT', 'STANDARD', 'ENDURANCE'] as const;
const SEGMENTS = ['STRAIGHT', 'CURVE', 'UPHILL', 'DOWNHILL'] as const;

const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
const command = (client: Client, key: string, body: Payload) =>
  enqueue(client, 'admin', Topics.raceCommands, key, body);

async function validated<T>(parse: () => Promise<T> | T): Promise<T> {
  try {
    return await parse();
  } catch (error) {
    throw new ApiError(422, 'VALIDATION_FAILED', error instanceof Error ? error.message : String(error));
  }
}

async function audit(
  client: Client,
  adminId: string,
  action: string,
  targetType: string,
  targetId: string,
  before: unknown,
  after: unknown,
  reason?: string,
): Promise<string> {
  const auditId = newId(0);
  await client.query(
    `INSERT INTO admin.audit_log (audit_id, admin_user_id, action, target_type, target_id, before, after, reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [auditId, adminId, action, targetType, targetId, json(before), json(after), reason ?? null],
  );
  await enqueue(
    client,
    'admin',
    Topics.adminAudit,
    targetId,
    payload('adminAudit', {
      auditId,
      adminUserId: adminId,
      action,
      targetType,
      targetId,
      beforeJson: json(before) ?? '',
      afterJson: json(after) ?? '',
      reason: reason ?? '',
    }),
  );
  return auditId;
}

function programmeJson(row: Row) {
  return {
    version: row.version,
    racesPerHour: row.races_per_hour,
    classMix: row.class_mix,
    speciesRotation: row.species_rotation,
    horizonHours: row.horizon_hours,
    recoveryMinutes: row.recovery_minutes,
    effectiveFrom: iso(row.effective_from),
  };
}

export function parseVenue(body: Record<string, unknown>) {
  const segments = v.arr(body.segments, 'segments', { min: 2, max: 40 }).map((raw, index) => {
    const field = `segments[${index}]`;
    const segment = v.obj(raw, field);
    const type = v.oneOf(segment.type, `${field}.type`, SEGMENTS);
    if (type === 'CURVE') {
      const radius = v.num(segment.radius, `${field}.radius`, { min: 10, max: 200 });
      const angle = v.num(segment.angle, `${field}.angle`, { min: 0, max: 360 });
      if (angle <= 0)
        throw new ApiError(422, 'VALIDATION_FAILED', `${field}.angle: must be > 0`, { field: `${field}.angle` });
      return { type, radius, angle };
    }
    const length = v.num(segment.length, `${field}.length`, { min: 5, max: 1000 });
    if (type === 'STRAIGHT') return { type, length };
    return { type, length, grade: v.num(segment.grade, `${field}.grade`, { min: 0, max: 0.2 }) };
  });
  const lapsRange = v
    .arr(body.lapsRange, 'lapsRange', { min: 2, max: 2 })
    .map((laps, index) => v.int(laps, `lapsRange[${index}]`, { min: 1, max: 30 }));
  if (lapsRange[0] > lapsRange[1]) throw new ApiError(422, 'VALIDATION_FAILED', 'lapsRange must be ascending');
  const lapLength = segments.reduce((sum, segment) => {
    const s = segment as { radius?: number; angle?: number; length?: number };
    return sum + (s.radius !== undefined ? (s.radius * (s.angle ?? 0) * Math.PI) / 180 : (s.length ?? 0));
  }, 0);
  return {
    name: v.str(body.name, 'name', { max: 60 }),
    raceClass: v.oneOf(body.class, 'class', CLASSES),
    surface: v.oneOf(body.surface, 'surface', SURFACES),
    description: body.description === undefined ? '' : v.str(body.description, 'description', { min: 0, max: 300 }),
    segments,
    lapsRange,
    lapLength: Math.round(lapLength * 100) / 100,
    assets: body.assets === undefined ? {} : v.obj(body.assets, 'assets'),
  };
}

async function latestVenue(client: Client, venueId: string) {
  const sql = 'SELECT * FROM racing.venues WHERE venue_id = $1 ORDER BY version DESC LIMIT 1 FOR UPDATE';
  const latest = found(await one(client, sql, [venueId]), 'Unknown venue');
  return latest;
}

async function insertVenue(
  client: Client,
  venueId: string,
  version: number,
  venue: ReturnType<typeof parseVenue>,
  status: string,
) {
  const row = await one(
    client,
    `INSERT INTO racing.venues (venue_id, version, name, race_class, surface, lanes, lap_length, laps_min, laps_max, segments, assets, status, description)
     VALUES ($1, $2, $3, $4, $5, 10, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [
      venueId,
      version,
      venue.name,
      venue.raceClass,
      venue.surface,
      venue.lapLength,
      venue.lapsRange[0],
      venue.lapsRange[1],
      JSON.stringify(venue.segments),
      JSON.stringify(venue.assets),
      status,
      venue.description,
    ],
  );
  return venueJson(row!);
}

function seasonInput(body: Record<string, unknown>) {
  const startsAt = v.date(body.startsAt, 'startsAt');
  const endsAt = v.date(body.endsAt, 'endsAt');
  if (startsAt <= new Date()) throw new ApiError(422, 'VALIDATION_FAILED', 'startsAt must be in the future');
  if (endsAt.getTime() - startsAt.getTime() < 2 * 3600_000)
    throw new ApiError(422, 'VALIDATION_FAILED', 'A season must last at least 2 hours');
  return [
    v.str(body.name, 'name', { max: 60 }),
    startsAt,
    endsAt,
    body.startingGrant === undefined ? 1000 : v.int(body.startingGrant, 'startingGrant', { min: 1 }),
    body.dailyGrant === undefined ? 50 : v.int(body.dailyGrant, 'dailyGrant', { min: 0 }),
    body.lifesaverGrant === undefined
      ? DEFAULT_LIFESAVER_GRANT
      : v.int(body.lifesaverGrant, 'lifesaverGrant', { min: 1 }),
  ];
}

async function saveSeason(client: Client, sql: string, params: unknown[]): Promise<SeasonRow> {
  const row = await one<SeasonRow>(client, sql, params).catch((error) => {
    if (error.code === '23P01') throw new ApiError(409, 'CONFLICT', 'Seasons cannot overlap');
    throw error;
  });
  return row!;
}

export function adminRoutes(router: Router, deps: Deps): void {
  const route = (
    method: 'get' | 'post' | 'put',
    path: string,
    handler: (ctx: Ctx, adminId: string) => Promise<unknown>,
  ) => router[method](path, async (ctx) => handler(ctx, (await requireAdmin(ctx, deps)).userId));

  route('get', '/v1/admin/programme', async () => {
    const row = await one(deps.pool, 'SELECT * FROM racing.programme ORDER BY version DESC LIMIT 1');
    return row ? programmeJson(row) : null;
  });

  route('put', '/v1/admin/programme', async (ctx, userId) => {
    const programme = await validated(async () => validateProgramme(await ctx.body()));
    return tx(deps.pool, async (client) => {
      const before = await one(client, 'SELECT * FROM racing.programme ORDER BY version DESC LIMIT 1 FOR UPDATE');
      const row = (await one(
        client,
        `INSERT INTO racing.programme (version, races_per_hour, class_mix, species_rotation, horizon_hours, recovery_minutes, effective_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, now(), $7) RETURNING *`,
        [
          (before?.version ?? 0) + 1,
          programme.racesPerHour,
          JSON.stringify(programme.classMix),
          programme.speciesRotation,
          programme.horizonHours,
          JSON.stringify(programme.recoveryMinutes),
          userId,
        ],
      ))!;
      const after = programmeJson(row);
      const previous = before ? programmeJson(before) : null;
      await audit(client, userId, 'programme.update', 'programme', String(row.version), previous, after);
      return after;
    });
  });

  route('post', '/v1/admin/races', async (ctx, userId) => {
    const body = await ctx.body();
    const startAt = v.date(body.startAt, 'startAt');
    if (startAt.getTime() < Date.now() + 65_000)
      throw new ApiError(422, 'VALIDATION_FAILED', 'startAt must be at least 65 seconds in the future');
    if (startAt.getTime() > Date.now() + 48 * 3600_000)
      throw new ApiError(422, 'VALIDATION_FAILED', 'startAt must be within 48 hours');
    const species = v.oneOf(body.species, 'species', SPECIES);
    const raceClass = v.oneOf(body.class, 'class', CLASSES);
    const venueId = body.venueId == null ? undefined : v.str(body.venueId, 'venueId');
    const fieldSize = body.fieldSize == null ? undefined : v.int(body.fieldSize, 'fieldSize', { min: 6, max: 10 });
    if (venueId) {
      const venue = await one(
        deps.pool,
        'SELECT habitat FROM racing.venues WHERE venue_id = $1 ORDER BY version DESC LIMIT 1',
        [venueId],
      );
      if (!venue) throw new ApiError(422, 'VALIDATION_FAILED', 'Unknown venueId');
      if (venue.habitat !== SPECIES_HABITAT[species])
        throw new ApiError(
          422,
          'VALIDATION_FAILED',
          `${species} races on ${SPECIES_HABITAT[species].toLowerCase()} venues; ${venueId} is ${venue.habitat.toLowerCase()}`,
        );
    }
    const raceId = newId(0);
    await tx(deps.pool, async (client) => {
      await command(
        client,
        raceId,
        payload('scheduleRace', {
          raceId,
          startAt: startAt.toISOString(),
          species,
          raceClass,
          venueId,
          fieldSize,
          adminUserId: userId,
        }),
      );
      const after = { startAt, species, raceClass, venueId, fieldSize };
      await audit(client, userId, 'race.schedule', 'race', raceId, null, after);
    });
    return accepted({ raceId });
  });

  route('post', '/v1/admin/races/:raceId/cancel', async (ctx, userId) => {
    const raceId = pathId(ctx, 'raceId');
    const body = await ctx.body();
    const reason = body.reason === undefined ? 'ADMIN' : v.str(body.reason, 'reason', { max: 200 });
    const race = await one(deps.pool, 'SELECT status FROM racing.races WHERE race_id = $1', [raceId]);
    if (!race) throw new ApiError(404, 'NOT_FOUND', 'Unknown race');
    if (['FINISHED', 'SETTLED', 'CANCELLED'].includes(race.status))
      throw new ApiError(409, 'CONFLICT', `Race is already ${race.status}`);
    await tx(deps.pool, async (client) => {
      await command(client, raceId, payload('cancelRace', { raceId, reason, adminUserId: userId }));
      const before = { status: race.status };
      await audit(client, userId, 'race.cancel', 'race', raceId, before, { status: 'CANCELLED' }, reason);
    });
    return accepted({ raceId });
  });

  route('get', '/v1/admin/races/:raceId/debug', async (ctx) => {
    const raceId = pathId(ctx, 'raceId');
    const race = found(await one(deps.pool, 'SELECT * FROM racing.races WHERE race_id = $1', [raceId]), 'Unknown race');
    const script = JSON.parse((await scriptBytes(deps, raceId)).toString('utf8'));
    return {
      race: {
        ...race,
        seed: race.seed?.toString('hex'),
        seed_hash: race.seed_hash?.toString('hex'),
        script_hash: race.script_hash?.toString('hex'),
      },
      script,
    };
  });

  route('get', '/v1/admin/market-templates/:raceClass', async (ctx) => {
    const raceClass = v.oneOf(ctx.params.raceClass, 'class', CLASSES);
    const row = await one(deps.pool, 'SELECT * FROM market.market_templates WHERE race_class = $1 AND is_active', [
      raceClass,
    ]);
    return row ? { class: raceClass, version: row.version, ...row.definition } : null;
  });

  route('put', '/v1/admin/market-templates/:raceClass', async (ctx, userId) => {
    const raceClass = v.oneOf(ctx.params.raceClass, 'class', CLASSES);
    const body = await ctx.body();
    const markets = await validated(() => validateTemplate(body.markets));
    return tx(deps.pool, async (client) => {
      const before = await one(
        client,
        'SELECT * FROM market.market_templates WHERE race_class = $1 AND is_active FOR UPDATE',
        [raceClass],
      );
      const latest = await one(
        client,
        'SELECT max(version) AS version FROM market.market_templates WHERE race_class = $1',
        [raceClass],
      );
      await client.query('UPDATE market.market_templates SET is_active = false WHERE race_class = $1', [raceClass]);
      const version = (latest?.version ?? 0) + 1;
      await client.query(
        'INSERT INTO market.market_templates (race_class, version, definition, is_active, created_by) VALUES ($1, $2, $3, true, $4)',
        [raceClass, version, JSON.stringify({ markets }), userId],
      );
      const previous = before?.definition ?? null;
      await audit(client, userId, 'market-template.update', 'market-template', raceClass, previous, { markets });
      return { class: raceClass, version, markets };
    });
  });

  for (const action of ['suspend', 'resume', 'void'] as const) {
    route('post', `/v1/admin/markets/:marketId/${action}`, async (ctx, userId) => {
      const marketId = pathId(ctx, 'marketId');
      const body = await ctx.body();
      const reason = body.reason === undefined ? 'MANUAL' : v.str(body.reason, 'reason', { max: 200 });
      const market = await one(deps.pool, 'SELECT race_id, status FROM market.markets WHERE market_id = $1', [
        marketId,
      ]);
      if (!market) throw new ApiError(404, 'NOT_FOUND', 'Unknown market');
      await tx(deps.pool, async (client) => {
        await command(
          client,
          market.race_id,
          payload('marketCommand', {
            marketId,
            raceId: market.race_id,
            action: action.toUpperCase(),
            reason,
            adminUserId: userId,
          }),
        );
        const before = { status: market.status };
        await audit(client, userId, `market.${action}`, 'market', marketId, before, { action }, reason);
      });
      return accepted({ marketId });
    });
  }

  route('get', '/v1/admin/venues', async () => {
    const rows = await many(deps.pool, 'SELECT * FROM racing.venues ORDER BY venue_id, version DESC');
    return rows.map(venueJson);
  });

  route('post', '/v1/admin/venues', async (ctx, userId) => {
    const body = await ctx.body();
    const venueId = v.str(body.id, 'id', { max: 40 });
    if (!/^v_[a-z0-9_]+$/.test(venueId)) throw new ApiError(422, 'VALIDATION_FAILED', 'id must look like v_name');
    const venue = parseVenue(body);
    return tx(deps.pool, async (client) => {
      const exists = await one(client, 'SELECT 1 FROM racing.venues WHERE venue_id = $1', [venueId]);
      if (exists) throw new ApiError(409, 'CONFLICT', 'Venue id already exists');
      const created = await insertVenue(client, venueId, 1, venue, 'ACTIVE');
      await audit(client, userId, 'venue.create', 'venue', venueId, null, created);
      return created;
    });
  });

  route('put', '/v1/admin/venues/:venueId', async (ctx, userId) => {
    const venue = parseVenue(await ctx.body());
    return tx(deps.pool, async (client) => {
      const latest = await latestVenue(client, ctx.params.venueId);
      if (surfaceHabitat(venue.surface) !== latest.habitat)
        throw new ApiError(422, 'VALIDATION_FAILED', `surface must stay ${latest.habitat.toLowerCase()}`);
      const published = await insertVenue(client, ctx.params.venueId, latest.version + 1, venue, 'ACTIVE');
      await audit(client, userId, 'venue.publish', 'venue', ctx.params.venueId, venueJson(latest), published);
      return published;
    });
  });

  route('post', '/v1/admin/venues/:venueId/retire', async (ctx, userId) => {
    return tx(deps.pool, async (client) => {
      const current = venueJson(await latestVenue(client, ctx.params.venueId));
      if (current.status === 'RETIRED') return current;
      const venue = { ...current, raceClass: current.class };
      const retired = await insertVenue(client, ctx.params.venueId, current.version + 1, venue, 'RETIRED');
      await audit(client, userId, 'venue.retire', 'venue', ctx.params.venueId, current, retired);
      return retired;
    });
  });

  route('get', '/v1/admin/engine/versions', async () => {
    const rows = await many(
      deps.pool,
      'SELECT engine_version, params_hash, is_active, replayable, created_at FROM racing.engine_versions ORDER BY created_at',
    );
    return rows.map((row) => ({
      engineVersion: row.engine_version,
      paramsHash: row.params_hash.toString('hex'),
      isActive: row.is_active,
      replayable: row.replayable,
      createdAt: iso(row.created_at),
    }));
  });

  route('put', '/v1/admin/engine/active', async (ctx, userId) => {
    const engineVersion = v.str((await ctx.body()).engineVersion, 'engineVersion');
    return tx(deps.pool, async (client) => {
      const target = await one(client, 'SELECT replayable FROM racing.engine_versions WHERE engine_version = $1', [
        engineVersion,
      ]);
      if (!target) throw new ApiError(404, 'NOT_FOUND', 'Unknown engine version');
      if (!target.replayable) throw new ApiError(409, 'CONFLICT', 'That engine version is not deployed');
      const before = await one(client, 'SELECT engine_version FROM racing.engine_versions WHERE is_active');
      await client.query('UPDATE racing.engine_versions SET is_active = false WHERE is_active');
      await client.query('UPDATE racing.engine_versions SET is_active = true WHERE engine_version = $1', [
        engineVersion,
      ]);
      await audit(client, userId, 'engine.activate', 'engine', engineVersion, before, { engineVersion });
      return { engineVersion };
    });
  });

  route('get', '/v1/admin/engine/params/:version', async (ctx) => {
    const row = await one(
      deps.pool,
      'SELECT engine_version, params FROM racing.engine_versions WHERE engine_version = $1',
      [ctx.params.version],
    );
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Unknown engine version');
    return { engineVersion: row.engine_version, params: row.params };
  });

  route('put', '/v1/admin/engine/params/:version', async (ctx, userId) => {
    const params = v.obj((await ctx.body()).params, 'params');
    return tx(deps.pool, async (client) => {
      const source = await one(client, 'SELECT engine_version FROM racing.engine_versions WHERE engine_version = $1', [
        ctx.params.version,
      ]);
      if (!source) throw new ApiError(404, 'NOT_FOUND', 'Unknown engine version');
      const core = source.engine_version.split('+')[0];
      const variants = await one(
        client,
        `SELECT count(*)::int AS n FROM racing.engine_versions WHERE engine_version LIKE $1`,
        [`${core}+p%`],
      );
      const engineVersion = `${core}+p${variants!.n + 2}`;
      const text = JSON.stringify({ ...params, version: engineVersion });
      await client.query(
        'INSERT INTO racing.engine_versions (engine_version, params, params_hash, is_active, replayable) VALUES ($1, $2, $3, false, true)',
        [engineVersion, text, sha256(text)],
      );
      const before = { from: source.engine_version };
      await audit(client, userId, 'engine.params', 'engine', engineVersion, before, { engineVersion });
      return { engineVersion };
    });
  });

  route('get', '/v1/admin/animals', async (ctx) => {
    const { limit, cursor } = paging(ctx, 50);
    const rows = await many(
      deps.pool,
      `SELECT * FROM stable.animals WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR species = $2)
         AND ($3::text IS NULL OR (name, animal_id) > ($3, $4::bigint)) ORDER BY name, animal_id LIMIT $5`,
      [ctx.query.get('status'), ctx.query.get('species'), ...cursor, limit + 1],
    );
    return page(rows.map(animalSummary), limit, (animal) => [animal.name, animal.id]);
  });

  route('post', '/v1/admin/animals/:animalId/retire', async (ctx, userId) => {
    const animalId = pathId(ctx, 'animalId');
    return tx(deps.pool, async (client) => {
      const animal = await one(client, 'SELECT * FROM stable.animals WHERE animal_id = $1 FOR UPDATE', [animalId]);
      if (!animal) throw new ApiError(404, 'NOT_FOUND', 'Unknown animal');
      if (animal.status === 'RETIRED') return animalSummary(animal);
      const row = (await one(
        client,
        `UPDATE stable.animals SET status = 'RETIRED', retired_at = now(), retire_reason = 'ADMIN' WHERE animal_id = $1 RETURNING *`,
        [animalId],
      ))!;
      await enqueue(
        client,
        'admin',
        Topics.stableEvents,
        animalId,
        payload('animalRetired', {
          animalId,
          reason: 'ADMIN',
          careerStats: { races: animal.races, wins: animal.wins, podiums: animal.podiums },
        }),
      );
      await audit(client, userId, 'animal.retire', 'animal', animalId, { status: 'ACTIVE' }, { status: 'RETIRED' });
      return animalSummary(row);
    });
  });

  route('put', '/v1/admin/stable/pool-size', async (ctx, userId) => {
    const body = await ctx.body();
    const species = v.oneOf(body.species, 'species', SPECIES);
    const size = v.int(body.size, 'size', { min: 20, max: 500 });
    return tx(deps.pool, async (client) => {
      const before = await one(client, 'SELECT target_pool_size FROM stable.species WHERE species = $1 FOR UPDATE', [
        species,
      ]);
      await client.query('UPDATE stable.species SET target_pool_size = $2 WHERE species = $1', [species, size]);
      await audit(client, userId, 'stable.pool-size', 'species', species, before, { size });
      return { species, size };
    });
  });

  route('get', '/v1/admin/seasons', async () => {
    return (await many<SeasonRow>(deps.pool, 'SELECT * FROM season.seasons ORDER BY starts_at DESC')).map(seasonJson);
  });

  route('post', '/v1/admin/seasons', async (ctx, userId) => {
    const input = seasonInput(await ctx.body());
    return tx(deps.pool, async (client) => {
      const row = await saveSeason(
        client,
        `INSERT INTO season.seasons (season_id, name, status, starts_at, ends_at, last_race_at, starting_grant, daily_grant, lifesaver_grant)
         VALUES ($1, $2, 'UPCOMING', $3, $4, $4::timestamptz - interval '1 hour', $5, $6, $7) RETURNING *`,
        [newId(0), ...input],
      );
      await audit(client, userId, 'season.create', 'season', row.season_id, null, seasonJson(row));
      return seasonJson(row);
    });
  });

  route('put', '/v1/admin/seasons/:seasonId', async (ctx, userId) => {
    const seasonId = pathId(ctx, 'seasonId');
    const input = seasonInput(await ctx.body());
    return tx(deps.pool, async (client) => {
      const before = await one<SeasonRow>(client, 'SELECT * FROM season.seasons WHERE season_id = $1 FOR UPDATE', [
        seasonId,
      ]);
      if (!before) throw new ApiError(404, 'NOT_FOUND', 'Unknown season');
      if (before.status !== 'UPCOMING') throw new ApiError(409, 'CONFLICT', 'Only upcoming seasons can be edited');
      const row = await saveSeason(
        client,
        `UPDATE season.seasons SET name = $2, starts_at = $3, ends_at = $4, last_race_at = $4::timestamptz - interval '1 hour', starting_grant = $5, daily_grant = $6, lifesaver_grant = $7
         WHERE season_id = $1 RETURNING *`,
        [seasonId, ...input],
      );
      await audit(client, userId, 'season.update', 'season', seasonId, seasonJson(before), seasonJson(row));
      return seasonJson(row);
    });
  });

  route('get', '/v1/admin/users', async (ctx) => {
    const q = ctx.query.get('q')?.trim() ?? '';
    const rows = await many(
      deps.pool,
      `SELECT * FROM identity.users WHERE $1 = '' OR display_name ILIKE '%' || $1 || '%' OR user_id::text = $1 ORDER BY created_at DESC LIMIT 50`,
      [q],
    );
    return {
      items: rows.map((row) => ({
        userId: row.user_id,
        displayName: row.display_name,
        role: row.role,
        bannedAt: iso(row.banned_at),
        createdAt: iso(row.created_at),
      })),
    };
  });

  route('get', '/v1/admin/users/:userId', async (ctx) => {
    const userId = pathId(ctx, 'userId');
    const user = found(await userWithProviders(deps.pool, userId), 'Unknown user');
    const row = await one(deps.pool, 'SELECT banned_at, ban_reason FROM identity.users WHERE user_id = $1', [userId]);
    const wallets = await many(
      deps.pool,
      'SELECT season_id, balance, open_stake FROM wallet.wallets WHERE user_id = $1 ORDER BY season_id DESC',
      [userId],
    );
    return {
      ...user,
      bannedAt: iso(row?.banned_at),
      banReason: row?.ban_reason ?? null,
      wallets: wallets.map((w) => ({
        seasonId: w.season_id,
        balance: Number(w.balance),
        inOpenBets: Number(w.open_stake),
      })),
    };
  });

  route('get', '/v1/admin/users/:userId/ledger', async (ctx) => {
    const rows = await many(
      deps.pool,
      'SELECT * FROM wallet.ledger_entries WHERE user_id = $1 ORDER BY created_at DESC, entry_id DESC LIMIT 200',
      [pathId(ctx, 'userId')],
    );
    return { items: rows.map((row) => ledgerJson(row, row.note ?? null)) };
  });

  route('post', '/v1/admin/users/:userId/adjust', async (ctx, adminId) => {
    const userId = pathId(ctx, 'userId');
    const body = await ctx.body();
    const amount = v.int(body.amount, 'amount');
    if (amount === 0) throw new ApiError(422, 'VALIDATION_FAILED', 'amount must not be zero');
    const reason = v.str(body.reason, 'reason', { max: 200 });
    const season = await activeSeason(deps.pool);
    if (!season) throw new ApiError(409, 'CONFLICT', 'No active season');
    const auditId = await tx(deps.pool, (client) =>
      audit(client, adminId, 'user.adjust', 'user', userId, null, { amount, seasonId: season.season_id }, reason),
    );
    const result = await walletApi.adjust(userId, season.season_id, amount, `admin:${auditId}`, reason);
    return { balance: result.balance };
  });

  route('post', '/v1/admin/users/:userId/points', async (ctx, adminId) => {
    const userId = pathId(ctx, 'userId');
    const body = await ctx.body();
    const kind = v.oneOf(body.kind, 'kind', ADMIN_POINT_KINDS);
    const amount = v.int(body.amount, 'amount', { min: 1 });
    const reason = v.str(body.reason, 'reason', { max: 200 });
    found(await one(deps.pool, 'SELECT user_id FROM identity.users WHERE user_id = $1', [userId]), 'Unknown user');
    const season = await activeSeason(deps.pool);
    if (!season) throw new ApiError(409, 'CONFLICT', 'No active season');
    const seasonId = season.season_id;
    const action = kind === 'BONUS' ? 'user.bonus' : 'user.penalty';
    const auditId = await tx(deps.pool, (client) =>
      audit(client, adminId, action, 'user', userId, null, { kind, amount, seasonId }, reason),
    );
    const result = await walletApi.adminPoints({ userId, seasonId, kind, amount, refId: `admin:${auditId}`, reason });
    const { requested, applied, balance } = result;
    return { kind: result.kind, requested, applied, balance, seasonId };
  });

  route('post', '/v1/admin/users/:userId/ban', async (ctx, adminId) => {
    const userId = pathId(ctx, 'userId');
    const body = await ctx.body();
    const banned = body.banned === undefined ? true : v.bool(body.banned, 'banned');
    const reason = body.reason === undefined ? null : v.str(body.reason, 'reason', { max: 200 });
    if (userId === adminId && banned) throw new ApiError(409, 'CONFLICT', 'Admins cannot ban themselves');
    return tx(deps.pool, async (client) => {
      const before = await one(client, 'SELECT banned_at FROM identity.users WHERE user_id = $1 FOR UPDATE', [userId]);
      if (!before) throw new ApiError(404, 'NOT_FOUND', 'Unknown user');
      await client.query('UPDATE identity.users SET banned_at = $2, ban_reason = $3 WHERE user_id = $1', [
        userId,
        banned ? new Date() : null,
        banned ? reason : null,
      ]);
      if (banned)
        await client.query(
          'UPDATE identity.refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
          [userId],
        );
      const action = banned ? 'user.ban' : 'user.unban';
      const previous = { bannedAt: iso(before.banned_at) };
      await audit(client, adminId, action, 'user', userId, previous, { banned }, reason ?? undefined);
      return { userId, banned };
    });
  });

  route('get', '/v1/admin/dlq', async () => {
    const rows = await many(
      deps.pool,
      'SELECT dlq_id, consumer, topic, partition, msg_offset, msg_key, event_type, error, created_at, replayed_at FROM admin.dlq ORDER BY dlq_id DESC LIMIT 200',
    );
    return {
      items: rows.map((row) => ({
        id: String(row.dlq_id),
        consumer: row.consumer,
        topic: row.topic,
        partition: row.partition,
        offset: row.msg_offset,
        key: row.msg_key,
        eventType: row.event_type,
        error: row.error,
        createdAt: iso(row.created_at),
        replayedAt: iso(row.replayed_at),
      })),
    };
  });

  route('post', '/v1/admin/dlq/:dlqId/replay', async (ctx, userId) => {
    const dlqId = pathId(ctx, 'dlqId');
    return tx(deps.pool, async (client) => {
      const row = await one(client, 'SELECT * FROM admin.dlq WHERE dlq_id = $1 FOR UPDATE', [dlqId]);
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Unknown DLQ entry');
      await enqueueRaw(
        client,
        'admin',
        row.topic,
        row.msg_key ?? dlqId,
        row.event_type ?? 'Unknown',
        row.payload,
        row.headers ?? {},
      );
      await client.query('UPDATE admin.dlq SET replayed_at = now(), replayed_by = $2 WHERE dlq_id = $1', [
        dlqId,
        userId,
      ]);
      await audit(client, userId, 'dlq.replay', 'dlq', dlqId, null, { topic: row.topic });
      return { id: dlqId, replayed: true };
    });
  });

  route('get', '/v1/admin/audit', async (ctx) => {
    const { limit, cursor } = paging(ctx, 50);
    const rows = await many(
      deps.pool,
      `SELECT a.*, u.display_name FROM admin.audit_log a LEFT JOIN identity.users u ON u.user_id = a.admin_user_id
       WHERE ($1::bigint IS NULL OR a.audit_id < $1) ORDER BY a.audit_id DESC LIMIT $2`,
      [cursor[0], limit + 1],
    );
    return page(
      rows.map((row) => ({
        id: row.audit_id,
        adminUserId: row.admin_user_id,
        adminName: row.display_name,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        before: row.before,
        after: row.after,
        reason: row.reason,
        createdAt: iso(row.created_at),
      })),
      limit,
      (entry) => [entry.id],
    );
  });
}
