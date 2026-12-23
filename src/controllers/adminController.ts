/**
 * Admin Panel Controller (Sprint 8+)
 *
 * Compliance Note: Tüm KPI endpoint'leri yalnızca aggregate veri döndürür.
 * Satır seviyesinde PII içeren alanlar (fullName, email, discVector vb.)
 * bu endpoint'lerden hiçbir zaman döndürülmez.
 */

import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { mentorsWithEnoughRatings, NEUTRAL_QUALITY_MULTIPLIER } from '../services/scoring.js';
import { prisma } from '../db.js';
import { computeKpiStats, buildKpiReportRows, kpiReportFileName } from '../services/kpiReport.service.js';
import { computeMentiNeedsDistribution } from '../services/mentiNeedsDistribution.service.js';
import { toCsv } from '../services/csv.js';
import { logger } from '../services/logger.js';
import { ensureMembershipSafe, getActiveMembershipRole } from '../services/membership.js';
import { recordRoleChange, ROLE_HISTORY_LIMIT } from '../services/roleHistory.js';
import { notifyRematchRequested } from '../services/notificationService.js';
import { sendUserApprovalNotification } from '../services/emailService.js';
import { generateSuggestions } from '../services/coachingSuggestions.js';
import { computePairSignalFromCheckIns, PAIR_SIGNAL_CONFIG } from '../services/pairSignal.service.js';
import { CONFIRMED_HELD_WHERE } from '../services/meetingConfirmation.js';
import {
  getPendingAdjustment,
  applyPendingAdjustment,
  rejectPendingAdjustment,
  getAlgorithmWeights,
  getLastWeightChange,
  validateManualWeights,
  setManualWeights,
  WEIGHT_CHANGE_AUDIT_MESSAGE,
} from '../services/algorithmTuner.js';
import { computeHealthMetrics } from '../services/retentionMetrics.service.js';
import { findTenantMember } from '../services/tenantMember.js';
import { discLettersFromVector } from '../services/discLetters.js';
import { config } from '../config.js';
import { parseBigFiveProfile } from '../services/bigFiveProfileService.js';
import { wasRecentlyNudged, sendNudge, NUDGE_COOLDOWN_HOURS } from '../services/nudgeService.js';
import { validateRequest } from '../middleware/validate.js';
import { USER_APPROVAL_SELECT } from '../utils/userSelect.js';
import { rejectIfTenantUnverified } from '../services/tenantVerificationGate.js';

// ─── KPI Dashboard ────────────────────────────────────────────────────────────

/**
 * GET /api/admin/kpi
 * Compliance: Yalnızca aggregate istatistikler — PII içermez.
 */
export async function getKpiDashboard(req: RequestWithTenant, res: Response) {
  const tenantId = req.tenant.tenantId;
  // F-18: hesap tek kaynakta (kpiReport.service) — CSV dışa aktarımı aynı sayıları üretir.
  // AJ-89: mentilerin S1 ihtiyaç dağılımı — yalnız toplu, k-anonim (§10.3); kurum yalnız req.tenant'tan.
  const [stats, mentiNeeds] = await Promise.all([
    computeKpiStats(tenantId),
    computeMentiNeedsDistribution(tenantId),
  ]);

  return res.json({
    tenantId,
    generatedAt: new Date().toISOString(),
    compliance: 'aggregate-only — no PII',
    stats: {
      totalActiveUsers: stats.totalActiveUsers,
      usersByRole: stats.usersByRole,
      matching: stats.matching,
      feedback: {
        totalFeedbackLogs: stats.feedback.totalFeedbackLogs,
        avgNpsByPhase: Object.fromEntries(
          stats.feedback.npsByPhase.map((p) => [`phase${p.phase}`, { avgNps: p.avgNps, sampleSize: p.sampleSize }]),
        ),
        successRate: stats.feedback.successRate,
        // AJ-38: başarı oranının pay/paydası + gizlilik durumu (ekran açıklama metni için).
        successRateDetail: stats.feedback.successRateDetail,
      },
      activeJobListings: stats.activeJobListings,
      // AJ-78: kayıt/kişilik testi tamamlama oranları (pay VE payda k-anonim) + tamamlanan görüşme.
      completion: stats.completion,
      mentiNeeds,
    },
  });
}

/**
 * GET /api/admin/kpi/export — KPI raporu CSV (F-18, G4-30).
 * Panelle AYNI toplu metrikler (computeKpiStats, k-anonimlik dahil); kişi düzeyinde satır yok.
 * Tenant yalnız `req.tenant`'tan (istemci parametresinden değil). Denetim izi bırakır (PII yok).
 */
