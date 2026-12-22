import { Router, type RequestHandler } from 'express';
import { requireTenant } from '../middleware/tenant.js';
import { requireAuth, requireRole, requireSelfOrAdmin } from '../middleware/authorize.js';
import { createUser, listUsers, getUser, updateUser, patchSelfProfile, countApprovedMentors, updateMyProfile } from '../controllers/userController.js';
import { submitTemperamentTest } from '../controllers/temperamentController.js';
import { getRankedMentisForMentor, getRankedMentorsForMenti, getMentorMatchDetailForMenti, setVisibilityOptIn } from '../controllers/matchingController.js';
import { createMatchRequest, listRequests, getRequest } from '../controllers/requestController.js';
import { getUserClubs } from '../controllers/clubController.js';
import { anonymizeUserHandler, hardDeleteUserHandler, exportUserDataHandler, exportMyDataHandler, deleteMyAccountHandler } from '../controllers/gdprController.js';
import { completedOrientation } from '../controllers/userController.js';
import { uploadMyAvatar } from '../controllers/avatarController.js';
import { createReport } from '../controllers/reportController.js';
import { avatarUploadMiddleware } from '../middleware/avatarUpload.js';
import { avatarUploadRateLimiter, dataExportRateLimiter, accountDeleteRateLimiter } from '../middleware/rateLimiter.js';
import { getMentorFilter, upsertMentorFilter } from '../controllers/mentorFilterController.js';
import { getMentorDashboardMetrics } from '../controllers/mentorMetricsController.js';
import { getNextAdaptiveQuestion, submitAdaptiveAnswer, previewAdaptiveResult } from '../controllers/adaptiveTestController.js';

const router = Router();

// Tüm bu router'daki endpoint'lere tenant izolasyonu uygulanır.
// requireTenant async olduğu için cast gerekli.
router.use(requireTenant as unknown as RequestHandler);

// ─── Kullanıcı yönetimi ───────────────────────────────────────────────────────
// GET  /users        → kimlik doğrulaması zorunlu
router.get('/users', requireAuth(), listUsers as unknown as RequestHandler);

// GET  /users/mentor-count → PENDING dahil tüm kimliği doğrulanmış kullanıcılara açık.
// Yalnızca onaylı mentor SAYISINI döner (PII yok). /users/:id'den önce tanımlanmalı.
router.get('/users/mentor-count', requireAuth(), countApprovedMentors as unknown as RequestHandler);

// POST /users        → yalnızca ADMIN
router.post('/users', requireRole('ADMIN'), createUser as unknown as RequestHandler);

// GET  /users/:id    → kimlik doğrulaması zorunlu
router.get('/users/:id', requireAuth(), getUser as unknown as RequestHandler);

// PATCH /users/me/profile → kullanıcı kendi profilini düzenler (whitelist korumalı)
router.patch(
  '/users/me/profile',
  requireAuth(),
  updateMyProfile as unknown as RequestHandler,
);

// POST /users/me/avatar → kullanıcı kendi profil fotoğrafını yükler.
// Sıra önemli: requireAuth (req.auth) → rate limit (userId'ye ihtiyaç duyar) →
// multer (dosyayı parse eder) → controller (magic-byte doğrular, diske yazar).
router.post(
  '/users/me/avatar',
  requireAuth(),
  avatarUploadRateLimiter,
  avatarUploadMiddleware,
  uploadMyAvatar as unknown as RequestHandler,
);

// PATCH /users/:id   → yalnızca ADMIN
router.patch('/users/:id', requireRole('ADMIN'), updateUser as unknown as RequestHandler);

// ─── Mizaç testi ─────────────────────────────────────────────────────────────
// POST /users/:id/temperament-test → ADMIN veya MENTI
router.post(
  '/users/:id/temperament-test',
  requireRole('ADMIN', 'MENTI'),
  submitTemperamentTest as unknown as RequestHandler,
);

// ─── Mentor ekranı ───────────────────────────────────────────────────────────
// GET  /mentors/:mentorId/candidates → ADMIN veya MENTOR (D→S anti-match filtresi BF-2 / KARAR-65 ile kaldırıldı)
router.get(
  '/mentors/:mentorId/candidates',
  requireRole('ADMIN', 'MENTOR'),
  getRankedMentisForMentor as unknown as RequestHandler,
);

