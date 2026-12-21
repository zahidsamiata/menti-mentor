/**
 * KARAR-92 B — oryantasyon kilidi, mentörün görüşme sonrası değerlendirmesindeki (MeetingCheckIn)
 * "Menti hazırlıklı geldi mi?" cevabına bağlanır: menti hakkındaki SON İKİ mentör cevabı ARDIŞIK
 * olarak "hazırlıksız" (puan ≤ 2) ise kilit açılır. Tek olumsuz cevap kilitlemez (haksız kilit riski).
 *
 * Eskiden kilit hiç dolmayan `Feedback.preparednessScore` alanına bağlıydı ve hiç tetiklenmiyordu
 * (KARAR-92 kartı). Kilit açıkken menti yeni görüşme talebi oluşturamaz (`/api/meetings/book` ve eski
 * `POST /api/meetings`); görüşme rehberini tamamlayınca (`POST /api/users/me/orientation-completed`)
 * kilit kalkar.
 *
 * Bilinen sınır: kilidin kalktığı an kayıtlı değil (şema değişmedi). Rehberi bitiren mentinin bir
 * sonraki değerlendirmesi de "hazırlıksız" gelirse, ondan önceki kilit-öncesi cevapla birlikte yeniden
 * iki ardışık sayılır.
 */
import { prisma } from '../db.js';
import { logger } from './logger.js';

export const ORIENTATION_LOCK_CONFIG = {
  /** Bu puan ve altı "hazırlıksız" sayılır (1-5 ölçek; eski Feedback kuralıyla aynı eşik). */
  unpreparedMax: 2,
  /** Kaç ARDIŞIK hazırlıksız cevap kilidi açar. */
  consecutiveRequired: 2,
} as const;

/** Saf: en yeniden eskiye sıralı hazırlık puanları kilidi açmalı mı? */
export function shouldLockForPreparedness(latestFirst: ReadonlyArray<number>): boolean {
  const { unpreparedMax, consecutiveRequired } = ORIENTATION_LOCK_CONFIG;
  if (latestFirst.length < consecutiveRequired) return false;
  return latestFirst.slice(0, consecutiveRequired).every((score) => score <= unpreparedMax);
}

/**
 * Mentör değerlendirmesi kaydedildikten sonra çağrılır. Mentinin bu kurumdaki son iki mentör
 * hazırlık cevabına (görüşme saatine göre) bakar; kural tutarsa kilidi açar. Hata ana akışı bozmaz.
 */
export async function applyPreparednessLock(tenantId: string, mentiUserId: string): Promise<boolean> {
  const recent = await prisma.meetingCheckIn.findMany({
    where: {
      tenantId,
      role: 'MENTOR',
      menteePreparedness: { not: null },
      meeting: { tenantId, mentiUserId },
    },
    orderBy: [{ meeting: { startsAt: 'desc' } }, { submittedAt: 'desc' }],
    take: ORIENTATION_LOCK_CONFIG.consecutiveRequired,
    select: { menteePreparedness: true },
  });
  const scores = recent.map((r) => r.menteePreparedness).filter((s): s is number => s !== null);
  if (!shouldLockForPreparedness(scores)) return false;

  // Menti kimliği kurum-kapsamlı bulunmuş görüşmeden gelir; paylaşılan havuzda ev kurumu farklı
  // olabileceği için User.tenantId ile ayrıca filtrelenmez.
  const updated = await prisma.user.updateMany({
    where: { id: mentiUserId, needsOrientation: false },
    data: { needsOrientation: true },
  });
  if (updated.count > 0) {
    void logger.warn('SYSTEM', 'Menti oryantasyon kilidi uygulandı (iki ardışık hazırlıksız değerlendirme)', {
      mentiId: mentiUserId,
      tenantId,
    });
  }
  return updated.count > 0;
}
