/**
 * Retention / "kimse kaynıyor mu" metrikleri — STK yönetici paneli (S2 sorusu).
 *
 * Üç risk grubu + arz-talep dengesi hesaplar. Hepsi TEK tenant'a scoped (yönetici başka
 * kurumu görmez) ve admin-only endpoint'ten servis edilir. Ham DISC/discVector DÖNMEZ —
 * yalnızca yöneticinin kendi üyesini tanıması için gereken alanlar (ad, rol, zaman damgası).
 *
 * Drill-down (İŞ 4) için her metrik hem `count` (gerçek toplam) hem de sınırlı bir `items`
 * listesi döndürür. Liste CAP ile sınırlanır (büyük tenant'ta dev payload olmasın);
 * count > items.length ise UI "+N daha" gösterir.
 */

import type { MeetingFrequency } from '@prisma/client';
import { prisma } from '../db.js';
import { loadPairSignals } from './pairSignalLoader.service.js';

// Drill-down listesi başına azami öğe. Gerçek toplam `count`'ta; liste yalnızca gösterim.
const DRILLDOWN_CAP = 100;

export const DEFAULT_PASSIVE_DAYS = 30;
export const DEFAULT_STALE_MATCH_DAYS = 14;

/** Yazılı anlaşmadaki görüşme aralığı (gün). Çift kendi sıklığına uyuyorsa hareketsiz sayılmaz. */
const AGREED_INTERVAL_DAYS: Record<MeetingFrequency, number> = { WEEKLY: 7, BIWEEKLY: 14, MONTHLY: 30 };
/** Aralık dolduktan sonra yeni saat ayarlamak için tanınan süre. */
const AGREED_INTERVAL_GRACE_DAYS = 7;

type MemberItem = { id: string; fullName: string; avatarUrl: string | null; role: string; lastLoginAt: Date | null; createdAt: Date };
/** `mentorId`/`mentiId` kullanıcı kimliğidir. `since`: son görüşmenin tarihi, hiç görüşme yoksa eşleşme tarihi. */
type DeadMatchItem = { matchId: string; mentorId: string; mentiId: string; mentorName: string; mentiName: string; since: Date; hasMet: boolean };

type RiskyMatchItem = Pick<DeadMatchItem, 'matchId' | 'mentorId' | 'mentiId' | 'mentorName' | 'mentiName'> & { reasons: string[] };

export type HealthMetrics = {
  thresholds: { passiveDays: number; staleMatchDays: number };
  supplyDemand: { mentors: number; mentis: number; ratio: number | null };
  mentorlessMenti: { count: number; items: Array<Pick<MemberItem, 'id' | 'fullName' | 'avatarUrl' | 'createdAt'>> };
  deadMatches: { count: number; items: DeadMatchItem[] };
  /** Son değerlendirmelere göre kötü giden (RED) aktif eşleşmeler. */
  riskyMatches: { count: number; items: RiskyMatchItem[] };
  passiveMembers: { count: number; items: Array<Pick<MemberItem, 'id' | 'fullName' | 'role' | 'lastLoginAt' | 'createdAt'>> };
};

function daysAgo(days: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d;
}

