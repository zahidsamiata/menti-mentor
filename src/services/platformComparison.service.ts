/**
 * Kurumları yan yana koyan platform görünümü — yalnız sayı ve ortalama, kişi bilgisi yok.
 *
 * Kapsam: açık ve onaylı kurumlar; aktif üyeliği olan, askıda olmayan kişiler. Görüşme sayımı
 * platformun tek kuralını kullanır (`CONFIRMED_HELD_WHERE`), böylece "Bugün" ile aynı sayıyı verir.
 */
import { prisma } from '../db.js';
import { applyKAnonymity } from './mask.js';
import { CONFIRMED_HELD_WHERE } from './meetingConfirmation.js';
import { findRepliedConversationIds } from './mentorResponseReminder.js';
import { getTenantActivities } from './platformTenantActivity.js';

export interface MentiFunnel {
  registered: number;
  personalityDone: number;
  requested: number;
  met: number;
  evaluated: number;
}

export interface SatisfactionSummary {
  /** 1-5; değerlendiren kişi sayısı eşiğin altındaysa null (küçük kurumda tek kişinin puanı okunmasın). */
  average: number | null;
  responses: number;
  suppressed: boolean;
}

/** Saf: ortalama, YANIT değil KİŞİ sayısına göre gizlenir: bir kişinin beş yanıtı da onu ele verir. */
export function summarizeSatisfaction(rows: ReadonlyArray<{ userId: string; overallRating: number }>): SatisfactionSummary {
  if (rows.length === 0) return { average: null, responses: 0, suppressed: false };
  if (applyKAnonymity(new Set(rows.map((r) => r.userId)).size).suppressed) {
    return { average: null, responses: 0, suppressed: true };
  }
  const sum = rows.reduce((total, r) => total + r.overallRating, 0);
  return { average: Math.round((sum / rows.length) * 10) / 10, responses: rows.length, suppressed: false };
}

const pairKey = (tenantId: string, userId: string) => `${tenantId}:${userId}`;

export async function getTenantComparison(now: Date = new Date()) {
  const tenants = await prisma.tenant.findMany({
    where: { isActive: true, verificationStatus: { in: ['APPROVED', 'AUTO_APPROVED'] } },
    select: { id: true, name: true, displayName: true, createdAt: true },
    orderBy: { name: 'asc' },
  });
  const tenantIds = tenants.map((t) => t.id);
  const inTenants = { tenantId: { in: tenantIds } };

  const [activities, mentorMemberships, mentiMemberships, openConversations, conversationMentis, meetingMentis, metMentis, pendingMeetings, checkIns] =
    await Promise.all([
      getTenantActivities(tenantIds),
      prisma.tenantMembership.groupBy({
        by: ['tenantId'],
        where: { ...inTenants, role: 'MENTOR', isActive: true, user: { isActive: true, approvalStatus: { not: 'REJECTED' } } },
        _count: { _all: true },
      }),
      prisma.tenantMembership.findMany({
        where: { ...inTenants, role: 'MENTI', isActive: true, user: { isActive: true, approvalStatus: { not: 'REJECTED' } } },
        select: {
          tenantId: true, userId: true,
          user: { select: { discType: true, bigFiveProfile: true } }, // yalnız var/yok; yanıta konmaz
        },
      }),
      prisma.conversation.findMany({
        where: { ...inTenants, rejectedAt: null, mentor: { isActive: true }, menti: { isActive: true } },
        select: { id: true, tenantId: true, mentorUserId: true, mentiUserId: true },
      }),
      prisma.conversation.groupBy({ by: ['tenantId', 'mentiUserId'], where: inTenants }),
      prisma.meeting.groupBy({ by: ['tenantId', 'mentiUserId'], where: inTenants }),
      prisma.meeting.groupBy({ by: ['tenantId', 'mentiUserId'], where: { ...inTenants, ...CONFIRMED_HELD_WHERE } }),
      prisma.meeting.groupBy({
        by: ['tenantId'],
        where: { ...inTenants, status: 'PENDING', startsAt: { gt: now }, mentor: { isActive: true }, menti: { isActive: true } },
        _count: { _all: true },
      }),
      prisma.meetingCheckIn.findMany({
        where: inTenants,
        select: { tenantId: true, userId: true, role: true, overallRating: true },
      }),
    ]);

  const replied = await findRepliedConversationIds(openConversations);
  const requested = new Set([...conversationMentis, ...meetingMentis].map((r) => pairKey(r.tenantId, r.mentiUserId)));
  const met = new Set(metMentis.map((r) => pairKey(r.tenantId, r.mentiUserId)));
  const evaluated = new Set(checkIns.filter((c) => c.role === 'MENTI').map((c) => pairKey(c.tenantId, c.userId)));
  const mentorsBy = new Map(mentorMemberships.map((m) => [m.tenantId, m._count._all]));
  const pendingBy = new Map(pendingMeetings.map((p) => [p.tenantId, p._count._all]));

  const funnel: MentiFunnel = { registered: 0, personalityDone: 0, requested: 0, met: 0, evaluated: 0 };
  const mentisBy = new Map<string, { total: number; met: number }>();
  for (const m of mentiMemberships) {
    const key = pairKey(m.tenantId, m.userId);
    const counts = mentisBy.get(m.tenantId) ?? { total: 0, met: 0 };
    counts.total += 1;
    funnel.registered += 1;
    if (m.user.discType !== null || m.user.bigFiveProfile !== null) funnel.personalityDone += 1;
    if (requested.has(key)) funnel.requested += 1;
    if (met.has(key)) { counts.met += 1; funnel.met += 1; }
    if (evaluated.has(key)) funnel.evaluated += 1;
    mentisBy.set(m.tenantId, counts);
  }

  const rows = tenants.map((t) => {
    const activity = activities.get(t.id);
    const unanswered = openConversations.filter((c) => c.tenantId === t.id && !replied.has(c.id)).length;
    return {
      tenantId: t.id,
      name: t.displayName ?? t.name,
      createdAt: t.createdAt,
      mentors: mentorsBy.get(t.id) ?? 0,
      mentis: mentisBy.get(t.id)?.total ?? 0,
      mentisMet: mentisBy.get(t.id)?.met ?? 0,
      meetingsHeld: activity?.meetingsHeld ?? 0,
      unansweredRequests: unanswered + (pendingBy.get(t.id) ?? 0),
      satisfaction: summarizeSatisfaction(checkIns.filter((c) => c.tenantId === t.id)),
      lastMeetingAt: activity?.lastMeetingAt ?? null,
    };
  });
  return { tenants: rows, funnel };
}
