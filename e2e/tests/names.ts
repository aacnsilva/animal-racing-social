import { randomUUID } from 'node:crypto';

export function uniqueSubject(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export function defaultDisplayName(subject: string): string {
  return `Racer ${subject.slice(-8)}`;
}
