/**
 * Görüşme hatırlatmaları (HATIRLATMA + AJ-38 kalanı).
 *
 * 1. Yaklaşan görüşme hatırlatması: onaylı (SCHEDULED) görüşmeden ~24 saat ve ~1 saat önce iki
 *    tarafa e-posta. Çift gönderim koruması Meeting.reminder24hSentAt / reminder1hSentAt
 *    (migration 20261220200000). Önce işaret ATOMİK olarak alınır (updateMany ... IS NULL → yalnız
 *    bir koşu kazanır); hiçbir tarafa e-posta gitmezse işaret geri alınır, sonraki koşu yeniden dener
 *    (U-16/AJ-58 deseni: SMTP yoksa hatırlatma boşa yakılmaz). Bir tarafa gidip diğerine gitmezse
 *    işaret kalır — gidenin aynı e-postayı tekrar alması, gitmeyenin hiç almamasından daha kötü.
 *
 * 2. Değerlendirme hatırlatmasının alıcıları: değerlendirme (check-in) artık MeetingCheckIn'e yazılır
 *    ve Meeting.hasFeedback'i değiştirmez (yalnız eski /feedback yolu yazar). Bu yüzden alıcı kişi
 *    bazında süzülür: görüşme için check-in yapmış taraf "değerlendir" e-postası almaz.
 *    hasFeedback'e dokunulmadı: anlamı "eski Feedback kaydı var" ve başka akışlar onu okuyor.
 */

import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { sendUpcomingMeetingReminderEmail, type UpcomingMeetingReminderKind } from './emailService.js';
import { isPairBlocked } from './blockList.js';
import { logger } from './logger.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * Hatırlatma pencereleri: görüşme başlangıcı [now + minLead, now + maxLead] aralığındaysa gönderilir.
 * Cron 15 dakikada bir koşar; pencereler bundan geniş tutuldu ki tek bir kaçan koşu (yeniden başlatma)
 * hatırlatmayı düşürmesin.
 * - DAY: 20-24 saat. Başlangıcına 20 saatten az kala onaylanan görüşmeye "yarın" e-postası gitmez
 *   (onay e-postası zaten yeni gitti; 1 saat hatırlatması yine gider).
 * - HOUR: 10-75 dakika. 10 dakikadan az kala gönderilen e-posta işe yaramaz.
 */
export const MEETING_REMINDER_WINDOWS: Record<UpcomingMeetingReminderKind, { minLeadMs: number; maxLeadMs: number }> = {
  DAY: { minLeadMs: 20 * HOUR_MS, maxLeadMs: 24 * HOUR_MS },
  HOUR: { minLeadMs: 10 * MINUTE_MS, maxLeadMs: 75 * MINUTE_MS },
};

/** Türün işaret kolonuna yazılacak değer (null = gönderilmedi). Prisma tipleri açık kalsın diye ayrı. */
function sentAtData(kind: UpcomingMeetingReminderKind, value: Date | null): Prisma.MeetingUpdateManyMutationInput {
  return kind === 'DAY' ? { reminder24hSentAt: value } : { reminder1hSentAt: value };
}

function notSentWhere(kind: UpcomingMeetingReminderKind): Prisma.MeetingWhereInput {
  return kind === 'DAY' ? { reminder24hSentAt: null } : { reminder1hSentAt: null };
}

const REMINDER_USER_SELECT = { email: true, fullName: true } as const;

async function claimReminder(meetingId: string, kind: UpcomingMeetingReminderKind, at: Date): Promise<boolean> {
  const { count } = await prisma.meeting.updateMany({
    where: { id: meetingId, status: 'SCHEDULED', ...notSentWhere(kind) },
    data: sentAtData(kind, at),
  });
  return count === 1;
}

async function releaseReminder(meetingId: string, kind: UpcomingMeetingReminderKind): Promise<void> {
  await prisma.meeting.updateMany({
    where: { id: meetingId },
    data: sentAtData(kind, null),
  });
}

