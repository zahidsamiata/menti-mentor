import type { UserRole } from '@prisma/client';
import {
  type DiscAxisValues,
  type OceanKey,
  type OceanVector,
  DISC_TO_OCEAN_WEIGHTS,
} from './scoring.config.js';
import { classifyArchetype } from './archetypeClassifier.js';

const clamp = (x: number): number => Math.max(0, Math.min(100, x));

/**
 * `UserProfile.discD/I/S/C` (`discVectorService.recalcDiscVector`) D+I+S+C toplamı 1.0'a
 * normalize edilmiş bir ORANDIR (0-1 aralığı, `scoring.ts`'teki büyük-harf `DiscVector`).
 * `discToOcean` ise `raw`'ı [-50,60] gibi onlarca birim genişlikte bekleyen bir 0-100
 * ölçeğine göre tasarlanmıştır (`50 + (50*raw)/100` formülü). İkisi arasındaki tek geçiş
 * noktası budur — PS-A1 (KARAR-10) ÖNCESİ bu dönüşüm YOKTU: 0-1 değerler doğrudan
 * `discToOcean`'a geçiyordu, `raw` neredeyse hep [-0.5,0.6] aralığında kalıyor, ocean çıktısı
 * [49.75,50.30]'a sıkışıyor ve o zamanki 60/55/45 eşikleri hiçbir zaman aşılamıyordu →
 * `deriveArchetype` her zaman varsayılan M1/m1'e düşüyordu (eşikler PN-06'da kaldırıldı).
 */
export function toOceanScale(disc: { D: number; I: number; S: number; C: number }): DiscAxisValues {
  return { d: disc.D * 100, i: disc.I * 100, s: disc.S * 100, c: disc.C * 100 };
}

export function discToOcean(disc: DiscAxisValues): OceanVector {
  const project = (key: OceanKey): number => {
    const w = DISC_TO_OCEAN_WEIGHTS[key];
    const raw = w.d * disc.d + w.i * disc.i + w.s * disc.s + w.c * disc.c;
    return clamp(50 + (50 * raw) / 100);
  };
  return {
    o: project('o'),
    c: project('c'),
    e: project('e'),
    a: project('a'),
    n: project('n'),
  };
}

/**
 * PN-06 (KARAR-63 A): ana arketip kodu. Eski 45/55/60 eşikleri ve "eşik aşılmazsa varsayılan
 * M1/m1" kuralı kaldırıldı — sınıflandırma `archetypeClassifier.ts`'te (prototip benzerliği).
 * İmza değişmedi: çağıranlar (`computeAndStoreProfile`) yalnız ana kodu yazar; yakın tip ve
 * "şimdilik" bayrağı okunurken hesaplanır (saklanmaz → migration yok).
 */
export function deriveArchetype(ocean: OceanVector, role: UserRole): string {
  return classifyArchetype(ocean, role).primary;
}

export function mergeWithSjt(
  discDerived: OceanVector,
  sjtOverrides: Partial<OceanVector>,
): OceanVector {
  return {
    o: sjtOverrides.o ?? discDerived.o,
    c: sjtOverrides.c ?? discDerived.c,
    e: sjtOverrides.e ?? discDerived.e,
    a: sjtOverrides.a ?? discDerived.a,
    n: sjtOverrides.n ?? discDerived.n,
  };
}
