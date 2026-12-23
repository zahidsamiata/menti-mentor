/**
 * Platform kurum listesi — kurum başına etkinlik özeti (yalnız sayı ve tarih; kişi bilgisi yok).
 * Neden ayrı: liste ucu satır başına sorgu atmasın diye sayfadaki tüm kurumlar tek seferde toplanır.
 */
import { prisma } from '../db.js';
import { CONFIRMED_HELD_WHERE } from './meetingConfirmation.js';

export interface TenantActivity {
  mentors: number;
  mentis: number;
  /** Teyitli yapılmış görüşme (`CONFIRMED_HELD_WHERE`) — saati geçmiş ama teyitsiz olan sayılmaz. */
  meetingsHeld: number;
  lastMeetingAt: Date | null;
}

export async function getTenantActivities(tenantIds: string[]): Promise<Map<string, TenantActivity>> {
  const result = new Map<string, TenantActivity>(
    tenantIds.map((id) => [id, { mentors: 0, mentis: 0, meetingsHeld: 0, lastMeetingAt: null }]),
  );
  if (tenantIds.length === 0) return result;

  const [members, meetings] = await Promise.all([
    // Kurum-içi rol sayımı üyelikten yapılır (User.role değil).
    prisma.tenantMembership.groupBy({
      by: ['tenantId', 'role'],
      where: { tenantId: { in: tenantIds }, isActive: true, role: { in: ['MENTOR', 'MENTI'] } },
      _count: { _all: true },
    }),
    prisma.meeting.groupBy({
      by: ['tenantId'],
      where: { tenantId: { in: tenantIds }, ...CONFIRMED_HELD_WHERE },
      _count: { _all: true },
      _max: { startsAt: true },
    }),
  ]);

  for (const row of members) {
    const activity = result.get(row.tenantId);
    if (!activity) continue;
    if (row.role === 'MENTOR') activity.mentors = row._count._all;
    else activity.mentis = row._count._all;
  }
  for (const row of meetings) {
    const activity = result.get(row.tenantId);
    if (!activity) continue;
    activity.meetingsHeld = row._count._all;
    activity.lastMeetingAt = row._max.startsAt;
  }
  return result;
}
