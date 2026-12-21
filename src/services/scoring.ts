import type { DiscType } from '@prisma/client';
import type { OceanKey, OceanVector } from './scoring.config.js';

export type ScoreBreakdown = {
  sectorScore: number;   // 0-100
  discScore: number;     // 0-100 — kişilik bileşeni (BF-3: iki tarafta Big Five profili varsa ondan)
  totalScore: number;    // 0-100
  confidence: number;    // 0-1: profil bütünlüğü (vektör varsa), 1=tam, 0.5=kısmi
  /** BF-3: kişilik bileşeninin kaynağı — iki tarafta Big Five profili yoksa her zaman 'DISC'. */
  personalitySource: 'DISC' | 'BIG_FIVE';
  /**
   * TT-01: kişilik bileşeni GERÇEK veriden mi geldi? Bir tarafın sonucu yoksa skor nötr 50'ye
   * düşer; bu "uyumlu" demek değildir — kullanıcıya uyum gerekçesi yalnız true iken gösterilir.
   */
  personalityKnown: boolean;
};

// Kesirli DISC vektörü: progressive profiling'den türetilir.
// D+I+S+C toplamı 1'e normalize edilmeli. confidence: 0-1 (yanıt sayısı/hedef).
export type DiscVector = {
  D: number;
  I: number;
  S: number;
  C: number;
  confidence: number;
};

/**
 * AJ-94 (md.168): DB'den gelen `Json` değerini `DiscVector`'e DOĞRULAYARAK çevirir.
 * Beş alanın (D/I/S/C/confidence) hepsi sonlu sayı değilse `null` döner → çağıran "vektörü
 * olmayan kullanıcı" yoluna düşer (matris/discType yedeği). Doğrulamasız `as DiscVector`
 * dönüşümü bozuk bir kayıtta (eksik anahtar, metin, NaN) sessizce NaN/yanlış skor üretiyordu.
 * Saf fonksiyon (DB yok) — eşleştirme, analitik ve discVectorService aynı kapıyı kullanır.
 */
export function parseDiscVector(raw: unknown): DiscVector | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const D = v['D'];
  const I = v['I'];
  const S = v['S'];
  const C = v['C'];
  const confidence = v['confidence'];
  if (
    !isFiniteNumber(D) ||
    !isFiniteNumber(I) ||
    !isFiniteNumber(S) ||
    !isFiniteNumber(C) ||
    !isFiniteNumber(confidence)
  ) {
    return null;
  }
  return { D, I, S, C, confidence };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// BF-2 (KARAR-65 = B, PO 2026-12-19): "D mentör + S menti" eleme kuralı (ANTI_MATCH_RULES /
// isAntiMatch) iki yönde de kaldırıldı. Bu çift artık elenmez; DISC matrisindeki düşük uyum
// skoru (D→S 30) sıralamada yine geride tutar. Arşiv: çatı repo docs/arsiv/silinenler-2026-12-20.md.

export function computeSectorScore(mentiTags: string[], mentorTags: string[]): number {
  // Menti etiketi yoksa uyum ölçülemez → 0 döndür (fallback katmanı bunu yakalar)
  if (!mentiTags.length) return 0;
  const mentiSet = new Set(mentiTags.map((t) => t.toLowerCase()));
  const mentorSet = new Set(mentorTags.map((t) => t.toLowerCase()));
  let matches = 0;
  for (const t of mentiSet) {
    if (mentorSet.has(t)) matches += 1;
  }
  return Math.round((matches / mentiSet.size) * 1000) / 10;
}

// DISC uyum matrisi: mentor satır, menti sütun
const DISC_COMPATIBILITY: Record<DiscType, Record<DiscType, number>> = {
  D: { D: 60, I: 75, S: 30, C: 85 },
  I: { D: 70, I: 60, S: 70, C: 80 },
  S: { D: 35, I: 70, S: 75, C: 65 },
  C: { D: 85, I: 75, S: 65, C: 60 },
};

// Vektör bazlı DISC skoru: menti'nin her boyuttaki ağırlıklı uyum ortalaması.
// Eksik profiller için matrisin her sütununu vektör bileşeniyle ağırlandırır.
function computeVectorDiscScore(mentiVector: DiscVector, mentorDisc: DiscType): number {
  const row = DISC_COMPATIBILITY[mentorDisc];
  return (
    mentiVector.D * row.D +
    mentiVector.I * row.I +
    mentiVector.S * row.S +
    mentiVector.C * row.C
  );
}