export async function exportKpiReport(req: RequestWithTenant, res: Response) {
  const tenantId = req.tenant.tenantId;
  const now = new Date();

  const [stats, tenant] = await Promise.all([
    computeKpiStats(tenantId),
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, displayName: true, name: true } }),
  ]);
  if (!tenant) return res.status(404).json({ error: 'KURUM_BULUNAMADI', message: 'Kurum bulunamadı.' });

  const csv = toCsv(buildKpiReportRows(stats, { tenantName: tenant.displayName || tenant.name, generatedAt: now }));

  // await: denetim kaydı dosya teslim edilmeden yazılsın (logger hata fırlatmaz, akışı kesmez).
  await logger.info('AUDIT', 'KPI raporu dışa aktarıldı', {
    actorId: req.auth?.userId,
    tenantId,
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${kpiReportFileName(tenant.slug, now)}"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.send(csv);
}

// ─── Sağlık / Retention Metrikleri (S2: "kimse kaynıyor mu") ──────────────────

const HealthMetricsQuerySchema = z.object({
  passiveDays: z.coerce.number().int().min(1).max(365).optional(),
  staleDays: z.coerce.number().int().min(1).max(365).optional(),
});

/**
 * GET /api/admin/health-metrics
 * Mentörsüz menti + ölü eşleşme + pasif üye + arz-talep dengesi. Admin-only + tenant-scoped.
 * Drill-down için sayı + sınırlı kişi listesi döner (ad/rol/zaman damgası). Ham DISC/email DÖNMEZ.
 * Eşikler opsiyonel query ile ayarlanabilir (passiveDays, staleDays); makul default'lar serviste.
 */
export async function getHealthMetrics(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(HealthMetricsQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const metrics = await computeHealthMetrics(req.tenant.tenantId, {
    passiveDays: parsed.data.passiveDays,
    staleMatchDays: parsed.data.staleDays,
  });

  return res.json({
    tenantId: req.tenant.tenantId,
    generatedAt: new Date().toISOString(),
    ...metrics,
  });
}

// ─── Dürtme (Nudge): yönetici pasif üye / ölü eşleşmeye elle hatırlatma ────────

const NudgeSchema = z.object({
  kind: z.enum(['PASSIVE', 'DEAD_MATCH', 'GENERIC']).optional().default('GENERIC'),
  message: z.string().trim().max(300).optional(),
});

/**
 * POST /api/admin/users/:id/nudge
 * Yönetici, kendi tenant'ındaki bir üyeye (MENTOR/MENTI) re-engagement hatırlatması gönderir.
 * Güvenlik: tenant-scoped + ADMIN (route middleware) + spam limiti (24s) + denetim logu.
 * Yanıt: 200 `{ delivered: true, … }` · e-posta gönderilemezse 502 `{ error: 'EPOSTA_GONDERILEMEDI', delivered: false }`.
 * Ham PII log'a yazılmaz. Otomatik toplu dürtme KAPSAM DIŞI (KVKK/rıza — bkz. nudgeService notu).
 */
export async function nudgeUser(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const parsed = validateRequest(NudgeSchema, req.body ?? {}, res);
  if (!parsed.success) return parsed.response;

  const targetId = req.params['id'] as string;
  const tenantId = req.tenant.tenantId;

  // Tenant izolasyonu: hedef bu kurumda AKTİF üyeliği olan kişi olmalı. AJ-56: üyelikten aranır —
  // ev-sahibi kurumu başka olan (misafir) üye de bu kurumun üyesidir; hatırlatma bu kuruma özgü bir
  // işlemdir (kişi-genel alan yazmaz). Rol kontrolü bu kurumdaki üyelik rolüyle yapılır.
  const member = await findTenantMember(tenantId, targetId, { id: true, email: true, fullName: true, isActive: true });
  const target = member?.user;
  if (!member || !target || !target.isActive) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Üye bulunamadı.' });
  }
  if (target.id === req.auth.userId) {
    return res.status(400).json({ error: 'GECERSIZ_HEDEF', message: 'Kendinize hatırlatma gönderemezsiniz.' });
  }
  if (member.memberRole === 'ADMIN') {
    return res.status(400).json({ error: 'GECERSIZ_HEDEF', message: 'Yalnızca mentör/menti üyelere hatırlatma gönderilebilir.' });
  }

  // Spam limiti: aynı üyeye 24 saatte bir.
  if (await wasRecentlyNudged(tenantId, target.id)) {
    return res.status(429).json({
      error: 'DURTME_LIMITI',
      message: `Bu üyeye son ${NUDGE_COOLDOWN_HOURS} saatte zaten hatırlatma gönderildi.`,
    });
  }

  const tenantRecord = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, displayName: true } });
  const tenantName = tenantRecord?.displayName ?? tenantRecord?.name ?? 'Mentörlük Programı';

  const delivered = await sendNudge({
    tenantId,
    targetUserId: target.id,
    targetEmail: target.email,
    targetName: target.fullName,
    byUserId: req.auth.userId,
    tenantName,
    kind: parsed.data.kind,
    message: parsed.data.message,
  });

  // GUV: e-posta gitmediyse başarı DÖNMEZ (eskiden sonuç yok sayılıp "gönderildi" gösteriliyordu).
  // 502: istek geçerli, dış e-posta sunucusu teslim etmedi. Limit harcanmaz (nudgeService).
  if (!delivered) {
    return res.status(502).json({
      error: 'EPOSTA_GONDERILEMEDI',
      message: 'Mesaj gönderilemedi — e-posta sunucusu yanıt vermedi.',
      delivered: false,
    });
  }

  return res.json({ ok: true, delivered: true, targetUserId: target.id, sentAt: new Date().toISOString() });
}

// ─── Kullanıcı Listesi (Admin) ────────────────────────────────────────────────

const AdminUserListSchema = z.object({
  role: z.enum(['ADMIN', 'MENTOR', 'MENTI']).optional(),
  isActive: z.string().optional().transform((v) => (v === undefined ? undefined : v !== 'false')),
  rematchOnly: z.string().optional().transform((v) => v === 'true'),
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
  // AJ-106: ada göre arama — seçim listeleri (ör. Çifti Engelle paneli) yalnız ilk sayfayı değil
  // kurumdaki TÜM eşleşen üyeleri bulabilsin. Yalnız fullName üzerinde (e-posta aranmaz).
  search: z.string().trim().min(1).max(100).optional(),
});

/** AJ-40: konuk üyede (ev-sahibi kurumu başka) gizlenen, başka kurum yöneticisinin kararı olan alanlar. */
const FOREIGN_MEMBER_DECISION_MASK = {
  approvedBy: null, approvedAt: null, rejectedBy: null, rejectedAt: null, rejectionReason: null,
  rematchPriority: false, rematchCount: 0,
} as const;

/**
 * GET /api/admin/users
 * Compliance: discVector, selfProfile, temperamentJson hariç tutulur.
 */
