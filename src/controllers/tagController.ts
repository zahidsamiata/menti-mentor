/**
 * Taxonomy & Tag Yönetimi Controller (Sprint 14)
 *
 * Veri akışı:
 *  1. Kullanıcı sectorTag önermek için POST /api/tags/suggest çağırır
 *  2. PendingTag kuyruğuna PENDING olarak eklenir
 *  3. Admin GET /api/admin/tags/pending ile listeyi görür
 *  4. Admin 3 aksiyon alabilir:
 *     - approve  → kurumun ortak listesine girer, önerenin sectorTags'i güncellenir
 *     - merge    → var olan etikete eşlenir, kullanıcı profili güncellenir
 *     - reject   → sessizce REJECTED yapılır
 *
 * Compliance: Tag değerleri Analytical kategorisinde; PII değil.
 * Kullanıcı bilgisi (submittedBy) birleştirme/onay işlemlerinde kullanılır
 * ama dışa aktarımlarda kullanıcı adıyla eşleştirilmez.
 */

import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { logger } from '../services/logger.js';
import { validateRequest } from '../middleware/validate.js';
import { canonicalSectorTag, sectorTagKey, sectorTagSchema } from '../services/sectorCatalog.js';
import { isSharedSector } from '../services/sharedSector.service.js';
import { getTenantSectorList } from '../services/tenantSectorList.service.js';

// ─── Validasyon şemaları ──────────────────────────────────────────────────────

const SuggestTagSchema = z.object({
  value: z
    .string()
    .min(2, 'Etiket en az 2 karakter olmalı')
    .max(50, 'Etiket en fazla 50 karakter olabilir')
    .regex(/^[a-zçğışöüA-ZÇĞİŞÖÜ0-9\s\-]+$/, 'Etiket geçersiz karakter içeriyor')
    .transform(canonicalSectorTag),
});

const AddTagSchema = z.object({
  value: z
    .string()
    .min(2, 'Alan adı en az 2 karakter olmalı')
    .pipe(sectorTagSchema),
});

const MergeTagSchema = z.object({
  targetTag: z
    .string()
    .min(2)
    .max(50)
    .transform(canonicalSectorTag),
});

const PendingTagListSchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'MERGED', 'REJECTED']).optional().default('PENDING'),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
});

// ─── GET /api/tags/sectors ────────────────────────────────────────────────────

/** Kurumun ortak sektör listesi (saklama yazımıyla). Kişi verisi ya da sayı içermez. */
export async function listSectors(req: RequestWithTenant, res: Response) {
  return res.json({ sectors: await getTenantSectorList(req.tenant.tenantId) });
}

// ─── POST /api/tags/suggest ───────────────────────────────────────────────────

/**
 * Kullanıcı yeni etiket önerisi yapar.
 * Standart havuzda yoksa PendingTag kuyruğuna eklenir.
 * Ortak listede varsa kuyruğa girmez (`inList`); zaten önerilmişse idempotent — hata dönmez.
 * Eşitlik yazım farkına duyarsızdır: "yazilim" ve "yazılım" iki ayrı öneri açmaz.
 */
export async function suggestTag(req: RequestWithTenant, res: Response) {
  if (!req.auth) {
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });
  }

  const parsed = validateRequest(SuggestTagSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const { value } = parsed.data;
  const tenantId = req.tenant.tenantId;
  const submittedBy = req.auth.userId;

  const key = sectorTagKey(value);
  const listed = (await getTenantSectorList(tenantId)).find((sector) => sectorTagKey(sector) === key);
  if (listed) {
    return res.json({ message: 'Bu alan zaten listede; listeden seçebilirsin.', inList: true, value: listed });
  }

  const suggested = await prisma.pendingTag.findMany({
    where: { tenantId },
    select: { value: true, status: true },
  });
  const existing = suggested.find((tag) => sectorTagKey(tag.value) === key);

  if (existing) {
    return res.json({ message: 'Bu etiket zaten incelemede.', status: existing.status });
  }

  const tag = await prisma.pendingTag.create({
    data: { tenantId, value, submittedBy },
    select: { id: true, value: true, status: true, createdAt: true },
  });

  return res.status(201).json({ message: 'Etiket önerisi alındı.', tag });
}

// ─── GET /api/admin/tags/pending ─────────────────────────────────────────────

