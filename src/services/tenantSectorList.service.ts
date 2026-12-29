import { prisma } from '../db.js';
import { canonicalSectorTags, sectorTagKey, SECTOR_CATALOG } from './sectorCatalog.js';

/**
 * Kurumun ortak sektör listesi: sabit liste + yöneticinin onayladığı öneriler + birleştirme hedefleri.
 * Ayrı tablo yok; onay kuyruğu (PendingTag) zaten kurumun kabul ettiği etiketleri tutuyor.
 */
export async function getTenantSectorList(tenantId: string): Promise<string[]> {
  const accepted = await prisma.pendingTag.findMany({
    where: { tenantId, status: { in: ['APPROVED', 'MERGED'] } },
    select: { value: true, status: true, mergedInto: true },
    orderBy: { createdAt: 'asc' },
  });
  const extras = accepted
    .flatMap((tag) => (tag.status === 'MERGED' ? (tag.mergedInto ?? []) : tag.value))
    .sort((a, b) => a.localeCompare(b, 'tr'));
  const labels = SECTOR_CATALOG.map((s) => s.label);
  // "Diğer" her zaman sonda: kurumun ekledikleri ondan önce gelir.
  return canonicalSectorTags([...labels.slice(0, -1), ...extras, ...labels.slice(-1)]);
}

/** Ne ortak listede ne de kişinin mevcut etiketlerinde olan ilk değer; hepsi geçerliyse undefined. */
export async function findUnlistedSector(
  tenantId: string,
  requested: readonly string[],
  currentTags: readonly string[],
): Promise<string | undefined> {
  const allowed = new Set([...(await getTenantSectorList(tenantId)), ...currentTags].map(sectorTagKey));
  return requested.find((tag) => !allowed.has(sectorTagKey(tag)));
}

export const UNLISTED_SECTOR_ERROR = {
  error: 'SEKTOR_LISTEDE_YOK',
  message: 'Seçtiğin sektör listede yok. Listeden seç ya da yeni etiket olarak öner.',
} as const;