export async function adminListUsers(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(AdminUserListSchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const { role, isActive, rematchOnly, approvalStatus, page, pageSize, search } = parsed.data;
  const skip = (page - 1) * pageSize;

  // AJ-40: liste/filtre/toplam BU kurumun üyeliğinden (TenantMembership.role, CLAUDE.md "Veri
  // Modeli") — User.role/home tenant değil. Sorgu üyelik tablosundan başlar: prisma RLS eklentisi
  // (db.ts) üst-düzey `user` okumalarına User.tenantId (home tenant) enjekte eder, bu yüzden başka
  // kurumda home'u olan üye `prisma.user` ile hiç bulunamaz. Rol filtresi ve gösterilen rol bu
  // kurumdaki üyelik rolüdür. "Pasif" filtresi User.isActive ile çalışır.
  // TT-05: hesabını kapatan (KVKK anonimleştirme) üyenin TÜM üyelikleri pasife alınır — havuzda
  // "[Silinmiş Kullanıcı]" kartı ve KPI'dan farklı toplam (32 ≠ 31) çıkmasın diye üyelik aktif olmalı.
  // Yönetici askısı yalnız User.isActive'i düşürür (üyelik aktif kalır) → "Pasif" filtresi etkilenmez.
  const where = {
    tenantId: req.tenant.tenantId,
    isActive: true,
    ...(role !== undefined && { role }),
    user: {
      ...(isActive !== undefined && { isActive }),
      // Rematch önceliği ev-sahibi kurum yöneticisinin kararıdır (User düzeyi) — konuk üye bu
      // filtreye girmez; aksi hâlde başka kurumun kararı filtre üzerinden sızar (aşağıda maskelenir).
      ...(rematchOnly && { rematchPriority: true, tenantId: req.tenant.tenantId }),
      ...(approvalStatus !== undefined && { approvalStatus }),
      ...(search !== undefined && { fullName: { contains: search, mode: 'insensitive' as const } }),
    },
  };

  const [membershipRows, total] = await Promise.all([
    prisma.tenantMembership.findMany({
      where,
      select: {
        role: true,
        user: {
          select: {
            id: true, tenantId: true, email: true, fullName: true, isActive: true,
            sectorTags: true, discType: true, skills: true,
            // #12: DISC çoklu-harf gösterimi (KARAR 1) — vektör yalnız harfi TÜRETMEK için çekilir,
            // ham vektör response'a KONMAZ (aşağıda base map'te çıkarılır). Admin havuz kartı harfi gösterir.
            discVector: true,
            // PN-19: Big Five profili yalnız "kişilik testi tamamlandı mı" bayrağını TÜRETMEK için
            // çekilir; ham profil response'a KONMAZ (aşağıda base map'te çıkarılır).
            bigFiveProfile: true,
            rematchPriority: true, rematchCount: true,
            needsOrientation: true, approvalStatus: true, createdAt: true,
            avatarUrl: true, // Kart/havuz gösterimi — public profil görseli (PII değil)
            // İş 2/3: onay/red denetim izi + gerekçe (yalnız admin listesi; audit — meşru yönetim verisi).
            approvedBy: true, approvedAt: true, rejectedBy: true, rejectedAt: true, rejectionReason: true,
            // Sertifika rozeti (KARAR 4, kişi-geneli — PO kararı). Sertifika kişi bazında geneldir:
            // kişi HERHANGİ bir kurumda sertifikalıysa sertifikalı sayılır (kurum farkı gözetilmez).
            // isCertified yalnız TenantMembership'te tutulur (UserProfile.isCertified bakımsız), bu
            // yüzden tüm üyelikler üzerinden türetilir. Kalite/güven göstergesi — Analytical, PII değil.
            memberships: {
              where: { isCertified: true },
              select: { id: true },
              take: 1,
            },
          },
        },
      },
      orderBy: { user: { createdAt: 'desc' } },
      take: pageSize,
      skip,
    }),
    prisma.tenantMembership.count({ where }),
  ]);
  // Ev-sahibi kurumu başka olan (konuk) üyede User düzeyindeki yönetici-kararı alanları o kurumun
  // yöneticisine aittir → bu kurumun yöneticisine DÖNMEZ (kurum izolasyonu). approvalStatus kalır:
  // hesabın her kurumdaki erişimini belirleyen etkin durumdur (membershipAccess.ts), karar izi değildir.
  const rows = membershipRows.map(({ role: memberRole, user: { tenantId: homeTenantId, ...user } }) => ({
    ...user,
    role: memberRole,
    // KARAR-133 A: konuk üyede kişi-genel işlemler (onay/ret/rol/yeniden eşleştirme/askı) ekranda
    // gizlenir ve "Bu kişi başka kurumda yönetiliyor" notu gösterilir. Hangi kurum olduğu DÖNMEZ.
    isGuest: homeTenantId !== req.tenant.tenantId,
    ...(homeTenantId !== req.tenant.tenantId && FOREIGN_MEMBER_DECISION_MASK),
  }));

  // Kişi-geneli sertifika: herhangi bir kurumda sertifikalıysa true (üyelik dizisi response'a sızmaz).
  // #12: discVector'dan DISC harf dizgesi türetilir; ham vektör response'tan ÇIKARILIR (destructure ile
  // dışarıda bırakılır → yalnız türetilmiş discLetters gider, KARAR 5/PII ile uyumlu).
  // PN-19: Big Five açıkken (varsayılan) havuz/bekleme odası DISC harfi yerine "kişilik testi
  // tamamlandı mı" gösterir — Big Five profili (5 çekirdek senaryo) varsa tamam; eski DISC tipi
  // sayılmaz (KARAR-58 A: herkes yeni testten geçer). Kapalıyken eski ölçüt: DISC tipi dolu.
  const bigFive = config.features.bigFiveTestEnabled;
  const base = rows.map(({ memberships, discVector, bigFiveProfile, ...rest }) => ({
    ...rest,
    isCertified: memberships.length > 0,
    discLetters: discLettersFromVector(discVector),
    personalityModel: bigFive ? ('BIG_FIVE' as const) : ('DISC' as const),
    personalityComplete: bigFive ? parseBigFiveProfile(bigFiveProfile) !== null : rest.discType !== null,
  }));

  // İş 2: onaylayan/reddeden yönetici ADI. Tek sorgu (N+1 yok), TENANT-SCOPED (çapraz-tenant
  // isim sızmaz), yalnız fullName (minimum PII). Çözülemezse null → FE "bir yönetici" fallback.
  const adminIds = [
    ...new Set(base.flatMap((u) => [u.approvedBy, u.rejectedBy]).filter((id): id is string => !!id)),
  ];
  const nameById = new Map<string, string>();
  if (adminIds.length > 0) {
    // AJ-56: üyelikten — ev-sahibi kurumu başka olan (misafir) yöneticinin adı da çözülür; kurum
    // filtresi üyelik satırında (yalnız bu kurumun üyeleri → çapraz-kurum isim sızmaz).
    const admins = await prisma.tenantMembership.findMany({
      where: { tenantId: req.tenant.tenantId, userId: { in: adminIds } },
      select: { user: { select: { id: true, fullName: true } } },
    });
    for (const { user: a } of admins) nameById.set(a.id, a.fullName);
  }

  // #7 Aşama 1: Kişi-bazlı KALİTE PUANI (qualityMultiplier) — YALNIZ yönetici görür (KVKK, §5:
  // KARAR 5 ruhu — feedback vereni koru, kişi kendi puanını görmez). Kaynak: bu tenant'ın
  // TenantMembership kaydı (kurum-içi kalite; feedbackController event-driven olarak yazar).
  // Tek batch sorgu (N+1 yok), TENANT-SCOPED (çapraz-tenant puan sızmaz). Üyeliği olmayan → null.
  // #34: Aynı batch'te ÖĞRENME YOLCULUĞU tamamlanma anı (learningJourneyCompletedAt) de çekilir —
  // platform admin'de zaten görünür (platformTenantController); STK yöneticisi de havuzda görsün
  // (retention göstergesi). Kaynak yine TenantMembership (rol-bazlı yolculuk anı), tenant-scoped.
  const userIds = base.map((u) => u.id);
  const qualityByUser = new Map<string, number>();
  const journeyByUser = new Map<string, Date>();
  if (userIds.length > 0) {
    const memberships = await prisma.tenantMembership.findMany({
      where:  { tenantId: req.tenant.tenantId, userId: { in: userIds } },
      select: { userId: true, qualityMultiplier: true, learningJourneyCompletedAt: true },
    });
    // Nötr başlangıç değeri (1.0) "3.0 / 5" diye okunur; yeterli değerlendirme yoksa puan YOK sayılır.
    const neutralIds = memberships.filter((m) => m.qualityMultiplier === NEUTRAL_QUALITY_MULTIPLIER).map((m) => m.userId);
    const rated = await mentorsWithEnoughRatings(neutralIds);
    for (const m of memberships) {
      if (m.qualityMultiplier !== NEUTRAL_QUALITY_MULTIPLIER || rated.has(m.userId)) {
        qualityByUser.set(m.userId, m.qualityMultiplier);
      }
      if (m.learningJourneyCompletedAt) journeyByUser.set(m.userId, m.learningJourneyCompletedAt);
    }
  }

  const items = base.map((u) => ({
    ...u,
    approvedByName: u.approvedBy ? nameById.get(u.approvedBy) ?? null : null,
    rejectedByName: u.rejectedBy ? nameById.get(u.rejectedBy) ?? null : null,
    // Ham çarpan (0.8–1.2, nötr 1.0). FE yöneticiye anlaşılır biçime çevirir (5 üzerinden puan).
    qualityMultiplier: qualityByUser.get(u.id) ?? null,
    // #34: null = yolculuk henüz tamamlanmadı → FE "—" gösterir. Analytical (PII değil), yönetici-görünür.
    learningJourneyCompletedAt: journeyByUser.get(u.id) ?? null,
  }));

  return res.json({ items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
}

// ─── Eşleşme Listesi (Admin) — A1 ─────────────────────────────────────────────

const AdminMatchListSchema = z.object({
  status: z.enum(['ACTIVE', 'COMPLETED', 'EARLY_EXIT', 'DISSOLVED']).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
});

/**
 * GET /api/admin/matches — kurumdaki mentör-menti eşleşmeleri (persist edilmiş Match kayıtları).
 * GÜVENLİK: tenant izolasyonu (where.tenantId), admin-only (adminRoutes). KVKK: yalnızca ad + arketip
 * + skor gösterilir; ham discVector/email DÖNMEZ.
 */
export async function adminListMatches(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(AdminMatchListSchema, req.query, res);
  if (!parsed.success) return parsed.response;
  const { status, page, pageSize } = parsed.data;
  const skip = (page - 1) * pageSize;

  const where = {
    tenantId: req.tenant.tenantId, // KATMAN 3 — tenant izolasyonu
    ...(status !== undefined && { status }),
  };

  const [rows, total] = await Promise.all([
    prisma.match.findMany({
      where,
      select: {
        id: true,
        predictedScore: true, sectorScore: true, characterScore: true,
        mentorArchetype: true, mentiArchetype: true, status: true, createdAt: true,
        mentor: { select: { user: { select: { fullName: true } } } },
        menti: { select: { user: { select: { fullName: true } } } },
        // Teyitli yapılmış görüşme sayısı (PO 2026-12-21) — iptal/bekleyen/teyitsiz görüşme sayılmaz.
        _count: { select: { meetings: { where: CONFIRMED_HELD_WHERE } } },
      },
      orderBy: { createdAt: 'desc' },
      take: pageSize,
      skip,
    }),
    prisma.match.count({ where }),
  ]);

  // #7 Aşama 1: her eşleşme (çift) için RİSK SİNYALİ — yönetici ilişki sağlığını TOPLU görür
  // (KARAR: yönetici herkesi tek tek arayamaz → metrikten izler). Çiftin son N tamamlanmış
  // görüşmesindeki check-in'lerden türetilir (pairSignal.service — eşik tek yerde, DRY).
  // Tek batch sorgu (N+1 yok), TENANT-SCOPED. Kişi kendi sinyalini GÖRMEZ (yalnız admin listesi).
  const matchIds = rows.map((m) => m.id);
  const signalByMatch = new Map<string, ReturnType<typeof computePairSignalFromCheckIns>>();
  if (matchIds.length > 0) {
    const meetings = await prisma.meeting.findMany({
      where:   { tenantId: req.tenant.tenantId, matchId: { in: matchIds }, status: 'COMPLETED' },
      orderBy: { startsAt: 'desc' },
      select:  { matchId: true, checkIns: { select: { overallRating: true, continueIntent: true } } },
    });
    // matchId → son N görüşmenin check-in'leri (görüşmeler startsAt desc; her match için ilk N alınır).
    const checkInsByMatch = new Map<string, { overallRating: number; continueIntent: string }[]>();
    const meetingSeen = new Map<string, number>();
    for (const mt of meetings) {
      if (!mt.matchId) continue;
      const seen = meetingSeen.get(mt.matchId) ?? 0;
      if (seen >= PAIR_SIGNAL_CONFIG.recentMeetingsWindow) continue;
      meetingSeen.set(mt.matchId, seen + 1);
      const list = checkInsByMatch.get(mt.matchId) ?? [];
      list.push(...mt.checkIns);
      checkInsByMatch.set(mt.matchId, list);
    }
    for (const [mid, checkIns] of checkInsByMatch) {
      signalByMatch.set(mid, computePairSignalFromCheckIns(checkIns));
    }
  }

  const items = rows.map((m) => {
    const sig = signalByMatch.get(m.id);
    return {
      id: m.id,
      mentorName: m.mentor.user.fullName,
      mentiName: m.menti.user.fullName,
      predictedScore: m.predictedScore,
      sectorScore: m.sectorScore,
      characterScore: m.characterScore,
      mentorArchetype: m.mentorArchetype,
      mentiArchetype: m.mentiArchetype,
      status: m.status,
      meetingCount: m._count.meetings,
      createdAt: m.createdAt,
      // Risk sinyali: veri yoksa INSUFFICIENT_DATA (FE "—" gösterir). Yalnız admin görür.
      riskSignal:  sig?.signal ?? 'INSUFFICIENT_DATA',
      riskReasons: sig?.reasons ?? [],
    };
  });

  void logger.info('SYSTEM', 'Admin: Eşleşme listesi görüntülendi', { tenantId: req.tenant.tenantId }); // KATMAN 9
  return res.json({ items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
}

// ─── Mentör Sertifika Sonuçları (Admin) — A4 ──────────────────────────────────

const AdminCertResultsSchema = z.object({
  status: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'CERTIFIED', 'FAILED', 'COOLDOWN']).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
});

/**
 * GET /api/admin/mentors/certification-results — mentörlerin sertifika durumu/skoru/deneme sayısı.
 * GÜVENLİK: tenant izolasyonu (where.tenantId), admin-only. certScore yalnızca admin görür.
 * Kaynak: TenantMembership (kurum-içi rol/sertifika kaynağı).
 */
export async function adminListCertResults(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(AdminCertResultsSchema, req.query, res);
  if (!parsed.success) return parsed.response;
  const { status, page, pageSize } = parsed.data;
  const skip = (page - 1) * pageSize;

  const where = {
    tenantId: req.tenant.tenantId, // KATMAN 3 — tenant izolasyonu
    role: 'MENTOR' as const,
    isActive: true,
    ...(status !== undefined && { certificationStatus: status }),
  };

  const [rows, total] = await Promise.all([
    prisma.tenantMembership.findMany({
      where,
      select: {
        userId: true,
        isCertified: true, certificationStatus: true, certScore: true,
        certAttempts: true, certifiedAt: true, cooldownUntil: true,
        user: { select: { fullName: true } },
      },
      orderBy: [{ certifiedAt: 'desc' }],
      take: pageSize,
      skip,
    }),
    prisma.tenantMembership.count({ where }),
  ]);

  const items = rows.map((m) => ({
    userId: m.userId,
    fullName: m.user.fullName,
    isCertified: m.isCertified,
    certificationStatus: m.certificationStatus,
    certScore: m.certScore,
    certAttempts: m.certAttempts,
    certifiedAt: m.certifiedAt,
    cooldownUntil: m.cooldownUntil,
  }));

  void logger.info('SYSTEM', 'Admin: Sertifika sonuçları görüntülendi', { tenantId: req.tenant.tenantId }); // KATMAN 9
  return res.json({ items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
}

// ─── Rematch Talebi ───────────────────────────────────────────────────────────

const RematchSchema = z.object({
  reason: z.string().max(500).optional(),
});

/**
 * POST /api/admin/users/:id/rematch
 * Kullanıcıyı rematch öncelik kuyruğuna alır.
 * Mevcut APPROVED VisibilityOptIn'ler PENDING'e döndürülür.
 */
export async function triggerRematch(req: RequestWithTenant, res: Response) {
  const userId = req.params['id'] as string;

  const parsed = validateRequest(RematchSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId: req.tenant.tenantId, isActive: true },
    select: { id: true },
  });
  if (!user) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }

  const result = await prisma.$transaction(async (tx) => {
    // APPROVED opt-in'leri PENDING'e al (yeniden eşleştirme akışı)
    const resetCount = await tx.visibilityOptIn.updateMany({
      where: {
        OR: [
          { mentorId: userId, initiatedBy: 'MENTOR', status: 'APPROVED' },
          { mentiId: userId, status: 'APPROVED' },
        ],
      },
      data: { status: 'PENDING' },
    });

    // Kullanıcı bayraklarını güncelle
    const updated = await tx.user.update({
      where: { id: userId },
      data: {
        rematchPriority: true,
        rematchCount: { increment: 1 },
      },
      select: { id: true, rematchCount: true },
    });

    return { updated, resetOptIns: resetCount.count };
  });

  void logger.info('SYSTEM', 'Admin: Rematch tetiklendi', {
    userId,
    tenantId: req.tenant.tenantId,
    rematchCount: result.updated.rematchCount,
    reason: parsed.data.reason,
  });

  // Bildirimi gönder (stub)
  void notifyRematchRequested(userId, req.tenant.tenantId);

  return res.json({
    message: 'Rematch öncelik kuyruğuna alındı.',
    userId,
    rematchCount: result.updated.rematchCount,
    optInsReset: result.resetOptIns,
  });
}

// ─── Double Opt-In Onay ───────────────────────────────────────────────────────

/**
 * POST /api/admin/visibility-optin/:optInId/confirm
 * Admin, çift taraflı onayı manuel olarak tamamlar.
 */
/** Bekleyen görünürlük onayı listesinin üst sınırı — pilot ölçeğinde fazlası beklenmez. */
const PENDING_OPTIN_LIST_LIMIT = 100;

/**
 * GET /api/admin/visibility-optins — KARAR-16 B: yöneticinin onay bekleyen görünürlük kayıtları.
 * Yalnız kendi kurumu (tenantId), yalnız PENDING. Taraflar ad düzeyinde döner; buzkıran /
 * talep mesajı (kişiler arası yazışma) DÖNMEZ.
 */
export async function listPendingOptIns(req: RequestWithTenant, res: Response) {
  const items = await prisma.visibilityOptIn.findMany({
    where: { tenantId: req.tenant.tenantId, status: 'PENDING' },
    select: {
      id: true,
      createdAt: true,
      initiatedBy: true,
      mentor: { select: { id: true, fullName: true } },
      menti:  { select: { id: true, fullName: true } },
    },
    orderBy: { createdAt: 'asc' },
    take: PENDING_OPTIN_LIST_LIMIT,
  });
  return res.json({ items });
}

export async function confirmDoubleOptIn(req: RequestWithTenant, res: Response) {
  const optInId = req.params['optInId'] as string;

  const optIn = await prisma.visibilityOptIn.findFirst({
    where: { id: optInId, tenantId: req.tenant.tenantId },
    select: { id: true, status: true, mentorId: true, mentiId: true },
  });

  if (!optIn) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Opt-in kaydı bulunamadı.' });
  }

  if (optIn.status === 'APPROVED') {
    return res.status(409).json({ error: 'ZATEN_ONAYLANDI', message: 'Bu opt-in zaten onaylandı.' });
  }

  await prisma.visibilityOptIn.update({
    where: { id: optInId },
    data: { status: 'APPROVED' },
  });

  void logger.info('SYSTEM', 'Admin: Double opt-in manuel olarak onaylandı', {
    optInId,
    tenantId: req.tenant.tenantId,
  });

  return res.json({ message: 'Opt-in onaylandı.', optInId, status: 'APPROVED' });
}

// ─── Kullanıcı Onay / Red ─────────────────────────────────────────────────────

/**
 * POST /api/admin/users/:id/approve
 * PENDING kullanıcıyı onaylar; eşleşme havuzuna dahil eder.
 */
export async function approveUser(req: RequestWithTenant, res: Response) {
  const userId = req.params['id'] as string;
  // B-06: onaysız kurumda üye onayı / rol ataması yok (davet/kayıt kapısıyla aynı kural).
  if (await rejectIfTenantUnverified(req.tenant.tenantId, res)) return;

  if (userId === req.auth?.userId) {
    return res.status(403).json({ error: 'KENDINI_ONAYLA_YASAK', message: 'Kendi hesabınızı kendiniz onaylayamazsınız.' });
  }

  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId: req.tenant.tenantId },
    select: USER_APPROVAL_SELECT,
  });
  if (!user) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }
  if (user.approvalStatus === 'APPROVED') {
    return res.status(409).json({ error: 'ZATEN_ONAYLANDI', message: 'Kullanıcı zaten onaylı.' });
  }

  await prisma.user.update({
    where: { id: userId },
    // İş 2: onaylayan yönetici + zaman kaydı. Onay = temiz sayfa → eski red izi/gerekçesi temizlenir.
    data: {
      approvalStatus: 'APPROVED',
      // KR-20: red hesabı pasife alır (rejectUser); onay bunu geri almazsa "onaylı" kişi giriş yapamaz.
      // Yalnız reddedilmişte: bekleyen ama askıya alınmış üyenin askısı onayla kalkmaz.
      ...(user.approvalStatus === 'REJECTED' && { isActive: true }),
      approvedBy: req.auth?.userId ?? null,
      approvedAt: new Date(),
      rejectedBy: null,
      rejectedAt: null,
      rejectionReason: null,
    },
  });

  void logger.info('SYSTEM', 'Admin: Kullanıcı onaylandı', { userId, tenantId: req.tenant.tenantId });
  void sendUserApprovalNotification({ toEmail: user.email, userName: user.fullName, approved: true });

  return res.json({ message: 'Kullanıcı onaylandı.', userId, approvalStatus: 'APPROVED' });
}