/** Admin: bekleyen etiket kuyruğunu listele. */
export async function listPendingTags(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(PendingTagListSchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const { status, page, pageSize } = parsed.data;
  const skip = (page - 1) * pageSize;

  const [items, total] = await Promise.all([
    prisma.pendingTag.findMany({
      where: { tenantId: req.tenant.tenantId, status },
      select: {
        id: true,
        value: true,
        status: true,
        mergedInto: true,
        createdAt: true,
        // submittedBy: kullanıcı ID'si — isim/e-posta Analytical veri değil
        submittedBy: true,
      },
      orderBy: { createdAt: 'desc' },
      take: pageSize,
      skip,
    }),
    prisma.pendingTag.count({ where: { tenantId: req.tenant.tenantId, status } }),
  ]);

  return res.json({ items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
}

// ─── POST /api/admin/tags/:id/approve ────────────────────────────────────────

/** Onaylanan ya da birleştirilen etiketi önerenin profiline ekler; zaten varsa ikinci kez eklemez. */
async function addTagToSubmitter(userId: string, tag: string): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax -- userId, kurumla filtrelenmiş PendingTag kaydından gelir
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { sectorTags: true } });
  const key = sectorTagKey(tag);
  if (!user || user.sectorTags.some((current) => sectorTagKey(current) === key)) return;
  await prisma.user.updateMany({
    where: { id: userId, NOT: { sectorTags: { has: tag } } },
    data: { sectorTags: { push: tag } },
  });
}

/**
 * Admin: kurumunun ortak listesine doğrudan alan ekler (PO 2026-12-29). Platform onayı beklemez.
 * Kayıt, öneri onayıyla aynı yerde (PendingTag, APPROVED) durur; yöneticinin kendi profili değişmez.
 * Aynı alan daha önce önerildiyse o kayıt onaylanır; bekliyorduysa önerenin profiline de yazılır.
 */
export async function addTag(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const parsed = validateRequest(AddTagSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const { value } = parsed.data;
  const tenantId = req.tenant.tenantId;
  const key = sectorTagKey(value);

  if ((await getTenantSectorList(tenantId)).some((sector) => sectorTagKey(sector) === key)) {
    return res.status(409).json({ error: 'ZATEN_LISTEDE', message: 'Bu alan zaten listede.' });
  }

  const suggested = await prisma.pendingTag.findMany({
    where: { tenantId },
    select: { id: true, value: true, status: true, submittedBy: true },
  });
  const existing = suggested.find((tag) => sectorTagKey(tag.value) === key);

  if (existing) {
    await prisma.pendingTag.update({
      where: { id: existing.id },
      data: { value, status: 'APPROVED', mergedInto: null },
    });
    if (existing.status === 'PENDING') await addTagToSubmitter(existing.submittedBy, value);
  } else {
    await prisma.pendingTag.create({
      data: { tenantId, value, submittedBy: req.auth.userId, status: 'APPROVED' },
    });
  }

  void logger.info('SYSTEM', 'Admin: Listeye alan eklendi', { value, tenantId });
  return res.status(201).json({ message: 'Alan listeye eklendi.', value });
}

/** Admin: onayladığı ya da eklediği alanı listeden çıkarır. Alanı seçmiş üyelerin profili değişmez. */
export async function removeTag(req: RequestWithTenant, res: Response) {
  const tagId = req.params['id'] as string;
  const tag = await prisma.pendingTag.findFirst({
    where: { id: tagId, tenantId: req.tenant.tenantId, status: 'APPROVED' },
    select: { value: true },
  });
  // Herkese açık alan kurumun kaydı silinse de listede kalırdı; "çıkarıldı" demek yanıltıcı olurdu.
  if (tag && (await isSharedSector(tag.value))) {
    return res.status(409).json({
      error: 'HERKESE_ACIK',
      message: 'Bu alan bütün kurumlara açık; yalnız platform yöneticisi kaldırabilir.',
    });
  }
  const removed = await prisma.pendingTag.updateMany({
    where: { id: tagId, tenantId: req.tenant.tenantId, status: 'APPROVED' },
    data: { status: 'REJECTED' },
  });
  if (removed.count === 0) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Listede böyle bir alan bulunamadı.' });
  }
  void logger.info('SYSTEM', 'Admin: Alan listeden çıkarıldı', { tagId, tenantId: req.tenant.tenantId });
  return res.json({ message: 'Alan listeden çıkarıldı.', tagId });
}

