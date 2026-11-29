import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { property, type Source } from '../../../shared/testing/property.ts';
import { COUNTDOWN_MS, LOAD_LIMIT_MS, Room } from '../../src/domain/arcade.ts';

type Action =
  | { kind: 'ready'; player: number }
  | { kind: 'leave'; player: number }
  | { kind: 'rejoin'; player: number }
  | { kind: 'wait'; ms: number };

function actions(source: Source, players: number): Action[] {
  return source.array(0, 40, (inner): Action => {
    const player = inner.int(0, players - 1);
    switch (inner.int(0, 4)) {
      case 0:
      case 1:
        return { kind: 'ready', player };
      case 2:
        return { kind: 'leave', player };
      case 3:
        return { kind: 'rejoin', player };
      default:
        return { kind: 'wait', ms: inner.int(1, 9000) };
    }
  });
}

void describe('the multiplayer countdown waits for every racer to load (d870ab5)', () => {
  void it('starts the countdown only once all connected racers are ready or the load limit passes', () => {
    property(
      'loading gate holds the countdown',
      (source) => {
        const players = source.int(1, 10);
        return { players, script: actions(source, players) };
      },
      ({ players, script }) => {
        let now = 1000;
        const room = new Room('ABCDE', 'p0', now);
        for (let index = 0; index < players; index += 1) room.join(`p${index}`, `Racer ${index}`, 'HORSE');
        assert.equal(
          room.start(room.hostId, now, () => 0.5),
          null,
        );
        assert.equal(room.phase, 'LOADING');
        const loadingSince = now;
        const racing = new Set([...room.players.values()].filter((p) => p.racing).map((p) => p.id));
        for (const action of script) {
          if (room.phase !== 'LOADING') break;
          if (action.kind === 'wait') now += action.ms;
          const id = `p${'player' in action ? action.player : 0}`;
          if (action.kind === 'ready') room.ready(id);
          else if (action.kind === 'leave') room.leave(id, now);
          else if (action.kind === 'rejoin') room.join(id, 'back', 'HORSE');
          const waiting = [...room.players.values()].filter((p) => racing.has(p.id) && p.connected && !p.loaded);
          room.tick(now);
          const phase: string = room.phase;
          if (phase === 'COUNTDOWN') {
            assert.ok(
              waiting.length === 0 || now - loadingSince >= LOAD_LIMIT_MS,
              `countdown began at +${now - loadingSince} ms while ${waiting.map((p) => p.id).join(', ')} loaded`,
            );
            assert.equal(room.startAt, now + COUNTDOWN_MS);
          } else {
            assert.equal(phase, 'LOADING');
            assert.ok(waiting.length > 0, 'nobody left to wait for, but the countdown did not start');
            assert.ok(now - loadingSince < LOAD_LIMIT_MS, 'loading outlived the load limit');
          }
        }
        if (room.phase === 'LOADING') {
          now = loadingSince + LOAD_LIMIT_MS;
          room.tick(now);
          const phase: string = room.phase;
          assert.equal(phase, 'COUNTDOWN', 'stragglers must not hold the room past the load limit');
        }
      },
      { runs: 600 },
    );
  });

  void it('lets racers who leave while loading stop holding the others up', () => {
    property(
      'leavers never block the countdown',
      (source) => {
        const players = source.int(2, 10);
        const leavers = source.subset(Array.from({ length: players }, (_, index) => index));
        return { players, leavers, delay: source.int(0, LOAD_LIMIT_MS - 1) };
      },
      ({ players, leavers, delay }) => {
        const room = new Room('ABCDE', 'p0', 0);
        for (let index = 0; index < players; index += 1) room.join(`p${index}`, `Racer ${index}`, 'SHARK');
        room.start('p0', 0, () => 0.25);
        for (let index = 0; index < players; index += 1)
          if (leavers.includes(index)) room.leave(`p${index}`, delay);
          else room.ready(`p${index}`);
        room.tick(delay);
        const anyoneStayed = leavers.length < players;
        assert.equal(
          room.phase,
          'COUNTDOWN',
          anyoneStayed ? 'ready racers were held up' : 'an empty room stayed loading',
        );
      },
      { runs: 400 },
    );
  });
});

void describe('an arcade room always has a host who is in the room (A3)', () => {
  void it('hands the host to the newcomer when the host left before anyone else arrived', () => {
    const room = new Room('ABCDE', 'A', 0);
    room.join('A', 'Alice', 'HORSE');
    room.leave('A', 1000);
    assert.equal(room.join('B', 'Bob', 'SHARK'), null);
    assert.equal(room.hostId, 'B');
    assert.equal(room.configure('B', { laps: 2 }), null);
    assert.equal(
      room.start('B', 2000, () => 0.5),
      null,
    );
    assert.equal(room.phase, 'LOADING');
  });

  void it('keeps the host on any connected player across joins, leaves and races', () => {
    property(
      'host is a connected member whenever anyone is connected',
      (source) => ({
        script: source.array(1, 60, (inner) => ({
          kind: inner.pick(['join', 'join', 'leave', 'start', 'tick'] as const),
          player: `p${inner.int(0, 5)}`,
          ms: inner.int(1, 40_000),
        })),
      }),
      ({ script }) => {
        let now = 0;
        const room = new Room('ABCDE', 'p0', now);
        room.join('p0', 'p0', 'HORSE');
        for (const step of script) {
          now += step.ms;
          if (step.kind === 'join') room.join(step.player, step.player, 'HORSE');
          else if (step.kind === 'leave') room.leave(step.player, now);
          else if (step.kind === 'start') room.start(room.hostId, now, () => 0.5);
          else room.tick(now);
          const connected = [...room.players.values()].filter((player) => player.connected);
          if (connected.length > 0)
            assert.ok(
              connected.some((player) => player.id === room.hostId),
              `host ${room.hostId} is not among connected ${connected.map((player) => player.id).join(',')}`,
            );
        }
      },
      { runs: 600 },
    );
  });
});