// ─── Düzeltme Talebi ──────────────────────────────────────────────────────────

const CorrectionSchema = z.object({
  feedbackNote: z.string().min(10, 'Geri bildirim notu en az 10 karakter olmalı').max(500),
});

/**
 * POST /api/admin/users/:id/request-correction
 *
 * Kullanıcıyı PENDING durumunda bırakır; belirtilen geri bildirim notu ile
 * e-posta bildirimi gönderir. Profil düzeltmesi talep edilen durumlarda kullanılır.
 */
export async function requestCorrection(req: RequestWithTenant, res: Response) {
  const userId = req.params['id'] as string;

  const parsed = validateRequest(CorrectionSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId: req.tenant.tenantId },
    select: USER_APPROVAL_SELECT,
  });

  if (!user) return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  if (user.approvalStatus === 'APPROVED') {
    return res.status(409).json({ error: 'ZATEN_ONAYLANDI', message: 'Onaylanmış kullanıcıya düzeltme isteği gönderilemez.' });
  }

  // İş 3 P1: gerekçe/düzeltme notunu kalıcı kaydet (önceden yalnız e-postayla gidiyordu).
  // Kullanıcı PENDING kalır; rejectionReason "yöneticinin istediği düzeltme" olarak saklanır.
  await prisma.user.update({
    where: { id: userId },
    data: { rejectionReason: parsed.data.feedbackNote },
  });

  void logger.info('SYSTEM', 'Admin: Düzeltme talebi gönderildi', {
    userId,
    tenantId: req.tenant.tenantId,
    noteLength: parsed.data.feedbackNote.length,
  });

  // Düzeltme notlu özel e-posta gönder; kullanıcı PENDING kalır.
  // rejectionReason = istenen düzeltme notu → emailService "Güncellenmesi gerekenler" bloğunda gösterir.
  void sendUserApprovalNotification({
    toEmail: user.email,
    userName: user.fullName,
    approved: false,
    rejectionReason: parsed.data.feedbackNote,
  });

  return res.json({
    message: 'Düzeltme talebi gönderildi. Kullanıcı PENDING durumunda kalıyor.',
    userId,
    approvalStatus: 'PENDING',
  });
}

