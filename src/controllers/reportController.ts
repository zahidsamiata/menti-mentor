import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { parsePagination, REPORT_PAGE } from '../services/pagination.js';
import { validateRequest } from '../middleware/validate.js';
import { userReportReasonSchema, userReportReviewStatusSchema, userReportStatusSchema } from '../services/statusFieldSchemas.js';

const CreateReportSchema = z.object({
  reason: userReportReasonSchema,
  description: z.string().trim().max(1000).optional(),
});

/**
 * POST /api/users/:id/report — giriş yapmış kullanıcı, :id kullanıcıyı şikayet eder.
 * Güvenlik: tenant izolasyonu (hedef aynı kurumda), kendini şikayet engeli, tekrar (spam) engeli.
 */
export async function createReport(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const targetId = req.params['id'] as string;
  if (targetId === req.auth.userId) {
    return res.status(400).json({ error: 'GECERSIZ_HEDEF', message: 'Kendinizi şikayet edemezsiniz.' });
  }

  const parsed = validateRequest(CreateReportSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const tenantId = req.tenant.tenantId;
  const target = await prisma.user.findFirst({
    where: { id: targetId, tenantId },
    select: { id: true },
  });
  if (!target) return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });

  // Spam engeli: aynı kişiye açık (OPEN) bir şikayet zaten varsa tekrarını engelle.
  const existing = await prisma.userReport.findFirst({
    where: { tenantId, reporterUserId: req.auth.userId, targetUserId: targetId, status: 'OPEN' },
    select: { id: true },
  });
  if (existing) {
    return res.status(409).json({ error: 'ZATEN_SIKAYET', message: 'Bu kullanıcı için zaten bir şikayetiniz inceleniyor.' });
  }

  const report = await prisma.userReport.create({
    data: {
      tenantId,
      reporterUserId: req.auth.userId,
      targetUserId: targetId,
      reason: parsed.data.reason,
      description: parsed.data.description,
    },
    select: { id: true },
  });

  return res.status(201).json({ ok: true, id: report.id });
}

// ─── Tenant admin: kendi kurumunun şikayetleri ────────────────────────────────

const ReportListSchema = z.object({
  status: userReportStatusSchema.optional(),
});

const REPORT_SELECT = {
  id: true,
  reason: true,
  description: true,
  status: true,
  reviewNote: true,
  createdAt: true,
  reporter: { select: { id: true, fullName: true } },
  // B-07: isActive → şikâyet kartında "Üyeyi askıya al / yeniden etkinleştir" düğmesinin durumu
  // (admin üye listesi de aynı alanı döner).
  target: { select: { id: true, fullName: true, isActive: true } },
} as const;

/** GET /api/admin/reports — ADMIN kendi tenant'ının şikayetlerini görür. */
export async function listTenantReports(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(ReportListSchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const { limit, offset } = parsePagination(req.query['limit'], req.query['offset'], REPORT_PAGE);
  const where = { tenantId: req.tenant.tenantId, ...(parsed.data.status ? { status: parsed.data.status } : {}) };
  const [items, total] = await Promise.all([
    prisma.userReport.findMany({
      where,
      select: REPORT_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    }),
    prisma.userReport.count({ where }),
  ]);

  return res.json({ items, total, limit, offset });
}

const ReviewReportSchema = z.object({
  status: userReportReviewStatusSchema,
  note: z.string().trim().max(1000).optional(),
});

/** PATCH /api/admin/reports/:id — ADMIN kendi tenant'ının şikayetini inceler/kapatır. */
export async function reviewTenantReport(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const parsed = validateRequest(ReviewReportSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  // Tenant izolasyonu: rapor bu tenant'a ait olmalı.
  const report = await prisma.userReport.findFirst({
    where: { id: req.params['id'] as string, tenantId: req.tenant.tenantId },
    select: { id: true },
  });
  if (!report) return res.status(404).json({ error: 'NOT_FOUND', message: 'Şikayet bulunamadı.' });

  await prisma.userReport.update({
    where: { id: report.id },
    data: { status: parsed.data.status, reviewNote: parsed.data.note, reviewedBy: req.auth.userId },
  });

  return res.json({ ok: true });
}
