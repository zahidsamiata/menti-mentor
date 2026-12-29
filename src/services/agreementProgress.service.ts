/**
 * Anlaşma ilerlemesi: hedef görüşme sayısına karşı yapılan görüşme ve kişinin KENDİ adımları.
 * Karşı tarafın puanı ya da adımı hiçbir zaman dönmez (getCheckIns ile aynı kural).
 */
import type { AgreementStatus, CheckInStepResult, MeetingStatus } from '@prisma/client';
import { prisma } from '../db.js';
import { isPairBlocked } from './blockList.js';
import { isConfirmedHeld } from './meetingConfirmation.js';
import { ACTIVE_MEMBERSHIP_ROLES_SELECT, roleInTenant } from './membership.js';

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Kapanmamış anlaşma durumları (çift başına en fazla bir tane olur). */
export const LIVE_AGREEMENT_STATUSES = ['DRAFT', 'ACTIVE', 'RENEWAL_PENDING', 'RENEWED'] as const satisfies readonly AgreementStatus[];

/** Ekranda "3, 4, 4" diye okunacak kadar; eski puanlar gönderilmez. */
const MAX_RATINGS = 6;

export interface AgreementForProgress {
  mentorId: string;
  mentiId: string;
  status: AgreementStatus;
  durationWeeks: number;
  expiresAt: Date | null;
  mentiConfirmedAt: Date | null;
}

export interface MeetingForProgress {
  mentorUserId: string;
  mentiUserId: string;
  startsAt: Date;
  status: MeetingStatus;
  checkIns: { userId: string; progressRating: number | null; nextStep: string | null; stepResult: CheckInStepResult | null }[];
}

export interface OwnSteps {
  /** Son değerlendirmede yazılan adım; net adım çıkmadıysa null. */
  current: string | null;
  /** Sonucu sorulmuş adım sayısı. */
  reviewed: number;
  done: number;
}

export interface AgreementProgress {
  /** Bu dönemde yapıldığı teyitli görüşme sayısı. */
  held: number;
  /** Eski "hedefe yaklaşma" puanları. Yeni ekran göstermez; bu alanı okuyan önceki ekran sürümü için döner. */
  myRatings: number[];
  /** İsteyenin kendi yazdığı adımlar; hiç adımı yoksa (mentörde her zaman) null. */
  mySteps: OwnSteps | null;
  nextMeetingAt: string | null;
  hasPendingRequest: boolean;
  /** Karşı taraf şu an yeni görüşme yapabilir mi (askıda, ayrılmış ya da engelli değil). Nedeni bilerek dönmez. */
  canMeet: boolean;
}

/** Kişinin kendi değerlendirmelerinden (eskiden yeniye) adım özeti. Saf. */
export function buildOwnSteps(own: readonly { nextStep: string | null; stepResult: CheckInStepResult | null }[]): OwnSteps | null {
  const current = own.at(-1)?.nextStep ?? null;
  const results = own.flatMap((c) => (c.stepResult ? [c.stepResult] : []));
  if (!current && results.length === 0) return null;
  return { current, reviewed: results.length, done: results.filter((r) => r === 'YAPTIM').length };
}

/** Onaylanmamış anlaşmada (taslak) ilerleme yoktur → null. */
export function buildAgreementProgress(
  agreement: AgreementForProgress,
  meetings: readonly MeetingForProgress[],
  userId: string,
  canMeet: boolean,
  now: Date = new Date(),
): AgreementProgress | null {
  const { mentiConfirmedAt, expiresAt } = agreement;
  if (agreement.status === 'DRAFT' || !mentiConfirmedAt) return null;

  // Yenileme bitişi ileri alır; dönem başı bitişten geriye sayılır, ayrı bir alan gerekmez.
  const periodStart = expiresAt
    ? Math.max(mentiConfirmedAt.getTime(), expiresAt.getTime() - agreement.durationWeeks * WEEK_MS)
    : mentiConfirmedAt.getTime();

  const pair = meetings
    .filter((m) => m.mentorUserId === agreement.mentorId && m.mentiUserId === agreement.mentiId)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const own = pair
    .filter((m) => m.startsAt >= mentiConfirmedAt)
    .flatMap((m) => m.checkIns.filter((c) => c.userId === userId));
  const isUpcoming = (m: MeetingForProgress, status: MeetingStatus) => m.status === status && m.startsAt > now;

  return {
    held: pair.filter((m) =>
      m.startsAt.getTime() >= periodStart && isConfirmedHeld({ status: m.status, checkInCount: m.checkIns.length })).length,
    myRatings: own.flatMap((c) => (c.progressRating === null ? [] : [c.progressRating])).slice(-MAX_RATINGS),
    mySteps: buildOwnSteps(own),
    nextMeetingAt: pair.find((m) => isUpcoming(m, 'SCHEDULED'))?.startsAt.toISOString() ?? null,
    hasPendingRequest: pair.some((m) => isUpcoming(m, 'PENDING')),
    canMeet,
  };
}

/** Anlaşma listesine ilerlemeyi ekler; bütün çiftlerin görüşmeleri tek sorguda okunur. */
export async function withProgress<T extends AgreementForProgress>(
  tenantId: string,
  userId: string,
  agreements: readonly T[],
): Promise<(T & { progress: AgreementProgress | null })[]> {
  const confirmed = agreements.filter((a) => a.status !== 'DRAFT' && a.mentiConfirmedAt);
  if (confirmed.length === 0) return agreements.map((a) => ({ ...a, progress: null }));

  const [meetings, reachable] = await Promise.all([prisma.meeting.findMany({
    where: {
      tenantId,
      status: { in: ['PENDING', 'SCHEDULED', 'COMPLETED'] },
      OR: confirmed.map((a) => ({
        mentorUserId: a.mentorId, mentiUserId: a.mentiId, startsAt: { gte: a.mentiConfirmedAt! },
      })),
    },
    select: {
      mentorUserId: true, mentiUserId: true, startsAt: true, status: true,
      checkIns: { select: { userId: true, progressRating: true, nextStep: true, stepResult: true } },
    },
  }), reachablePartners(tenantId, userId, confirmed)]);
  return agreements.map((a) => ({
    ...a, progress: buildAgreementProgress(a, meetings, userId, reachable.has(partnerOf(a, userId))),
  }));
}

const partnerOf = (a: AgreementForProgress, userId: string) => (a.mentorId === userId ? a.mentiId : a.mentorId);

/** Bu kurumda hâlâ anlaşmadaki rolünde olan, hesabı açık ve engellenmemiş karşı taraflar. */
async function reachablePartners(
  tenantId: string,
  userId: string,
  agreements: readonly AgreementForProgress[],
): Promise<Set<string>> {
  const [partners, tenant] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: agreements.map((a) => partnerOf(a, userId)) }, isActive: true },
      select: { id: true, ...ACTIVE_MEMBERSHIP_ROLES_SELECT },
    }),
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { blockedPairs: true } }),
  ]);
  const roles = new Map(partners.map((p) => [p.id, roleInTenant(p.memberships, tenantId)]));
  return new Set(agreements
    .filter((a) => {
      const partner = partnerOf(a, userId);
      return roles.get(partner) === (partner === a.mentorId ? 'MENTOR' : 'MENTI')
        && !isPairBlocked(tenant?.blockedPairs, a.mentorId, a.mentiId);
    })
    .map((a) => partnerOf(a, userId)));
}