async function sendRemindersOfKind(kind: UpcomingMeetingReminderKind, now: Date): Promise<number> {
  const window = MEETING_REMINDER_WINDOWS[kind];
  const meetings = await prisma.meeting.findMany({
    where: {
      status: 'SCHEDULED',
      startsAt: {
        gte: new Date(now.getTime() + window.minLeadMs),
        lte: new Date(now.getTime() + window.maxLeadMs),
      },
      ...notSentWhere(kind),
      // Taraflardan biri giriş yapamıyorsa ya da kurum dondurulmuşsa görüşme yapılamaz.
      tenant: { isActive: true },
      mentor: { isActive: true },
      menti: { isActive: true },
    },
    select: {
      id: true,
      mentorUserId: true,
      mentiUserId: true,
      tenant: { select: { blockedPairs: true } },
      startsAt: true,
      format: true,
      locationUrl: true,
      locationText: true,
      mentor: { select: REMINDER_USER_SELECT },
      menti: { select: REMINDER_USER_SELECT },
    },
  });

  let sent = 0;
  for (const m of meetings) {
    if (isPairBlocked(m.tenant.blockedPairs, m.mentorUserId, m.mentiUserId)) continue;
    if (!(await claimReminder(m.id, kind, now))) continue; // başka koşu aldı ya da durum değişti

    const common = {
      scheduledAt: m.startsAt,
      format: m.format,
      locationUrl: m.locationUrl,
      locationText: m.locationText,
      kind,
    };
    const results = await Promise.all([
      sendUpcomingMeetingReminderEmail({
        ...common,
        toEmail: m.mentor.email,
        recipientName: m.mentor.fullName,
        otherPartyName: m.menti.fullName,
      }).catch(() => false),
      sendUpcomingMeetingReminderEmail({
        ...common,
        toEmail: m.menti.email,
        recipientName: m.menti.fullName,
        otherPartyName: m.mentor.fullName,
      }).catch(() => false),
    ]);

    if (!results.some(Boolean)) {
      await releaseReminder(m.id, kind);
      void logger.warn('EMAIL', `Görüşme hatırlatması hiçbir tarafa gönderilemedi — işaret geri alındı: ${m.id}`, { kind });
      continue;
    }
    sent++;
  }
  return sent;
}

/** 15 dakikalık cron: yaklaşan görüşmelere ~24 saat ve ~1 saat kala hatırlatma. Hata fırlatmaz. */
export async function runUpcomingMeetingReminderCron(now: Date = new Date()): Promise<{ day: number; hour: number }> {
  try {
    const day = await sendRemindersOfKind('DAY', now);
    const hour = await sendRemindersOfKind('HOUR', now);
    if (day > 0 || hour > 0) {
      void logger.info('SYSTEM', 'Cron: Yaklaşan görüşme hatırlatması gönderildi', { day, hour });
    }
    return { day, hour };
  } catch (err) {
    void logger.error('SYSTEM', 'Cron: Yaklaşan görüşme hatırlatması başarısız', { error: String(err) });
    return { day: 0, hour: 0 };
  }
}

// ─── Değerlendirme hatırlatması alıcıları ────────────────────────────────────

export interface FeedbackReminderMeeting {
  mentorUserId: string;
  mentiUserId: string;
  mentor: { email: string; fullName: string; isActive: boolean };
  menti: { email: string; fullName: string; isActive: boolean };
  checkIns: ReadonlyArray<{ userId: string }>;
}

/**
 * Değerlendirme hatırlatması gidecek taraflar: check-in yapmamış ve giriş yapabilen olanlar (saf).
 * Boş dizi → hatırlatılacak kimse yok.
 */
export function feedbackReminderRecipients(m: FeedbackReminderMeeting): { email: string; fullName: string }[] {
  const evaluated = new Set(m.checkIns.map((c) => c.userId));
  const recipients: { email: string; fullName: string }[] = [];
  if (m.mentor.isActive && !evaluated.has(m.mentorUserId)) recipients.push(m.mentor);
  if (m.menti.isActive && !evaluated.has(m.mentiUserId)) recipients.push(m.menti);
  return recipients;
}
