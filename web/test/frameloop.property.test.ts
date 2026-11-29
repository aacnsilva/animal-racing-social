import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { property } from '../../shared/testing/property.ts';
import { LoadingGate, MAX_REST_MS, restAfterFrame, WARM_FRAMES, WARM_LIMIT_MS } from '../src/play/frameloop.ts';

type Frame = { gap: number; pending: number };

void describe('the race waits for the scene to warm up, but never for long (5c9bba5, 00388ac)', () => {
  void it('opens the race at the latest on the first frame after the warm-up limit', () => {
    property(
      'loading gives way by the warm-up limit',
      (source) =>
        source.array(1, 80, (inner): Frame => ({
          gap: inner.pick([inner.int(1, 40), inner.int(40, 3000), inner.int(3000, 20_000)]),
          pending: inner.pick([0, inner.int(1, 500)]),
        })),
      (frames) => {
        const began = 1000;
        const gate = new LoadingGate(began);
        let now = began;
        let opened = 0;
        let idleFrames = 0;
        for (const frame of frames) {
          now += frame.gap;
          if (frame.pending === 0) idleFrames += 1;
          const wasReady = gate.ready;
          if (gate.frame(now, frame.pending)) opened += 1;
          if (now - began > WARM_LIMIT_MS) assert.ok(gate.ready, `still loading ${now - began} ms in`);
          if (gate.ready && !wasReady && now - began <= WARM_LIMIT_MS)
            assert.ok(idleFrames > WARM_FRAMES, 'opened before the scene finished revealing');
        }
        assert.ok(opened <= 1, 'the race opened more than once');
        assert.equal(opened, gate.ready ? 1 : 0);
      },
      { runs: 500 },
    );
  });

  void it('holds the solo clock while loading and never holds a shared multiplayer clock', () => {
    property(
      'only the solo clock is held while loading',
      (source) => ({
        shared: source.bool(),
        frames: source.array(1, 60, (inner): Frame => ({ gap: inner.int(1, 2000), pending: inner.int(0, 3) })),
      }),
      ({ shared, frames }) => {
        const gate = new LoadingGate(0);
        let now = 0;
        let clock = 0;
        for (const frame of frames) {
          now += frame.gap;
          gate.frame(now, frame.pending);
          if (!gate.holdsClock(shared)) clock += Math.min(50, frame.gap);
          if (!gate.ready && !shared) assert.equal(clock, 0, 'the solo countdown ran while the scene was loading');
          if (shared) assert.equal(gate.holdsClock(shared), false);
        }
      },
      { runs: 400 },
    );
  });

  void it('never lets the loading screen swallow clicks', () => {
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    const block = /\.gp-loading\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    assert.match(block, /pointer-events:\s*none/);
  });
});

void describe('frame rests only happen under software rendering (3584f0d)', () => {
  void it('never rests between frames on a GPU and caps rests under software rendering', () => {
    property(
      'rests are software-only and bounded',
      (source) => ({ cost: source.float(0, 5000), software: source.bool() }),
      ({ cost, software }) => {
        const rest = restAfterFrame(cost, software);
        if (!software) assert.equal(rest, 0, `a ${cost.toFixed(0)} ms hitch on a GPU device paused the loop`);
        assert.ok(rest >= 0 && rest <= MAX_REST_MS);
        if (software && cost > 34) assert.ok(rest > 0);
      },
      { runs: 500 },
    );
  });

  void it('takes the rest in both render loops from the same software-only rule', () => {
    for (const file of ['../src/play/game.ts', '../src/race/scene.ts']) {
      const code = readFileSync(new URL(file, import.meta.url), 'utf8');
      assert.match(code, /this\.rested = restAfterFrame\(cost, this\.software\)/, file);
      assert.equal(code.split('window.setTimeout(').length - 1, file.endsWith('scene.ts') ? 1 : 2, file);
    }
  });
});
