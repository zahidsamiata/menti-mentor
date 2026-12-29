/**
 * Kurum yöneticisi KPI metrikleri — TEK kaynak (F-18).
 *
 * Hem panel (`GET /api/admin/kpi`, JSON) hem dışa aktarım (`GET /api/admin/kpi/export`, CSV)
 * aynı `computeKpiStats` çıktısını kullanır: iki ayrı hesap yazılırsa ekrandaki sayı ile
 * indirilen rapordaki sayı zamanla ayrışır. k-anonimlik de burada, TEK noktada uygulanır
 * (`applyKAnonymity`, V-05) — dışa aktarım panelin göstermediği bir sayıyı gösteremez.
 *
 * Compliance: yalnızca TOPLU (aggregate) sayılar. Kişi düzeyinde satır, ad, e-posta,
 * kişi bazlı puan bu servisten hiçbir zaman dönmez.
 */

import { computePairContinuity, type PairContinuity } from './pairContinuity.service.js';
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { CONFIRMED_HELD_WHERE } from './meetingConfirmation.js';
import { config } from '../config.js';
import { applyKAnonymity, K_ANONYMITY_THRESHOLD } from './mask.js';
import { buildCheckInSuccessRate, CHECKIN_METRICS_CONFIG, type CheckInSuccessRate } from './checkInMetrics.js';
import type { CsvCell } from './csv.js';

export interface KpiNpsPhase {
  phase: number;
  /** Eşik altı ise null (gizli). */
  avgNps: number | null;
  /** Eşik altı ise 0 (gizli) — `suppressed` ile gerçek 0'dan ayırt edilir. */
  sampleSize: number;
  suppressed: boolean;
}

/**
 * AJ-78: bir tamamlama oranı (pay/payda). k-anonimlik PAY ve PAYDA için ayrı ayrı uygulanır:
 * payda eşik altındaysa küçük grupta oran kişiyi ele verir; pay eşik altındaysa ("3 kişiden 1'i")
 * yine 1-2 kişinin durumu okunur. İkisinden biri eşik altında → sayılar 0, yüzde null.
 */
export interface KpiCompletionRate {
  /** Tamamlayan kişi sayısı. Gizliyse 0. */
  completed: number;
  /** Paydadaki kişi sayısı (kurumda aktif mentör + menti üyesi). Gizliyse 0. */
  eligible: number;
  /** Tam sayıya yuvarlı yüzde. Gizliyse null. */
  percent: number | null;
  suppressed: boolean;
}

export interface KpiCompletion {
  /** "Kaydını tamamlayan üye": onaylı (approvalStatus APPROVED) aktif katılımcı / aktif katılımcı. */
  registration: KpiCompletionRate;
  /**
   * Kişilik testini bitiren aktif katılımcı / aktif katılımcı. Big Five açıkken (varsayılan,
   * KARAR-58 A): Big Five profili yazılmış (5 çekirdek senaryo bitmiş) kişi. Kapalıyken eski
   * ölçüt: DISC baskın tipi (discType) dolu.
   */
  personality: KpiCompletionRate;
  /** Kurumda teyitli yapılmış görüşme sayısı (COMPLETED + en az bir değerlendirme; kişi değil olay sayımı — aktif eşleşme gibi gizlenmez). */
  completedMeetings: number;
  /** Ekran "en az N kişi" metnini sabitten kurabilsin diye. */
  minGroupSize: number;
}

/**
 * Tamamlama oranlarının paydası: kurumdaki aktif MENTOR/MENTI üyelikleri (kurum-içi rol,
 * TenantMembership.role — CLAUDE.md "Veri Modeli"). Yönetici üyelikleri katılımcı değildir:
 * kişilik testi ve kayıt akışını yaşamaz, paydaya girerse oranları anlamsız biçimde düşürür/yükseltir.
 */
const COMPLETION_PARTICIPANT_ROLES = ['MENTOR', 'MENTI'] as const;

