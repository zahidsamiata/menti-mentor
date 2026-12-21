/**
 * KARAR-122 B — profil sorusu cevabı en fazla 30 günde bir değiştirilebilir (DB bağımsız).
 */
import { describe, it, expect } from 'vitest';
import { findReanswerLocks, REANSWER_COOLDOWN_DAYS } from '../src/services/questionService.js';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-21T10:00:00Z');

describe('findReanswerLocks', () => {
  it('ilk cevap serbest', () => {
    expect(findReanswerLocks([], [{ questionId: 'q1', value: 4 }], now)).toEqual([]);
  });

  it('aynı değeri yeniden göndermek serbest (yeniden deneme)', () => {
    const existing = [{ questionId: 'q1', value: 4, updatedAt: new Date(now.getTime() - DAY) }];
    expect(findReanswerLocks(existing, [{ questionId: 'q1', value: 4 }], now)).toEqual([]);
  });

  it('30 gün dolmadan farklı değer → kilitli, sonraki tarih döner', () => {
    const updatedAt = new Date(now.getTime() - 5 * DAY);
    const locks = findReanswerLocks([{ questionId: 'q1', value: 4, updatedAt }], [{ questionId: 'q1', value: 2 }], now);
    expect(locks).toEqual([{ questionId: 'q1', nextAllowedAt: new Date(updatedAt.getTime() + REANSWER_COOLDOWN_DAYS * DAY) }]);
  });

  it('30 gün dolduysa değiştirilebilir', () => {
    const updatedAt = new Date(now.getTime() - REANSWER_COOLDOWN_DAYS * DAY);
    expect(findReanswerLocks([{ questionId: 'q1', value: 4, updatedAt }], [{ questionId: 'q1', value: 2 }], now)).toEqual([]);
  });
});
