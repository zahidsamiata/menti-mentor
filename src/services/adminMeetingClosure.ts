/**
 * Kurum yöneticisinin kararıyla (askıya alma, ret, çift engelleme) artık yapılamayacak ileri tarihli
 * açık görüşmeleri kapatır ve haber verir.
 *
 * Neden var: askıya alma yalnız girişi, engelleme yalnız yeni mesajı/randevuyu kapatıyordu. Karşı taraf
 * "Yarın görüşmeniz var" e-postası alıyor, kimse gelmediği hâlde görüşme "yapıldı" sayılıyor ve
 * değerlendirme isteniyordu. Hesap kapanışı (gdprService, QA A-03) aynı işi zaten yapıyordu.
 *
 * Neden (askı/engel) alıcıya SÖYLENMEZ: e-posta ve liste yalnız "kurum yöneticisi iptal etti" der.
 * Geçmiş görüşme, mesaj ve anlaşma kaydına dokunulmaz.
 */
import { MeetingStatus, type Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { USER_CONTACT_SELECT } from '../utils/userSelect.js';
import { sendMeetingCancelledEmail } from './emailService.js';
import { logger } from './logger.js';
import { ADMIN_CANCELLED_NOTE } from './meetingNotes.js';
import { dissolveMatchForPair, syncMatchStatusForPairSafe } from './meetingMatch.service.js';

/** E-postada iptal edenin adı yerine geçen ifade — yöneticinin adı paylaşılmaz. */
export const ADMIN_CANCELLER_LABEL = 'Kurum yöneticisi';

const OPEN_STATUSES = [MeetingStatus.PENDING, MeetingStatus.SCHEDULED, MeetingStatus.APPROVED];

async function cancelOpenFutureMeetings(scope: Prisma.MeetingWhereInput): Promise<number> {
  const openFuture = {
    ...scope,
    status:   { in: OPEN_STATUSES },
    startsAt: { gt: new Date() },
  } satisfies Prisma.MeetingWhereInput;
  const meetings = await prisma.meeting.findMany({
    where:  openFuture,
    select: {
      id: true, tenantId: true, mentorUserId: true, mentiUserId: true, startsAt: true,
      mentor: { select: { ...USER_CONTACT_SELECT, isActive: true } },
      menti:  { select: { ...USER_CONTACT_SELECT, isActive: true } },
    },
  });

  let cancelled = 0;
  for (const m of meetings) {
    // Koşullu yazım: arada taraflardan biri iptal ettiyse ikinci kez iptal/haber yok.
    const { count } = await prisma.meeting.updateMany({
      where: { id: m.id, tenantId: m.tenantId, status: { in: OPEN_STATUSES } },
      data:  { status: MeetingStatus.CANCELLED, notes: ADMIN_CANCELLED_NOTE },
    });
    if (count === 0) continue;
    cancelled++;
    await syncMatchStatusForPairSafe(m);
    // Askıya alınan taraf isActive=false olduğu için kendiliğinden elenir.
    for (const recipient of [m.mentor, m.menti]) {
      if (!recipient.isActive || !recipient.email) continue;
      void sendMeetingCancelledEmail({
        toEmail:         recipient.email,
        recipientName:   recipient.fullName,
        cancelledByName: ADMIN_CANCELLER_LABEL,
        scheduledAt:     m.startsAt,
      }).catch(() => logger.warn('EMAIL', 'Yönetici iptali bildirimi gönderilemedi', { tenantId: m.tenantId }));
    }
  }
  return cancelled;
}

/** Hata yöneticinin asıl işlemini (askı/ret/engel) düşürmez: o zaten kaydedildi. */
async function safely(tenantId: string, run: () => Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (err) {
    void logger.error('SYSTEM', 'Yönetici işlemi sonrası görüşmeler kapatılamadı', {
      tenantId, message: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/**
 * Askıya alınan / reddedilen üyenin ileri tarihli açık görüşmeleri. Kurumdan bağımsız: `isActive`
 * kişi-geneldir, hiçbir kurumda giriş yapamaz (açık `tenantId` koşulu db.ts kurum filtresini aşar —
 * gdprService ile aynı desen). `isActive=false` yazıldıktan SONRA çağrılmalıdır.
 */
export function closeMeetingsOfInactiveMember(userId: string, tenantId: string): Promise<number> {
  return safely(tenantId, () => cancelOpenFutureMeetings({
    tenantId: { not: '' },
    OR: [{ mentorUserId: userId }, { mentiUserId: userId }],
  }));
}

/** Engellenen çiftin BU kurumdaki ileri tarihli açık görüşmeleri + aktif eşleşmesi (yön bağımsız). */
export function closeMeetingsOfBlockedPair(tenantId: string, userIdA: string, userIdB: string): Promise<number> {
  return safely(tenantId, async () => {
    const cancelled = await cancelOpenFutureMeetings({
      tenantId,
      OR: [
        { mentorUserId: userIdA, mentiUserId: userIdB },
        { mentorUserId: userIdB, mentiUserId: userIdA },
      ],
    });
    await dissolveMatchForPair(tenantId, userIdA, userIdB);
    return cancelled;
  });
}
