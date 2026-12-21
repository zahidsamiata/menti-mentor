import { Router, type RequestHandler } from 'express';
import { requireTenant } from '../middleware/tenant.js';
import { requireAuth } from '../middleware/authorize.js';
import { getApproachGuides, getStatus, postAnswer } from '../controllers/bigFiveController.js';

const router = Router();
// requireTenant async olduğu için cast gerekli (surveyRoutes ile aynı desen).
router.use(requireTenant as unknown as RequestHandler);
router.use(requireAuth());

// GET  /api/personality/status  → kendi ilerlemen + sıradaki senaryo (bayrak kapalı: {enabled:false})
router.get('/status', getStatus as unknown as RequestHandler);

// POST /api/personality/answers → sıradaki senaryoya "en çok / en az ben" cevabı
router.post('/answers', postAnswer as unknown as RequestHandler);

// GET  /api/personality/approach-guides → onaylı görüşmedeki karşı tarafların arketip kodu (I-01)
router.get('/approach-guides', getApproachGuides as unknown as RequestHandler);

export default router;
