import { Router } from 'express';
import type { RequestHandler } from 'express';
import {
  selfServeRegister,
  checkSlugAvailability,
  updateOnboarding,
  resubmitTenantApplication,
  getTenantPreview,
  createInvitation,
  listInvitationLinks,
  revokeInvitationLink,
  createPersonalInvitation,
  unsubscribeTenant,
  getInvitationTemplates,
  saveInvitationTemplate,
} from '../controllers/selfServeController.js';
import { checkSlugRateLimiter, selfServeRegisterRateLimiter } from '../middleware/rateLimiter.js';
import { requireTurnstile } from '../middleware/turnstile.js';

const router = Router();

// X-Tenant-Id header'ı gerektirmeyen self-serve akışı:
// - check-slug + register: herkese açık (onboarding wizard)
// - onboarding / preview / invitations: JWT Bearer ile korunan (controller içinde doğrulanır)

// checkSlugRateLimiter: IP-bazlı — slug numaralandırmasını yavaşlatır.
router.get('/self-serve/check-slug', checkSlugRateLimiter, checkSlugAvailability as RequestHandler);
// selfServeRegisterRateLimiter: IP-bazlı — sahte kurum başvurusu spam'ini yavaşlatır (G1-26).
// requireTurnstile: F-05/G1-26 — CAPTCHA anahtarı yoksa no-op (bkz. middleware/turnstile.ts).
router.post('/self-serve/register',  selfServeRegisterRateLimiter, requireTurnstile, selfServeRegister as RequestHandler);
// #37: düzeltme sonrası tekrar gönderim — admin JWT ile korunan (controller içinde doğrulanır)
router.post('/self-serve/resubmit',  resubmitTenantApplication as RequestHandler);
router.patch('/:id/onboarding',      updateOnboarding      as RequestHandler);
router.get('/:slug/preview',         getTenantPreview      as RequestHandler);
router.post('/:id/invitations',      createInvitation      as RequestHandler);
// U-12B (KARAR-82 B): kurum yöneticisi toplu davet bağlantılarını görür ve iptal eder — admin JWT (controller içinde).
router.get('/:id/invitations',       listInvitationLinks   as RequestHandler);
router.post('/:id/invitations/:linkId/revoke', revokeInvitationLink as RequestHandler);
// U-12C (KARAR-82 C): kişiye özel, e-postaya bağlı, tek kullanımlık davet — admin JWT (controller içinde).
router.post('/:id/invitations/personal', createPersonalInvitation as RequestHandler);

// Davet şablonu — admin JWT ile korunan
router.get('/:id/invitation-templates', getInvitationTemplates as RequestHandler);
router.put('/:id/invitation-templates', saveInvitationTemplate as RequestHandler);

// Faz 3: e-posta listesinden çıkma — auth gerektirmez, token yeterli
// GET /api/tenants/unsubscribe?token=<uuid>
router.get('/unsubscribe', unsubscribeTenant as RequestHandler);

export default router;
