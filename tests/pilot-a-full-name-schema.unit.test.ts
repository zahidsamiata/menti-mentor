/**
 * PILOT-A — ad soyad doğrulaması (kayıt, profil ve onboarding uçlarının ortak kuralı).
 */
import { describe, it, expect } from 'vitest';
import { fullNameSchema, FULL_NAME_LIMITS } from '../src/services/fullName.js';

describe('PILOT-A: fullNameSchema', () => {
  it('Türkçe harfler, boşluk, tire ve kesme işareti kabul edilir; baş/son boşluk kırpılır', () => {
    for (const name of ['Ayşe Çağlar', 'İlker Öztürk-Şahin', "Ali O'Neil", 'Gül Ünal’ın', 'Ad']) {
      expect(fullNameSchema.safeParse(name).success, name).toBe(true);
    }
    expect(fullNameSchema.parse('  Zeynep   Ilgın  ')).toBe('Zeynep Ilgın');
  });

  it('negatif: rakam, simge, tek harf, boş ve sınırı aşan ad reddedilir', () => {
    const tooLong = 'a'.repeat(FULL_NAME_LIMITS.max + 1);
    for (const name of ['ahmet123', 'ali.veli', 'a', '   ', '', '<script>', '-Ali', 'Ali-', tooLong]) {
      expect(fullNameSchema.safeParse(name).success, name).toBe(false);
    }
    expect(fullNameSchema.safeParse(42).success).toBe(false);
  });
});
