import type { Response } from 'express';
import { prisma } from '../db.js';
import type { RequestWithTenant } from '../types.js';
import { buildNotificationFeed, NOTIFICATION_WINDOW_DAYS } from '../services/notificationFeed.js';

// Ham sorgu üst sınırı: türetme sonrası NOTIFICATION_LIMIT'e kırpılır; bu sınır yalnız
// çok aktif bir kullanıcıda sorguyu küçük tutar.
const FEED_SCAN_LIMIT = 200;

/**
 * GET /api/notifications — çan paneli (türetilmiş akış, bkz. services/notificationFeed.ts).
 * Yalnız isteyen kullanıcının, bu kurumdaki, son NOTIFICATION_WINDOW_DAYS gün içinde değişmiş
 * görüşmeleri ve anlaşmaları okunur (hedef metni okunmaz). Açık select: `notes` yalnız
 * sınıflandırma için okunur, yanıta girmez.
 */
export async function listNotifications(req: RequestWithTenant, res: Response) {
  const userId   = req.auth?.userId;
  const tenantId = req.tenant?.tenantId;
  if (!userId || !tenantId) return res.status(401).json({ error: 'Kimlik veya tenant bağlamı yok.' });

  const now = new Date();
  const since = new Date(now.getTime() - NOTIFICATION_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const meetings = await prisma.meeting.findMany({
    where: {
      tenantId,
      OR: [{ mentorUserId: userId }, { mentiUserId: userId }],
      updatedAt: { gte: since },
    },
    orderBy: { updatedAt: 'desc' },
    take:    FEED_SCAN_LIMIT,
    select: {
      id: true, status: true, notes: true, startsAt: true, endsAt: true,
      createdAt: true, updatedAt: true, mentorUserId: true, mentiUserId: true,
      mentor:   { select: { fullName: true } },
      menti:    { select: { fullName: true } },
      checkIns: { where: { userId }, select: { id: true } },
    },
  });

  const agreements = await prisma.mentorshipAgreement.findMany({
    where: {
      tenantId,
      OR: [{ mentorId: userId }, { mentiId: userId }],
      status: { in: ['DRAFT', 'ACTIVE', 'RENEWAL_PENDING'] },
      updatedAt: { gte: since },
    },
    orderBy: { updatedAt: 'desc' },
    take:    FEED_SCAN_LIMIT,
    select:  {
      id: true, status: true, createdAt: true, mentiConfirmedAt: true, renewalAskedAt: true,
      mentorId: true, mentiId: true,
      mentor: { select: { fullName: true } },
      menti:  { select: { fullName: true } },
    },
  });

  const items = buildNotificationFeed(
    meetings.map(({ checkIns, ...m }) => ({ ...m, myCheckInDone: checkIns.length > 0 })),
    userId,
    now,
    agreements,
  );
  return res.json({ items });
}
