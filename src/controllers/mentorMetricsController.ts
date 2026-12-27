/**
 * Mentör paneli özet metrikleri (salt-okuma).
 *
 * Yalnızca mevcut tablolardan SELECT/count/aggregate yapar — yeni tablo/kolon yok.
 * IDOR: route seviyesinde requireSelfOrAdmin('mentorId') ile korunur; bir mentör
 * yalnızca KENDİ metriğini, ADMIN ise herkesinkini görür.
 */

import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { MeetingStatus } from '@prisma/client';
import { maskNpsSample } from '../services/mask.js';
import { maskRatingAverage } from '../services/checkInMetrics.js';
import { computeProfileCompleteness, type MissingCore } from '../services/profile-completeness.service.js';
import { CONFIRMED_HELD_WHERE } from '../services/meetingConfirmation.js';

// "Aktif menti" = mentörle iptal/bekleme dışı (gerçekleşen ya da planlanan) görüşmesi olan menti.
const ACTIVE_MENTI_STATUSES = [
  MeetingStatus.SCHEDULED,
  MeetingStatus.IN_PROGRESS,
  MeetingStatus.COMPLETED,
];

export interface MentorMetricsResponse {
  pendingRequests: number;
  completedMeetings: number;
  activeMentis: number;
  /** AJ-99: yanıt sayısı k-anonimlik eşiğinin altındaysa null (npsSuppressed=true). */
  avgNps: number | null;
  /** AJ-99: ortalama k-anonimlik gereği gizlendi mi (ekran "gizli (<N yanıt)" gösterir). */
  npsSuppressed: boolean;
  /** AJ-99: gizleme eşiği (K_ANONYMITY_THRESHOLD) — ekran metni sabitten kurulsun diye. */
  npsMinSampleSize: number;
  /**
   * AJ-38: mentilerin görüşme değerlendirmesi (check-in overallRating, 1-5) ortalaması, tek ondalık.
   * Değerlendirme sayısı k-anonimlik eşiğinin altındaysa ya da hiç yoksa null. Sayı yanıta girmez.
   */
  avgMenteeRating: number | null;
  /** AJ-38: ortalama eşik gereği gizlendi mi. */
  menteeRatingSuppressed: boolean;
  /** AJ-38: gizleme eşiği (ekran "en az N değerlendirme" metnini sabitten kursun). */
  menteeRatingMinSampleSize: number;
  totalMentoringHours: number;
  isCertified: boolean;
  activeMentees: { id: string; fullName: string }[];
  /**
   * Kartı mentilere "Sınırlı" gösteren eksik; tamsa null. Menti listesindeki etiketle aynı kural
   * (computeProfileCompleteness). Mentör ana sayfası bununla uyarır.
   */
  missingProfileCore: MissingCore | null;
}

/**
 * Saf eşleme — DB sonuçlarını panel yanıtına çevirir (DB/HTTP'den arındırılmış, birim test edilebilir).
 * - totalMentoringHours: dakika toplamı saate yuvarlanır (P-11). Veri yoksa 0.
 * - isCertified: kişi-geneli (KARAR-131 A) — hiçbir kurumda sertifika yoksa false (P-12).
 * - activeMentis sayısı ≡ activeMentees liste uzunluğu (P-13; ikisi de aynı groupBy'dan gelir).
 * - avgNps: AJ-99 — kurum ekranlarındaki k-anonimlik kuralı (maskNpsSample, eşik 3) burada da
 *   uygulanır. Tek-iki mentisi olan mentör ortalamadan o kişinin puanını birebir okuyabilirdi;
 *   puanı kimin verdiği bilinirse menti dürüst puan vermekten çekinir. Yanıt sayısı yanıta girmez.
 * - avgMenteeRating: AJ-38 — aynı k-anonimlik kuralı (eşik 3), kaynak MeetingCheckIn (checkInMetrics.ts).
 */
export function buildMentorMetricsResponse(input: {
  pendingRequests: number;
  completedMeetings: number;
  activeMentees: { id: string; fullName: string }[];
  avgNpsRaw: number | null;
  npsSampleSize: number;
  avgMenteeRatingRaw: number | null;
  menteeRatingSampleSize: number;
  totalDurationMin: number | null;
  isCertified: boolean;
  missingProfileCore: MissingCore | null;
}): MentorMetricsResponse {
  const nps = maskNpsSample({ avgNps: input.avgNpsRaw, sampleSize: input.npsSampleSize });
  const rating = maskRatingAverage(input.avgMenteeRatingRaw, input.menteeRatingSampleSize);
  return {
    pendingRequests: input.pendingRequests,
    completedMeetings: input.completedMeetings,
    activeMentis: input.activeMentees.length,
    avgNps: nps.avgNps !== null ? Math.round(nps.avgNps) : null,
    npsSuppressed: nps.suppressed,
    npsMinSampleSize: nps.minSampleSize,
    avgMenteeRating: rating.average,
    menteeRatingSuppressed: rating.suppressed,
    menteeRatingMinSampleSize: rating.minSampleSize,
    totalMentoringHours: Math.round((input.totalDurationMin ?? 0) / 60),
    isCertified: input.isCertified,
    activeMentees: input.activeMentees,
    missingProfileCore: input.missingProfileCore,
  };
}

/**
 * Profil satırı hiç yoksa menti listesi kartı "Sınırlı" gösterir (matching.ts); burada da eksik sayılır.
 * `homeTenantId`: profil kişinin kayıtlı olduğu kurumla okunur; konuk mentörde istek kurumu farklıdır.
 */
async function findMissingProfileCore(mentorId: string, homeTenantId: string): Promise<MissingCore | null> {
  try {
    return (await computeProfileCompleteness(mentorId, homeTenantId)).missingCore;
  } catch {
    return 'SKILLS';
  }
}

