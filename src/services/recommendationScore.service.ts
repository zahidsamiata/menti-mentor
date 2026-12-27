/**
 * PN-10 (KARAR-44 C md.4) — "Bu mentörlük programını bir arkadaşına önerir misin?" (0-10).
 *
 * Tek kaynak `MeetingCheckIn.npsScore`. Kural (tek yer burası):
 * - 3. ay = çiftin bu kurumdaki ilk tamamlanan görüşmesinden en az 90 gün sonraki görüşme.
 * - Soru programla ilgilidir, mentörle değil → kişiye kurum başına BİR kez sorulur. Böylece yanıt
 *   sayısı = kişi sayısı olur ve k-anonimlik eşiği (mask.ts) tek kişinin tekrarıyla aşılamaz.
 * - İsteğe bağlıdır ve ısrar etmez: boş geçen kişiye aynı kişiyle sonraki görüşmelerinde yeniden sorulmaz.
 */
import { prisma } from '../db.js';

export const RECOMMENDATION_CONFIG = {
  /** İlk görüşmeden bu kadar gün sonra "3. ay" sayılır. */
  minDaysSinceFirstMeeting: 90,
  /** KPI ve algoritma ayarında bu puanın ait olduğu dönem. */
  phase: 3,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Saf: görüşme, çiftin ilk görüşmesine göre 3. aya ulaştı mı? */
export function isThirdMonthMeeting(firstMeetingAt: Date, meetingAt: Date): boolean {
  return meetingAt.getTime() - firstMeetingAt.getTime() >= RECOMMENDATION_CONFIG.minDaysSinceFirstMeeting * DAY_MS;
}

export interface MeetingForRecommendation {
  id: string;
  mentorUserId: string;
  mentiUserId: string;
  startsAt: Date;
  status: string;
}

/** Bu görüşmenin değerlendirmesinde kişiye tavsiye sorusu sorulur mu? */
export async function shouldAskRecommendation(
  tenantId: string,
  userId: string,
  meeting: MeetingForRecommendation,
): Promise<boolean> {
  if (meeting.status !== 'COMPLETED') return false;

  const [firstMeeting, answeredElsewhere] = await Promise.all([
    prisma.meeting.findFirst({
      where: {
        tenantId,
        mentorUserId: meeting.mentorUserId,
        mentiUserId: meeting.mentiUserId,
        status: 'COMPLETED',
      },
      orderBy: { startsAt: 'asc' },
      select: { startsAt: true },
    }),
    // Aynı görüşmenin değerlendirmesi yeniden gönderilirse puan düzeltilebilsin diye bu görüşme hariç.
    prisma.meetingCheckIn.findFirst({
      where: { tenantId, userId, npsScore: { not: null }, meetingId: { not: meeting.id } },
      select: { id: true },
    }),
  ]);

  if (!firstMeeting || answeredElsewhere || !isThirdMonthMeeting(firstMeeting.startsAt, meeting.startsAt)) return false;

  // Bu çiftle 3. aydan sonraki bir görüşmeyi zaten değerlendirdiyse soruyu görüp boş geçmiştir.
  const alreadyOffered = await prisma.meetingCheckIn.findFirst({
    where: {
      tenantId,
      userId,
      meetingId: { not: meeting.id },
      meeting: {
        tenantId,
        mentorUserId: meeting.mentorUserId,
        mentiUserId: meeting.mentiUserId,
        startsAt: { gte: new Date(firstMeeting.startsAt.getTime() + RECOMMENDATION_CONFIG.minDaysSinceFirstMeeting * DAY_MS) },
      },
    },
    select: { id: true },
  });
  return !alreadyOffered;
}

/** Kurumun HAM tavsiye ortalaması — dışarı çıkmadan önce mask.ts ile maskelenmelidir. */
export async function getRawRecommendationStats(
  tenantId: string,
): Promise<{ average: number | null; sampleSize: number }> {
  const result = await prisma.meetingCheckIn.aggregate({
    where: { tenantId, npsScore: { not: null } },
    _avg: { npsScore: true },
    _count: { npsScore: true },
  });
  return { average: result._avg.npsScore, sampleSize: result._count.npsScore };
}
