/** KARAR-21 A — kurum anketi cevap doğrulaması (DB'siz). */
import { describe, it, expect } from 'vitest';
import { isValidInstitutionAnswer } from '../src/services/questionService.js';

describe('KARAR-21 A: isValidInstitutionAnswer', () => {
  const likert = { answerType: 'LIKERT' as const, options: [] };
  const choice = { answerType: 'MULTIPLE_CHOICE' as const, options: ['A', 'B', 'C'] };

  it('Likert: 1-5 tam sayı', () => {
    for (const v of [1, 3, 5]) expect(isValidInstitutionAnswer(likert, v)).toBe(true);
    for (const v of [0, 6, 2.5, Number.NaN]) expect(isValidInstitutionAnswer(likert, v)).toBe(false);
  });

  it('Çoktan seçmeli: 1..şık sayısı', () => {
    for (const v of [1, 2, 3]) expect(isValidInstitutionAnswer(choice, v)).toBe(true);
    for (const v of [0, 4, 5, 1.5]) expect(isValidInstitutionAnswer(choice, v)).toBe(false);
  });

  it('şıksız çoktan seçmeli (bozuk kayıt) hiçbir değeri kabul etmez', () => {
    expect(isValidInstitutionAnswer({ answerType: 'MULTIPLE_CHOICE', options: [] }, 1)).toBe(false);
  });
});