// Red gerekçesi opsiyonel; kullanıcıya gösterilebilir → serbest metin, ≤500 (PII yazılmamalı).
const RejectSchema = z.object({
  reason: z.string().trim().max(500, 'Gerekçe en fazla 500 karakter olabilir').optional(),
});

/**
 * POST /api/admin/users/:id/reject
 * PENDING kullanıcıyı reddeder; eşleşme havuzuna dahil edilmez.
 * İş 3 P1: opsiyonel `reason` gerekçesi kaydedilir.
 */
export async function rejectUser(req: RequestWithTenant, res: Response) {
  const userId = req.params['id'] as string;

  const parsed = validateRequest(RejectSchema, req.body ?? {}, res);
  if (!parsed.success) return parsed.response;

  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId: req.tenant.tenantId },
    select: USER_APPROVAL_SELECT,
  });
  if (!user) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }
  if (user.approvalStatus === 'REJECTED') {
    return res.status(409).json({ error: 'ZATEN_REDDEDILDI', message: 'Kullanıcı zaten reddedildi.' });
  }

  // GV-10: red ile birlikte oturum yenileme yolu kapanır (refresh token'lar silinir). Elindeki access
  // token'ı da requireTenant bir sonraki istekte reddeder (approvalStatus=REJECTED → 401).
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      // İş 2: reddeden yönetici + zaman. İş 3 P1: red gerekçesi (varsa).
      data: {
        approvalStatus: 'REJECTED',
        isActive: false,
        rejectedBy: req.auth?.userId ?? null,
        rejectedAt: new Date(),
        rejectionReason: parsed.data.reason && parsed.data.reason.length > 0 ? parsed.data.reason : null,
      },
    }),
    prisma.refreshToken.deleteMany({ where: { userId } }),
  ]);

  void logger.info('SYSTEM', 'Admin: Kullanıcı reddedildi', { userId, tenantId: req.tenant.tenantId });
  // Kibar, tekrar-başvuruyu davet eden e-posta (best-effort; gönderilemezse red yine kayıtlı).
  void sendUserApprovalNotification({
    toEmail: user.email,
    userName: user.fullName,
    approved: false,
    rejectionReason: parsed.data.reason && parsed.data.reason.length > 0 ? parsed.data.reason : null,
  });

  return res.json({ message: 'Kullanıcı reddedildi.', userId, approvalStatus: 'REJECTED' });
}

