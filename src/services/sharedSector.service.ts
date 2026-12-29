/**
 * Bütün kurumlara açılan sektörler. Kurum yöneticisi yalnız kendi listesine ekler; bir alanı herkese
 * açmak öteki kurumların listesini değiştirdiği için yalnız platform yöneticisi yapar (PO 2026-12-29).
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { canonicalSectorTag, isCatalogSector, sectorTagKey } from './sectorCatalog.js';
import { acceptedSectorOf } from './tenantSectorList.service.js';

export interface SectorAddition {
  id: string;
  value: string;
  tenantId: string;
  tenantName: string;
  addedAt: Date;
  shared: boolean;
}

const ACCEPTED = { status: { in: ['APPROVED', 'MERGED'] } } satisfies Prisma.PendingTagWhereInput;

export async function isSharedSector(value: string): Promise<boolean> {
  return (await prisma.sharedSector.count({ where: { key: sectorTagKey(value) } })) > 0;
}

/** Açık alanlar ve kurumların sabit listede olmayan eklemeleri; aynı kurumda aynı alan bir kez döner. */
export async function getPlatformSectors() {
  const [shared, accepted] = await Promise.all([
    prisma.sharedSector.findMany({ select: { id: true, key: true, value: true, createdAt: true } }),
    prisma.pendingTag.findMany({
      where: ACCEPTED,
      select: {
        id: true, value: true, status: true, mergedInto: true, tenantId: true, updatedAt: true,
        tenant: { select: { name: true } },
      },
      orderBy: { updatedAt: 'desc' },
    }),
  ]);
  const sharedKeys = new Set(shared.map((sector) => sector.key));
  const additions = new Map<string, SectorAddition>();
  for (const tag of accepted) {
    const sector = acceptedSectorOf(tag);
    if (!sector || isCatalogSector(sector)) continue;
    const key = sectorTagKey(sector);
    const perTenant = `${tag.tenantId}:${key}`;
    if (additions.has(perTenant)) continue;
    additions.set(perTenant, {
      id: tag.id,
      value: canonicalSectorTag(sector),
      tenantId: tag.tenantId,
      tenantName: tag.tenant.name,
      addedAt: tag.updatedAt,
      shared: sharedKeys.has(key),
    });
  }
  return {
    shared: shared
      .map(({ id, value, createdAt }) => ({ id, value, sharedAt: createdAt }))
      .sort((a, b) => a.value.localeCompare(b.value, 'tr')),
    additions: [...additions.values()],
  };
}

/** Kurumun eklediği alanı herkese açar; zaten açıksa değişiklik yapmaz. Kayıt yoksa null döner. */
export async function shareTenantSector(additionId: string) {
  const tag = await prisma.pendingTag.findFirst({
    where: { id: additionId, ...ACCEPTED },
    select: { value: true, status: true, mergedInto: true, tenantId: true },
  });
  const accepted = tag && acceptedSectorOf(tag);
  if (!accepted || isCatalogSector(accepted)) return null;
  const key = sectorTagKey(accepted);
  const sector = await prisma.sharedSector.upsert({
    where: { key },
    create: { key, value: canonicalSectorTag(accepted) },
    update: {},
    select: { id: true, value: true },
  });
  return { ...sector, tenantId: tag.tenantId };
}

/** Alanı ortak listeden çeker. Kendi listesine eklemiş kurumda ve seçmiş üyelerin profilinde kalır. */
export async function unshareSectorById(id: string): Promise<boolean> {
  return (await prisma.sharedSector.deleteMany({ where: { id } })).count > 0;
}
