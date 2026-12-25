/**
 * PILOT-C — kurum yöneticisinin "Pilot takibi" görünümü.
 *
 * 5-10 kişilik pilotu yürütebilmek için yönetici, her katılımcının çekirdek akışta nerede
 * olduğunu görür: kişilik testi bitti mi · talep gönderdi mi (menti) / müsaitlik açtı mı (mentör) ·
 * görüşme yaptı mı · değerlendirme verdi mi · yazılı hedefte anlaştı mı · en son ne zaman giriş yaptı.
 *
 * Kapsam/gizlilik: yalnız BU kurumun üyeleri (TenantMembership, CLAUDE.md "Veri Modeli") ve yalnız
 * katılımcı rolleri (MENTOR/MENTI). E-posta, kişilik sonucu, mesaj/değerlendirme İÇERİĞİ dönmez —
 * yalnız var/yok ve sayılar. Kişilik testi "bitti" = DISC baskın tipi yazılmış YA DA Big Five
 * profili yazılmış (BF-3: profil yalnız 5 çekirdek senaryo bitince yazılır — bigFiveProfileService).
 */
import { prisma } from '../db.js';
import { CONFIRMED_HELD_WHERE } from './meetingConfirmation.js';

export type PilotRole = 'MENTOR' | 'MENTI';

