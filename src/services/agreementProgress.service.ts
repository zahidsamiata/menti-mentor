/**
 * Anlaşma ilerlemesi: hedef görüşme sayısına karşı yapılan görüşme ve kişinin KENDİ ilerleme puanları.
 * Karşı tarafın puanı hiçbir zaman dönmez (getCheckIns ile aynı kural).
 */
import type { AgreementStatus, MeetingStatus } from '@prisma/client';
import { prisma } from '../db.js';
import { isConfirmedHeld } from './meetingConfirmation.js';

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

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
  checkIns: { userId: string; progressRating: number }[];
}

export interface AgreementProgress {
  /** Bu dönemde yapıldığı teyitli görüşme sayısı. */
  held: number;
  /** İsteyenin kendi "hedefe yaklaşma" puanları, eskiden yeniye (yenilemeler dahil). */
  myRatings: number[];
  nextMeetingAt: string | null;
  hasPendingRequest: boolean;
}

/** Onaylanmamış anlaşmada (taslak) ilerleme yoktur → null. */
export function buildAgreementProgress(
  agreement: AgreementForProgress,
  meetings: readonly MeetingForProgress[],
  userId: string,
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
  const isUpcoming = (m: MeetingForProgress, status: MeetingStatus) => m.status === status && m.startsAt > now;

  return {
    held: pair.filter((m) =>
      m.startsAt.getTime() >= periodStart && isConfirmedHeld({ status: m.status, checkInCount: m.checkIns.length })).length,
    myRatings: pair
      .filter((m) => m.startsAt >= mentiConfirmedAt)
      .flatMap((m) => m.checkIns.filter((c) => c.userId === userId).map((c) => c.progressRating))
      .slice(-MAX_RATINGS),
    nextMeetingAt: pair.find((m) => isUpcoming(m, 'SCHEDULED'))?.startsAt.toISOString() ?? null,
    hasPendingRequest: pair.some((m) => isUpcoming(m, 'PENDING')),
  };
}

/** Anlaşma listesine ilerlemeyi ekler; bütün çiftlerin görüşmeleri tek sorguda okunur. */
export async function withProgress<T extends AgreementForProgress>(
  tenantId: string,
  userId: string,
  agreements: readonly T[],
): Promise<(T & { progress: AgreementProgress | null })[]> {
  const confirmed = agreements.filter((a) => a.status !== 'DRAFT' && a.mentiConfirmedAt);
  const meetings = confirmed.length === 0 ? [] : await prisma.meeting.findMany({
    where: {
      tenantId,
      status: { in: ['PENDING', 'SCHEDULED', 'COMPLETED'] },
      OR: confirmed.map((a) => ({
        mentorUserId: a.mentorId, mentiUserId: a.mentiId, startsAt: { gte: a.mentiConfirmedAt! },
      })),
    },
    select: {
      mentorUserId: true, mentiUserId: true, startsAt: true, status: true,
      checkIns: { select: { userId: true, progressRating: true } },
    },
  });
  return agreements.map((a) => ({ ...a, progress: buildAgreementProgress(a, meetings, userId) }));
}
