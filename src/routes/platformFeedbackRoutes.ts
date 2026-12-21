import { Router, type RequestHandler } from 'express';
import { requireTenant } from '../middleware/tenant.js';
import { requireAuth } from '../middleware/authorize.js';
import { platformFeedbackRateLimiter } from '../middleware/rateLimiter.js';
import { submitPlatformFeedback } from '../controllers/platformFeedbackController.js';

// PN-12 — genel öneri / hata bildirimi (KARAR-44 C md.6). Okuma YOK: yalnız platform yöneticisi
// /api/platform/feedback'ten okur (platformRoutes, requirePlatformAdmin).
const router = Router();
// requireTenant async olduğu için cast gerekli (surveyRoutes ile aynı desen).
router.use(requireTenant as unknown as RequestHandler);
router.use(requireAuth());

// POST /api/platform-feedback — hız sınırı requireAuth SONRASI (kullanıcı başına kova).
router.post('/', platformFeedbackRateLimiter, submitPlatformFeedback as unknown as RequestHandler);

export default router;