export interface PilotMemberRow {
  userId: string;
  fullName: string;
  role: PilotRole;
  approvalStatus: 'PENDING' | 'APPROVED' | 'REJECTED';
  isActive: boolean;
  personalityDone: boolean;
  /** Yalnız mentör: aktif müsaitlik bloğu sayısı (menti için null). */
  availabilityCount: number | null;
  /**
   * Yalnız menti: bu kurumda gönderdiği talep sayısı (mentör için null) = eşleşme talepleri
   * (`MatchRequest`) + görüşme talepleri (`Meeting`, durumdan bağımsız — PENDING/iptal dahil).
   * B-03: ana akış takvimden görüşme talebidir; yalnız MatchRequest sayılınca huni "Talep 0 →
   * Görüşme 2" gibi çelişkili görünüyordu.
   */
  requestsSent: number | null;
  meetingsCompleted: number;
  evaluationsGiven: number;
  /** Karşı tarafla yazılı bir hedefte anlaştı mı (onaylanmış anlaşma). Hedefin metni dönmez. */
  goalAgreed: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface PilotFunnel {
  registered: number;
  personalityDone: number;
  /** Talep gönderen menti sayısı. */
  requested: number;
  meetingHeld: number;
  evaluated: number;
  goalAgreed: number;
}

/** Yönetici ekranının üst satırı — saf fonksiyon (birim test edilir). */
export function buildPilotFunnel(rows: ReadonlyArray<PilotMemberRow>): PilotFunnel {
  return {
    registered: rows.length,
    personalityDone: rows.filter((r) => r.personalityDone).length,
    requested: rows.filter((r) => (r.requestsSent ?? 0) > 0).length,
    meetingHeld: rows.filter((r) => r.meetingsCompleted > 0).length,
    evaluated: rows.filter((r) => r.evaluationsGiven > 0).length,
    goalAgreed: rows.filter((r) => r.goalAgreed).length,
  };
}

/** Pilot ölçeği küçük; yine de sınırsız tarama olmasın diye üst sınır. */
export const PILOT_TRACKING_MAX_MEMBERS = 500;

function countMap<K extends string>(groups: ReadonlyArray<Record<K, string> & { _count: { _all: number } }>, key: K) {
  const map = new Map<string, number>();
  for (const g of groups) map.set(g[key], (map.get(g[key]) ?? 0) + g._count._all);
  return map;
}

export async function computePilotTracking(
  tenantId: string,
  roleFilter?: PilotRole,
): Promise<{ members: PilotMemberRow[]; funnel: PilotFunnel; truncated: boolean }> {
  const memberships = await prisma.tenantMembership.findMany({
    where: {
      tenantId,
      role: roleFilter ? roleFilter : { in: ['MENTOR', 'MENTI'] },
    },
    select: {
      role: true,
      user: {
        select: {
          id: true,
          fullName: true,
          approvalStatus: true,
          isActive: true,
          discType: true,
          bigFiveProfile: true, // yalnız var/yok için okunur; içerik response'a KONMAZ
          lastLoginAt: true,
          createdAt: true,
        },
      },
    },
    orderBy: { user: { createdAt: 'desc' } },
    take: PILOT_TRACKING_MAX_MEMBERS + 1,
  });

  const truncated = memberships.length > PILOT_TRACKING_MAX_MEMBERS;
  const rows = memberships.slice(0, PILOT_TRACKING_MAX_MEMBERS);
  const ids = rows.map((m) => m.user.id);
  if (ids.length === 0) return { members: [], funnel: buildPilotFunnel([]), truncated };

  // Sayımların hepsi açıkça bu kuruma (tenantId) bağlanır — başka kurumdaki etkinlik sayılmaz.
  const [availability, requests, meetingRequests, asMentor, asMenti, checkIns, agreements] = await Promise.all([
    prisma.availabilityBlock.groupBy({
      by: ['userId'],
      where: { tenantId, userId: { in: ids }, isActive: true },
      _count: { _all: true },
    }),
    prisma.matchRequest.groupBy({
      by: ['requesterUserId'],
      where: { tenantId, requesterUserId: { in: ids } },
      _count: { _all: true },
    }),
    // B-03: görüşme talebi = mentinin açtığı Meeting satırı (her durum).
    prisma.meeting.groupBy({
      by: ['mentiUserId'],
      where: { tenantId, mentiUserId: { in: ids } },
      _count: { _all: true },
    }),
    // Teyitli yapılmış görüşme (PO 2026-12-21): saat geçti ama kimse değerlendirmediyse sayılmaz.
    prisma.meeting.groupBy({
      by: ['mentorUserId'],
      where: { tenantId, ...CONFIRMED_HELD_WHERE, mentorUserId: { in: ids } },
      _count: { _all: true },
    }),
    prisma.meeting.groupBy({
      by: ['mentiUserId'],
      where: { tenantId, ...CONFIRMED_HELD_WHERE, mentiUserId: { in: ids } },
      _count: { _all: true },
    }),
    prisma.meetingCheckIn.groupBy({
      by: ['userId'],
      where: { tenantId, userId: { in: ids } },
      _count: { _all: true },
    }),
    prisma.mentorshipAgreement.findMany({
      where: { tenantId, mentorConfirmedAt: { not: null }, mentiConfirmedAt: { not: null } },
      select: { mentorId: true, mentiId: true },
    }),
  ]);

  const availabilityBy = countMap(availability, 'userId');
  const requestsBy = countMap(requests, 'requesterUserId');
  for (const [userId, n] of countMap(meetingRequests, 'mentiUserId')) {
    requestsBy.set(userId, (requestsBy.get(userId) ?? 0) + n);
  }
  const mentorMeetings = countMap(asMentor, 'mentorUserId');
  const mentiMeetings = countMap(asMenti, 'mentiUserId');
  const checkInsBy = countMap(checkIns, 'userId');
  const mentorsWithGoal = new Set(agreements.map((a) => a.mentorId));
  const mentisWithGoal = new Set(agreements.map((a) => a.mentiId));

  const members: PilotMemberRow[] = rows.map(({ role, user }) => {
    const pilotRole = role as PilotRole;
    return {
      userId: user.id,
      fullName: user.fullName,
      role: pilotRole,
      approvalStatus: user.approvalStatus,
      isActive: user.isActive,
      personalityDone: user.discType !== null || (user.bigFiveProfile !== null && user.bigFiveProfile !== undefined),
      availabilityCount: pilotRole === 'MENTOR' ? (availabilityBy.get(user.id) ?? 0) : null,
      requestsSent: pilotRole === 'MENTI' ? (requestsBy.get(user.id) ?? 0) : null,
      meetingsCompleted:
        pilotRole === 'MENTOR' ? (mentorMeetings.get(user.id) ?? 0) : (mentiMeetings.get(user.id) ?? 0),
      evaluationsGiven: checkInsBy.get(user.id) ?? 0,
      goalAgreed: (pilotRole === 'MENTOR' ? mentorsWithGoal : mentisWithGoal).has(user.id),
      lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
      createdAt: user.createdAt.toISOString(),
    };
  });

  return { members, funnel: buildPilotFunnel(members), truncated };
}
