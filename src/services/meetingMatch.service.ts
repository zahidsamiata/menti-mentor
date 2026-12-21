/**
 * S-08 — görüşmeden eşleşme (Match) kaydı.
 *
 * Neden var: canlı akışta menti takvimden randevu alır, mentör onaylar, görüşme yapılır — ama
 * `Match` tablosuna yazan hiçbir yol yoktu (`createMatchIfEligible` çağıransızdı). Sonuç: yönetici
 * "Eşleşmeler" sayfası boş, KPI "Aktif Eşleşme 0", az önce görüşen menti "Mentörsüz" sayılıyordu.
 * Ürün kuralı (PO, S-08): bir menti ile mentör arasındaki İLK onaylanan görüşmede eşleşme oluşur.
 *
 * Kullananlar: `approveMeetingByMentor` + `updateMeetingStatus` (meetingController) ve tek seferlik
 * geriye dönük doldurma betiği `scripts/backfill-matches-from-meetings.ts`.
 *
 * Kararlar:
 *  - UserProfile yoksa (eski kayıtlar / kayıt dışı yollar) VARSAYILAN alanlarla oluşturulur —
 *    kayıt akışının yaptığıyla aynı (`ensureUserProfile`, authController). Atlamak sayımı yanlış
 *    bırakırdı (görüşen menti yine "mentörsüz"); boş profil satırı hiçbir veriyi değiştirmez.
 *  - Skor: arketipler hesaplanmışsa ve çift hard-gate'e takılmıyorsa `calculateMatchScore`.
 *    Aksi halde karakter skoru NÖTR (50) — görüşme zaten gerçekleşiyor, skor yalnız bilgi amaçlı.
 *    Sektör skoru her durumda `resolveSectorScore` (profil etiketleri boşsa doğal olarak düşük).
 *  - Var olan eşleşmenin DURUMU değiştirilmez (feshedilmiş/erken bitmiş eşleşme yeniden açılmaz —
 *    o karar geri bildirim/yönetici akışına ait); yalnız görüşmeler bağlanır.
 *  - `Match` benzersizliği (mentorId, mentiId) kurumdan bağımsızdır. Aynı çiftin BAŞKA kurumda
 *    eşleşmesi varsa bu kurumda kayıt açılamaz; o kayda görüşme de BAĞLANMAZ (kurumlar arası skor
 *    sızıntısı olmasın) → `other_tenant` döner, çağıran yalnız loglar.
 */
import { Prisma, type MeetingStatus, type UserProfile } from '@prisma/client';
import { prisma } from '../db.js';
import { logger } from './logger.js';
import { calculateMatchScore } from './scoring.service.js';
import { resolveSectorScore } from './sector-scorer.service.js';
import { NEUTRAL_SCORE, WEIGHTS } from './scoring.config.js';
import { config } from '../config.js';
import { parseBigFiveProfile } from './bigFiveProfileService.js';
import { classifyArchetype } from './archetypeClassifier.js';

/** Arketip hesaplanmamış tarafın Match satırına yazılan değer (kolon NOT NULL). FE "Belirlenmedi" gösterir. */
export const UNKNOWN_ARCHETYPE = 'UNKNOWN';

/** "Onaylanmış" sayılan görüşme durumları — eşleşme bunlardan doğar, yalnız bunlar bağlanır. */
export const MATCH_FORMING_MEETING_STATUSES: MeetingStatus[] = ['APPROVED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED'];

export type EnsureMatchResult =
  | { kind: 'created' | 'existing'; matchId: string; linkedMeetings: number }
  | { kind: 'other_tenant' };

export interface MeetingPair {
  tenantId: string;
  mentorUserId: string;
  mentiUserId: string;
}

