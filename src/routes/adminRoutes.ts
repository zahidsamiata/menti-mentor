import { Router, type RequestHandler } from 'express';
import { requireTenant } from '../middleware/tenant.js';
import { requireRole } from '../middleware/authorize.js';
import {
  getKpiDashboard,
  exportKpiReport,
  adminListUsers,
  getPoolCounts,
  adminListMatches,
  adminListCertResults,
  triggerRematch,
  confirmDoubleOptIn,
  listPendingOptIns,
  approveUser,
  rejectUser,
  requestCorrection,
  getCoachingSuggestions,
  getPendingTuning,
  getAlgorithmWeightsHandler,
  setAlgorithmWeightsHandler,
  approvePendingTuning,
  rejectPendingTuning,
  listAdmins,
  promoteToAdmin,
  demoteFromAdmin,
  changeMemberRole,
  getRoleHistory,
  getHealthMetrics,
  nudgeUser,
} from '../controllers/adminController.js';
import {
  addTag,
  removeTag,
  listPendingTags,
  approveTag,
  mergeTag,
  rejectTag,
} from '../controllers/tagController.js';
import { listTenantReports, reviewTenantReport } from '../controllers/reportController.js';
import { getPilotTracking } from '../controllers/pilotTrackingController.js';
import { getEvaluationSummary } from '../controllers/evaluationSummaryController.js';
import { getSetupChecklist } from '../controllers/setupChecklistController.js';
import { suspendMember, reactivateMember } from '../controllers/memberSuspensionController.js';
import { getStaleRequests, postDismissStaleRequest } from '../controllers/staleRequestController.js';

const router = Router();

// Tüm admin endpoint'leri: tenant izolasyonu + ADMIN rolü zorunlu
router.use(requireTenant as unknown as RequestHandler);
router.use(requireRole('ADMIN'));

// ─── KPI & Raporlama ──────────────────────────────────────────────────────────
router.get('/kpi', getKpiDashboard as unknown as RequestHandler);
// F-18: aynı toplu KPI'lar CSV olarak (Excel uyumlu) — kişi düzeyinde veri yok
router.get('/kpi/export', exportKpiReport as unknown as RequestHandler);
// "Kimse kaynıyor mu" — mentörsüz menti / ölü eşleşme / pasif üye + arz-talep dengesi (drill-down)
router.get('/health-metrics', getHealthMetrics as unknown as RequestHandler);
// PILOT-C: kişi bazlı pilot ilerlemesi (test · talep · görüşme · değerlendirme · son giriş) — yalnız var/yok + sayı
router.get('/pilot-tracking', getPilotTracking as unknown as RequestHandler);
// AN-49: görüşme değerlendirmelerinin toplu özeti (kişi/görüşme satırı ve serbest not yok)
router.get('/evaluation-summary', getEvaluationSummary as unknown as RequestHandler);
// KARAR-147: panel üstündeki 5 adımlık kurulum kartı — adımlar veriden hesaplanır, yalnız var/yok
router.get('/setup-checklist', getSetupChecklist as unknown as RequestHandler);

// ─── Kullanıcı Yönetimi ───────────────────────────────────────────────────────
router.get('/pool-counts', getPoolCounts as unknown as RequestHandler);
router.get('/users', adminListUsers as unknown as RequestHandler);

// ─── Eşleşme + Sertifika panelleri (A1, A4) ───────────────────────────────────
router.get('/matches', adminListMatches as unknown as RequestHandler);
router.get('/mentors/certification-results', adminListCertResults as unknown as RequestHandler);
router.post('/users/:id/approve', approveUser as unknown as RequestHandler);
router.post('/users/:id/reject', rejectUser as unknown as RequestHandler);
router.post('/users/:id/request-correction', requestCorrection as unknown as RequestHandler);
router.post('/users/:id/rematch', triggerRematch as unknown as RequestHandler);
// Yönetici elle dürtme (pasif üye / ölü eşleşme re-engagement) — spam-limitli, loglu
router.post('/users/:id/nudge', nudgeUser as unknown as RequestHandler);
// PN-16 (KARAR-98): 10+ gündür yanıtsız mesaj talepleri uyarı listesi + "yoksay"
router.get('/stale-requests', getStaleRequests as unknown as RequestHandler);
router.post('/stale-requests/:conversationId/dismiss', postDismissStaleRequest as unknown as RequestHandler);
// GET /api/admin/users/:id/coaching-suggestions — kural bazlı aksiyon önerileri
router.get('/users/:id/coaching-suggestions', getCoachingSuggestions as unknown as RequestHandler);