/** Pay/paydadan k-anonim tamamlama oranı (saf — DB yok). */
export function buildCompletionRate(rawCompleted: number, rawEligible: number): KpiCompletionRate {
  const eligible = applyKAnonymity(rawEligible);
  const completed = applyKAnonymity(rawCompleted);
  if (eligible.suppressed || completed.suppressed) {
    return { completed: 0, eligible: 0, percent: null, suppressed: true };
  }
  return {
    completed: completed.count,
    eligible: eligible.count,
    percent: Math.round((completed.count * 100) / eligible.count),
    suppressed: false,
  };
}

export interface KpiStats {
  totalActiveUsers: number;
  usersByRole: Record<string, number>;
  matching: { activeMatches: number; pendingOptIns: number; rematchPriorityUsers: number };
  feedback: {
    totalFeedbackLogs: number;
    npsByPhase: KpiNpsPhase[];
    /** AJ-38: başarı oranı (%) — check-in'lerden overallRating ≥ 4 payı; eşik altı/veri yoksa null. */
    successRate: number | null;
    /** AJ-38: başarı oranının ayrıntısı (pay/payda, gizlilik, eşikler). */
    successRateDetail: CheckInSuccessRate;
  };
  activeJobListings: number;
  completion: KpiCompletion;
  /** İlk görüşmeden sonra devam eden çiftler (davranıştan; soru sorulmaz). */
  continuity: PairContinuity;
}