/**
 * Admin: etiketi onaylar.
 * Önerenin sectorTags'ine eklenir ve kurumun ortak listesine girer (getTenantSectorList);
 * diğer üyelerin profili değişmez, isteyen listeden seçer.
 */
export async function approveTag(req: RequestWithTenant, res: Response) {
  const tagId = req.params['id'] as string;

  const tag = await prisma.pendingTag.findFirst({
    where: { id: tagId, tenantId: req.tenant.tenantId },
    select: { id: true, value: true, status: true, submittedBy: true },
  });

  if (!tag) return res.status(404).json({ error: 'NOT_FOUND', message: 'Etiket bulunamadı.' });
  if (tag.status !== 'PENDING') {
    return res.status(409).json({ error: 'GECERSIZ_DURUM', message: 'Bu etiket zaten işlendi.' });
  }

  await prisma.pendingTag.update({ where: { id: tagId }, data: { status: 'APPROVED' } });
  await addTagToSubmitter(tag.submittedBy, tag.value);

  void logger.info('SYSTEM', 'Admin: Etiket onaylandı', { tagId, value: tag.value, tenantId: req.tenant.tenantId });
  return res.json({ message: 'Etiket onaylandı.', tagId, value: tag.value });
}

// ─── POST /api/admin/tags/:id/merge ──────────────────────────────────────────

/**
 * Admin: etiketi mevcut bir etikete eşler.
 * submittedBy kullanıcısının sectorTags'indeki eski etiket yerine hedef etiket yazılır.
 */
export async function mergeTag(req: RequestWithTenant, res: Response) {
  const tagId = req.params['id'] as string;

  const parsed = validateRequest(MergeTagSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const { targetTag } = parsed.data;

  const tag = await prisma.pendingTag.findFirst({
    where: { id: tagId, tenantId: req.tenant.tenantId },
    select: { id: true, value: true, status: true, submittedBy: true },
  });

  if (!tag) return res.status(404).json({ error: 'NOT_FOUND', message: 'Etiket bulunamadı.' });
  if (tag.status !== 'PENDING') {
    return res.status(409).json({ error: 'GECERSIZ_DURUM', message: 'Bu etiket zaten işlendi.' });
  }

  // Tüm kullanıcıların sectorTags'indeki eski etiket değerini hedef etikete güncelle
  // Not: Prisma JSON array güncelleme ham SQL gerektiriyor
  await prisma.$executeRaw`
    UPDATE "User"
    SET "sectorTags" = array_replace("sectorTags", ${tag.value}, ${targetTag})
    WHERE "tenantId" = ${req.tenant.tenantId}
      AND ${tag.value} = ANY("sectorTags")
  `;

  await prisma.pendingTag.update({
    where: { id: tagId },
    data: { status: 'MERGED', mergedInto: targetTag },
  });
  // Bekleyen etiket henüz kimsenin profilinde değildir: yukarıdaki değiştirme öneren kişiyi kapsamaz.
  await addTagToSubmitter(tag.submittedBy, targetTag);

  void logger.info('SYSTEM', 'Admin: Etiket birleştirildi', {
    tagId, from: tag.value, into: targetTag, tenantId: req.tenant.tenantId,
  });

  return res.json({ message: 'Etiket birleştirildi.', tagId, from: tag.value, into: targetTag });
}

// ─── POST /api/admin/tags/:id/reject ─────────────────────────────────────────

/** Admin: etiketi sessizce reddeder — kullanıcıya bildirim gönderilmez. */
export async function rejectTag(req: RequestWithTenant, res: Response) {
  const tagId = req.params['id'] as string;

  const tag = await prisma.pendingTag.findFirst({
    where: { id: tagId, tenantId: req.tenant.tenantId },
    select: { id: true, value: true, status: true },
  });

  if (!tag) return res.status(404).json({ error: 'NOT_FOUND', message: 'Etiket bulunamadı.' });
  if (tag.status !== 'PENDING') {
    return res.status(409).json({ error: 'GECERSIZ_DURUM', message: 'Bu etiket zaten işlendi.' });
  }

  await prisma.pendingTag.update({ where: { id: tagId }, data: { status: 'REJECTED' } });

  void logger.info('SYSTEM', 'Admin: Etiket reddedildi', { tagId, value: tag.value, tenantId: req.tenant.tenantId });
  return res.json({ message: 'Etiket reddedildi.', tagId });
}
