import { Router } from 'express';
import { requirePlatformAdmin } from '../middleware/platformAuth.js';
import { platformAuthRateLimiter, platformReadRateLimiter } from '../middleware/rateLimiter.js';
import {
  platformLogin,
  platformLogout,
  requestPlatformLoginLink,
  redeemPlatformLoginLink,
  getPlatformStats,
  getPlatformHealth,
  getPlatformLogs,
  getPlatformLogTrace,
  listPendingTenants,
  listAllTenants,
  approveTenant,
  rejectTenant,
  requestTenantCorrection,
  freezeTenant,
  activateTenant,
  listSuspicionReports,
  reviewSuspicionReport,
  listUserReports,
  reviewUserReport,
  getAnomalies,
} from '../controllers/platformController.js';
import {
  getTenantOverview,
  getTenantMembers,
  getTenantUserDetail,
  issueUserPasswordResetLink,
  getTenantMeetings,
  getTenantAnalytics,
} from '../controllers/platformTenantController.js';
import { listPlatformFeedbackForAdmin } from '../controllers/platformFeedbackController.js';
import {
  searchPlatformPeople,
  getPlatformPerson,
  revealPersonEmail,
  suspendPerson,
  reactivatePerson,
  remindPerson,
  revealReportParties,
  getPlatformComparison,
  getPlatformActivity,
} from '../controllers/platformPeopleController.js';
import { platformRunTuning, platformRunPurge } from '../controllers/platformMaintenanceController.js';
import { listPlatformSectors, shareSector, unshareSector } from '../controllers/platformSectorController.js';

const router = Router();

// Public: e-posta + şifre ile platform auth / logout
// Güvenlik: /auth brute-force'a açık → IP-bazlı sıkı rate-limit.
router.post('/auth', platformAuthRateLimiter, platformLogin);
router.post('/logout', platformLogout);
// Public: şifresiz giriş — yöneticinin kendi e-postasına tek kullanımlık bağlantı.
router.post('/login-link', platformAuthRateLimiter, requestPlatformLoginLink);
router.post('/login-link/use', platformAuthRateLimiter, redeemPlatformLoginLink);

// Protected: platform-admin token tüm aşağıdaki endpoint'ler için zorunlu.
// Ardından IP-bazlı makul okuma limiti (X-Tenant-Id taşımayan platform trafiği için).
router.use(requirePlatformAdmin);
router.use(platformReadRateLimiter);

// ─── Genel ───────────────────────────────────────────────────────────────────
router.get('/stats', getPlatformStats);
router.get('/health', getPlatformHealth);
router.get('/logs', getPlatformLogs);
router.get('/logs/:id/trace', getPlatformLogTrace); // DK-03: temizlenmiş hata iz kaydı (yalnız ERROR)

// ─── Kurum Yönetimi ───────────────────────────────────────────────────────────
router.get('/tenants/pending', listPendingTenants);
router.get('/tenants', listAllTenants);
router.post('/tenants/:id/approve', approveTenant);
router.post('/tenants/:id/reject', rejectTenant);
router.post('/tenants/:id/request-correction', requestTenantCorrection); // #37: düzeltme iste
router.post('/tenants/:id/freeze', freezeTenant);
router.post('/tenants/:id/activate', activateTenant);

// ─── Kurum Derin Görünüm (deep panel) — salt-okuma, maskeli, audit'li ──────────
router.get('/tenants/:id/overview', getTenantOverview);
router.get('/tenants/:id/members', getTenantMembers);
router.get('/tenants/:id/users/:userId', getTenantUserDetail); // F-24/G4-08: tek kullanıcı drill-down
// U-15 (KARAR-84 B): e-posta çalışmazsa sıfırlama bağlantısını yalnız platform yöneticisi üretir (iz kaydıyla).
router.post('/tenants/:id/users/:userId/password-reset-link', issueUserPasswordResetLink);
router.get('/tenants/:id/meetings', getTenantMeetings);
router.get('/tenants/:id/analytics', getTenantAnalytics);

// ─── Kişiler + kurumlar üstü görünüm ─────────────────────────────────────────
router.get('/activity', getPlatformActivity);
router.get('/comparison', getPlatformComparison);
router.post('/people/search', searchPlatformPeople);
router.get('/people/:userId', getPlatformPerson);
router.post('/people/:userId/reveal-email', revealPersonEmail);
router.post('/people/:userId/suspend', suspendPerson);
router.post('/people/:userId/reactivate', reactivatePerson);
router.post('/people/:userId/remind', remindPerson);

// ─── Şüphe Bildirimleri ───────────────────────────────────────────────────────
router.get('/suspicion-reports', listSuspicionReports);
router.post('/suspicion-reports/:id/review', reviewSuspicionReport);

// ─── Kullanıcı Şikayetleri (sistem-geneli) + Otomatik Tespit ──────────────────
router.get('/user-reports', listUserReports);
router.patch('/user-reports/:id', reviewUserReport);
router.post('/user-reports/:id/reveal', revealReportParties);
router.get('/anomalies', getAnomalies);

// ─── PN-12: üyelerin öneri / hata bildirimleri (YALNIZ platform yöneticisi okur) ──
router.get('/feedback', listPlatformFeedbackForAdmin);

// ─── KARAR-79 A: bakım işlerini elle tetikleme YALNIZ platform yöneticisinde ────────
// Gövde: { tenantId? } — verilirse yalnız o kurum, verilmezse tüm kurumlar (haftalık cron gibi).
router.post('/cron/run-tuning', platformRunTuning);
router.post('/cron/run-purge', platformRunPurge);

// ─── Kurumların eklediği sektörleri bütün kurumlara açma (PO 2026-12-29) ──────
router.get('/sectors', listPlatformSectors);
router.post('/sectors/:id/share', shareSector); // :id = kurumun eklediği alan
router.post('/sectors/:id/unshare', unshareSector); // :id = açık alanın kendi kaydı

export default router;