// ─── Koçluk Önerileri ─────────────────────────────────────────────────────────

/**
 * GET /api/admin/users/:id/coaching-suggestions
 *
 * Kullanıcının metriklerine bakarak yönetici için somut aksiyon önerileri döner.
 * Compliance: Öneriler kural bazlı üretilir — PII içermez, sadece anonim metrik.
 */
export async function getCoachingSuggestions(req: RequestWithTenant, res: Response) {
  const userId = req.params['id'] as string;

  // AJ-56: üyelikten — misafir üye (ev-sahibi kurumu başka) için de bu kurumdaki koçluk önerisi
  // okunur (salt okuma, kişi-genel alan yazmaz). Bu kurumda üyeliği olmayan → 404.
  const member = await findTenantMember(req.tenant.tenantId, userId, { id: true });
  if (!member) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }

  const suggestions = await generateSuggestions(userId, req.tenant.tenantId);

  return res.json({
    userId,
    suggestionCount: suggestions.length,
    hasCritical: suggestions.some((s) => s.severity === 'CRITICAL'),
    items: suggestions,
  });
}

// ─── AlgorithmTuner Onay Kapısı ───────────────────────────────────────────────

/** GET /api/admin/algorithm-tuner/pending — bekleyen kalibrasyon önerisini göster */
export async function getPendingTuning(req: RequestWithTenant, res: Response) {
  const pending = await getPendingAdjustment(req.tenant.tenantId);
  if (!pending) return res.json({ pending: null });
  return res.json({ pending });
}

/**
 * GET /api/admin/algorithm-tuner/weights — #9: kurumun MEVCUT eşleştirme ağırlıkları (salt-okuma).
 * Yönetici sistemin nasıl eşleştirdiğini görsün diye gösterim amaçlı. Kalibrasyon önerisi
 * olmasa da her zaman döner (varsayılan %60/%40). Kalibrasyon UI'ındaki "Mevcut" kolonuyla aynı
 * kaynak (getAlgorithmWeights). AYARLAMA YOK — yalnız okuma, tenant-scoped. Yeni şema alanı yok.
 *
 * `lastChange` (95): son manuel değişikliğin izi — kim (ad) / ne zaman / eski→yeni. Yoksa null.
 * Tenant-scoped (yalnız kendi kurumunun izi); e-posta DÖNMEZ (PII minimizasyonu).
 *
 * `reportingFrequency` (AJ-48): kurumun kayıtlı kalibrasyon sıklığı (WEEKLY/BIWEEKLY/MONTHLY).
 */
export async function getAlgorithmWeightsHandler(req: RequestWithTenant, res: Response) {
  const tenantId = req.tenant.tenantId;
  const [weights, lastChange, tenantSettings] = await Promise.all([
    getAlgorithmWeights(tenantId),
    getLastWeightChange(tenantId),
    // AJ-48: ayar ekranı kayıtlı rapor sıklığını gösterebilsin diye (yazma PATCH /tenants/:id/settings).
    // Kurum kimliği OTURUMDAN (req.tenant) — explicit select, yalnız bu alan.
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { reportingFrequency: true } }),
  ]);
  return res.json({
    weights,
    lastChange,
    reportingFrequency: tenantSettings?.reportingFrequency ?? 'WEEKLY',
  });
}

/**
 * PUT /api/admin/algorithm-tuner/weights — 9a: kurum yöneticisi eşleştirme ağırlığını
 * (sektör/DISC) MANUEL ayarlar. Yalnız istek tenant'ı için (tenant izolasyonu: requireTenant
 * req.tenant.tenantId dışına asla yazmaz). Yetki: kurumun tüm ADMIN'leri (requireRole('ADMIN')).
 *
 * Kurallar (validateManualWeights): 0.05 katı, MIN/MAX_SECTOR sınırı, discWeight=1-sector türetilir.
 * Bekleyen otomatik kalibrasyon önerisi varsa temizlenir (admin elle karar verdi → çelişki önlenir).
 * Audit izi SystemLog.meta'ya AUDIT kategorisiyle yazılır (manuel admin ayarı, ML değil).
 */
