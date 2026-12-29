/**
 * Kurumların eklediği sektörleri bütün kurumlara açma uçları — YALNIZ platform yöneticisi
 * (platformRoutes: requirePlatformAdmin). Yanıtlar kişi bilgisi içermez; yazan işlemler denetim izlidir.
 */
import type { Request, Response } from 'express';
import { auditPlatformAction } from '../services/platformAudit.js';
import { getPlatformSectors, shareTenantSector, unshareSectorById } from '../services/sharedSector.service.js';

const NOT_FOUND = { error: 'NOT_FOUND', message: 'Böyle bir alan bulunamadı.' } as const;

/** GET /api/platform/sectors */
export async function listPlatformSectors(_req: Request, res: Response) {
  return res.json(await getPlatformSectors());
}

/** POST /api/platform/sectors/:id/share — :id kurumun eklediği alanın kaydıdır. */
export async function shareSector(req: Request, res: Response) {
  const sector = await shareTenantSector(req.params['id'] as string);
  if (!sector) return res.status(404).json(NOT_FOUND);
  await auditPlatformAction('SHARE_SECTOR', req, {
    targetType: 'SharedSector', targetId: sector.id, targetTenantId: sector.tenantId,
  });
  return res.json({ ok: true });
}

/** POST /api/platform/sectors/:id/unshare — :id açık alanın kendi kaydıdır. */
export async function unshareSector(req: Request, res: Response) {
  const id = req.params['id'] as string;
  if (!(await unshareSectorById(id))) return res.status(404).json(NOT_FOUND);
  await auditPlatformAction('UNSHARE_SECTOR', req, { targetType: 'SharedSector', targetId: id });
  return res.json({ ok: true });
}