// ─── Taxonomy (Etiket Yönetimi) ───────────────────────────────────────────────
router.get('/tags/pending', listPendingTags as unknown as RequestHandler);
router.post('/tags', addTag as unknown as RequestHandler);
router.post('/tags/:id/remove', removeTag as unknown as RequestHandler);
router.post('/tags/:id/approve', approveTag as unknown as RequestHandler);
router.post('/tags/:id/merge', mergeTag as unknown as RequestHandler);
router.post('/tags/:id/reject', rejectTag as unknown as RequestHandler);

// ─── Double Opt-In ────────────────────────────────────────────────────────────
// KARAR-16 B: bekleyen görünürlük onayları listesi (yönetici paneli "Görünürlük onayları" kartı).
router.get('/visibility-optins', listPendingOptIns as unknown as RequestHandler);
router.post('/visibility-optin/:optInId/confirm', confirmDoubleOptIn as unknown as RequestHandler);

// ─── AlgorithmTuner Onay Kapısı ──────────────────────────────────────────────
router.get( '/algorithm-tuner/pending', getPendingTuning     as unknown as RequestHandler);
router.get( '/algorithm-tuner/weights', getAlgorithmWeightsHandler as unknown as RequestHandler);
// 9a: kurum yöneticisi ağırlığı MANUEL ayarlar (tenant-scoped, ADMIN, auditli)
router.put( '/algorithm-tuner/weights', setAlgorithmWeightsHandler as unknown as RequestHandler);
router.post('/algorithm-tuner/approve', approvePendingTuning as unknown as RequestHandler);
router.post('/algorithm-tuner/reject',  rejectPendingTuning  as unknown as RequestHandler);

// ─── Cron Manuel Tetikleme ────────────────────────────────────────────────────
// KARAR-79 A: kurum yöneticisinden ALINDI → POST /api/platform/cron/run-tuning | run-purge
// (yalnız platform yöneticisi). Arşiv: çatı docs/arsiv/silinenler-2026-12-21.md § KARAR-79.

// ─── Kullanıcı Şikayetleri (kendi kurumu) ─────────────────────────────────────
router.get('/reports', listTenantReports as unknown as RequestHandler);
router.patch('/reports/:id', reviewTenantReport as unknown as RequestHandler);

// ─── Çoklu Admin Yönetimi ─────────────────────────────────────────────────────
router.get('/managers', listAdmins as unknown as RequestHandler);
router.post('/users/:id/promote-admin', promoteToAdmin as unknown as RequestHandler);
router.post('/users/:id/demote-admin', demoteFromAdmin as unknown as RequestHandler);
// U-13 (KARAR-83 A): MENTOR↔MENTI rol değiştirme — yönetici (router.use requireRole('ADMIN')).
router.post('/users/:id/role', changeMemberRole as unknown as RequestHandler);
// B-07: üyeyi askıya al / yeniden etkinleştir (User.isActive; kendini ve son yöneticiyi askıya alma yok)
router.post('/users/:id/suspend', suspendMember as unknown as RequestHandler);
router.post('/users/:id/reactivate', reactivateMember as unknown as RequestHandler);
// U-13C (KARAR-83 C): üyenin rol tarihçesi — yönetici.
router.get('/users/:id/role-history', getRoleHistory as unknown as RequestHandler);

export default router;
