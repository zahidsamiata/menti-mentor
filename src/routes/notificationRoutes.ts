import { Router, type RequestHandler } from 'express';
import { requireTenant } from '../middleware/tenant.js';
import { requireAuth } from '../middleware/authorize.js';
import { listNotifications } from '../controllers/notificationController.js';

const router = Router();
router.use(requireTenant as unknown as RequestHandler);

// GET / → çan paneli: kullanıcının kendi görüşmelerinden türetilen bildirimler (tablosuz).
router.get('/', requireAuth(), listNotifications as unknown as RequestHandler);

export default router;
