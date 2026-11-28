import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { property, type Source } from '../../shared/testing/property.ts';
import { defaultDisplayName, uniqueSubject } from '../tests/names.ts';

const hex = (source: Source) => source.int(0, 0xffffffff).toString(16).padStart(8, '0');

void describe('e2e users get distinct display names (ff582bb)', () => {
  void it('gives distinct subjects distinct default display names', () => {
    property(
      'display names are unique per subject',
      (source) => {
        const prefix = source.pick(['racer', 'admin', 'combo', 'cash']);
        const shared = hex(source);
        return source.array(2, 60, (inner) => {
          const random = inner.bool() ? `${hex(inner).slice(0, 4)}${shared.slice(4)}` : hex(inner);
          return `${prefix}-${random}`;
        });
      },
      (subjects) => {
        const names = new Map<string, string>();
        for (const subject of subjects) {
          const name = defaultDisplayName(subject);
          const owner = names.get(name);
          assert.ok(owner === undefined || owner === subject, `${owner} and ${subject} both sign in as "${name}"`);
          names.set(name, subject);
        }
      },
      { runs: 400 },
    );
  });

  void it('keeps the whole random part of generated subjects in the name', () => {
    property(
      'generated subjects carry eight random hex digits into the name',
      (source) => source.pick(['racer', 'admin', 'combo', 'cash']),
      (prefix) => {
        const subject = uniqueSubject(prefix);
        assert.match(subject, new RegExp(`^${prefix}-[0-9a-f]{8}$`));
        assert.ok(defaultDisplayName(subject).endsWith(subject.slice(prefix.length + 1)));
      },
      { runs: 200 },
    );
  });
});
