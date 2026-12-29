/**
 * AN-49 — kurum yöneticisinin "Değerlendirmeler" ekranı: görüşme değerlendirmelerinin TOPLU özeti.
 *
 * Kaynak tek kutudur: `MeetingCheckIn` (KARAR-89 C). `Feedback`, `FeedbackLog` ve `MatchFeedback`
 * ekrandan dolmuyor; buraya eklenmeleri boş ya da çift ölçü gösterirdi.
 *
 * Gizlilik (KARAR-67 A · KARAR-132 C): serbest notlar okunmaz bile. Eşik değerlendirme SAYISINA değil
 * değerlendiren KİŞİ sayısına uygulanır — aynı kişinin üç değerlendirmesi üç kişi sayılmaz.
 * Kişi/görüşme düzeyinde satır, ad ya da kimlik bu servisten hiç dönmez.
 */
import type { CheckInConcernTag, CheckInContinueIntent, CheckInStepResult, CheckInWantedMore } from '@prisma/client';
import { prisma } from '../db.js';
import { K_ANONYMITY_THRESHOLD, isCellSuppressed } from './mask.js';

export type EvaluatorRole = 'MENTOR' | 'MENTI';

/** Bir kişinin bir soruya verdiği cevapların sayımı (seçenekli sorular). */
export interface AnswerCount {
  userId: string;
  value: string;
  count: number;
}

/** Bir kişinin bir puan sorusuna verdiği cevapların toplamı. */
export interface RatingSum {
  userId: string;
  sum: number;
  count: number;
}

export interface AverageCell {
  /** 1-5, tek ondalık. Gizliyse ya da hiç cevap yoksa null. */
  average: number | null;
  suppressed: boolean;
}

export interface OptionCell {
  value: string;
  /** Tam sayıya yuvarlı yüzde; gizliyse null. */
  percent: number | null;
  suppressed: boolean;
}

export interface Distribution {
  /** Dağılımın tamamı gizli (cevaplayan kişi eşik altında) → `options` boş. */
  suppressed: boolean;
  /** Hiç cevap yok (gizlilikten ayrı durum). */
  empty: boolean;
  options: OptionCell[];
}

export interface EvaluationSummary {
  minGroupSize: number;
  meetings: { completed: number; evaluatedByMenti: number; evaluatedByMentor: number };
  byRole: Record<EvaluatorRole, {
    overall: AverageCell;
    /** Artık sorulmayan "hedefe yaklaşma" puanı; önceki ekran sürümü okuduğu için döner. */
    progress: AverageCell;
    continueIntent: Distribution;
  }>;
  /** Yalnız mentör cevaplar: menti hazırlıklı geldi mi (1-5). */
  menteePreparedness: AverageCell;
  /** Yalnız menti cevaplar: önceki görüşmede yazdığı adım ne oldu. Adımın metni okunmaz. */
  stepResults: Distribution;
  /** Yalnız menti cevaplar. */
  wantedMore: Distribution;
  /** Yalnız mentör cevaplar. */
  concerns: Distribution;
}

const INTENT_ORDER: readonly CheckInContinueIntent[] = ['EVET', 'BELIRSIZ', 'HAYIR'];
const STEP_ORDER: readonly CheckInStepResult[] = ['YAPTIM', 'BASLADIM', 'YAPAMADIM'];
const WANTED_ORDER: readonly CheckInWantedMore[] = ['YONLENDIRME', 'KAYNAK', 'BAGLANIT', 'GERI_BILDIRIM', 'HAYIR'];
const CONCERN_ORDER: readonly CheckInConcernTag[] = ['MOT_DUSUK', 'HEDEF_BELIRSIZ', 'ZAMAN_YOK', 'ILETISIM', 'HAYIR'];

/** Puan ortalaması — en az eşik kadar farklı kişi puan verdiyse (saf). */
export function buildAverage(rows: readonly RatingSum[]): AverageCell {
  const answered = rows.filter((r) => r.count > 0);
  if (answered.length === 0) return { average: null, suppressed: false };
  if (answered.length < K_ANONYMITY_THRESHOLD) return { average: null, suppressed: true };
  const sum = answered.reduce((n, r) => n + r.sum, 0);
  const count = answered.reduce((n, r) => n + r.count, 0);
  return { average: Math.round((sum * 10) / count) / 10, suppressed: false };
}

/**
 * Seçenek dağılımı (saf). Bir seçenek, onu seçen ya da seçmeyen kişi sayısı eşik altındaysa gizlenir
 * (`isCellSuppressed`). Tek seçimli soruda yalnız BİR satır gizli kalırsa değeri diğerlerinden
 * çıkarılabilir; bu yüzden görünenlerin en küçüğü de gizlenir.
 */