// ─── Menti ekranı ────────────────────────────────────────────────────────────
// GET /mentis/:mentiId/mentor-matches → menti kendisine uygun mentörleri uyum skoruyla görür.
// IDOR: requireSelfOrAdmin — bir menti yalnız KENDİ uyum listesini görebilir (başka menti'nin
// skor/aday havuzu sızmaz). SALT-OKUMA; canlı eşleştirmeyi değiştirmez. KARAR 5: response'ta
// mentörün discType'ı YOK (controller menti-safe DTO'ya map eder).
router.get(
  '/mentis/:mentiId/mentor-matches',
  requireRole('ADMIN', 'MENTI'),
  requireSelfOrAdmin('mentiId'),
  getRankedMentorsForMenti as unknown as RequestHandler,
);

// GET /mentis/:mentiId/mentor-matches/:mentorId → listedeki tek mentörün ayrıntısı (I-11).
// Kapılar yukarıdaki listeyle aynı; yanıtta mentörün yalnız mentiyle ÖRTÜŞEN cevapları var.
router.get(
  '/mentis/:mentiId/mentor-matches/:mentorId',
  requireRole('ADMIN', 'MENTI'),
  requireSelfOrAdmin('mentiId'),
  getMentorMatchDetailForMenti as unknown as RequestHandler,
);

// POST /mentors/:mentorId/visibility-optin → ADMIN veya MENTOR
// IDOR: requireSelfOrAdmin — bir mentör yalnız KENDİ adına opt-in yazabilir; başkasının mentorId'sini
// yazıp o mentör adına kayıt oluşturamaz/ezemez (komşu uçlarla tutarlı — :84, :100, :114). W §4#6.
router.post(
  '/mentors/:mentorId/visibility-optin',
  requireRole('ADMIN', 'MENTOR'),
  requireSelfOrAdmin('mentorId'),
  setVisibilityOptIn as unknown as RequestHandler,
);

// GET /mentors/:mentorId/dashboard-metrics → panel özet kartları (salt-okuma)
// IDOR: yalnızca kendi metriğini veya ADMIN görebilir (başka mentörün sayıları sızmasın).
router.get(
  '/mentors/:mentorId/dashboard-metrics',
  requireRole('ADMIN', 'MENTOR'),
  requireSelfOrAdmin('mentorId'),
  getMentorDashboardMetrics as unknown as RequestHandler,
);

// POST /users/:id/report → giriş yapmış kullanıcı başka bir üyeyi şikayet eder
router.post('/users/:id/report', requireAuth(), createReport as unknown as RequestHandler);

// ─── Eşleşme istekleri ───────────────────────────────────────────────────────
router.get('/requests', requireAuth(), listRequests as unknown as RequestHandler);
router.get('/requests/:id', requireAuth(), getRequest as unknown as RequestHandler);
router.post('/requests', requireAuth(), createMatchRequest as unknown as RequestHandler);

// ─── Kullanıcının kulüpleri ───────────────────────────────────────────────────
// IDOR: yalnızca kendi kulüp üyeliklerini veya ADMIN görebilir (tenant-içi peer sızıntısı engeli).
router.get('/users/:userId/clubs', requireAuth(), requireSelfOrAdmin('userId'), getUserClubs as unknown as RequestHandler);

// ─── Serbest profil metadata ──────────────────────────────────────────────────
// PATCH /users/:id/self-profile → kendi kaydını güncelleyebilir (ADMIN veya sahibi)
router.patch(
  '/users/:id/self-profile',
  requireAuth(),
  patchSelfProfile as unknown as RequestHandler,
);