interface MatchScores {
  predictedScore: number;
  sectorScore: number;
  characterScore: number;
  mentorArchetype: string;
  mentiArchetype: string;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Saf: profil verisinden eşleşme skorları. Veri eksikse nötr karakter skoru (dosya başı). */
export function buildMatchScores(
  mentorArchetype: string | null,
  mentiArchetype: string | null,
  sectorScore: number,
  qualityMultiplier = 1.0,
): MatchScores {
  if (mentorArchetype && mentiArchetype) {
    const r = calculateMatchScore(mentorArchetype, mentiArchetype, sectorScore, qualityMultiplier);
    if (r.eligible && r.score !== null && r.characterScore !== null) {
      return { predictedScore: r.score, sectorScore, characterScore: r.characterScore, mentorArchetype, mentiArchetype };
    }
  }
  // Arketip yok ya da çift hard-gate'te (görüşme yine de onaylandı): karakter skoru NÖTR.
  return {
    predictedScore: round2(WEIGHTS.SECTOR * sectorScore + WEIGHTS.CHARACTER * NEUTRAL_SCORE),
    sectorScore,
    characterScore: NEUTRAL_SCORE,
    mentorArchetype: mentorArchetype ?? UNKNOWN_ARCHETYPE,
    mentiArchetype: mentiArchetype ?? UNKNOWN_ARCHETYPE,
  };
}

/** Kayıt akışıyla aynı: profil yoksa varsayılan alanlarla oluştur, varsa dokunma. */
function ensureProfile(userId: string): Promise<UserProfile> {
  return prisma.userProfile.upsert({ where: { userId }, create: { userId }, update: {} });
}

async function computeScores(tenantId: string, mentor: UserProfile, menti: UserProfile): Promise<MatchScores> {
  let sectorScore = NEUTRAL_SCORE;
  try {
    sectorScore = await resolveSectorScore(mentor, menti);
  } catch {
    // Taksonomi okunamazsa eşleşme yine yazılır; sektör skoru nötr kalır.
  }
  const membership = await prisma.tenantMembership.findFirst({
    where: { tenantId, userId: mentor.userId },
    select: { qualityMultiplier: true },
  });
  const [mentorArchetype, mentiArchetype] = await Promise.all([
    resolveArchetype(mentor, 'MENTOR'),
    resolveArchetype(menti, 'MENTI'),
  ]);
  return buildMatchScores(mentorArchetype, mentiArchetype, sectorScore, membership?.qualityMultiplier ?? 1.0);
}

/**
 * PN-19/IC-14: Big Five açıkken ve kişinin Big Five profili varsa arketip ondan sınıflandırılır
 * (kanonik ölçüm, KARAR-58 A); yoksa saklı `UserProfile.archetype` (eski DISC türevi) kullanılır.
 * Yönetici eşleşmeler sayfası bu kodu ad olarak gösterir.
 */
async function resolveArchetype(profile: UserProfile, role: 'MENTOR' | 'MENTI'): Promise<string | null> {
  if (config.features.bigFiveTestEnabled) {
    // eslint-disable-next-line no-restricted-syntax -- çiftin kişisi: userId çağıranın doğruladığı görüşmeden gelir
    const user = await prisma.user.findUnique({ where: { id: profile.userId }, select: { bigFiveProfile: true } });
    const ocean = parseBigFiveProfile(user?.bigFiveProfile ?? null);
    if (ocean) return classifyArchetype(ocean, role).primary;
  }
  return profile.archetype;
}

function linkPairMeetings(pair: MeetingPair, matchId: string): Promise<{ count: number }> {
  return prisma.meeting.updateMany({
    where: {
      tenantId: pair.tenantId,
      mentorUserId: pair.mentorUserId,
      mentiUserId: pair.mentiUserId,
      matchId: null,
      status: { in: MATCH_FORMING_MEETING_STATUSES },
    },
    data: { matchId },
  });
}

function findMatchInTenant(tenantId: string, mentorProfileId: string, mentiProfileId: string) {
  return prisma.match.findFirst({
    where: { tenantId, mentorId: mentorProfileId, mentiId: mentiProfileId },
    select: { id: true },
  });
}

/**
 * Çift için bu kurumda eşleşme kaydını garanti eder (idempotent) ve çiftin onaylı görüşmelerini
 * ona bağlar. Çağıran, çiftin bu kurumdaki bir görüşmeden geldiğini doğrulamış olmalıdır.
 */
export async function ensureMatchForMeetingPair(pair: MeetingPair): Promise<EnsureMatchResult> {
  const [mentorProfile, mentiProfile] = await Promise.all([
    ensureProfile(pair.mentorUserId),
    ensureProfile(pair.mentiUserId),
  ]);

  let kind: 'created' | 'existing' = 'existing';
  let match = await findMatchInTenant(pair.tenantId, mentorProfile.id, mentiProfile.id);
  if (!match) {
    const scores = await computeScores(pair.tenantId, mentorProfile, mentiProfile);
    try {
      match = await prisma.match.create({
        data: { mentorId: mentorProfile.id, mentiId: mentiProfile.id, tenantId: pair.tenantId, ...scores },
        select: { id: true },
      });
      kind = 'created';
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
      // Eşzamanlı ikinci çağrı aynı kaydı açtıysa onu kullan; bulunamıyorsa kayıt başka kurumda.
      match = await findMatchInTenant(pair.tenantId, mentorProfile.id, mentiProfile.id);
      if (!match) return { kind: 'other_tenant' };
    }
  }

  const linked = await linkPairMeetings(pair, match.id);
  return { kind, matchId: match.id, linkedMeetings: linked.count };
}

/**
 * Onay akışı için: eşleşme yazımı ASLA onayı düşürmez — hata loglanır (PII yok), null döner.
 */
export async function ensureMatchForMeetingPairSafe(pair: MeetingPair): Promise<EnsureMatchResult | null> {
  try {
    const result = await ensureMatchForMeetingPair(pair);
    if (result.kind === 'other_tenant') {
      void logger.warn('SYSTEM', 'Eşleşme kaydı açılamadı: çiftin başka kurumda eşleşmesi var', { tenantId: pair.tenantId });
    }
    return result;
  } catch (err) {
    void logger.error('SYSTEM', 'Görüşme onayında eşleşme kaydı yazılamadı', {
      tenantId: pair.tenantId,
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export interface MatchBackfillReport {
  tenants: number;
  pairs: number;
  missingMatches: number;
  created: number;
  linkedMeetings: number;
  otherTenant: number;
}

/**
 * Tek seferlik geriye dönük doldurma (S-08): onaylı/tamamlanmış görüşmesi olup eşleşmesi olmayan
 * her (kurum, mentör, menti) çifti için eşleşme açar ve görüşmeleri bağlar. `apply=false` → yazmaz,
 * yalnız sayar. Yazdığı tablolar: UserProfile (eksik profil), Match, Meeting.matchId.
 * Sayım yalnız toplamlardır — kişi verisi döndürmez.
 */
export async function runMatchBackfill(opts: { apply: boolean }): Promise<MatchBackfillReport> {
  const pairs = await prisma.meeting.findMany({
    where: { status: { in: MATCH_FORMING_MEETING_STATUSES } },
    select: { tenantId: true, mentorUserId: true, mentiUserId: true },
    distinct: ['tenantId', 'mentorUserId', 'mentiUserId'],
  });

  const report: MatchBackfillReport = {
    tenants: new Set(pairs.map((p) => p.tenantId)).size,
    pairs: pairs.length, missingMatches: 0, created: 0, linkedMeetings: 0, otherTenant: 0,
  };

  for (const pair of pairs) {
    const existing = await prisma.match.findFirst({
      where: {
        tenantId: pair.tenantId,
        mentor: { userId: pair.mentorUserId },
        menti: { userId: pair.mentiUserId },
      },
      select: { id: true },
    });
    const unlinked = await prisma.meeting.count({
      where: { ...pair, matchId: null, status: { in: MATCH_FORMING_MEETING_STATUSES } },
    });
    if (!existing) report.missingMatches += 1;
    if (!opts.apply) {
      report.linkedMeetings += unlinked;
      continue;
    }
    if (existing && unlinked === 0) continue;
    const result = await ensureMatchForMeetingPair(pair);
    if (result.kind === 'other_tenant') { report.otherTenant += 1; continue; }
    if (result.kind === 'created') report.created += 1;
    report.linkedMeetings += result.linkedMeetings;
  }
  return report;
}
