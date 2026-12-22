/**
 * AN-49 — GET /api/admin/evaluation-summary
 * Kapı adminRoutes'ta: requireTenant + requireRole('ADMIN'). Kurum istekten değil oturumdan gelir.
 */
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { computeEvaluationSummary } from '../services/evaluationSummary.service.js';

export async function getEvaluationSummary(req: RequestWithTenant, res: Response) {
  return res.json(await computeEvaluationSummary(req.tenant.tenantId));
}
