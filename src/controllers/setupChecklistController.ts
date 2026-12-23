/**
 * KARAR-147 — GET /api/admin/setup-checklist
 * Kapı adminRoutes'ta: requireTenant + requireRole('ADMIN'). Kurum oturumdan gelir, istekten DEĞİL.
 */
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { computeSetupChecklist } from '../services/setupChecklist.service.js';

export async function getSetupChecklist(req: RequestWithTenant, res: Response) {
  return res.json(await computeSetupChecklist(req.tenant.tenantId));
}
