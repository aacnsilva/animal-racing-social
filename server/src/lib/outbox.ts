import { Client } from 'pg';
import type { Producer } from 'kafkajs';
import { env } from './config.ts';
import { tx, type Pool, type Queryable } from './db.ts';
import { encodeEnvelope, typeName, type Payload } from './kafka.ts';
import { errorFields, log } from './log.ts';
import {
  extractContext,
  failSpan,
  gauge,
  hasRemoteParent,
  injectHeaders,
  spanContext,
  SpanKind,
  startSpan,
  tracing,
  type Span,
} from './telemetry.ts';
import { sleep } from './time.ts';

export type OutboxSchema = 'betting' | 'racing' | 'stable' | 'market' | 'wallet' | 'season' | 'notification' | 'admin';

const BATCH = 500;

export async function enqueue(
  db: Queryable,
  schema: OutboxSchema,
  topic: string,
  key: string,
  body: Payload,
): Promise<void> {
  const headers = tracing() ? injectHeaders() : {};
  await enqueueRaw(db, schema, topic, key, typeName(body.$case), encodeEnvelope(body), headers);
}

export async function enqueueRaw(
  db: Queryable,
  schema: OutboxSchema,
  topic: string,
  key: string,
  eventType: string,
  bytes: Buffer,
  headers: Record<string, string> = {},
): Promise<void> {
  await db.query(
    `INSERT INTO ${schema}.outbox (topic, msg_key, event_type, payload, headers) VALUES ($1, $2, $3, $4, $5)`,
    [topic, key, eventType, bytes, JSON.stringify(headers)],
  );
}

export type OutboxMessage = { topic: string; key: string; body: Payload };

export async function enqueueMany(
  db: Queryable,
  schema: OutboxSchema,
  messages: readonly OutboxMessage[],
): Promise<void> {
  if (messages.length === 0) return;
  const headers = tracing() ? injectHeaders() : {};
  await db.query(
    `INSERT INTO ${schema}.outbox (topic, msg_key, event_type, payload, headers)
     SELECT m.topic, m.msg_key, m.event_type, m.payload, $5::jsonb
     FROM unnest($1::text[], $2::text[], $3::text[], $4::bytea[]) WITH ORDINALITY AS m(topic, msg_key, event_type, payload, ord)
     ORDER BY m.ord`,
    [
      messages.map((message) => message.topic),
      messages.map((message) => message.key),
      messages.map((message) => typeName(message.body.$case)),
      messages.map((message) => encodeEnvelope(message.body)),
      JSON.stringify(headers),
    ],
  );
}

type OutboxRow = {
  outbox_id: string;
  topic: string;
  msg_key: string;
  event_type: string;
  payload: Buffer;
  headers: Record<string, string>;
};

function producerSpan(row: OutboxRow): Span | null {
  const parent = extractContext(row.headers);
  if (!hasRemoteParent(parent)) return null;
  return startSpan(`publish ${row.topic} ${row.event_type}`, {
    kind: SpanKind.PRODUCER,
    parent,
    attributes: {
      'messaging.system': 'kafka',
      'messaging.destination.name': row.topic,
      'messaging.kafka.message.key': row.msg_key,
    },
  });
}

async function drain(pool: Pool, schema: OutboxSchema, producer: Producer): Promise<number> {
  return tx(pool, async (client) => {
    const lock = await client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', [`outbox_${schema}`]);
    if (!lock.rows[0].locked) return 0;
    const { rows } = await client.query<OutboxRow>(
      `SELECT outbox_id, topic, msg_key, event_type, payload, headers FROM ${schema}.outbox WHERE published_at IS NULL ORDER BY outbox_id LIMIT ${BATCH}`,
    );
    if (rows.length === 0) return 0;
    const spans: Span[] = [];
    const byTopic = new Map<string, { key: string; value: Buffer; headers?: Record<string, string> }[]>();
    for (const row of rows) {
      const span = producerSpan(row);
      if (span) spans.push(span);
      const list = byTopic.get(row.topic) ?? [];
      list.push({
        key: row.msg_key,
        value: row.payload,
        ...(span ? { headers: injectHeaders(spanContext(span)) } : {}),
      });
      byTopic.set(row.topic, list);
    }
    try {
      await producer.sendBatch({
        acks: -1,
        topicMessages: [...byTopic].map(([topic, messages]) => ({ topic, messages })),
      });
    } catch (error) {
      for (const span of spans) failSpan(span, error);
      throw error;
    } finally {
      for (const span of spans) span.end();
    }
    await client.query(`UPDATE ${schema}.outbox SET published_at = now() WHERE outbox_id = ANY($1)`, [
      rows.map((r) => r.outbox_id),
    ]);
    return rows.length;
  });
}

async function outboxStats(pool: Pool, schemas: OutboxSchema[], expression: string) {
  return Promise.all(
    schemas.map(async (schema) => {
      const { rows } = await pool.query(
        `SELECT ${expression} AS value FROM ${schema}.outbox WHERE published_at IS NULL`,
      );
      return { value: Number(rows[0].value), attributes: { schema } };
    }),
  );
}

export async function startOutboxRelay(
  pool: Pool,
  schemas: OutboxSchema[],
  producer: Producer,
): Promise<() => Promise<void>> {
  const stopping = new AbortController();
  const wake = new Map<OutboxSchema, () => void>();
  const dirty = new Set<OutboxSchema>();
  const listener = new Client({ connectionString: env('DATABASE_URL') });
  listener.on('error', (error) => log.error('outbox listener error', errorFields(error)));
  await listener.connect();
  listener.on('notification', (message) => {
    const schema = schemas.find((entry) => `outbox_${entry}` === message.channel);
    if (!schema) return;
    dirty.add(schema);
    wake.get(schema)?.();
  });
  for (const schema of schemas) await listener.query(`LISTEN outbox_${schema}`);

  const loops = schemas.map(async (schema) => {
    while (!stopping.signal.aborted) {
      dirty.delete(schema);
      let published = 0;
      try {
        published = await drain(pool, schema, producer);
      } catch (error) {
        log.error('outbox relay failed', { schema, ...errorFields(error) });
        await sleep(1000);
      }
      if (published >= BATCH || dirty.has(schema)) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        wake.set(schema, () => {
          clearTimeout(timer);
          wake.delete(schema);
          resolve();
        });
      });
    }
  });

  gauge('ars.outbox.pending', 'Unpublished outbox rows', '', () => outboxStats(pool, schemas, 'count(*)'));
  gauge('ars.outbox.oldest_age', 'Age of the oldest unpublished outbox row', 's', () =>
    outboxStats(pool, schemas, 'coalesce(extract(epoch from now() - min(created_at)), 0)'),
  );

  const cleanup = setInterval(
    () => {
      for (const schema of schemas) {
        pool.query(`DELETE FROM ${schema}.outbox WHERE published_at < now() - interval '1 day'`).catch(() => undefined);
      }
    },
    10 * 60 * 1000,
  );

  return async () => {
    stopping.abort();
    clearInterval(cleanup);
    for (const resolve of wake.values()) resolve();
    await Promise.all(loops);
    await listener.end();
  };
}