export function computeDiscScore(
  mentiDisc?: DiscType | null,
  mentorDisc?: DiscType | null,
  mentiVector?: DiscVector | null,
): number {
  if (!mentorDisc) return 50;

  // Eğer vektör mevcutsa: vektör skoru × confidence + matris skoru × (1-confidence)
  // Bu formül profil %100 tamamlanmamışken bile anlamlı bir skor üretir.
  if (mentiVector && mentiVector.confidence > 0) {
    const vectorScore = computeVectorDiscScore(mentiVector, mentorDisc);
    const matrixScore = mentiDisc ? DISC_COMPATIBILITY[mentorDisc][mentiDisc] : 50;
    const blended =
      mentiVector.confidence * vectorScore +
      (1 - mentiVector.confidence) * matrixScore;
    return Math.round(blended * 10) / 10;
  }

  // Fallback: klasik matris
  if (!mentiDisc) return 50;
  return DISC_COMPATIBILITY[mentorDisc][mentiDisc];
}

// ─── BF-3 — Big Five kişilik uyumu ───────────────────────────────────────────
//
// Formül: boyut başına BENZERLİK (100 − |mentör − menti|), ağırlıklı ortalama → 0-100.
// Neden benzerlik (tümleyicilik değil): mentorluk araştırmalarında ilişki kalitesini en tutarlı
// yordayan şey "derin düzey benzerlik"tir (değer, çalışma biçimi, tutum) — yüzey benzerliği
// (yaş, cinsiyet) değil. Tümleyicilik (ör. içedönük menti + dışadönük mentör) tartışmalıdır ve
// yönü belirsizdir; belirsiz bir hipotezi formüle gömmek yerine basit, açıklanabilir,
// test edilebilir benzerlik seçildi. Ağırlıklar:
//   · sorumluluk (c) ve uyumluluk (a) 0.25 — iş birliği ve söz tutma ilişkinin omurgası
//     (randevuya gelme, ödev, geri bildirimi kabul) → en yüksek ağırlık.
//   · açıklık (o) 0.20 — merak/yenilik tarzı ortaklığı konuşmanın akışını belirler.
//   · dışadönüklük (e) ve duygusal denge (n) 0.15 — iletişim temposu ve stres tepkisi;
//     etkisi var ama yukarıdakilerden zayıf.
// Profilin tamamı 0-100 ölçeğinde (`scoreMostLeast` çıktısı); sinyal gelmeyen boyut profil
// yazılırken 50'ye (nötr) sabitlenir. Teknik karar ajana bırakıldı (PO 2026-12-20).
export const BIG_FIVE_SIMILARITY_WEIGHTS: Readonly<Record<OceanKey, number>> = {
  c: 0.25,
  a: 0.25,
  o: 0.2,
  e: 0.15,
  n: 0.15,
};

/** İki Big Five profili arasındaki kişilik uyumu (0-100, bir ondalık). Saf fonksiyon. */
export function computeBigFiveScore(mentee: OceanVector, mentor: OceanVector): number {
  let weighted = 0;
  let weightSum = 0;
  for (const [key, weight] of Object.entries(BIG_FIVE_SIMILARITY_WEIGHTS) as Array<[OceanKey, number]>) {
    const distance = Math.min(100, Math.abs(mentee[key] - mentor[key]));
    weighted += weight * (100 - distance);
    weightSum += weight;
  }
  return Math.round((weighted / weightSum) * 10) / 10;
}

// Varsayılan skor ağırlıkları — tenant'ta kayıtlı ağırlık yoksa bu değerler kullanılır.
// algorithmTuner.DEFAULT_WEIGHTS ile aynı taban (0.60/0.40); burada saf-fonksiyon tarafında
// da tekrar tanımlı ki DB bağımsız birim test edilebilsin.
export const DEFAULT_SECTOR_WEIGHT = 0.6;
export const DEFAULT_DISC_WEIGHT = 0.4;