/**
 * GET /mentors/:mentorId/dashboard-metrics
 * Mentör panelindeki özet kartları: bekleyen talepler, tamamlanan görüşme,
 * aktif menti sayısı + listesi, ortalama NPS, toplam mentörlük saati, sertifika
 * durumu. Veri yoksa ilgili alan 0 / [] / false / null döner.
 *
 * P-11: totalMentoringHours — tamamlanan görüşmelerin durationMin toplamı (saat).
 * P-12: isCertified — TenantMembership'ten (UserProfile değil); kişi-geneli (KARAR-131 A).
 * P-13: activeMentees — aktif menti sayacının arkasındaki isim listesi (sayı ≡ liste).
 */
export async function getMentorDashboardMetrics(req: RequestWithTenant, res: Response) {
  const mentorId = req.params['mentorId'] as string;
  const tenantId = req.tenant.tenantId;

  // Kurum izolasyonu (K5-Y3b): requireSelfOrAdmin ADMIN'i her mentorId için geçirir. Hedef
  // mentör İSTEK kurumunda yoksa (başka kurumun ID'si) jenerik 404 — komşu uç
  // POST /mentors/:mentorId/visibility-optin (matchingController.setVisibilityOptIn) ile aynı desen.
  // Önceden sorgular istek kurumuyla filtrelendiği için 200 + sıfır metrik dönüyordu (sızıntı yok
  // ama "mentörün hiç verisi yok" gibi yanıltıcıydı). Kendi metriğine bakan mentör bu kontrole girmez.
  if (req.auth?.userId !== mentorId) {
    const mentor = await prisma.user.findFirst({
      where: { id: mentorId, tenantId },
      select: { id: true },
    });
    if (!mentor) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Mentor bulunamadı.' });
    }
  }

  const [pendingRequests, completedMeetings, activeMentiGroups, npsAgg, menteeRatingAgg, durationAgg, membership] =
    await Promise.all([
      prisma.meeting.count({
        // PILOT-B: saati geçmiş talep artık onaylanamaz — sayaca da girmez (listMeetings ile aynı kural).
        where: { tenantId, mentorUserId: mentorId, status: MeetingStatus.PENDING, startsAt: { gt: new Date() } },
      }),
      // Teyitli yapılmış görüşme (PO 2026-12-21): saat geçti ama kimse değerlendirmediyse sayılmaz.
      prisma.meeting.count({
        where: { tenantId, mentorUserId: mentorId, ...CONFIRMED_HELD_WHERE },
      }),
      prisma.meeting.groupBy({
        by: ['mentiUserId'],
        where: { tenantId, mentorUserId: mentorId, status: { in: ACTIVE_MENTI_STATUSES } },
      }),
      // PN-10: tavsiye puanı 3. ay değerlendirmesinden; yalnız bu mentörün mentilerinin cevabı.
      prisma.meetingCheckIn.aggregate({
        where: { tenantId, role: 'MENTI', npsScore: { not: null }, meeting: { tenantId, mentorUserId: mentorId } },
        _avg: { npsScore: true },
        _count: { npsScore: true },
      }),
      // AJ-38: mentilerin bu mentörün görüşmeleri için verdiği değerlendirme (check-in) — kurum kapsamlı.
      prisma.meetingCheckIn.aggregate({
        where: { tenantId, role: 'MENTI', meeting: { tenantId, mentorUserId: mentorId } },
        _avg: { overallRating: true },
        _count: { overallRating: true },
      }),
      // P-11: yalnız teyitli yapılmış görüşmelerin süresi "yapılmış mentörlük" sayılır.
      prisma.meeting.aggregate({
        where: { tenantId, mentorUserId: mentorId, ...CONFIRMED_HELD_WHERE },
        _sum: { durationMin: true },
      }),
      // P-12 + KARAR-131 A: sertifika kişiye aittir — herhangi bir kurumda alınmışsa panelde de
      // "sertifikalı" görünür (yönetici havuzu ve menti kartı rozetiyle aynı kural). Bu kurumdaki
      // üyelikten başlayıp kişinin üyeliklerine inilir: db.ts üst-düzey üyelik okumasını istek
      // kurumuyla sınırlar, doğrudan sorgu diğer kurumdaki sertifikayı bulamaz.
      prisma.tenantMembership.findFirst({
        where: { userId: mentorId, tenantId },
        select: { user: { select: { tenantId: true, memberships: { where: { isCertified: true }, select: { id: true }, take: 1 } } } },
      }),
    ]);

  // P-13: sayacın arkasındaki menti isimleri (mentör bu isimleri görüşme kartlarında zaten görür).
  const mentiIds = activeMentiGroups.map((g) => g.mentiUserId);
  const activeMentees = mentiIds.length
    ? await prisma.user.findMany({
        where: { id: { in: mentiIds } },
        select: { id: true, fullName: true },
        orderBy: { fullName: 'asc' },
      })
    : [];

  return res.json(
    buildMentorMetricsResponse({
      pendingRequests,
      completedMeetings,
      activeMentees,
      avgNpsRaw: npsAgg._avg.npsScore,
      npsSampleSize: npsAgg._count.npsScore,
      avgMenteeRatingRaw: menteeRatingAgg._avg.overallRating,
      menteeRatingSampleSize: menteeRatingAgg._count.overallRating,
      totalDurationMin: durationAgg._sum.durationMin,
      isCertified: (membership?.user.memberships.length ?? 0) > 0,
      missingProfileCore: membership ? await findMissingProfileCore(mentorId, membership.user.tenantId) : null,
    }),
  );
}
