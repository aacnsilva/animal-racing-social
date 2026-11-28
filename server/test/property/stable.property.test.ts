import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { property, type Source } from '../../../shared/testing/property.ts';
import {
  ageFactor,
  currentStats,
  randomBase,
  retirementReason,
  type SpeciesConfig,
  type Stats,
} from '../../src/domain/aging.ts';

const species: SpeciesConfig[] = JSON.parse(
  readFileSync(new URL('../../../shared/species.json', import.meta.url), 'utf8'),
);

type Animal = { stats: Stats; factor: number; day: number };

function activeAnimal(source: Source, config: SpeciesConfig): Animal | null {
  const base = randomBase(config, () => source.unit());
  const day = source.int(0, config.maxCareerDays);
  const factor = ageFactor(config, day, source.float(0.8, 1.3));
  if (retirementReason(config, day, factor) !== null) return null;
  return { stats: currentStats(base, factor), factor, day };
}

void describe('animal stats stay competitive (fc501f3)', () => {
  void it('keeps every active animal within a few percent of its species on top speed', () => {
    property(
      'top speeds of active animals stay within about ten percent',
      (source) => {
        const config = source.pick(species);
        return { config, a: activeAnimal(source, config), b: activeAnimal(source, config) };
      },
      ({ config, a, b }) => {
        if (!a || !b) return;
        const ratio = Math.max(a.stats.velocity, b.stats.velocity) / Math.min(a.stats.velocity, b.stats.velocity);
        assert.ok(
          ratio <= 1.12,
          `${config.species}: ${a.stats.velocity} vs ${b.stats.velocity} m/s (day ${a.day} / ${b.day}) is a ${((ratio - 1) * 100).toFixed(1)}% edge`,
        );
      },
      { runs: 1000 },
    );
  });

  void it('never lets ageing swing an active animal by more than about five percent', () => {
    property(
      'active age factors stay near one',
      (source) => {
        const config = source.pick(species);
        const day = source.int(0, config.maxCareerDays);
        return { config, day, factor: ageFactor(config, day, source.float(0.8, 1.3)) };
      },
      ({ config, day, factor }) => {
        if (retirementReason(config, day, factor) !== null) return;
        assert.ok(factor >= 0.95 && factor <= 1.0001, `${config.species} day ${day} factor ${factor}`);
      },
      { runs: 1000 },
    );
  });

  void it('draws base stats inside the species ranges', () => {
    property(
      'random bases respect species ranges',
      (source) => {
        const config = source.pick(species);
        return { config, base: randomBase(config, () => source.unit()) };
      },
      ({ config, base }) => {
        for (const stat of ['velocity', 'stamina', 'acceleration', 'consistency'] as const) {
          const [low, high] = config.baseRanges[stat];
          assert.ok(base[stat] >= low - 1e-9 && base[stat] <= high + 1e-9, `${config.species} ${stat} ${base[stat]}`);
        }
      },
      { runs: 500 },
    );
  });
});