export async function computeKpiStats(tenantId: string): Promise<KpiStats> {
  const [
    totalUsers,
    usersByRole,
    activeMatches,
    pendingOptIns,
    totalFeedbackLogs,
    avgNpsByPhase,
    rematchUsers,
    activeJobListings,
    participants,
    approvedParticipants,
    personalityCompletedParticipants,
    completedMeetings,
    checkInTotal,
    checkInPositive,
    continuity,
  ] = await Promise.all([
    // AJ-01: kurum-içi sayım TenantMembership.role üzerinden (CLAUDE.md "Veri Modeli") —
    // User.role değil. Bir kullanıcı bu kurumda farklı, başka kurumda farklı rolde olabilir.
    // Toplam kullanıcı — bu kurumda aktif üyeliği olan, kendisi de aktif kişiler.
    prisma.tenantMembership.count({
      where: { tenantId, isActive: true, user: { isActive: true } },
    }),

    // Rol bazında dağılım (Analytical)
    prisma.tenantMembership.groupBy({
      by: ['role'],
      where: { tenantId, isActive: true, user: { isActive: true } },
      _count: { id: true },
    }),

    // Aktif eşleşmeler — S-08: kaynak `Match` (ilk onaylanan görüşmede açılır, meetingMatch.service).
    // Eskiden APPROVED opt-in sayılıyordu; canlı akış (takvimden randevu) opt-in yazmadığı için hep 0'dı.
    prisma.match.count({
      // Taraflardan biri askıdaysa eşleşme fiilen sürmüyor (retentionMetrics ile aynı kural).
      where: { tenantId, status: 'ACTIVE', mentor: { user: { isActive: true } }, menti: { user: { isActive: true } } },
    }),

    // Bekleyen talep kuyruğu
    prisma.visibilityOptIn.count({
      where: { tenantId, status: 'PENDING' },
    }),

    // Toplam geri bildirim
    prisma.feedbackLog.count({ where: { tenantId } }),

    // Faz bazında ortalama NPS (Analytical)
    prisma.feedbackLog.groupBy({
      by: ['phase'],
      where: { tenantId, npsScore: { not: null } },
      _avg: { npsScore: true },
      _count: { id: true },
    }),

    // Rematch öncelikli kullanıcı sayısı
    prisma.user.count({ where: { tenantId, rematchPriority: true, isActive: true } }),

    // Aktif iş ilanları
    prisma.jobListing.count({ where: { tenantId, isActive: true } }),

    // AJ-78: tamamlama oranları — sorgular üyelikten başlar (AJ-40: db.ts RLS eklentisi üst düzey
    // `user` okumalarına ev kurumunu enjekte eder; misafir üye ancak üyelik tablosundan doğru sayılır).
    // Payda: aktif katılımcı üyeler.
    prisma.tenantMembership.count({ where: participantWhere(tenantId) }),
    // "Kaydını tamamlayan" = onaylı aktif (retentionMetrics.service.ts arz-talep sayımıyla aynı ölçüt).
    prisma.tenantMembership.count({ where: participantWhere(tenantId, { approvalStatus: 'APPROVED' }) }),
    // Kişilik testi tamamlama (PN-19): Big Five açıkken Big Five profili yazılmış kişi (profil yalnız
    // 5 çekirdek bitince yazılır — bigFiveProfileService). Kapalıyken eski ölçüt: baskın DISC tipi
    // (discType dolu). `discAssessmentCompletedAt` KULLANILMAZ: yalnız onay bekleyen (PENDING)
    // kullanıcıda, yönetici bildirimi için dolar — davetle onaylı gelen kullanıcıda hiç dolmaz.
    prisma.tenantMembership.count({ where: participantWhere(tenantId, personalityCompletedFilter()) }),
    // Tamamlanan görüşme — kurum kapsamlı (görüşmenin kendi tenantId'si). Yalnız TEYİTLİ yapılmış
    // görüşme sayılır (meetingConfirmation.ts): kimsenin "yapıldı" demediği COMPLETED kayıt sayılmaz.
    prisma.meeting.count({ where: { tenantId, ...CONFIRMED_HELD_WHERE } }),
    // AJ-38: başarı oranı — görüşme değerlendirmeleri (check-in), kurum kapsamlı.
    prisma.meetingCheckIn.count({ where: { tenantId } }),
    prisma.meetingCheckIn.count({
      where: { tenantId, overallRating: { gte: CHECKIN_METRICS_CONFIG.positiveRatingMin } },
    }),
    computePairContinuity(tenantId),
  ]);

  // V-05 k-anonimlik: eşiğin altındaki yanıta dayanan ortalama gösterilmez (küçük kurumda
  // tek kişinin puanı ortalamadan okunmasın); örnek sayısı da eşik altında 0'a indirgenir.
  const npsByPhase: KpiNpsPhase[] = avgNpsByPhase
    .map((p) => {
      const sample = applyKAnonymity(p._count.id);
      return {
        phase: p.phase,
        avgNps: !sample.suppressed && p._avg.npsScore !== null ? Math.round(p._avg.npsScore) : null,
        sampleSize: sample.count,
        suppressed: sample.suppressed,
      };
    })
    .sort((a, b) => a.phase - b.phase);

  // AJ-38 (KARAR-44 C md.5): "başarı oranı" artık gerçekten bir ORAN — görüşme değerlendirmelerinden
  // (check-in) overallRating ≥ 4 olanların yüzdesi. Eskiden 3. ay NPS ortalamasıydı (KR-07) ve
  // FeedbackLog'un yazıcısı olmadığı için hiç dolmuyordu. NPS ayrı gösterge olarak kalır (npsByPhase).
  const successRateDetail = buildCheckInSuccessRate(checkInPositive, checkInTotal);
  const successRate = successRateDetail.percent;

  return {
    totalActiveUsers: totalUsers,
    usersByRole: Object.fromEntries(usersByRole.map((r) => [r.role, r._count.id])),
    matching: { activeMatches, pendingOptIns, rematchPriorityUsers: rematchUsers },
    feedback: { totalFeedbackLogs, npsByPhase, successRate, successRateDetail },
    activeJobListings,
    completion: {
      registration: buildCompletionRate(approvedParticipants, participants),
      personality: buildCompletionRate(personalityCompletedParticipants, participants),
      completedMeetings,
      minGroupSize: K_ANONYMITY_THRESHOLD,
    },
    continuity,
  };
}

