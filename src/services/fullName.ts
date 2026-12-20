import { z } from 'zod';

/**
 * PILOT-A: kullanıcının görünen adı. Eskiden kayıt sırasında e-posta önekinden türetiliyordu
 * ve kullanıcı düzeltemiyordu; artık kayıtta sorulur, profil ve onboarding'de düzenlenir.
 * Üç uç aynı kuralı kullanır: `POST /api/auth/register` (authController),
 * `PATCH /api/users/me/profile` (userController), `POST /api/users/profile/complete`
 * (onboardingController).
 */
export const FULL_NAME_LIMITS = { min: 2, max: 80 } as const;

// Harf (Türkçe dahil tüm Unicode harfleri), boşluk, tire, kesme işareti (düz ve tipografik).
const FULL_NAME_PATTERN = /^[\p{L}\p{M}](?:[\p{L}\p{M} '’-]*[\p{L}\p{M}])?$/u;

export const fullNameSchema = z
  .string({ error: 'Ad soyad zorunlu.' })
  .transform((v) => v.trim().replace(/\s+/g, ' '))
  .pipe(
    z
      .string()
      .min(FULL_NAME_LIMITS.min, `Ad soyad en az ${FULL_NAME_LIMITS.min} karakter olmalı.`)
      .max(FULL_NAME_LIMITS.max, `Ad soyad en fazla ${FULL_NAME_LIMITS.max} karakter olabilir.`)
      .regex(FULL_NAME_PATTERN, 'Ad soyad yalnız harf, boşluk, tire ve kesme işareti içerebilir.'),
  );