export async function computeHealthMetrics(
  tenantId: string,
  opts: { passiveDays?: number; staleMatchDays?: number } = {},
): Promise<HealthMetrics> {
  const passiveDays = opts.passiveDays ?? DEFAULT_PASSIVE_DAYS;
  const staleMatchDays = opts.staleMatchDays ?? DEFAULT_STALE_MATCH_DAYS;
  const passiveCutoff = daysAgo(passiveDays);
  const staleCutoff = daysAgo(staleMatchDays);

  // ── Arz-talep dengesi (rol dağılımı) ──────────────────────────────────────
  // AJ-01: kurum-içi rol sayımı TenantMembership.role üzerinden (CLAUDE.md "Veri Modeli") —
  // User.role değil. Bir kullanıcı bu kurumda farklı, başka kurumda farklı rolde olabilir.
  const roleCounts = await prisma.tenantMembership.groupBy({
    by: ['role'],
    where: { tenantId, isActive: true, user: { isActive: true, approvalStatus: 'APPROVED' } },
    _count: { id: true },
  });
  const mentors = roleCounts.find((r) => r.role === 'MENTOR')?._count.id ?? 0;
  const mentis = roleCounts.find((r) => r.role === 'MENTI')?._count.id ?? 0;

  // ── Mentörsüz menti: onaylı aktif menti, bu kurumda AKTİF eşleşmesi olmayan ──
  // S-08: "mentörü var" = bu kurumda ACTIVE `Match` (ilk onaylanan görüşmede açılır,
  // meetingMatch.service) YA DA (eski akış) APPROVED opt-in. Eskiden yalnız opt-in'e bakılıyordu;
  // takvimden randevu alıp görüşen menti de "mentörsüz" sayılıyordu.
  // AJ-40: "menti" = BU kurumda aktif MENTI üyeliği olan kişi (TenantMembership.role, CLAUDE.md
  // "Veri Modeli") — User.role/home tenant değil. Sorgu üyelik tablosundan başlar: prisma RLS
  // eklentisi (db.ts) üst-düzey `user` okumalarına User.tenantId (home tenant) enjekte eder.
  // Opt-in de BU kuruma scoped: başka kurumdaki mentörü, bu kurumda mentörü olduğu anlamına gelmez.
  // Mentörü askıya alınmış menti de mentörsüzdür; aksi hâlde hiçbir listede görünmüyordu.
  const mentorlessWhere = {
    tenantId,
    role: 'MENTI' as const,
    isActive: true,
    user: {
      isActive: true,
      approvalStatus: 'APPROVED' as const,
      mentiOptIns: { none: { tenantId, status: 'APPROVED' as const, mentor: { isActive: true } } },
      OR: [
        { userProfile: { is: null } },
        { userProfile: { is: { mentiMatches: { none: { tenantId, status: 'ACTIVE' as const, mentor: { user: { isActive: true } } } } } } },
      ],
    },
  };

  // ── Pasif üye: onaylı aktif, X gündür giriş yok. Hiç giriş yapmamış (null) ise
  //    yalnızca kayıt tarihi de eşiği geçtiyse say (yeni üyeye ödemesiz süre tanı). ──
  // AJ-56: mentorlessWhere gibi ÜYELİKTEN başlar — ev-sahibi kurumu başka olan (misafir) aktif üye de
  // bu kurumun pasif üyesi sayılır; gösterilen rol bu kurumdaki üyelik rolüdür.
  const passiveWhere = {
    tenantId,
    isActive: true,
    user: {
      isActive: true,
      approvalStatus: 'APPROVED' as const,
      OR: [
        { lastLoginAt: { lt: passiveCutoff } },
        { lastLoginAt: null, createdAt: { lt: passiveCutoff } },
      ],
    },
  };

  const [
    mentorlessCount,
    mentorlessItems,
    passiveCount,
    passiveItems,
    staleMatches,
    activeMatches,
    agreements,
  ] = await Promise.all([
    prisma.tenantMembership.count({ where: mentorlessWhere }),
    prisma.tenantMembership.findMany({
      where: mentorlessWhere,
      select: { user: { select: { id: true, fullName: true, avatarUrl: true, createdAt: true } } },
      orderBy: { user: { createdAt: 'asc' } }, // en uzun bekleyen üstte
      take: DRILLDOWN_CAP,
    }),
    prisma.tenantMembership.count({ where: passiveWhere }),
    prisma.tenantMembership.findMany({
      where: passiveWhere,
      select: { role: true, user: { select: { id: true, fullName: true, lastLoginAt: true, createdAt: true } } },
      orderBy: { user: { lastLoginAt: { sort: 'asc', nulls: 'first' } } }, // en pasif üstte
      take: DRILLDOWN_CAP,
    }),
    // Hareketsiz eşleşme = bu kurumda AKTİF `Match` (ilk onaylanan görüşmede açılır,
    // meetingMatch.service) ama son X gün içinde ya da ileri tarihte iptal edilmemiş görüşmesi yok.
    // Eskiden onaylı opt-in'e bakılıyordu; canlı akış opt-in yazmadığı için liste hep boştu.
    prisma.match.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        createdAt: { lt: staleCutoff },
        meetings: { none: { tenantId, status: { not: 'CANCELLED' }, startsAt: { gte: staleCutoff } } },
        mentor: { user: { isActive: true } },
        menti: { user: { isActive: true } },
      },
      select: {
        id: true, createdAt: true,
        mentor: { select: { user: { select: { id: true, fullName: true } } } },
        menti: { select: { user: { select: { id: true, fullName: true } } } },
        meetings: {
          where: { tenantId, status: { not: 'CANCELLED' } },
          select: { startsAt: true },
          orderBy: { startsAt: 'desc' },
          take: 1,
        },
      },
    }),
    prisma.match.findMany({
      where: { tenantId, status: 'ACTIVE', mentor: { user: { isActive: true } }, menti: { user: { isActive: true } } },
      select: {
        id: true,
        mentor: { select: { user: { select: { id: true, fullName: true } } } },
        menti: { select: { user: { select: { id: true, fullName: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.mentorshipAgreement.findMany({
      where: { tenantId, status: { in: ['ACTIVE', 'RENEWAL_PENDING', 'RENEWED'] } },
      select: { mentorId: true, mentiId: true, meetingFrequency: true },
    }),
  ]);

  const agreedIntervals = new Map(agreements.map((a) => [
    `${a.mentorId}:${a.mentiId}`,
    AGREED_INTERVAL_DAYS[a.meetingFrequency] + AGREED_INTERVAL_GRACE_DAYS,
  ]));
  const deadAll: DeadMatchItem[] = staleMatches
    .map((m) => ({
      matchId: m.id,
      mentorId: m.mentor.user.id,
      mentiId: m.menti.user.id,
      mentorName: m.mentor.user.fullName,
      mentiName: m.menti.user.fullName,
      since: m.meetings[0]?.startsAt ?? m.createdAt,
      hasMet: m.meetings.length > 0,
    }))
    .filter((m) => m.since < daysAgo(Math.max(staleMatchDays, agreedIntervals.get(`${m.mentorId}:${m.mentiId}`) ?? 0)))
    .sort((a, b) => a.since.getTime() - b.since.getTime()); // en uzun süredir hareketsiz üstte

  const signals = await loadPairSignals(tenantId, activeMatches.map((m) => m.id));
  const riskyAll: RiskyMatchItem[] = activeMatches.flatMap((m) => {
    const signal = signals.get(m.id);
    return signal?.signal === 'RED'
      ? [{
          matchId: m.id, mentorId: m.mentor.user.id, mentiId: m.menti.user.id,
          mentorName: m.mentor.user.fullName, mentiName: m.menti.user.fullName, reasons: signal.reasons,
        }]
      : [];
  });

  return {
    thresholds: { passiveDays, staleMatchDays },
    supplyDemand: {
      mentors,
      mentis,
      ratio: mentis > 0 ? Math.round((mentors / mentis) * 100) / 100 : null,
    },
    mentorlessMenti: { count: mentorlessCount, items: mentorlessItems.map((m) => m.user) },
    deadMatches: { count: deadAll.length, items: deadAll.slice(0, DRILLDOWN_CAP) },
    riskyMatches: { count: riskyAll.length, items: riskyAll.slice(0, DRILLDOWN_CAP) },
    passiveMembers: {
      count: passiveCount,
      items: passiveItems.map(({ role, user }) => ({ ...user, role })),
    },
  };
}
