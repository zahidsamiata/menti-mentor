/**
 * Devamlılık göstergesi: ilk görüşmesini yapan mentör-menti çiftlerinin kaçı devam etti?
 *
 * "Programı arkadaşına önerir misin?" sorusunun yerine geçer: kişiye bir şey sorulmaz, davranış sayılır.
 * Ölçtüğü şey geri gelme davranışıdır; memnuniyetin nedenini ya da tavsiye niyetini göstermez.
 *
 * - Payda: ilk TEYİTLİ görüşmesinin üzerinden en az `minDaysSinceFirstMeeting` gün geçen çiftler.
 *   Daha yeni çiftin ikinci görüşme için zamanı olmamıştır, "devam etmedi" sayılmaz.
 * - Pay: bunlardan ikinci teyitli görüşmesini yapmış ya da onaylı ileri tarihli görüşmesi olanlar.
 *
 * k-anonimlik uygulanmaz: puan ya da cevap değil görüşme sayımıdır; yönetici eşleşmeleri ve
 * hareketsiz çiftleri zaten adıyla görür (retentionMetrics.service).
 */
import type { MeetingStatus } from '@prisma/client';
import { prisma } from '../db.js';
import { CONFIRMED_HELD_WHERE } from './meetingConfirmation.js';

export const PAIR_CONTINUITY_CONFIG = {
  /** En seyrek anlaşma sıklığı (ayda bir) + yeni saat ayarlamak için bir hafta. */
  minDaysSinceFirstMeeting: 37,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const UPCOMING_STATUSES: MeetingStatus[] = ['APPROVED', 'SCHEDULED'];

export interface PairContinuity {
  continuedPairs: number;
  eligiblePairs: number;
  /** Tam sayıya yuvarlı yüzde; ölçülecek çift yoksa null. */
  percent: number | null;
  minDaysSinceFirstMeeting: number;
}

export interface PairMeeting {
  mentorUserId: string;
  mentiUserId: string;
  startsAt: Date;
}

const pairKey = (m: PairMeeting) => `${m.mentorUserId}:${m.mentiUserId}`;

/** Saf hesap: `held` teyitli yapılmış, `upcoming` onaylı ileri tarihli görüşmeler. */
export function buildPairContinuity(
  held: readonly PairMeeting[],
  upcoming: readonly PairMeeting[],
  now: Date = new Date(),
): PairContinuity {
  const { minDaysSinceFirstMeeting } = PAIR_CONTINUITY_CONFIG;
  const cutoff = now.getTime() - minDaysSinceFirstMeeting * DAY_MS;

  const heldByPair = new Map<string, { count: number; firstAt: number }>();
  for (const m of held) {
    const pair = heldByPair.get(pairKey(m));
    const at = m.startsAt.getTime();
    heldByPair.set(pairKey(m), { count: (pair?.count ?? 0) + 1, firstAt: Math.min(pair?.firstAt ?? at, at) });
  }
  const withUpcoming = new Set(upcoming.map(pairKey));

  const eligible = [...heldByPair].filter(([, pair]) => pair.firstAt <= cutoff);
  const continuedPairs = eligible.filter(([key, pair]) => pair.count > 1 || withUpcoming.has(key)).length;
  return {
    continuedPairs,
    eligiblePairs: eligible.length,
    percent: eligible.length === 0 ? null : Math.round((continuedPairs * 100) / eligible.length),
    minDaysSinceFirstMeeting,
  };
}

export async function computePairContinuity(tenantId: string, now: Date = new Date()): Promise<PairContinuity> {
  const select = { mentorUserId: true, mentiUserId: true, startsAt: true } as const;
  const [held, upcoming] = await Promise.all([
    prisma.meeting.findMany({ where: { tenantId, ...CONFIRMED_HELD_WHERE }, select }),
    prisma.meeting.findMany({ where: { tenantId, status: { in: UPCOMING_STATUSES }, startsAt: { gt: now } }, select }),
  ]);
  return buildPairContinuity(held, upcoming, now);
}
