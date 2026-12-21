/**
 * TT-01 — "İletişim tarzları uyumlu" yalnız iki tarafın da kişilik sonucu varken.
 * Bir tarafın sonucu yoksa kişilik skoru nötr 50'dir; bu "uyumlu" değildir.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { computeTotalScore } from '../src/services/scoring.js';
import { personalityKnownFor } from '../src/services/matching.js';
import { config } from '../src/config.js';

const ocean = { o: 60, c: 60, e: 50, a: 55, n: 40 };
const original = config.features.bigFiveTestEnabled;
afterEach(() => { config.features.bigFiveTestEnabled = original; });

describe('computeTotalScore.personalityKnown', () => {
  it('iki tarafta Big Five → bilinir', () => {
    const b = computeTotalScore({ mentiTags: [], mentorTags: [], mentiBigFive: ocean, mentorBigFive: ocean });
    expect(b.personalityKnown).toBe(true);
  });
  it('mentörün sonucu yok → nötr 50, bilinmez', () => {
    const b = computeTotalScore({ mentiTags: [], mentorTags: [], mentiDisc: 'D', mentorDisc: null });
    expect(b.discScore).toBe(50);
    expect(b.personalityKnown).toBe(false);
  });
  it('mentinin sonucu yok → bilinmez', () => {
    const b = computeTotalScore({ mentiTags: [], mentorTags: [], mentiDisc: null, mentorDisc: 'C' });
    expect(b.personalityKnown).toBe(false);
  });
  it('eski DISC iki tarafta → bilinir', () => {
    const b = computeTotalScore({ mentiTags: [], mentorTags: [], mentiDisc: 'D', mentorDisc: 'C' });
    expect(b.personalityKnown).toBe(true);
  });
});

describe('personalityKnownFor (bayrağa göre)', () => {
  it('Big Five açık: yalnız iki tarafta Big Five profili varsa; eski DISC yetmez', () => {
    config.features.bigFiveTestEnabled = true;
    expect(personalityKnownFor({ personalitySource: 'BIG_FIVE', personalityKnown: true })).toBe(true);
    expect(personalityKnownFor({ personalitySource: 'DISC', personalityKnown: true })).toBe(false);
  });
  it('Big Five kapalı: eski DISC iki tarafta varsa', () => {
    config.features.bigFiveTestEnabled = false;
    expect(personalityKnownFor({ personalitySource: 'DISC', personalityKnown: true })).toBe(true);
    expect(personalityKnownFor({ personalitySource: 'DISC', personalityKnown: false })).toBe(false);
  });
});