// ─── Adaptif Test Motoru (Sprint 5) ──────────────────────────────────────────
// GET  /users/:id/adaptive-test/next     → Sıradaki soruyu döndür (veya test bitti + DISC vektörü)
// POST /users/:id/adaptive-test/answer   → Yanıt kaydet + sıradaki soruyu döndür
// GET  /users/:id/adaptive-test/preview  → Anlık DISC tahminini döndür (test bitmeden)
router.get(
  '/users/:id/adaptive-test/next',
  requireAuth(),
  getNextAdaptiveQuestion as unknown as RequestHandler,
);
router.post(
  '/users/:id/adaptive-test/answer',
  requireAuth(),
  submitAdaptiveAnswer as unknown as RequestHandler,
);
router.get(
  '/users/:id/adaptive-test/preview',
  requireAuth(),
  previewAdaptiveResult as unknown as RequestHandler,
);

// ─── Mentor Kişisel Filtresi ──────────────────────────────────────────────────
// GET  /mentors/:mentorId/filter → kaydedilmiş filtre tercihlerini döner
// PUT  /mentors/:mentorId/filter → tercihleri kaydeder/günceller
router.get(
  '/mentors/:mentorId/filter',
  requireRole('ADMIN', 'MENTOR'),
  // IDOR (Y3/3b-2): sahiplik kontrolü — mentör yalnız KENDİ filtre tercihlerini okur
  // (başka mentörün minScore/blockedDiscTypes tercihleri sızmasın). Bkz. PUT (Y4).
  requireSelfOrAdmin('mentorId'),
  getMentorFilter as unknown as RequestHandler,
);
router.put(
  '/mentors/:mentorId/filter',
  requireRole('ADMIN', 'MENTOR'),
  // IDOR (Y4/3b-2): tenant kontrolü sahiplik DEĞİL — requireSelfOrAdmin ile bir mentör yalnız
  // KENDİ filtresini yazabilir. Aksi halde mentör A, mentör B'nin eşleşme filtresini değiştirip
  // rakibinin aday havuzunu sabote edebilirdi.
  requireSelfOrAdmin('mentorId'),
  upsertMentorFilter as unknown as RequestHandler,
);

// ─── Oryantasyon kilidi — kullanıcı kendi kilidini kaldırır (rehber tamamlandı) ──
// POST /users/me/orientation-completed → needsOrientation=false (MENTI)
router.post(
  '/users/me/orientation-completed',
  requireRole('MENTI'),
  completedOrientation as unknown as RequestHandler,
);

// ─── KVKK / GDPR hakları ─────────────────────────────────────────────────────
// POST   /users/:id/anonymize   → yalnızca ADMIN (KVKK Md.7 / GDPR Md.17 — anonimleştirme)
// DELETE /users/:id/hard-delete → yalnızca ADMIN (GDPR Md.17 — kalıcı silme)
// GET    /users/:id/export      → kullanıcı kendisi veya ADMIN (KVKK Md.11 / GDPR Md.20)
router.post(
  '/users/:id/anonymize',
  requireRole('ADMIN'),
  anonymizeUserHandler as unknown as RequestHandler,
);
router.delete(
  '/users/:id/hard-delete',
  requireRole('ADMIN'),
  hardDeleteUserHandler as unknown as RequestHandler,
);
// V-10: ağır KVKK export'u ikizi /me/data-export gibi rate-limitli olmalı; aksi halde
// kendi ID'sini :id'ye yazan kullanıcı 5/dk sınırını atlatır. Sıra: auth → limit → handler.
router.get(
  '/users/:id/export',
  requireAuth(),
  dataExportRateLimiter,
  exportUserDataHandler as unknown as RequestHandler,
);

// ─── Self-servis KVKK hakları (G1-05) — userId TOKEN'dan, IDOR yok ────────────
// GET  /me/data-export   → kullanıcı kendi verisini indirir (JSON)
// POST /me/delete-account → kullanıcı kendi hesabını kapatır (anonimleştirme, e-posta teyidi)
// Sıra: requireAuth (req.auth) → rate limit (userId'ye ihtiyaç duyar) → controller.
router.get(
  '/me/data-export',
  requireAuth(),
  dataExportRateLimiter,
  exportMyDataHandler as unknown as RequestHandler,
);
router.post(
  '/me/delete-account',
  requireAuth(),
  accountDeleteRateLimiter,
  deleteMyAccountHandler as unknown as RequestHandler,
);

export default router;
