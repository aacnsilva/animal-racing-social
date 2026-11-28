import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asyncProperty, property, Source } from '../../../shared/testing/property.ts';

function failure(run: () => void): string {
  let message: string | null = null;
  try {
    run();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.ok(message !== null, 'the property should have failed');
  return message;
}

function draw(): number[] {
  const source = Source.random(7);
  return Array.from({ length: 32 }, () => source.int(-50, 50));
}

void describe('property runner', () => {
  void it('replays the same draws for the same seed', () => {
    assert.deepEqual(draw(), draw());
  });

  void it('keeps generated values inside their ranges', () => {
    property(
      'ranges hold',
      (source) => ({
        small: source.int(-3, 3),
        large: source.int(0, Number.MAX_SAFE_INTEGER),
        unit: source.float(2, 5),
        picked: source.pick(['a', 'b'] as const),
      }),
      ({ small, large, unit, picked }) => {
        assert.ok(small >= -3 && small <= 3);
        assert.ok(Number.isSafeInteger(large) && large >= 0);
        assert.ok(unit >= 2 && unit < 5);
        assert.ok(picked === 'a' || picked === 'b');
      },
      { runs: 500 },
    );
  });

  void it('shrinks a failing integer to the boundary', () => {
    const message = failure(() =>
      property(
        'below 1000',
        (source) => source.int(0, 1_000_000),
        (value) => assert.ok(value < 1000),
      ),
    );
    assert.match(message, /minimal input: 1000\n/);
  });

  void it('shrinks a failing array to the single offending element', () => {
    const message = failure(() =>
      property(
        'no sevens',
        (source) => source.array(0, 30, (inner) => inner.int(0, 9)),
        (values) => assert.ok(!values.includes(7)),
        { runs: 300 },
      ),
    );
    assert.match(message, /minimal input: \[\n {2}7\n\]/);
  });

  void it('shrinks async properties too', async () => {
    await assert.rejects(
      asyncProperty(
        'async below 50',
        (source) => source.int(0, 10_000),
        async (value) => {
          await Promise.resolve();
          assert.ok(value < 50);
        },
      ),
      /minimal input: 50\n/,
    );
  });
});
