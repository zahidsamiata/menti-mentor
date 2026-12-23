/**
 * I-11 — menti için "Neden bu mentör?" ayrıntısı: iki tarafın ÖRTÜŞEN cevapları.
 *
 * Görünürlük kuralı (içerik belgesi "Eşleşme detay sayfası" Bölüm 1): mentörün üç soru cevapları
 * mentiye OLDUĞU GİBİ dönmez — yalnız mentinin kendi cevabıyla aynı olan kısım döner. Örtüşme yoksa
 * alan boş/null kalır; "cevaplamadı" ile "farklı cevapladı" ayırt edilmez. Mentinin S1 cevabı
 * (mentiNeeds) mentöre bu yolla hiçbir zaman gitmez: uç yalnız mentinin kendisine açıktır.
 *
 * Üç soru cevapları yalnız AYNI kurumdaki mentör için okunur (paylaşımlı havuzda boş kalır) —
 * "Hakkında" metniyle aynı sınır (matching.ts `about`).
 */
import type { MentiNeed, MentorStrength, PriorityValue, SupportApproach } from '@prisma/client';
import { prisma } from '../db.js';
import { normalizeSectorTag } from './mask.js';
import { archetypeCodeFor, rankMentorsForMenti, type RankedMentor } from './matching.js';
import { CATCH_ALL_SECTOR_TAG } from './scoring.js';

/** Mentinin ihtiyacına (S1) karşılık gelen mentör desteği. İki liste aynı sırayla tasarlandı. */
const NEED_TO_STRENGTH: Record<MentiNeed, MentorStrength> = {
  KARAR_VEREMIYORUM: 'YON_BULMA',
  BECERIDE_TAKILDIM: 'BECERI',
  GUVENMIYORUM: 'OZGUVEN',
  INSANLARI_TANIMIYORUM: 'AG_KURMA',
  KONUSACAK_BIRI: 'DINLEME',
};

export interface MatchAnswers {
  sectorTags: readonly string[];
  mentiNeeds: readonly MentiNeed[];
  mentorStrengths: readonly MentorStrength[];
  supportApproach: SupportApproach | null;
  priorityValue: PriorityValue | null;
}

export interface MatchCommonGround {
  /** İki tarafta da olan sektör etiketleri (mentörün yazımıyla). */
  sharedSectors: string[];
  /** Mentinin aradığı ve mentörün verebildiği destek türleri. */
  sharedSupport: MentorStrength[];
  /** İki taraf aynı çalışma biçimini seçtiyse o değer. */
  sharedApproach: SupportApproach | null;
  /** İki taraf için de en önemli olan şey aynıysa o değer. */
  sharedPriority: PriorityValue | null;
}

/** Mentörün etiketlerinden mentide de olanlar — harf duyarsız; boş, tekrar eden ve "diğer" atılır (saf). */
function sharedSectorTags(mentiTags: readonly string[], mentorTags: readonly string[]): string[] {
  const mentiKeys = new Set(mentiTags.map(normalizeSectorTag));
  const shared = new Map<string, string>();
  for (const tag of mentorTags) {
    const key = normalizeSectorTag(tag);
    if (key && key !== CATCH_ALL_SECTOR_TAG && mentiKeys.has(key) && !shared.has(key)) shared.set(key, tag.trim());
  }
  return [...shared.values()];
}

/** Örtüşen cevaplar (saf — DB yok). Örtüşmeyen hiçbir mentör cevabı çıktıya girmez. */
export function buildCommonGround(
  menti: Pick<MatchAnswers, 'sectorTags' | 'mentiNeeds' | 'supportApproach' | 'priorityValue'>,
  mentor: Pick<MatchAnswers, 'sectorTags' | 'mentorStrengths' | 'supportApproach' | 'priorityValue'>,
): MatchCommonGround {
  const wanted = new Set(menti.mentiNeeds.map((n) => NEED_TO_STRENGTH[n]));
  return {
    sharedSectors: sharedSectorTags(menti.sectorTags, mentor.sectorTags),
    sharedSupport: mentor.mentorStrengths.filter((s) => wanted.has(s)),
    sharedApproach: menti.supportApproach === mentor.supportApproach ? menti.supportApproach : null,
    sharedPriority: menti.priorityValue === mentor.priorityValue ? menti.priorityValue : null,
  };
}

const NO_ANSWERS = { mentorStrengths: [], supportApproach: null, priorityValue: null } as const;

/**
 * Mentinin KENDİ listesindeki tek mentör + ortak noktalar. Mentör listede yoksa (başka kurum,
 * onaysız, engelli çift, baraj altı) null — uç 404 döner, varlığı sızmaz.
 */
export async function getMentorMatchDetail(args: {
  mentiId: string;
  mentorId: string;
  tenantId: string;
}): Promise<{ mentor: RankedMentor; mentiArchetype: string | null; commonGround: MatchCommonGround } | null> {
  const { mentiId, mentorId, tenantId } = args;
  const page = await rankMentorsForMenti({ mentiId, mentiTenantId: tenantId, mentorId, limit: 1 });
  const mentor = page.items[0];
  if (!mentor) return null;

  const [menti, mentorAnswers] = await Promise.all([
    prisma.user.findFirst({
      where: { id: mentiId, tenantId },
      select: { sectorTags: true, mentiNeeds: true, supportApproach: true, priorityValue: true, bigFiveProfile: true },
    }),
    prisma.user.findFirst({
      where: { id: mentorId, tenantId },
      select: { mentorStrengths: true, supportApproach: true, priorityValue: true },
    }),
  ]);
  if (!menti) return null;

  return {
    mentor,
    // AN-05: ikiliye özel metin için mentinin KENDİ tipi — yalnız kod, puan dönmez (KARAR-60 A).
    mentiArchetype: archetypeCodeFor(menti.bigFiveProfile, 'MENTI'),
    commonGround: buildCommonGround(menti, { sectorTags: mentor.sectorTags, ...(mentorAnswers ?? NO_ANSWERS) }),
  };
}
