import { Router, type RequestHandler } from 'express';
import { requireTenant } from '../middleware/tenant.js';
import { requireAuth, requireRole } from '../middleware/authorize.js';
import { quarantined } from '../middleware/quarantine.js';
import {
  createMeeting,
  listMeetings,
  updateMeetingStatus,
  saveAvailability,
  getAvailability,
  bookMeeting,
  getActiveMeetings,
  getWeeklyMeetingLimit,
  markFeedbackPrompted,
  approveMeetingByMentor,
  rejectMeetingByMentor,
  cancelMeeting,
  markMeetingNotHappened,
  reportMeetingNotHeld,
  getMeetingSummary,
} from '../controllers/meetingController.js';
import {
  submitFeedback,
  getMeetingFeedback,
  clearOrientationLock,
  sendPendingFeedbackReminders,
} from '../controllers/feedbackController.js';
import {
  submitCheckIn,
  getCheckIns,
  getPairEfficiencySignal,
} from '../controllers/meetingCheckInController.js';

const router = Router();
router.use(requireTenant as unknown as RequestHandler);

// ─── Müsaitlik (Availability) ─────────────────────────────────────────────────
// POST  /availability  → Mentör kendi bloklarını kaydeder
router.post(
  '/availability',
  requireRole('MENTOR'),
  saveAvailability as unknown as RequestHandler,
);
// GET   /availability?mentorUserId=...  → Herhangi biri bir mentörün müsaitliğini görür
router.get(
  '/availability',
  requireAuth(),
  getAvailability as unknown as RequestHandler,
);

// ─── Akıllı Booking ──────────────────────────────────────────────────────────
// POST  /book  → Menti çakışma + müsaitlik kontrollü görüşme oluşturur
router.post(
  '/book',
  requireRole('MENTI'),
  bookMeeting as unknown as RequestHandler,
);
// GET   /active  → MeetingProvider poller endpoint'i (aktif + yakın geçmiş)
router.get(
  '/active',
  requireAuth(),
  getActiveMeetings as unknown as RequestHandler,
);
// GET   /summary?since=ISO  → Üst çubuk göstergeleri (PILOT-E): bekleyen talep + menti güncelleme SAYILARI
router.get(
  '/summary',
  requireAuth(),
  getMeetingSummary as unknown as RequestHandler,
);
// GET   /weekly-limit  → Kurumun haftalık görüşme sıklığı (madde 156) — her kurum üyesi görür
router.get(
  '/weekly-limit',
  requireAuth(),
  getWeeklyMeetingLimit as unknown as RequestHandler,
);
// POST  /:meetingId/feedback-prompted  → Feedback kartı gösterilince işaretle
router.post(
  '/:meetingId/feedback-prompted',
  requireAuth(),
  markFeedbackPrompted as unknown as RequestHandler,
);

// ─── Toplantı CRUD (mevcut) ───────────────────────────────────────────────────
// POST  /         → ADMIN veya MENTI (basit toplantı talebi)
router.post(
  '/',
  requireRole('ADMIN', 'MENTI'),
  createMeeting as unknown as RequestHandler,
);
// GET   /         → kimlik doğrulaması zorunlu
router.get(
  '/',
  requireAuth(),
  listMeetings as unknown as RequestHandler,
);
// PATCH /:id      → ADMIN veya MENTOR (durum günceller)
router.patch(
  '/:id',
  requireRole('ADMIN', 'MENTOR'),
  updateMeetingStatus as unknown as RequestHandler,
);

// ─── Geri bildirim (mevcut) ───────────────────────────────────────────────────
router.post(
  '/:meetingId/feedback',
  requireRole('ADMIN', 'MENTOR', 'MENTI'),
  submitFeedback as unknown as RequestHandler,
);
router.get(
  '/:meetingId/feedback',
  requireAuth(),
  getMeetingFeedback as unknown as RequestHandler,
);

// ─── Mentor Onay Kuyruğu ─────────────────────────────────────────────────────
// POST /:meetingId/approve  → Mentor gelen talebi onaylar (PENDING → SCHEDULED)
router.post(
  '/:meetingId/approve',
  requireRole('MENTOR'),
  approveMeetingByMentor as unknown as RequestHandler,
);
// POST /:meetingId/reject   → Mentor gelen talebi reddeder (PENDING → CANCELLED)
router.post(
  '/:meetingId/reject',
  requireRole('MENTOR'),
  rejectMeetingByMentor as unknown as RequestHandler,
);
// POST /:meetingId/mark-not-happened → Mentor otomatik-tamamlanmış toplantıyı düzeltir
// (U-01, COMPLETED → CANCELLED, "gerçekleşmedi")
// POST /:meetingId/cancel → Taraflardan biri (mentör ya da menti) bekleyen/onaylı görüşmeyi iptal eder
// (PILOT-B). Rol kapısı yok: yetki handler'da — yalnız görüşmenin tarafı, kendi kurumunda.
router.post(
  '/:meetingId/cancel',
  requireAuth(),
  cancelMeeting as unknown as RequestHandler,
);
router.post(
  '/:meetingId/mark-not-happened',
  requireRole('MENTOR'),
  markMeetingNotHappened as unknown as RequestHandler,
);

// POST /:meetingId/not-held → "Görüşme yapıldı mı?" — taraflardan biri "Hayır, yapılmadı" der
// (COMPLETED + kimse değerlendirmemiş → CANCELLED). Rol kapısı yok: yetki handler'da (cancel ile aynı).
router.post(
  '/:meetingId/not-held',
  requireAuth(),
  reportMeetingNotHeld as unknown as RequestHandler,
);

// ─── Görüşme Check-in (kısa zorunlu + derin opsiyonel) ───────────────────────
// POST /:meetingId/check-in  → Mentor veya menti hızlı değerlendirme gönderir
router.post(
  '/:meetingId/check-in',
  requireAuth(),
  submitCheckIn as unknown as RequestHandler,
);
// GET /:meetingId/check-ins  → Check-in özetlerini listeler (admin/mentor/menti)
router.get(
  '/:meetingId/check-ins',
  requireAuth(),
  getCheckIns as unknown as RequestHandler,
);
// GET /pair-signal?mentorId=&mentiId=  → Çift verimsizlik sinyali
// E-4 KARANTİNA (KARAR-11 A): ikame yönetici eşleşme listesindeki "Risk" sütunu (adminController
// aynı pairSignal.service'i kullanır). Arşiv: çatı `docs/arsiv/silinenler-2026-09-10.md`.
router.get(
  '/pair-signal',
  requireRole('ADMIN'),
  quarantined('meetings-pair-signal'),
  getPairEfficiencySignal as unknown as RequestHandler,
);

// ─── Admin işlemleri (mevcut) ────────────────────────────────────────────────
router.post(
  '/reminders/send',
  requireRole('ADMIN'),
  sendPendingFeedbackReminders as unknown as RequestHandler,
);
router.delete(
  '/orientation-lock/:userId',
  requireRole('ADMIN'),
  clearOrientationLock as unknown as RequestHandler,
);

export default router;