/** "Kişilik testini bitirdi" süzgeci — bayrağa göre Big Five profili ya da eski DISC tipi. */
export function personalityCompletedFilter(): Prisma.UserWhereInput {
  return config.features.bigFiveTestEnabled
    ? { NOT: { bigFiveProfile: { equals: Prisma.AnyNull } } }
    : { discType: { not: null } };
}

/** Kurumdaki aktif katılımcı üyelikleri; `user` koşulu ek süzgeçle (onay, kişilik testi) daraltılabilir. */
function participantWhere(tenantId: string, userFilter: Prisma.UserWhereInput = {}): Prisma.TenantMembershipWhereInput {
  return {
    tenantId,
    isActive: true,
    role: { in: [...COMPLETION_PARTICIPANT_ROLES] },
    user: { isActive: true, ...userFilter },
  };
}

// ─── CSV rapor satırları ──────────────────────────────────────────────────────

/** k-anonimlik ile gizlenen hücrenin CSV'deki işareti — 0 ile karışmasın diye açık metin. */
export const SUPPRESSED_CELL_TEXT = `gizli (<${K_ANONYMITY_THRESHOLD})`;
const SUPPRESSED_NOTE =
  `Gizlilik için en az ${K_ANONYMITY_THRESHOLD} yanıt gerekir; kişilerin puanı tek tek okunamasın diye gösterilmiyor.`;

const SUPPRESSED_GROUP_NOTE =
  `Gizlilik için hem grupta hem tamamlayanlarda en az ${K_ANONYMITY_THRESHOLD} kişi gerekir; kişilerin durumu tek tek okunamasın diye gösterilmiyor.`;
const REGISTRATION_DEFINITION = 'Aktif mentör ve mentilerden hesabı onaylanmış olanlar (onay kullanıcı düzeyindedir — kuruma özel değildir).';
const PERSONALITY_DEFINITION = 'Aktif mentör ve mentilerden kişilik testini bitirenler (Big Five: ilk 5 senaryo).';

export const KPI_CSV_HEADER = ['Bölüm', 'Metrik', 'Değer', 'Açıklama'] as const;

const ROLE_LABELS: Record<string, string> = { ADMIN: 'Yönetici', MENTOR: 'Mentör', MENTI: 'Menti' };
const ROLE_ORDER = ['ADMIN', 'MENTOR', 'MENTI'];

export interface KpiReportMeta {
  tenantName: string;
  generatedAt: Date;
}

/**
 * KPI istatistiklerini rapor satırlarına çevirir (saf — DB yok).
 * Yalnız toplu metrikler; kişi düzeyinde satır YOK.
 */
