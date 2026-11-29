import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError } from '../src/lib/http.ts';
import { parseVenue } from '../src/services/api/admin.ts';
import { idempotencyCacheKey } from '../src/services/api/betting.ts';

const venue = (angle: unknown) => ({
  name: 'Test Oval',
  class: 'SPRINT',
  surface: 'GRASS',
  lapsRange: [2, 4],
  segments: [
    { type: 'STRAIGHT', length: 200 },
    { type: 'CURVE', radius: 60, angle },
  ],
});

const rejected = (error: unknown) => error instanceof ApiError && error.status === 422;

void describe('admin venues are valid for the engine (E14)', () => {
  void it('rejects curves the engine refuses: zero or negative angles', () => {
    for (const angle of [0, -90, -360, -0.0001]) assert.throws(() => parseVenue(venue(angle)), rejected);
  });

  void it('accepts positive angles and measures the lap with them', () => {
    const parsed = parseVenue(venue(90));
    assert.equal(parsed.lapLength, Math.round((200 + (60 * 90 * Math.PI) / 180) * 100) / 100);
    assert.equal(parseVenue(venue(360)).segments[1]?.type, 'CURVE');
    assert.throws(() => parseVenue(venue(361)), rejected);
  });
});

void describe('cash-out idempotency keys (B7)', () => {
  void it('keeps cash-out replays apart from bet replays for the same key', () => {
    const key = '00000000-0000-4000-8000-000000000001';
    assert.equal(idempotencyCacheKey('7', key, 'bet'), `idem:7:${key}`);
    assert.notEqual(idempotencyCacheKey('7', key, 'cashout'), idempotencyCacheKey('7', key, 'bet'));
  });
});
