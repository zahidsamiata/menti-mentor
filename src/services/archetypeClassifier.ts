/**
 * PN-06 (KARAR-63 A) — arketip sınıflandırıcı: "ana tip + yakın tip", eşik YOK.
 *
 * Neden: eski kural (`deriveArchetype` if-zinciri + 45/55/60 eşikleri) eşiği aşamayan herkesi
 * sessizce varsayılan M1/m1'e atıyordu — kişi kendi baskın tarafını değil bir varsayılanı
 * görüyordu. Yeni kural: her kişi, beş boyutlu profiline (OCEAN, 0-100) EN BENZEYEN prototipin
 * arketipini alır; ikinci en benzeyen "yakın tip"tir; ikisinin farkı `ARCHETYPE_CLOSE_GAP`'ten
 * azsa ekranda "şimdilik" dili kullanılır.
 *
 * Puan: `score_k = 50 + Σ_d u_kd·(x_d − 50)`, `u_k = (P_k − 50) / ‖P_k − 50‖₁` — kişinin
 * profilinin, prototipin 50'den saptığı yöne normalize izdüşümü. Prototipin söz etmediği boyut
 * (50) ceza vermez; sonuç yine 0-100 ölçeğindedir. Eşitlikte sabit kod sırası (M1<M2…) kazanır.
 *
 * Prototip değerleri ve 10 puanlık yakınlık eşiği YARGIYA dayalıdır (ampirik değil) —
 * tasarım: `docs/raporlar/kesif/pn06-arketip-tasarim-2026-10-27.md` §2. Pilot verisiyle
 * yalnız bu dosyadaki sabitler güncellenir.
 *
 * Gizlilik: çıktı yalnız KOD taşır (puan yok) — kişiye boyut yüzdesi gösterilmez (KARAR-60 A).
 */
import type { UserRole } from '@prisma/client';
import type { OceanKey, OceanVector } from './scoring.config.js';

export const MENTOR_ARCHETYPE_CODES = ['M1', 'M2', 'M3', 'M4'] as const;
export const MENTI_ARCHETYPE_CODES = ['m1', 'm2', 'm3', 'm4'] as const;
export type ArchetypeCode = (typeof MENTOR_ARCHETYPE_CODES)[number] | (typeof MENTI_ARCHETYPE_CODES)[number];

/** Ana tip ile yakın tip arasındaki fark bundan küçükse "şimdilik" dili (içerik belgesi P3 kuralı). */
export const ARCHETYPE_CLOSE_GAP = 10;

/** Prototipler (yazılmayan boyut = 50). Ad↔kod: M1 Mimar · M2 Ayna · M3 Liman · M4 Pusula ·
 *  m1 Rotacı · m2 Merak Eden · m3 Denge Arayan · m4 Yola Çıkan (KARAR-45 C + KARAR-143). */
export const ARCHETYPE_PROTOTYPES: Record<ArchetypeCode, Partial<OceanVector>> = {
  M1: { o: 70, c: 70 },
  M2: { o: 70, e: 70 },
  M3: { a: 80 },
  M4: { c: 70, a: 30 },
  m1: { o: 40, c: 80 },
  m2: { o: 80, c: 40 },
  m3: { a: 60, n: 70 },
  m4: { o: 60, e: 70, a: 30 },
};

const OCEAN_KEYS: readonly OceanKey[] = ['o', 'c', 'e', 'a', 'n'];

export interface ArchetypeClassification {
  primary: ArchetypeCode;
  secondary: ArchetypeCode;
  /** true → ana ve yakın tip birbirine yakın: ekranda "şimdilik" dili. */
  isClose: boolean;
}

/** Mentör ailesi yalnız MENTOR rolünde; diğer herkes (MENTI, ADMIN) menti ailesine düşer. */
export function archetypeFamily(role: UserRole | string): readonly ArchetypeCode[] {
  return role === 'MENTOR' ? MENTOR_ARCHETYPE_CODES : MENTI_ARCHETYPE_CODES;
}

/** Saf: profilin bir prototipe benzerlik puanı (0-100 ölçeği). */
export function prototypeScore(ocean: OceanVector, code: ArchetypeCode): number {
  const proto = ARCHETYPE_PROTOTYPES[code];
  const deltas = OCEAN_KEYS.map((k) => (proto[k] ?? 50) - 50);
  const norm = deltas.reduce((sum, d) => sum + Math.abs(d), 0);
  if (norm === 0) return 50;
  return 50 + OCEAN_KEYS.reduce((sum, k, i) => sum + (deltas[i]! / norm) * (ocean[k] - 50), 0);
}

/** Saf: ana tip + yakın tip + "şimdilik" bayrağı. Herkes bir tip alır — varsayılana düşme yok. */
export function classifyArchetype(ocean: OceanVector, role: UserRole | string): ArchetypeClassification {
  const ranked = archetypeFamily(role)
    .map((code, order) => ({ code, order, score: prototypeScore(ocean, code) }))
    // Yüksek puan önce; eşitlikte sabit kod sırası.
    .sort((a, b) => b.score - a.score || a.order - b.order);
  const [first, second] = ranked as [typeof ranked[number], typeof ranked[number]];
  return {
    primary: first.code,
    secondary: second.code,
    isClose: first.score - second.score < ARCHETYPE_CLOSE_GAP,
  };
}

const ALL_CODES = new Set<string>([...MENTOR_ARCHETYPE_CODES, ...MENTI_ARCHETYPE_CODES]);
export function isArchetypeCode(value: unknown): value is ArchetypeCode {
  return typeof value === 'string' && ALL_CODES.has(value);
}