export function buildKpiReportRows(stats: KpiStats, meta: KpiReportMeta): CsvCell[][] {
  const rows: CsvCell[][] = [[...KPI_CSV_HEADER]];
  const add = (section: string, metric: string, value: CsvCell, note = '') => rows.push([section, metric, value, note]);

  add('Rapor', 'Kurum', meta.tenantName);
  add('Rapor', 'Oluşturulma zamanı (UTC)', meta.generatedAt.toISOString());
  add('Rapor', 'Kapsam', 'Yalnız toplu (aggregate) metrikler', 'Kişi düzeyinde veri içermez.');

  add('Kullanıcılar', 'Toplam aktif kullanıcı', stats.totalActiveUsers);
  const roles = [
    ...ROLE_ORDER.filter((r) => r in stats.usersByRole),
    ...Object.keys(stats.usersByRole).filter((r) => !ROLE_ORDER.includes(r)).sort(),
  ];
  for (const role of roles) {
    add('Kullanıcılar', `Aktif ${ROLE_LABELS[role] ?? role} sayısı`, stats.usersByRole[role] ?? 0);
  }

  add('Eşleşme', 'Aktif eşleşme', stats.matching.activeMatches);
  // Canlı akışın yazmadığı sayaçlar yalnız eski kayıt varsa yazılır: her raporda duran "0" satırı,
  // özellik kullanılmıyor diye okunuyordu.
  const addIfAny = (section: string, metric: string, value: number) => { if (value > 0) add(section, metric, value); };
  addIfAny('Eşleşme', 'Bekleyen eşleşme talebi', stats.matching.pendingOptIns);
  addIfAny('Eşleşme', 'Yeniden eşleşme öncelikli kullanıcı', stats.matching.rematchPriorityUsers);

  addIfAny('Geri bildirim', 'Toplam geri bildirim', stats.feedback.totalFeedbackLogs);
  for (const p of stats.feedback.npsByPhase) {
    if (p.suppressed) {
      add('Geri bildirim', `${p.phase}. ay NPS ortalaması (0-10)`, SUPPRESSED_CELL_TEXT, SUPPRESSED_NOTE);
      add('Geri bildirim', `${p.phase}. ay yanıt sayısı`, SUPPRESSED_CELL_TEXT, SUPPRESSED_NOTE);
    } else {
      add('Geri bildirim', `${p.phase}. ay NPS ortalaması (0-10)`, p.avgNps ?? '', 'Yuvarlanmış ortalama.');
      add('Geri bildirim', `${p.phase}. ay yanıt sayısı`, p.sampleSize);
    }
  }
  // AJ-38: başarı oranı check-in'lerden (overallRating ≥ 4 payı) — tanım açıklama sütununda.
  const success = stats.feedback.successRateDetail;
  add(
    'Geri bildirim',
    'Başarı oranı (%)',
    success.suppressed ? SUPPRESSED_CELL_TEXT : (success.percent ?? ''),
    success.suppressed
      ? SUPPRESSED_NOTE
      : success.percent === null
        ? 'Henüz görüşme değerlendirmesi yok.'
        : `${success.positive}/${success.total} değerlendirme. Görüşme değerlendirmelerinden "değerli" puanı ${success.positiveRatingMin}-5 olanların payı.`,
  );

  addIfAny('İş ilanları', 'Aktif iş ilanı', stats.activeJobListings);

  // AJ-78: tamamlama oranları — gizli hücre NPS'teki gibi açık "gizli" metniyle (0 ile karışmasın).
  const addRate = (metric: string, rate: KpiCompletionRate, definition: string) => {
    if (rate.suppressed) {
      add('Tamamlama', metric, SUPPRESSED_CELL_TEXT, SUPPRESSED_GROUP_NOTE);
    } else {
      add('Tamamlama', metric, rate.percent ?? '', `${rate.completed}/${rate.eligible} kişi. ${definition}`);
    }
  };
  addRate('Kaydını tamamlayan üye (%)', stats.completion.registration, REGISTRATION_DEFINITION);
  addRate('Kişilik testi tamamlama (%)', stats.completion.personality, PERSONALITY_DEFINITION);
  add('Tamamlama', 'Tamamlanan görüşme', stats.completion.completedMeetings);
  const { continuity } = stats;
  add(
    'Devamlılık',
    'İlk görüşmeden sonra devam eden çiftler (%)',
    continuity.percent ?? '',
    continuity.percent === null
      ? `İlk görüşmesinin üzerinden ${continuity.minDaysSinceFirstMeeting} gün geçen çift henüz yok.`
      : `${continuity.continuedPairs}/${continuity.eligiblePairs} çift. İlk görüşmesinin üzerinden en az ${continuity.minDaysSinceFirstMeeting} gün geçenlerden yeniden görüşen ya da onaylı görüşmesi olanlar.`,
  );
  return rows;
}

/** `kpi-raporu-<kurum-slug>-<YYYY-MM-DD>.csv` — slug başlığa güvenle girsin diye süzülür. */
export function kpiReportFileName(tenantSlug: string, date: Date): string {
  const safeSlug = tenantSlug.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'kurum';
  return `kpi-raporu-${safeSlug}-${date.toISOString().slice(0, 10)}.csv`;
}