export function buildDistribution(rows: readonly AnswerCount[], order: readonly string[]): Distribution {
  const people = new Set(rows.map((r) => r.userId)).size;
  if (people === 0) return { suppressed: false, empty: true, options: [] };
  if (people < K_ANONYMITY_THRESHOLD) return { suppressed: true, empty: false, options: [] };

  const total = rows.reduce((n, r) => n + r.count, 0);
  const cells = order.map((value) => {
    const chosen = rows.filter((r) => r.value === value);
    return {
      value,
      count: chosen.reduce((n, r) => n + r.count, 0),
      suppressed: isCellSuppressed(new Set(chosen.map((r) => r.userId)).size, people),
    };
  });
  if (cells.filter((c) => c.suppressed).length === 1) {
    // Eşitlikte listede sonra gelen gizlenir (sonuç her çağrıda aynı kalsın).
    const smallest = cells.filter((c) => !c.suppressed).reverse().sort((a, b) => a.count - b.count)[0];
    if (smallest) smallest.suppressed = true;
  }
  return {
    suppressed: false,
    empty: false,
    options: cells.map(({ value, count, suppressed }) => ({
      value,
      percent: suppressed ? null : Math.round((count * 100) / total),
      suppressed,
    })),
  };
}

export async function computeEvaluationSummary(tenantId: string): Promise<EvaluationSummary> {
  const completed = { tenantId, status: 'COMPLETED' as const };
  const [completedCount, evaluatedByMenti, evaluatedByMentor, ratings, intents, steps, wanted, concerns] = await Promise.all([
    prisma.meeting.count({ where: completed }),
    prisma.meeting.count({ where: { ...completed, checkIns: { some: { role: 'MENTI' } } } }),
    prisma.meeting.count({ where: { ...completed, checkIns: { some: { role: 'MENTOR' } } } }),
    prisma.meetingCheckIn.groupBy({
      by: ['role', 'userId'],
      where: { tenantId },
      _sum: { overallRating: true, progressRating: true, menteePreparedness: true },
      _count: { overallRating: true, progressRating: true, menteePreparedness: true },
    }),
    prisma.meetingCheckIn.groupBy({ by: ['role', 'userId', 'continueIntent'], where: { tenantId }, _count: { _all: true } }),
    prisma.meetingCheckIn.groupBy({
      by: ['userId', 'stepResult'],
      where: { tenantId, role: 'MENTI', stepResult: { not: null } },
      _count: { _all: true },
    }),
    prisma.meetingCheckIn.groupBy({
      by: ['userId', 'wantedMore'],
      where: { tenantId, role: 'MENTI', wantedMore: { not: null } },
      _count: { _all: true },
    }),
    prisma.meetingCheckIn.groupBy({
      by: ['userId', 'concernTag'],
      where: { tenantId, role: 'MENTOR', concernTag: { not: null } },
      _count: { _all: true },
    }),
  ]);

  const averageOf = (role: EvaluatorRole, field: 'overallRating' | 'progressRating' | 'menteePreparedness') =>
    buildAverage(
      ratings
        .filter((r) => r.role === role)
        .map((r) => ({ userId: r.userId, sum: r._sum[field] ?? 0, count: r._count[field] })),
    );
  const roleSummary = (role: EvaluatorRole) => ({
    overall: averageOf(role, 'overallRating'),
    progress: averageOf(role, 'progressRating'),
    continueIntent: buildDistribution(
      intents
        .filter((r) => r.role === role)
        .map((r) => ({ userId: r.userId, value: r.continueIntent, count: r._count._all })),
      INTENT_ORDER,
    ),
  });

  return {
    minGroupSize: K_ANONYMITY_THRESHOLD,
    meetings: { completed: completedCount, evaluatedByMenti, evaluatedByMentor },
    byRole: { MENTI: roleSummary('MENTI'), MENTOR: roleSummary('MENTOR') },
    menteePreparedness: averageOf('MENTOR', 'menteePreparedness'),
    stepResults: buildDistribution(
      steps.map((r) => ({ userId: r.userId, value: r.stepResult as string, count: r._count._all })),
      STEP_ORDER,
    ),
    wantedMore: buildDistribution(
      wanted.map((r) => ({ userId: r.userId, value: r.wantedMore as string, count: r._count._all })),
      WANTED_ORDER,
    ),
    concerns: buildDistribution(
      concerns.map((r) => ({ userId: r.userId, value: r.concernTag as string, count: r._count._all })),
      CONCERN_ORDER,
    ),
  };
}
