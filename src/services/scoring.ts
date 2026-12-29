import type { DiscType } from '@prisma/client';
import { sectorTagKey } from './sectorCatalog.js';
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

/**
 * Kayıt formundaki "Diğer" sektörü (karşılaştırma anahtarı). İki kişinin de "Diğer" seçmesi ortak alan
 * demek DEĞİLDİR (biri tarım, öbürü spor olabilir) → sektör uyumuna ve ortak sektörlere girmez.
 */
export const CATCH_ALL_SECTOR_KEY = sectorTagKey('diğer');

/**
 * En az bir ortak alan varsa verilen taban puan; kalan pay (100 − taban) ortaklık oranına göre eklenir.
 * Neden taban: saf oran, kendini daha ayrıntılı anlatan mentiyi cezalandırıyordu (1 ortak alan 100 puan,
 * ortak olmayan ikinci alan eklenince 50). PO onayı 2026-12-23; yeni formül pilot sonrası (KARAR-61 B).
 */
const SHARED_SECTOR_BASE_SCORE = 80;
const MAX_SECTOR_SCORE = 100;

/** Alan uyumu (0-100): ortak alan yoksa 0, varsa 80 + 20 × (ortak alan / mentinin alan sayısı). */
export function computeSectorScore(mentiTags: string[], mentorTags: string[]): number {
  const mentiSet = new Set(mentiTags.map(sectorTagKey).filter((t) => t !== CATCH_ALL_SECTOR_KEY));
  // Menti etiketi yoksa uyum ölçülemez → 0 döndür (fallback katmanı bunu yakalar)
  if (mentiSet.size === 0) return 0;
  const mentorSet = new Set(mentorTags.map(sectorTagKey));
  let matches = 0;
  for (const t of mentiSet) {
    if (mentorSet.has(t)) matches += 1;
  }
  if (matches === 0) return 0;
  const overlapBonus = (MAX_SECTOR_SCORE - SHARED_SECTOR_BASE_SCORE) * (matches / mentiSet.size);
  return Math.round((SHARED_SECTOR_BASE_SCORE + overlapBonus) * 10) / 10;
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

/**
 * "İletişim tarzları uyumlu" denebilecek en düşük kişilik puanı. 50 nötrdür ("bilinmiyor"); altındaki
 * çift birbirinden uzaktır. Eskiden sıfırdan büyük her puan "uyumlu" sayılıyordu.
 */
export const MIN_PERSONALITY_FIT_SCORE = 60;

/** Karttaki "neden uyumlu" cümlesi — iki yönde ve talep kartında aynı. DISC tipi/harfi içermez (KARAR 5). */
export function compatibilityReason(
  b: Pick<ScoreBreakdown, 'sectorScore' | 'discScore' | 'personalityKnown'>,
): string {
  const reasons: string[] = [];
  if (b.sectorScore > 0) reasons.push('Ortak sektör');
  if (b.personalityKnown && b.discScore >= MIN_PERSONALITY_FIT_SCORE) reasons.push('İletişim tarzları uyumlu');
  return reasons.join(' · ') || 'Genel profil uyumu';
}

// ─── Mentor kalite katsayısı (feedback döngüsü) ──────────────────────────────

/** Kalite katsayısının hesaplanması için gereken en az değerlendirme sayısı (az veriyle ceza/ödül yok). */
export const MIN_RATINGS_FOR_QUALITY = 3;
/** Değerlendirmesi olmayan mentörün katsayısı: puanı değiştirmez. */
export const NEUTRAL_QUALITY_MULTIPLIER = 1.0;

// Saf hesaplama — DB bağlantısı gerektirmez, birim testlerde kullanılır.
// avgScore: 1-5 arası ortalama; feedbackCount: en az 3 olmalı (az veriyle sert ceza yok).
export function applyQualityMultiplier(avgScore: number, feedbackCount: number): number {
  if (feedbackCount < MIN_RATINGS_FOR_QUALITY) return NEUTRAL_QUALITY_MULTIPLIER;
  const raw = 1.0 + ((avgScore - 3.0) / 2.0) * 0.2;
  return Math.min(1.2, Math.max(0.8, Math.round(raw * 1000) / 1000));
}

// Kalite katsayısı mentörün en yeni kaç değerlendirmesinden hesaplanır (eski görüşmeler sönümlenir).
const QUALITY_SAMPLE_SIZE = 10;

// Mentörün son QUALITY_SAMPLE_SIZE görüşmesine mentilerin verdiği genel puanın (1-5) ortalamasından
// kalite katsayısı hesaplar. 3'ten az değerlendirme → 1.0 (nötr, ceza yok).
// KARAR-89 C: kaynak, görüşme sonrası ekranın gerçekten doldurduğu MeetingCheckIn'dir. Eski kaynak
// `Feedback` tablosuna hiçbir ekran yazmıyordu → katsayı herkeste 1.0 kalıyordu.
export async function computeMentorQualityMultiplier(mentorId: string): Promise<number> {
  const { prisma } = await import('../db.js');
  const checkIns = await prisma.meetingCheckIn.findMany({
    where: { role: 'MENTI', meeting: { mentorUserId: mentorId } },
    select: { overallRating: true },
    orderBy: { submittedAt: 'desc' },
    take: QUALITY_SAMPLE_SIZE,
  });
  if (checkIns.length === 0) return 1.0;

  const avgScore = checkIns.reduce((sum, c) => sum + c.overallRating, 0) / checkIns.length;
  return applyQualityMultiplier(avgScore, checkIns.length);
}

/** Verilen mentörlerden kalite puanı hesaplanacak kadar menti değerlendirmesi almış olanlar (tek sorgu). */
export async function mentorsWithEnoughRatings(mentorIds: string[]): Promise<Set<string>> {
  if (mentorIds.length === 0) return new Set();
  const { prisma } = await import('../db.js');
  const checkIns = await prisma.meetingCheckIn.findMany({
    where:  { role: 'MENTI', meeting: { mentorUserId: { in: mentorIds } } },
    select: { meeting: { select: { mentorUserId: true } } },
  });
  const counts = new Map<string, number>();
  for (const { meeting } of checkIns) counts.set(meeting.mentorUserId, (counts.get(meeting.mentorUserId) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count >= MIN_RATINGS_FOR_QUALITY).map(([id]) => id));
}

// Hesaplanan kalite katsayısını mentörün TenantMembership kaydına KALICI yazar.
// Event-driven: menti görüşme değerlendirmesi gönderince çağrılır (meetingCheckInController).
//
// SERTİFİKA İLE BİRLİKTE YAŞAMA: certification.service STARTING_MULTIPLIER (1.0) yazar =
// "sertifika alınınca nötr başlangıç". Bu fonksiyon feedback biriktikçe üstüne gerçek
// kaliteyi (0.8–1.2) yazar. İki yazım FARKLI yaşam-döngüsü anındadır (sertifika = baştan
// sıfırlama; feedback = süregelen güncelleme) → çakışmazlar.
//
// SIRALAMAYA ETKİ YOK (PO 2026-12-23): katsayı yalnız yönetici havuzunda görünür; canlı eşleştirme
// (matching.scorePair) onu kullanmaz. Kayıtlı alanı okuyan tek sıralama yolu, hiçbir ekranın çağırmadığı
// scoring.service.ts → /api/scoring/rank-mentors'tır.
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

