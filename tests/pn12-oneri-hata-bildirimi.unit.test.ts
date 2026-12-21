/** PN-12 — sayfa yolu süzgeci (DB'siz): sorgu dizesi/parça atılır, yalnız göreli yol saklanır. */
import { describe, it, expect } from 'vitest';
import { sanitizePagePath, PLATFORM_FEEDBACK_PATH_MAX } from '../src/services/platformFeedback.js';

describe('PN-12: sanitizePagePath', () => {
  it.each([
    ['/meetings', '/meetings'],
    ['/join?token=abc.def', '/join'],
    ['/reset-password#t=1', '/reset-password'],
    ['  /admin/invite  ', '/admin/invite'],
    ['/menti/mentor/clx1abc', '/menti/mentor/clx1abc'],
  ])('%s → %s', (raw, expected) => {
    expect(sanitizePagePath(raw)).toBe(expected);
  });

  it.each([
    'https://ornek.com/x', '//kotu.example', 'meetings', '/a b', '/<script>', '', null, undefined,
    `/${'a'.repeat(PLATFORM_FEEDBACK_PATH_MAX)}`,
  ])('null: %s', (raw) => {
    expect(sanitizePagePath(raw as string | null | undefined)).toBeNull();
  });
});
