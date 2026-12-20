/**
 * PILOT-C — GET /api/admin/pilot-tracking
 * Kapı adminRoutes'ta: requireTenant (aktif üyelik) + requireRole('ADMIN') (kurum-içi üyelik rolü).
 * Kurum izolasyonu: tenantId oturumdaki kurumdan (req.tenant) gelir, istekten DEĞİL.
 */
import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { validateRequest } from '../middleware/validate.js';
import { computePilotTracking } from '../services/pilotTracking.service.js';

const PilotTrackingQuerySchema = z.object({
  role: z.enum(['MENTOR', 'MENTI']).optional(),
});

export async function getPilotTracking(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(PilotTrackingQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const result = await computePilotTracking(req.tenant.tenantId, parsed.data.role);
  return res.json(result);
}