export function computeTotalScore(args: {
  mentiTags: string[];
  mentorTags: string[];
  mentiDisc?: DiscType | null;
  mentorDisc?: DiscType | null;
  mentiVector?: DiscVector | null;
  qualityMultiplier?: number;
  /** Tenant'a kayıtlı sektör ağırlığı (0-1). Verilmezse varsayılan 0.6 — eski davranış birebir. */
  sectorWeight?: number;
  /** Tenant'a kayıtlı DISC ağırlığı (0-1). Verilmezse varsayılan 0.4 — eski davranış birebir. */
  discWeight?: number;
  /**
   * BF-3: Big Five profilleri. YALNIZ bayrak açıkken çağıran doldurur; İKİSİ de varsa kişilik
   * bileşeni (discWeight payı) Big Five'tan hesaplanır, biri bile yoksa DISC skoru — eski davranış.
   */
  mentiBigFive?: OceanVector | null;
  mentorBigFive?: OceanVector | null;
}): ScoreBreakdown {
  const sectorScore = computeSectorScore(args.mentiTags, args.mentorTags);
  const useBigFive = Boolean(args.mentiBigFive && args.mentorBigFive);
  const discScore = useBigFive
    ? computeBigFiveScore(args.mentiBigFive!, args.mentorBigFive!)
    : computeDiscScore(args.mentiDisc, args.mentorDisc, args.mentiVector);
  const sectorWeight = args.sectorWeight ?? DEFAULT_SECTOR_WEIGHT;
  const discWeight = args.discWeight ?? DEFAULT_DISC_WEIGHT;
  const base = sectorScore * sectorWeight + discScore * discWeight;
  const totalScore = Math.min(100, Math.round(base * (args.qualityMultiplier ?? 1.0) * 10) / 10);
  const confidence = args.mentiVector?.confidence ?? (args.mentiDisc ? 1 : 0.5);
  const discKnown = Boolean(args.mentorDisc && (args.mentiDisc || (args.mentiVector && args.mentiVector.confidence > 0)));
  return {
    sectorScore, discScore, totalScore, confidence,
    personalitySource: useBigFive ? 'BIG_FIVE' : 'DISC',
    personalityKnown: useBigFive || discKnown,
  };
}

// ─── Mentor kalite katsayısı (feedback döngüsü) ──────────────────────────────

// Saf hesaplama — DB bağlantısı gerektirmez, birim testlerde kullanılır.
// avgScore: 1-5 arası ortalama; feedbackCount: en az 3 olmalı (az veriyle sert ceza yok).
export function applyQualityMultiplier(avgScore: number, feedbackCount: number): number {
  if (feedbackCount < 3) return 1.0;
  const raw = 1.0 + ((avgScore - 3.0) / 2.0) * 0.2;
  return Math.min(1.2, Math.max(0.8, Math.round(raw * 1000) / 1000));
}

// Mentorun son 10 görüşmesindeki menti → mentor geri bildirim ortalamasından
// kalite katsayısı hesaplar. Yeni mentor (< 3 görüşme) → 1.0 (nötr, ceza yok).
// guidanceScore + resourceSharingScore + trustScore ortalaması → ±%20 aralık.
export async function computeMentorQualityMultiplier(mentorId: string): Promise<number> {
  const { prisma } = await import('../db.js');
  const feedbacks = await prisma.feedback.findMany({
    where: {
      mentorId,
      OR: [
        { guidanceScore: { not: null } },
        { resourceSharingScore: { not: null } },
        { trustScore: { not: null } },
      ],
    },
    select: { guidanceScore: true, resourceSharingScore: true, trustScore: true },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });

  let total = 0;
  let count = 0;
  for (const fb of feedbacks) {
    if (fb.guidanceScore != null) { total += fb.guidanceScore; count++; }
    if (fb.resourceSharingScore != null) { total += fb.resourceSharingScore; count++; }
    if (fb.trustScore != null) { total += fb.trustScore; count++; }
  }

  const avgScore = count === 0 ? 3.0 : total / count;
  return applyQualityMultiplier(avgScore, feedbacks.length);
}

// Hesaplanan kalite katsayısını mentörün TenantMembership kaydına KALICI yazar.
// Event-driven: yeni menti→mentör feedback'i geldiğinde çağrılır (feedbackController).
//
// SERTİFİKA İLE BİRLİKTE YAŞAMA: certification.service STARTING_MULTIPLIER (1.0) yazar =
// "sertifika alınınca nötr başlangıç". Bu fonksiyon feedback biriktikçe üstüne gerçek
// kaliteyi (0.8–1.2) yazar. İki yazım FARKLI yaşam-döngüsü anındadır (sertifika = baştan
// sıfırlama; feedback = süregelen güncelleme) → çakışmazlar.
//
// SIRALAMAYA ETKİ (kanıtlı): persist edilen alanı OKUYAN tek sıralama yolu
// scoring.service.ts → /api/scoring/rank-mentors olup FE'de ÇAĞRILMIYOR. Canlı eşleştirme
// (matching.ts) bu alanı OKUMAZ; katsayıyı her istekte CANLI hesaplar. Dolayısıyla persist,
// canlı eşleştirme UI'ının sıralamasını DEĞİŞTİRMEZ (yalnız yöneticiye kalıcı puan görünürlüğü).
//
// updateMany (update değil): mentörün bu tenant'ta üyeliği yoksa no-op — hata fırlatmaz.
export async function persistMentorQualityMultiplier(
  mentorId: string,
  tenantId: string,
): Promise<number> {
  const { prisma } = await import('../db.js');
  const multiplier = await computeMentorQualityMultiplier(mentorId);
  await prisma.tenantMembership.updateMany({
    where: { userId: mentorId, tenantId },
    data:  { qualityMultiplier: multiplier },
  });
  return multiplier;
}