export async function setAlgorithmWeightsHandler(req: RequestWithTenant, res: Response) {
  const body = (req.body ?? {}) as { sectorWeight?: unknown; discWeight?: unknown };

  const validation = validateManualWeights({
    sectorWeight: body.sectorWeight,
    discWeight: body.discWeight,
  });
  if (!validation.ok) {
    return res.status(400).json({ error: 'GECERSIZ_AGIRLIK', message: validation.error });
  }

  const tenantId = req.tenant.tenantId;
  const result = await setManualWeights(tenantId, validation.sectorWeight, validation.discWeight);

  // Audit izi: kim, önce/sonra ne, ne zaman. (KVKK Md.12 denetim kaydı deseni — logger AUDIT.)
  // Mesaj sabiti algorithmTuner'dan gelir; getLastWeightChange aynı sabitle okur (95).
  // F-06 (G1-14): eskiden `void` (fire-and-forget) idi → audit yazımı sessizce düşebilirdi.
  // Artık await + catch: yazım tamamlanır; başarısızlık console.error'a düşer (ops görür,
  // sessiz kayıp yok). Ağırlık zaten kalıcı olduğundan işlem yine de başarıyla döner.
  await logger
    .info('AUDIT', WEIGHT_CHANGE_AUDIT_MESSAGE, {
      actorUserId: req.auth?.userId ?? null,
      tenantId,
      previousWeights: result.previousWeights,
      newWeights: result.newWeights,
      pendingCleared: result.pendingCleared,
      timestamp: new Date().toISOString(),
    })
    .catch((err) => {
      console.error('KRİTİK: ağırlık değişikliği AUDIT izi yazılamadı', {
        tenantId,
        actorUserId: req.auth?.userId ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
    });

  return res.json({
    message: 'Öneri ağırlıkları güncellendi.',
    weights: result.newWeights,
    pendingCleared: result.pendingCleared,
  });
}

/** POST /api/admin/algorithm-tuner/approve — kalibrasyon önerisini onayla */
export async function approvePendingTuning(req: RequestWithTenant, res: Response) {
  const applied = await applyPendingAdjustment(req.tenant.tenantId);
  if (!applied) return res.status(404).json({ error: 'Bekleyen öneri yok.' });
  void logger.info('ML', 'Admin kalibrasyon önerisini onayladı', { tenantId: req.tenant.tenantId });
  return res.json({ message: 'Algoritma ağırlıkları güncellendi.', applied });
}

/** POST /api/admin/algorithm-tuner/reject — kalibrasyon önerisini reddet */
export async function rejectPendingTuning(req: RequestWithTenant, res: Response) {
  await rejectPendingAdjustment(req.tenant.tenantId);
  void logger.info('ML', 'Admin kalibrasyon önerisini reddetti', { tenantId: req.tenant.tenantId });
  return res.json({ message: 'Öneri reddedildi, mevcut ağırlıklar korunuyor.' });
}

// ─── Çoklu Admin Yönetimi ─────────────────────────────────────────────────────

/** GET /api/admin/managers — kurumun tüm adminlerini listele */
export async function listAdmins(req: RequestWithTenant, res: Response) {
  // AJ-01: kurum-içi sayım/liste TenantMembership.role üzerinden (CLAUDE.md "Veri Modeli") —
  // User.role değil. Bir kullanıcının bu kurumdaki (üyelik) rolü, home tenant'taki User.role'ünden
  // farklı olabilir; bu kurumda aktif ADMIN üyeliği olan, kendisi de aktif kişiler listelenir.
  // approvalStatus REJECTED dışlanır — erişim kapısıyla (membershipAccess.ts decideMembershipAccess)
  // hizalı: reddedilen kişi zaten panele giremiyor, sayıma/listeye de girmemeli.
  const adminMemberships = await prisma.tenantMembership.findMany({
    where: { tenantId: req.tenant.tenantId, role: 'ADMIN', isActive: true, user: { isActive: true, approvalStatus: { not: 'REJECTED' } } },
    select: { user: { select: { id: true, fullName: true, email: true, createdAt: true } } },
    orderBy: { user: { createdAt: 'asc' } },
  });
  const admins = adminMemberships.map((m) => m.user);

  return res.json({ items: admins, total: admins.length });
}

const MAX_ADMINS_PER_TENANT = 3;

/** POST /api/admin/users/:id/promote-admin — kullanıcıyı ADMIN yap */
export async function promoteToAdmin(req: RequestWithTenant, res: Response) {
  const actorId = req.auth?.userId;
  // B-06: onaysız kurumda üye onayı / rol ataması yok (davet/kayıt kapısıyla aynı kural).
  if (await rejectIfTenantUnverified(req.tenant.tenantId, res)) return;
  const target = await prisma.user.findFirst({
    where: { id: req.params['id'] as string, tenantId: req.tenant.tenantId },
  });
  if (!target) return res.status(404).json({ error: 'KULLANICI_BULUNAMADI' });
  if (target.role === 'ADMIN') return res.status(400).json({ error: 'ZATEN_ADMIN' });

  // AJ-01: limit sayımı TenantMembership.role üzerinden — User.role değil (CLAUDE.md "Veri Modeli").
  // approvalStatus REJECTED dışlanır (membershipAccess.ts erişim kapısıyla hizalı).
  const adminCount = await prisma.tenantMembership.count({
    where: { tenantId: req.tenant.tenantId, role: 'ADMIN', isActive: true, user: { isActive: true, approvalStatus: { not: 'REJECTED' } } },
  });
  if (adminCount >= MAX_ADMINS_PER_TENANT) {
    return res.status(403).json({
      error: 'ADMIN_LIMITI_ASILDI',
      message: `Kurum başına en fazla ${MAX_ADMINS_PER_TENANT} yönetici atanabilir.`,
    });
  }

  const previousRole = (await getActiveMembershipRole(target.id, req.tenant.tenantId)) ?? target.role;
  await prisma.user.update({ where: { id: target.id }, data: { role: 'ADMIN' } });
  // b3: rol değişince TenantMembership.role senkronla (yoksa panel yanlış sayar). Non-fatal.
  await ensureMembershipSafe(prisma, target.id, req.tenant.tenantId, 'ADMIN');
  await recordRoleChange({ tenantId: req.tenant.tenantId, userId: target.id, previousRole, newRole: 'ADMIN', changedById: actorId });
  void logger.info('AUTH', 'Admin yetkisi verildi', {
    actorId,
    targetId: target.id,
    tenantId: req.tenant.tenantId,
  });
  return res.json({ ok: true });
}

/**
 * U-13 (KARAR-83 A): yöneticinin değiştirebileceği kurum-içi roller. ADMIN'e geçiş/çıkış ayrı uçlarda
 * (promote-admin / demote-admin) — yönetici sayısı kuralları orada.
 */
const MEMBER_ROLES = ['MENTOR', 'MENTI'] as const;

const DemoteFromAdminSchema = z.object({
  // U-13: düşürülen yöneticinin yeni rolü AÇIKÇA seçilir. Eskiden her zaman MENTOR yazılıyordu →
  // menti olan yönetici sessizce mentöre dönüşüyordu.
  targetRole: z.enum(MEMBER_ROLES),
}).strict();

const ChangeMemberRoleSchema = z.object({
  role: z.enum(MEMBER_ROLES),
}).strict();

/** POST /api/admin/users/:id/demote-admin — kullanıcıyı ADMIN'den düşür (body: { targetRole }) */
export async function demoteFromAdmin(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(DemoteFromAdminSchema, req.body, res);
  if (!parsed.success) return parsed.response;
  const { targetRole } = parsed.data;

  const actorId = req.auth?.userId;
  const target = await prisma.user.findFirst({
    where: { id: req.params['id'] as string, tenantId: req.tenant.tenantId },
  });
  if (!target) return res.status(404).json({ error: 'KULLANICI_BULUNAMADI' });
  if (target.role !== 'ADMIN') return res.status(400).json({ error: 'KULLANICI_ADMIN_DEGIL' });

  // Son admin koruma: en az 1 admin kalmalı
  // AJ-01: sayım TenantMembership.role üzerinden — User.role değil (CLAUDE.md "Veri Modeli").
  // approvalStatus REJECTED dışlanır (membershipAccess.ts erişim kapısıyla hizalı).
  const adminCount = await prisma.tenantMembership.count({
    where: { tenantId: req.tenant.tenantId, role: 'ADMIN', isActive: true, user: { isActive: true, approvalStatus: { not: 'REJECTED' } } },
  });
  if (adminCount <= 1) {
    return res.status(400).json({
      error: 'SON_ADMIN',
      message: 'Kurumun son yöneticisini çıkaramazsınız. Önce başka bir yönetici ekleyin.',
    });
  }

  await prisma.user.update({ where: { id: target.id }, data: { role: targetRole } });
  // b3: rol değişince TenantMembership.role senkronla. Non-fatal.
  await ensureMembershipSafe(prisma, target.id, req.tenant.tenantId, targetRole);
  await recordRoleChange({ tenantId: req.tenant.tenantId, userId: target.id, previousRole: 'ADMIN', newRole: targetRole, changedById: actorId });
  // GV-10: düşürülen yöneticinin oturumu yenilenemez → yeniden girişte token güncel rolle üretilir.
  // Elindeki access token'ı requireTenant zaten üyelik rolüyle (MENTOR) değerlendirir.
  await prisma.refreshToken.deleteMany({ where: { userId: target.id } });
  void logger.info('AUTH', 'Admin yetkisi alındı', {
    actorId,
    targetId: target.id,
    tenantId: req.tenant.tenantId,
    newRole: targetRole,
  });
  return res.json({ ok: true, role: targetRole });
}

/**
 * POST /api/admin/users/:id/role — U-13 (KARAR-83 A): kurum yöneticisi üyenin rolünü MENTOR↔MENTI değiştirir.
 *
 * - Hedef ev-sahibi kurum sorgusuyla bulunur (misafir üye → 404): rol kişi-genel alandır, misafirin rolünü
 *   başka kurumun yöneticisinin değiştirip değiştiremeyeceği KARAR-133'te açık (bkz. services/tenantMember.ts).
 * - `User.role` + `TenantMembership.role` birlikte (CLAUDE.md "Veri Modeli"); yetki kararı her istekte
 *   üyelikten okunduğu için (requireTenant) hedefin elindeki oturum bir sonraki istekte yeni rolle değerlendirilir.
 * - Aktif eşleşmeler, görüşmeler, mesajlar OLDUĞU GİBİ sürer (PO kararı) — bu uç onlara dokunmaz.
 * - Yöneticinin rolü burada değişmez: yönetici sayısı kuralı demote-admin'de.
 */
export async function changeMemberRole(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(ChangeMemberRoleSchema, req.body, res);
  if (!parsed.success) return parsed.response;
  // B-06: onaysız kurumda üye onayı / rol ataması yok (davet/kayıt kapısıyla aynı kural).
  if (await rejectIfTenantUnverified(req.tenant.tenantId, res)) return;
  const { role: newRole } = parsed.data;

  const actorId = req.auth?.userId;
  const target = await prisma.user.findFirst({
    where:  { id: req.params['id'] as string, tenantId: req.tenant.tenantId },
    select: { id: true },
  });
  if (!target) return res.status(404).json({ error: 'KULLANICI_BULUNAMADI' });

  const currentRole = await getActiveMembershipRole(target.id, req.tenant.tenantId);
  if (!currentRole) return res.status(404).json({ error: 'KULLANICI_BULUNAMADI' });
  if (currentRole === 'ADMIN') {
    return res.status(400).json({
      error:   'YONETICI_ROLU',
      message: 'Yöneticinin rolü buradan değiştirilemez. Önce yöneticilikten çıkarın.',
    });
  }
  if (currentRole === newRole) {
    return res.status(400).json({ error: 'ROL_AYNI', message: 'Kullanıcı zaten bu rolde.' });
  }

  await prisma.user.update({ where: { id: target.id }, data: { role: newRole } });
  await ensureMembershipSafe(prisma, target.id, req.tenant.tenantId, newRole);
  await recordRoleChange({ tenantId: req.tenant.tenantId, userId: target.id, previousRole: currentRole, newRole, changedById: actorId });
  void logger.info('AUTH', 'Üye rolü değiştirildi', {
    actorId,
    targetId: target.id,
    tenantId: req.tenant.tenantId,
    previousRole: currentRole,
    newRole,
  });
  return res.json({ ok: true, role: newRole });
}

/**
 * GET /api/admin/users/:id/role-history — U-13C (KARAR-83 C): üyenin rol tarihçesi (yeniden eskiye).
 * Kurum filtresi sorguda (tenantId) → başka kurumun kişisi için boş liste değil 404 (kişi bu kurumun üyesi değil).
 * Değiştiren yöneticinin yalnız adı döner (aynı kurumun yöneticileri birbirini zaten görür — listAdmins).
 */
export async function getRoleHistory(req: RequestWithTenant, res: Response) {
  const userId = req.params['id'] as string;
  const member = await findTenantMember(req.tenant.tenantId, userId, { id: true });
  if (!member) return res.status(404).json({ error: 'KULLANICI_BULUNAMADI' });

  const rows = await prisma.roleChange.findMany({
    where:   { tenantId: req.tenant.tenantId, userId },
    select:  { id: true, previousRole: true, newRole: true, createdAt: true, changedById: true },
    orderBy: { createdAt: 'desc' },
    take:    ROLE_HISTORY_LIMIT,
  });
  const changerIds = [...new Set(rows.map((r) => r.changedById).filter((v): v is string => !!v))];
  const changers = changerIds.length
    ? await prisma.tenantMembership.findMany({
        where:  { tenantId: req.tenant.tenantId, userId: { in: changerIds } },
        select: { userId: true, user: { select: { fullName: true } } },
      })
    : [];
  const nameById = new Map(changers.map((c) => [c.userId, c.user.fullName]));
  return res.json({
    items: rows.map(({ changedById, ...r }) => ({
      ...r,
      changedByName: changedById ? (nameById.get(changedById) ?? null) : null,
    })),
  });
}

