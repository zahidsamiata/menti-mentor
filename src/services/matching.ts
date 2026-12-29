import type { DiscType } from '@prisma/client';
import { prisma } from '../db.js';
import { computeTotalScore, parseDiscVector, type ScoreBreakdown } from './scoring.js';
import { parseBigFiveProfile } from './bigFiveProfileService.js';
import { classifyArchetype } from './archetypeClassifier.js';
import { config } from '../config.js';
import { getAlgorithmWeights } from './algorithmTuner.js';
import { computeProfileCompleteness } from './profile-completeness.service.js';
import { buildListBlockedSet } from './blockList.js';
import { normalizeSectorTag } from './mask.js';
import { sectorTagKey } from './sectorCatalog.js';
import { isTenantSuspended, type TenantStatusFields } from '../middleware/tenantSuspension.js';

/** Paylaşımlı havuz kurumu — aday kurum listesi için gereken alanlar (askı durumu dahil). */
type SharedPoolTenant = { id: string } & TenantStatusFields;

/** Paylaşımlı havuz kurum sorgusunun select'i — iki yön de AYNI alanları okur. */
const SHARED_POOL_TENANT_SELECT = { id: true, isActive: true, verificationStatus: true } as const;
// AJ-28: aday listesi havuz kurumlarının blok listesini de okur (aynı sorgu, ek sorgu yok) —
// eylem uçlarının "iki tarafın kurumu" kuralıyla hizalı (bkz. blockList.buildListBlockedSet).
const SHARED_POOL_TENANT_WITH_BLOCKS_SELECT = { ...SHARED_POOL_TENANT_SELECT, blockedPairs: true } as const;

/**
 * Aday kurum listesi (iki yön ortak): istek kurumu + istek kurumu paylaşımlı havuzdaysa
 * havuzdaki DİĞER kurumlar.
 *
 * Y1-B9b: askıdaki (dondurulmuş / reddedilmiş) kurum havuzdan düşer — kullanıcıları başka
 * kurumların önerilerinde görünmez. Askı kuralı tek yerde: `isTenantSuspended`.
 * İstek kurumunun kendisi listede kalır (askıdaysa isteği zaten requireTenant 4b keser);
 * yalnız askıdaysa başka kurumların adaylarına da açılmaz.
 */
export function buildEligibleTenantIds(
  requestTenantId: string,
  sharedPoolTenants: ReadonlyArray<SharedPoolTenant>,
): string[] {
  const sharedIds = new Set(
    sharedPoolTenants.filter((t) => !isTenantSuspended(t)).map((t) => t.id),
  );
  return [
    requestTenantId,
    ...Array.from(sharedIds).filter((id) => id !== requestTenantId && sharedIds.has(requestTenantId)),
  ];
}

/**
 * TT-01: kullanıcıya "İletişim tarzları uyumlu" demek için kişilik verisi iki tarafta da olmalı.
 * Big Five açıkken herkes yeni testi çözer (KARAR-58 A) → yalnız iki tarafta Big Five profili
 * varsa; kapalıyken eski DISC verisi iki tarafta varsa. Nötr 50 (veri yok) uyum sayılmaz.
 */
export function personalityKnownFor(b: Pick<ScoreBreakdown, 'personalitySource' | 'personalityKnown'>): boolean {
  if (config.features.bigFiveTestEnabled) return b.personalitySource === 'BIG_FIVE';
  return b.personalityKnown;
}

/** Bir kişinin puanlamaya giren alanları — çifti puanlayan her yer bu select'i kullanır. */
export const MATCH_SCORE_INPUT_SELECT = {
  sectorTags: true, discType: true, discVector: true, bigFiveProfile: true,
} as const;

type MatchScoreInput = {
  sectorTags: string[];
  discType: string | null;
  discVector?: unknown;
  bigFiveProfile: unknown;
};

/**
 * Bir mentör-menti çiftinin uyum puanı — listeler, talep kartı ve eşleşme kaydı AYNI hesabı kullanır;
 * aynı çift farklı ekranda farklı yüzde görmesin. Json alanlar doğrulanarak okunur (AJ-94, BF-3).
 * Mentörün aldığı değerlendirmeler (kalite katsayısı) puana GİRMEZ (PO 2026-12-23): eskiden yalnız
 * mentörün listesinde uygulanıyor, mentör ile menti aynı çift için başka yüzde görüyordu.
 */
export function scorePair(
  menti: MatchScoreInput,
  mentor: MatchScoreInput,
  weights: { sectorWeight: number; discWeight: number },
): ScoreBreakdown {
  return computeTotalScore({
    mentiTags:     menti.sectorTags,
    mentorTags:    mentor.sectorTags,
    mentiDisc:     menti.discType as DiscType | null,
    mentorDisc:    mentor.discType as DiscType | null,
    mentiVector:   parseDiscVector(menti.discVector),
    mentiBigFive:  readBigFive(menti.bigFiveProfile),
    mentorBigFive: readBigFive(mentor.bigFiveProfile),
    ...weights,
  });
}

export type RankedMenti = {
  mentiId: string;
  mentiName: string;
  mentiTenantId: string;
  mentiAvatarUrl: string | null; // Kart gösterimi için public profil görseli (yoksa null → baş-harf fallback)
  totalScore: number;
  sectorScore: number;
  discScore: number;
  /** TT-01: iki tarafın da kişilik sonucu var mı (Big Five açıkken: iki tarafta Big Five profili). İç alan — DTO'ya konmaz. */
  personalityKnown: boolean;
  confidence: number;      // 0-1 profil bütünlüğü; UI'da gösterilebilir
  skills: string[];
  fallbackLevel: 0 | 3; // 1 (zaman filtresi) PN-15, 2 (anti-match) BF-2 ile kaldırıldı — bkz. rankMentisForMentor
  warnings: string[];
};

// Fallback kademeleri (tasarım belgesi Karar 2):
// 0: Tüm filtreler aktif
// 1: Zaman filtresi gevşetildi — PN-15 ile kaldırıldı (artık üretilmez)
// 2: Anti-match filtresi kaldırıldı — BF-2 (KARAR-65 = B) ile kademe yok (artık üretilmez)
// 3: Kurum barajını geçen aday yok — baraj altındakiler aynı puan ve sırayla, uyarıyla gösterilir
//    (eskiden bu kademede kişilik puanı atılıyordu: ortak sektör yokken herkes eşit puan alıyor,
//    sıra anlamsızlaşıyor ve aynı çift mentide başka yüzde görüyordu)

// Tenant'a kayıtlı algoritma skor ağırlığını güvenli oku. algorithmTuner.getAlgorithmWeights
// zaten kayıt yoksa DEFAULT (0.6/0.4) döner; buradaki try/catch DB hatasında da varsayılana
// düşürerek canlı eşleştirmenin ASLA patlamamasını garanti eder (madde 87 fix).
export async function getScoringWeightsSafe(
  tenantId: string,
): Promise<{ sectorWeight: number; discWeight: number }> {
  try {
    const w = await getAlgorithmWeights(tenantId);
    return { sectorWeight: w.sectorWeight, discWeight: w.discWeight };
  } catch {
    return { sectorWeight: 0.6, discWeight: 0.4 };
  }
}

// Kararlı sıralama (PS-01): eşit skorda id artan ayırıcı. Skor/sıralama mantığı değişmez;
// yalnız eşitlikte sıra her çağrıda aynı olur (ES2019 sort kararlı ama girdi sırası —
// ORDER BY'sız Postgres sonucu — garanti değildi). id karşılaştırması kod-birimi sırasıdır.
function byScoreDescThenId<T extends { totalScore: number }>(idOf: (item: T) => string) {
  return (a: T, b: T): number => {
    const diff = b.totalScore - a.totalScore;
    if (diff !== 0) return diff;
    const ia = idOf(a);
    const ib = idOf(b);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  };
}

// ─── AN-07 · Aday toplama: skorlamadan ÖNCE kesme yok ─────────────────────────
//
// Önceden aday sorgusu `orderBy: id` + `take: 500` ile SKORDAN ÖNCE kesiliyordu: 500'den
// kalabalık (paylaşımlı) havuzda id'si büyük en iyi adaylar hiç skorlanmıyordu (PS-01
// kararlı ama kapsayıcı değildi). Artık adaylar id-artan sayfalarla (keyset: id > son id)
// toplanır, HEPSİ skorlanır, kesme skordan SONRA yapılır.
// Sayfa boyu eski take ile aynı (500) → küçük havuzda tek sorgu, davranış birebir.
// MAX_MATCH_CANDIDATES bellek/süre emniyet tavanıdır (tek kurum + havuz için fiilen erişilmez);
// aşılırsa id-artan ilk MAX_MATCH_CANDIDATES aday skorlanır (kararlı, PS-01).
//
// Önbellek BİLİNÇLİ OLARAK YOK: sonuç blok listesi (KR-19), kurum askısı (Y1-B9b), profil,
// müsaitlik ve üyelik yazmalarına bağlı; bunların hepsinde geçersizleştirme gerekmeden
// önbellek eski (ör. engellenmiş) adayı gösterebilir. Maliyetin ağır kısmı (menti yönünde
// mentör başına profil-tamamlanma sorguları) artık yalnız döndürülen ilk N'e yapıldığı için
// önbelleğe gerek kalmadı.
export const MATCH_CANDIDATE_PAGE_SIZE = 500;
export const MAX_MATCH_CANDIDATES = 5000;

async function collectCandidatePages<T extends { id: string }>(
  fetchPage: (afterId: string | undefined) => Promise<T[]>,
): Promise<T[]> {
  const all: T[] = [];
  let afterId: string | undefined;
  while (all.length < MAX_MATCH_CANDIDATES) {
    const page = await fetchPage(afterId);
    all.push(...page);
    if (page.length < MATCH_CANDIDATE_PAGE_SIZE) break;
    afterId = page[page.length - 1]!.id;
  }
  return all.slice(0, MAX_MATCH_CANDIDATES);
}

/**
 * Mentörün aday sayfası. `total` = süzgeç ve sınırdan sonra listelenen TÜM mentiler (sayfadan bağımsız);
 * `poolTotal` = süzgeç ve sınırdan önce mentörün havuzundaki onaylı mentiler (engelliler hariç).
 */
export type RankedMentiPage = { items: RankedMenti[]; fallbackLevel: 0 | 3; total: number; poolTotal: number };

export async function rankMentisForMentor(args: {
  mentorId: string;
  mentorTenantId: string;
  limit?: number;
  /** Çağıran tarafından açıkça verilmezse tenant'ın minMatchScoreThreshold değeri taban olur. */
  minMatchScore?: number;
  excludeDiscTypes?: Array<'D' | 'I' | 'S' | 'C'>;
  offset?: number;
}): Promise<RankedMentiPage> {
  // Mentor profili, tenant yapılandırması ve mentor'un kişisel filtresi paralel çek
  const [mentor, tenantConfig, mentorFilter] = await Promise.all([
    // Mentor sorgusu: User.role (global) yerine TenantMembership.role (tenant-başına) kontrol eder.
    // User.tenantId filtresi korunur — Prisma RLS extension override'ı için gerekli.
    prisma.user.findFirst({
      where: {
        id: args.mentorId,
        tenantId: args.mentorTenantId,
        isActive: true,
        memberships: {
          some: { tenantId: args.mentorTenantId, role: 'MENTOR', isActive: true },
        },
      },
      select: {
        id: true,
        tenantId: true,
        sectorTags: true,
        discType: true,
        bigFiveProfile: true, // BF-3 — yalnız bayrak açıkken okunur (readBigFive)
        expectationCategories: true,
      },
    }),
    prisma.tenant.findUnique({
      where:  { id: args.mentorTenantId },
      select: { minMatchScoreThreshold: true, blockedPairs: true },
    }),
    prisma.mentorFilter.findUnique({
      where:  { mentorId: args.mentorId },
      select: { minCompatibilityScore: true, blockedDiscTypes: true, filterEnabled: true },
    }),
  ]);
  if (!mentor) return { items: [], fallbackLevel: 0, total: 0, poolTotal: 0 };

  // Tenant'a kayıtlı skor ağırlığını sıralama başında BİR KEZ oku (N+1 yasak — döngü içinde çekilmez).
  // Okuma/hesap hata verirse eski varsayılan 0.6/0.4'e düş → sıralama asla patlamaz.
  const { sectorWeight, discWeight } = await getScoringWeightsSafe(args.mentorTenantId);

  // Öncelik sırası: çağıranın arg'ı > mentor'un kaydedilmiş filtresi > tenant barajı
  const savedFilter = mentorFilter?.filterEnabled ? mentorFilter : null;

  // explicitMinScore: Kullanıcının/mentorun doğrudan belirlediği eşik (API param + kaydedilmiş filtre).
  // Level 3 fallback'te de uygulanır — mentorun bilinçli seçimidir.
  const explicitMinScore =
    args.minMatchScore ??
    (savedFilter?.minCompatibilityScore ? savedFilter.minCompatibilityScore : undefined);

  // effectiveMinScore: Tam eşik (0-2 arası fallback'lerde kullanılır).
  // Tenant barajı deadlock önlemek için level 3'te atlanır.
  const effectiveMinScore = explicitMinScore ?? tenantConfig?.minMatchScoreThreshold;

  // excludeDiscTypes: arg > kaydedilmiş filtre (filterEnabled aktifse)
  const effectiveExcludeDiscTypes: Array<'D' | 'I' | 'S' | 'C'> =
    args.excludeDiscTypes ??
    (savedFilter?.blockedDiscTypes as Array<'D' | 'I' | 'S' | 'C'> | undefined) ??
    [];

  // Güvenlik düzeltmesi: Cross-tenant adayları önceden filtrele.
  // Tüm shared-pool tenant ID'lerini tek sorguda çek; döngü içi N+1 sorgusunu önle.
  const sharedTenants = await prisma.tenant.findMany({
    where: { isSharedPoolActive: true },
    select: SHARED_POOL_TENANT_WITH_BLOCKS_SELECT,
  });

  // Eligibil tenant ID listesi: istek tenant'ı + her ikisi de shared pool'da olan (askıda
  // olmayan, Y1-B9b) tenant'lar. mentor.tenantId (home tenant) değil args.mentorTenantId
  // (istek tenant'ı) temel alınır — cross-tenant membership'e sahip mentor senaryosunda ikisi farklı olabilir.
  const eligibleTenantIds = buildEligibleTenantIds(args.mentorTenantId, sharedTenants);

  // Aday sorgusu: User.role (global) yerine TenantMembership.role (tenant-başına) kontrol eder.
  // tenantId: { in: eligibleTenantIds } korunur — hem Prisma RLS override hem shared-pool genişlemesi için.
  // Filtreleme SIKILAŞTIRILDI: User.tenantId eligibility + per-tenant MENTI membership aktifliği.
  // AN-07: sayfalı toplama — skorlamadan önce kesme yok (bkz. collectCandidatePages).
  const candidates = await collectCandidatePages((afterId) => prisma.user.findMany({
    where: {
      // Kendi kendine eşleşme yok (PS-07 bulgusu): paylaşımlı havuzda aynı kişi başka kurumda
      // menti olabilir; aday listesinde kendini görmemeli (opt-in ucundaki SELF_MATCH_YASAK ile aynı kural).
      id: afterId ? { not: args.mentorId, gt: afterId } : { not: args.mentorId },
      isActive: true,
      approvalStatus: 'APPROVED',
      tenantId: { in: eligibleTenantIds },
      memberships: {
        some: { tenantId: { in: eligibleTenantIds }, role: 'MENTI', isActive: true },
      },
    },
    select: {
      id: true,
      fullName: true,
      tenantId: true,
      sectorTags: true,
      discType: true,
      discVector: true,   // progressive profiling vektörü
      bigFiveProfile: true, // BF-3 — yalnız bayrak açıkken okunur (readBigFive)
      skills: true,
      avatarUrl: true,    // kart gösterimi — public profil görseli
      expectationCategories: true,
    },
    // Kararlı sıra (PS-01) + keyset sayfalama (AN-07): id artan, sayfa başına 500.
    orderBy: { id: 'asc' },
    take: MATCH_CANDIDATE_PAGE_SIZE,
  }));

  // Admin'in idari blok listesi motora uygulanır. AJ-28: çağıranın kurumu + adayın KENDİ
  // kurumu (kurumlar arası havuzda karşı kurumun yöneticisinin koyduğu blok da sayılır).
  const blockedMentiIds = buildListBlockedSet(mentor.id, tenantConfig?.blockedPairs, sharedTenants, candidates);

  const opts = {
    mentorExpectations:     mentor.expectationCategories as string[],
    mentorTenantId:         args.mentorTenantId,
    excludeDiscTypes:       effectiveExcludeDiscTypes,
    blockedMentiIds,        // idari blok listesi — her fallback kademe için uygulanır
    sectorWeight,           // tenant-özel skor ağırlığı — bir kez okundu, döngüye taşınır
    discWeight,
  };

  // strictFilter: 0-2 kademelerde tam eşiği uygular (tenant barajı dahil).
  // looseFilter:  Level 3 acil çıkışında yalnızca kullanıcı/mentor kaynaklı eşiği uygular.
  //               Tenant konfigürasyon barajı burada kasıtlı olarak atlanır.
  const strictFilter = (items: RankedMenti[]) =>
    effectiveMinScore !== undefined
      ? items.filter((m) => m.totalScore >= effectiveMinScore!)
      : items;

  const looseFilter = (items: RankedMenti[]) =>
    explicitMinScore !== undefined
      ? items.filter((m) => m.totalScore >= explicitMinScore!)
      : items;

  const limit = args.limit ?? 50;
  const offset = args.offset ?? 0;
  const poolTotal = candidates.filter((c) => !blockedMentiIds.has(c.id)).length;

  // Gevşetme kademeleri: 0 tüm filtreler · 3 kurum barajı atlanır.
  // Kademe 1 (zaman/görüşme sıklığı filtresi gevşedi) PN-15 ile kaldırıldı: sıklık tercihi artık
  // toplanmıyor, filtre yok → kademe 0 ile aynı sonucu verirdi.
  // Kademe 2 (anti-match kalktı) BF-2 ile kaldırıldı: KARAR-65 = B ile "D mentör + S menti" eleme
  // kuralı iki yönde de yok → kademe 0 zaten bu çifti içerir, kademe 2 aynı sonucu verirdi.
  // Numaralar BİLEREK kaydırılmadı: AJ-111 sayacında (MatchingFallbackDailyStat.level) geçmiş
  // satırlar 1/2/3 anlamını korusun.
  const scored = scoreAndFilter(candidates, mentor, opts);
  const filtered0 = strictFilter(scored);
  if (filtered0.length > 0) {
    return { items: filtered0.slice(offset, offset + limit), fallbackLevel: 0, total: filtered0.length, poolTotal };
  }

  // Level 3 acil çıkış kapısıdır: yalnızca kullanıcı/mentor kaynaklı eşik (explicitMinScore)
  // uygulanır. Tenant konfigürasyon barajı (tenantConfig.minMatchScoreThreshold) atlanır —
  // aksi hâlde yüksek eşikli tenant'larda ilk eşleşme hiç oluşmaz (aktivasyon deadlock).
  const relaxed = looseFilter(scored);
  return {
    items: relaxed.slice(offset, offset + limit).map((m) => ({
      ...m,
      fallbackLevel: 3 as const,
      warnings: ['Uyum puanı kurumunun alt sınırının altında. Başlamadan önce beklentileri konuşmanız iyi olur.'],
    })),
    fallbackLevel: 3,
    total: relaxed.length,
    poolTotal,
  };
}

/** Mentinin kendini tanıttığı metin ve bağlantı (PII). */
export type MentiAbout = { bioSummary: string | null; websiteUrl: string | null };

/**
 * Mentör adayı tanısın diye listede dönecek mentilerin tanıtımı. Mentör kartındaki `about` ile aynı
 * kural: yalnız mentörün kendi kurumundaki mentiler okunur; başka kurumdaki aday haritada yer almaz.
 */
export async function readMentiAbouts(items: readonly RankedMenti[], tenantId: string): Promise<Map<string, MentiAbout>> {
  const ids = items.filter((m) => m.mentiTenantId === tenantId).map((m) => m.mentiId);
  if (ids.length === 0) return new Map();
  const rows = await prisma.user.findMany({
    where:  { id: { in: ids }, tenantId },
    select: { id: true, bioSummary: true, websiteUrl: true },
  });
  return new Map(rows.map(({ id, ...about }) => [id, about]));
}

/** KARAR-54 (54.1 A): kişinin o roldeki arketip kodu — Big Five kapalıysa ya da profil yoksa null. */
export function archetypeCodeFor(rawBigFive: unknown, role: 'MENTOR' | 'MENTI'): string | null {
  const profile = readBigFive(rawBigFive);
  return profile ? classifyArchetype(profile, role).primary : null;
}

/**
 * BF-3: Big Five profilini YALNIZ bayrak açıkken okur. Bayrak kapalı → her zaman null → kişilik
 * payı eski DISC formülüyle hesaplanır (davranış birebir aynı). Bozuk Json → null (DISC'e düşer).
 */
function readBigFive(raw: unknown) {
  return config.features.bigFiveTestEnabled ? parseBigFiveProfile(raw) : null;
}

type Candidate = {
  id: string;
  fullName: string;
  tenantId: string;
  sectorTags: string[];
  discType: string | null;
  discVector: unknown;          // DB'den gelen JSON — parseDiscVector ile doğrulanır (AJ-94)
  bigFiveProfile: unknown;      // BF-3 — parseBigFiveProfile ile doğrulanır
  skills: string[];
  avatarUrl: string | null;
  expectationCategories: string[];
};

// Senkron filtre — DB çağrısı yok (N+1 sorunu giderildi)
function scoreAndFilter(
  candidates: Candidate[],
  mentor: { id: string; tenantId: string; sectorTags: string[]; discType: string | null; bigFiveProfile: unknown },
  opts: {
    mentorTenantId: string;
    mentorExpectations: string[];
    excludeDiscTypes?: Array<'D' | 'I' | 'S' | 'C'>;
    blockedMentiIds?: Set<string>; // admin tarafından idari olarak bloklanmış menti IDs
    sectorWeight: number;          // tenant-özel skor ağırlığı
    discWeight: number;            // tenant-özel kişilik ağırlığı
  },
): RankedMenti[] {
  const filtered: RankedMenti[] = [];

  for (const c of candidates) {
    // İdari blok kontrolü — her fallback kademesinde uygulanır, atlanamaz
    if (opts.blockedMentiIds?.has(c.id)) continue;

    // Mentor'ın DISC dışlama listesi — mentor panelinden gelen özel filtre. PN-19: Big Five açıkken
    // UYGULANMAZ (filtre ekranda gizli; Big Five mentisinde DISC tipi yok, eski kayıtlı tercih
    // görünmeyen bir eleme yapmasın). Tercih silinmez — bayrak kapanırsa eski davranış döner.
    if (!config.features.bigFiveTestEnabled && opts.excludeDiscTypes && opts.excludeDiscTypes.length > 0 && c.discType) {
      if (opts.excludeDiscTypes.includes(c.discType as 'D' | 'I' | 'S' | 'C')) continue;
    }

    if (opts.mentorExpectations.length > 0 && c.expectationCategories.length > 0) {
      const hasCommon = c.expectationCategories.some((e) => opts.mentorExpectations.includes(e));
      if (!hasCommon) continue;
    }

    const breakdown = scorePair(c, mentor, { sectorWeight: opts.sectorWeight, discWeight: opts.discWeight });

    filtered.push({
      mentiId: c.id,
      mentiName: c.fullName,
      mentiTenantId: c.tenantId,
      mentiAvatarUrl: c.avatarUrl,
      totalScore: breakdown.totalScore,
      sectorScore: breakdown.sectorScore,
      discScore: breakdown.discScore,
      personalityKnown: personalityKnownFor(breakdown),
      confidence: breakdown.confidence,
      skills: c.skills,
      fallbackLevel: 0,
      warnings: [],
    });
  }

  filtered.sort(byScoreDescThenId((m) => m.mentiId));
  return filtered;
}

// ─── Menti → Mentör sıralama (SALT-OKUMA — canlı eşleştirmeye dokunmaz) ────────
//
// GÜVENLİ YOL: mevcut skorlama motorunu (computeTotalScore) TERS yönde yeniden kullanır —
// yeni algoritma YOK. rankMentisForMentor (mentör→menti, canlı eşleştirme) DEĞİŞMEZ; bu
// yalnızca menti'nin "bana uygun mentörler" kartını beslemek için ayrı bir okuma yoludur.
// Menti kendi profiliyle her mentöre karşı uyum skorunu görür (yüzde). KARAR 5 gereği
// çıktı mentörün discType'ını İÇERMEZ; DTO (controller) yalnızca skor + jenerik gerekçe döndürür.

export type RankedMentor = {
  mentorId: string;
  mentorName: string;
  mentorAvatarUrl: string | null;
  sectorTags: string[];
  skills: string[];
  totalScore: number;
  sectorScore: number;
  // discScore İÇ hesaptır — menti response'una (controller DTO'su) KOYULMAZ. Yalnızca
  // "İletişim tarzları uyumlu" gibi jenerik (harfsiz) gerekçe üretmek için kullanılır.
  discScore: number;
  /** TT-01: iki tarafın da kişilik sonucu var mı — yoksa "İletişim tarzları uyumlu" gösterilmez. */
  personalityKnown: boolean;
  confidence: number;
  // AN-28 · KARAR-80/M7 + KARAR-32 revizyonu: mentör GERÇEKTEN randevu alınabilir mi?
  // isVisibilityFaded/isProfileFaded ara-sebeplerdir (testte ayrı doğrulanır); menti-facing
  // DTO'ya (matchingController.buildMentiFacingMentorItem) yalnızca isFaded + isBookable geçer.
  isVisibilityFaded: boolean; // mentör kendi görünürlüğünü kapatmış (User.mentorVisibilityEnabled=false)
  isProfileFaded: boolean;    // mentörün profili "çekirdek tamamlanma" eşiğini geçmemiş
  isBookable: boolean;        // en az bir aktif müsaitlik bloğu VAR ve görünürlük açık — randevu alınabilir
  isFaded: boolean;           // kart soluk mu? (KARAR-80/M7: kart HER ZAMAN kalır, yalnız soluklaşır)
  // AJ-66 · KARAR 4: mentör herhangi bir kurumda sertifikalı mı (kişi-geneli). Menti DTO'suna
  // geçer; ön yüz yalnız true'da "Sertifikalı ✓" gösterir (olumsuz etiket YOK).
  isCertified: boolean;
  // QA A-05: mentörün mentilere yazdığı tanıtım (profil "Hakkımda / Uzmanlık / Kimler benimle
  // görüşmeli"). Yalnız AYNI kurumdaki mentör için dolar (paylaşımlı havuzda null) — aynı alanlar
  // kurum içi akrana GET /api/users/:id (USER_PUBLIC_SELECT) ile zaten açık. mentiNeeds DEĞİL.
  about: MentorAbout | null;
  // KARAR-54 (54.1 A): mentörün arketip KODU (M1-M4) — kartta ad + rozet olarak gösterilir. Yalnız
  // Big Five açıkken ve mentörün çekirdek profili varken dolar; ham OCEAN puanı DÖNMEZ (KARAR-60 A).
  // Big Five kapalıyken (DISC) null — "menti mentörün DISC tipini görmez" kuralı orada aynen geçerli.
  archetype: string | null;
};

export type MentorAbout = {
  bioSummary: string | null;
  expertiseDetails: string | null;
  targetAudience: string | null;
  // KARAR-2 A: mentörün profiline koyduğu tek serbest bağlantı (yalnız https, kayıtta doğrulanır).
  websiteUrl: string | null;
};

/**
 * ALL_PASS: herkes sınırı geçti · APPLIED: altındakiler gizlendi · NONE_PASS: geçen yok, hepsi gösterildi ·
 * NONE_BOOKABLE: geçenlerin hiçbiri randevuya açık değil, hepsi gösterildi (KARAR-104 A).
 */
export type ThresholdOutcome = 'ALL_PASS' | 'APPLIED' | 'NONE_PASS' | 'NONE_BOOKABLE';

// AJ-90: menti mentör havuzu sayfalaması. `total` = eşik sonrası TÜM uygun mentör sayısı
// (sayfadan bağımsız); `offset` bu listede kaçıncı mentörden başlanacağı. Sıra
// byScoreDescThenId ile kararlı (eşit skorda id artan) → ardışık sayfalar arasında tekrar/eksik
// olmaz. offset tavanı MAX_MATCH_CANDIDATES: skorlanan aday sayısı bundan büyük olamaz.
export type RankedMentorPage = {
  items: RankedMentor[];
  total: number;
  /** Uyum sınırı ve sektör süzgecinden ÖNCE mentinin havuzundaki onaylı mentörler (engelliler hariç). */
  poolTotal: number;
  /** Kurumun uyum sınırı (yüzde) ve bu listeye nasıl uygulandığı — ekran sayı farkını bununla açıklar. */
  minScore: number | null;
  thresholdOutcome: ThresholdOutcome;
  limit: number;
  offset: number;
  // SEKTÖR filtresi (KARAR-103: yalnız sektör filtresi kapsamda). Uygulanan filtre (normalize
  // edilmiş) ya da null. noMentorsInSector: filtre VAR ve o sektörde hiç uygun mentör yok —
  // ön yüz "Bu sektörde şu an mentör yok" + "Filtreyi temizle" gösterir.
  sector: string | null;
  noMentorsInSector: boolean;
  // PILOT-D: sektör çipleri — menti'nin (sektör filtresi uygulanmadan) görebildiği TÜM mentörlerin
  // etiketlerinden. Menti bu mentörlerin etiketlerini kartlarda zaten görür (sayfalayarak hepsini),
  // bu yüzden k-anonim maskeye gerek yok; küçük pilotta /users/mentor-count maskesi çipleri boşaltıyordu.
  availableSectors: AvailableSector[];
};

export type AvailableSector = { sector: string; count: number };

/** Sektör çipi üst sınırı — çok etiketli kurumda çip şeridi aşırı uzamasın. */
export const MAX_AVAILABLE_SECTORS = 20;

/**
 * PILOT-D: mentör etiket listelerinden sektör çipleri — saf fonksiyon. Etiketler normalize
 * edilmiş biçimle (matchesSector ile AYNI) gruplanır; etiket ilk görüldüğü ÖZGÜN yazımıyla
 * (kırpılmış) döner. Bir mentör aynı sektörü iki kez taşısa da bir kez sayılır.
 * Sıra: sayı azalan, eşitlikte Türkçe alfabetik.
 */
export function summarizeAvailableSectors(
  sectorTagsPerMentor: ReadonlyArray<ReadonlyArray<string>>,
  max: number = MAX_AVAILABLE_SECTORS,
): AvailableSector[] {
  const byKey = new Map<string, AvailableSector>();
  for (const tags of sectorTagsPerMentor) {
    const seen = new Set<string>();
    for (const raw of tags) {
      const key = sectorTagKey(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = byKey.get(key);
      if (entry) entry.count += 1;
      else byKey.set(key, { sector: raw.trim(), count: 1 });
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.count - a.count || a.sector.localeCompare(b.sector, 'tr'))
    .slice(0, max);
}

/**
 * SEKTÖR filtresi — saf fonksiyon. Etiketlerden biri (normalize edilmiş) istenen sektöre eşitse
 * true. sector boş/undefined/null → filtre yok (true).
 */
export function matchesSector(sectorTags: ReadonlyArray<string>, sector: string | undefined | null): boolean {
  const wanted = sector ? sectorTagKey(sector) : '';
  if (!wanted) return true;
  return sectorTags.some((t) => sectorTagKey(t) === wanted);
}

/**
 * KARAR-104 A: verilen mentörlerden en az biri randevuya açık mı? Açık = görünürlük açık VE en az bir
 * aktif müsaitlik bloğu var (aşağıdaki isBookable ile aynı tanım). Tek sorgu, N+1 yok.
 */
async function anyBookableMentor(
  mentors: ReadonlyArray<{ id: string; mentorVisibilityEnabled: boolean }>,
  eligibleTenantIds: string[],
): Promise<boolean> {
  const visibleIds = mentors.filter((m) => m.mentorVisibilityEnabled).map((m) => m.id);
  if (visibleIds.length === 0) return false;
  const block = await prisma.availabilityBlock.findFirst({
    where: { userId: { in: visibleIds }, tenantId: { in: eligibleTenantIds }, isActive: true },
    select: { id: true },
  });
  return block !== null;
}

export async function rankMentorsForMenti(args: {
  mentiId: string;
  mentiTenantId: string;
  limit?: number;
  offset?: number;
  /** SEKTÖR filtresi — verilirse yalnız bu sektör etiketini taşıyan mentörler döner. */
  sector?: string;
  /** I-11: yalnız bu mentör — listenin kuralları (kurum, onay, engel, baraj) aynen uygulanır. */
  mentorId?: string;
}): Promise<RankedMentorPage> {
  // limit verilmezse eski üst sınır (500) korunur — ağır zenginleştirme sınırsız büyümesin.
  const limit = args.limit || MATCH_CANDIDATE_PAGE_SIZE;
  const offset = args.offset ?? 0;
  const sector = args.sector ? normalizeSectorTag(args.sector) || null : null;
  // Menti'nin KENDİ profili — MENTI membership doğrulaması (tenant-başına rol kaynağı).
  const menti = await prisma.user.findFirst({
    where: {
      id: args.mentiId,
      tenantId: args.mentiTenantId,
      isActive: true,
      memberships: { some: { tenantId: args.mentiTenantId, role: 'MENTI', isActive: true } },
    },
    select: { id: true, tenantId: true, sectorTags: true, discType: true, discVector: true, bigFiveProfile: true },
  });
  if (!menti) return { items: [], total: 0, poolTotal: 0, minScore: null, thresholdOutcome: 'ALL_PASS', limit, offset, sector, noMentorsInSector: false, availableSectors: [] };

  // Eligible tenant listesi: kendi tenant'ı + her iki taraf da shared-pool ise diğerleri
  // (rankMentisForMentor ile AYNI cross-tenant güvenlik deseni).
  // tenantConfig aynı Promise.all'da okunur (N+1 yasak) — KR-19: idari blok listesi
  // (blockedPairs) daha önce bu yönde HİÇ okunmuyordu, yalnız rankMentisForMentor
  // (mentör→menti) tarafında uygulanıyordu. Hangi tenant'ın blockedPairs'ı okunacağı
  // rankMentisForMentor ile SİMETRİK. AJ-28: çağıranın tenant'ı + mentörün KENDİ tenant'ı
  // okunur (havuz kurumlarının blockedPairs'ı sharedTenants sorgusunda gelir) — eylem
  // uçlarıyla (KR-19b isPairBlockedInTenants) aynı kural.
  const [sharedTenants, tenantConfig] = await Promise.all([
    prisma.tenant.findMany({
      where: { isSharedPoolActive: true },
      select: SHARED_POOL_TENANT_WITH_BLOCKS_SELECT,
    }),
    prisma.tenant.findUnique({
      where:  { id: args.mentiTenantId },
      // PS-A4 (KARAR-6 ek(1)): minMatchScoreThreshold burada da okunur — rankMentisForMentor
      // (mentör→menti) ile SİMETRİK taban baraj. Sabit sayı YOK; kurumun kendi ayarı kullanılır.
      select: { blockedPairs: true, minMatchScoreThreshold: true },
    }),
  ]);
  // Y1-B9b: askıdaki kurumlar havuzdan düşer (buildEligibleTenantIds).
  const eligibleTenantIds = buildEligibleTenantIds(args.mentiTenantId, sharedTenants);

  // AN-07: sayfalı toplama — skorlamadan önce kesme yok (bkz. collectCandidatePages).
  // Yalnız skor + kart için gereken hafif alanlar okunur; ağır zenginleştirme (müsaitlik,
  // profil tamamlanma) aşağıda yalnız döndürülecek ilk N mentöre yapılır.
  const rawMentors = await collectCandidatePages((afterId) => prisma.user.findMany({
    where: {
      // kendi kendine eşleşme yok (bkz. rankMentisForMentor)
      id: afterId ? { not: args.mentiId, gt: afterId } : { not: args.mentiId },
      isActive: true,
      approvalStatus: 'APPROVED',
      tenantId: { in: eligibleTenantIds },
      memberships: { some: { tenantId: { in: eligibleTenantIds }, role: 'MENTOR', isActive: true } },
    },
    select: {
      id: true,
      tenantId: true,
      fullName: true,
      avatarUrl: true,
      sectorTags: true,
      discType: true,
      bigFiveProfile: true, // BF-3 — yalnız bayrak açıkken okunur (readBigFive)
      skills: true,
      mentorVisibilityEnabled: true,
      // AJ-66 · KARAR 4 (sertifika rozeti herkese görünür, yalnız pozitif): sertifika kişi-GENELİDİR —
      // mentör HERHANGİ bir kurumdaki üyeliğinde sertifikalıysa sertifikalı sayılır; yönetici havuzu
      // rozetiyle AYNI kural (adminController adminListUsers `memberships` select'i).
      // ⚠️ İÇ İÇE select KASITLI: üst düzey prisma.tenantMembership sorgusuna db.ts RLS eklentisi
      // istek kurumunun tenantId'sini enjekte eder → paylaşımlı havuzdaki başka kurum mentörünün
      // (sertifikası kendi kurumundaki üyelikte durur) rozeti kaybolurdu. Yalnız varlık okunur (id).
      memberships: {
        where:  { isCertified: true },
        select: { id: true },
        take:   1,
      },
    },
    // Kararlı sıra (PS-01) + keyset sayfalama (AN-07): id artan, sayfa başına 500.
    orderBy: { id: 'asc' },
    take: MATCH_CANDIDATE_PAGE_SIZE,
  }));

  // BUG FIX (KR-19): Admin'in idari blok listesi bu yönde de uygulanır — önceden hiç
  // okunmuyordu. AJ-28: mentörün kendi kurumunun listesi de sayılır (kurumlar arası havuz).
  // İdari blok kontrolü — sonraki müsaitlik/tamamlanma sorgularından ÖNCE filtrelenir
  // (blocklu mentör için gereksiz sorgu yapılmaz).
  const blockedMentorIds = buildListBlockedSet(menti.id, tenantConfig?.blockedPairs, sharedTenants, rawMentors);
  const mentors = blockedMentorIds.size > 0
    ? rawMentors.filter((m) => !blockedMentorIds.has(m.id))
    : rawMentors;

  // Tenant-özel skor ağırlığını .map() döngüsünden ÖNCE bir kez oku (N+1 yasak).
  // Hata → varsayılan 0.6/0.4 (patlama yok).
  const weights = await getScoringWeightsSafe(args.mentiTenantId);

  // Önce SKORLA + SIRALA + KES (AN-07): skor yalnız sektör/DISC'e bağlı, bookable/completeness
  // sıralamayı etkilemez → zenginleştirme kesmeden sonra yapılabilir, sonuç birebir aynı.
  const scored = mentors.map((m) => {
    const breakdown = scorePair(menti, m, weights);
    return { mentor: m, breakdown, totalScore: breakdown.totalScore };
  });
  scored.sort(byScoreDescThenId((s) => s.mentor.id));

  // PS-A4 (KARAR-6 ek(1)): menti kendisine UYGUN OLMAYAN mentörü listede görmesin — kurumun
  // kendi barajı (rankMentisForMentor'daki tenant barajı ile SİMETRİK, bkz. :178). Sabit sayı
  // YOK; taban tenant'ın minMatchScoreThreshold'udur ve yalnız SUNUCUDA okunur — istemciden
  // eşik parametresi GÖNDERİLEMEZ (route'ta böyle bir query yok), menti kendi eşiğini
  // gevşetemez. Bu, KARAR-80/M3/M7'deki "kart HER ZAMAN kalır, yalnız soluklaşır" davranışını
  // BOZMAZ: isFaded/isBookable meşguliyet/profil eksikliği içindir, eşik altı mentör ise
  // fading değil TAM ÇIKARMA'dır — farklı bir eksen.
  const threshold = tenantConfig?.minMatchScoreThreshold;
  const aboveThreshold =
    threshold !== undefined ? scored.filter((s) => s.totalScore >= threshold) : scored;

  // Deadlock önleme: rankMentisForMentor'daki level-3 kaçışıyla SİMETRİK (bkz. :278-280) —
  // küçük/yeni kurumda eşiği geçen HİÇ mentör yoksa eşik atlanır; menti "hiç mentör yok"
  // durumuna (PS-10 boş-liste mesajı) yalnız GERÇEKTEN mentör yokken düşer, baraj yüzünden değil.
  // Sınır yalnız uyum yüzdesidir; kaç mentörün geçtiğine bağlı bir alt sayı YOK (PO 2026-12-29).
  // KARAR-104 A: barajı geçen mentörlerin HİÇBİRİ randevuya açık değilse (görünürlük kapalı ya da
  // aktif müsaitlik bloğu yok) baraj altındakiler de gösterilir — menti "kimse yok" sanıp bırakmasın.
  // Soluk kartlar yine soluk kalır; `scored` skora göre sıralı olduğundan geçenler önde durur.
  const thresholdOutcome: ThresholdOutcome =
    aboveThreshold.length === scored.length ? 'ALL_PASS'
    : aboveThreshold.length === 0 ? 'NONE_PASS'
    : (await anyBookableMentor(aboveThreshold.map((s) => s.mentor), eligibleTenantIds)) ? 'APPLIED'
    : 'NONE_BOOKABLE';
  const withinThreshold = thresholdOutcome === 'APPLIED' ? aboveThreshold : scored;

  // SEKTÖR filtresi eşik/kaçış hesabından SONRA uygulanır: filtreli liste, filtresiz listenin
  // birebir alt kümesidir (aynı skor, aynı sıra, aynı baraj). Önce uygulansaydı deadlock kaçışı
  // sektör içinde tetiklenip filtresiz listede görünmeyen eşik-altı mentörleri gösterebilirdi.
  // Tek mentör süzgeci (I-11 ayrıntı sayfası) aynı gerekçeyle burada durur.
  const visible = withinThreshold.filter((s) =>
    (!sector || matchesSector(s.mentor.sectorTags, sector)) &&
    (!args.mentorId || s.mentor.id === args.mentorId));

  // AJ-90: yalnız istenen sayfa zenginleştirilir (müsaitlik/profil sorguları sayfa boyu kadar).
  const top = visible.slice(offset, offset + limit);

  // AN-28: "randevu alınabilir mi" — en az bir aktif müsaitlik bloğu var mı, TEK toplu sorguyla
  // (N+1 yasak, CLAUDE.md "Koşullu Paralellik"). groupBy, mentör başına ayrı sorgu yerine tüm
  // adayları tek seferde döner. AN-07: yalnız döndürülecek mentörler için.
  const mentorIds = top.map((s) => s.mentor.id);
  const activeBlockGroups = mentorIds.length
    ? await prisma.availabilityBlock.groupBy({
        by: ['userId'],
        where: { userId: { in: mentorIds }, tenantId: { in: eligibleTenantIds }, isActive: true },
        _count: true,
      })
    : [];
  const bookableUserIds = new Set(activeBlockGroups.map((g) => g.userId));

  // AN-28/U-19: profil "çekirdek tamamlanma" — computeProfileCompleteness UserProfile yoksa
  // THROW eder (nadir ama olası: mentör onboarding'i bitirmemiş). Tek mentörün profili eksik
  // diye TÜM liste çökmesin → try/catch, güvenli varsayılan = soluk göster (coreComplete:false).
  // AN-07: yalnız döndürülecek ilk N mentör için (önceden 500 adayın hepsi için çalışıyordu).
  const coreCompleteFlags = await Promise.all(
    top.map(async ({ mentor: m }) => {
      try {
        const result = await computeProfileCompleteness(m.id, m.tenantId);
        return result.coreComplete;
      } catch {
        return false;
      }
    }),
  );

  // QA A-05: tanıtım metinleri yalnız döndürülecek ilk N mentör için ve yalnız menti'nin KENDİ
  // kurumundan okunur (explicit select; aday toplama sorgusu hafif kalır).
  const sameTenantTopIds = top.filter(({ mentor: m }) => m.tenantId === args.mentiTenantId).map(({ mentor: m }) => m.id);
  const aboutRows = sameTenantTopIds.length > 0
    ? await prisma.user.findMany({
        where:  { id: { in: sameTenantTopIds }, tenantId: args.mentiTenantId },
        select: { id: true, bioSummary: true, expertiseDetails: true, targetAudience: true, websiteUrl: true },
      })
    : [];
  const aboutById = new Map(aboutRows.map(({ id, ...about }) => [id, about]));

  const items: RankedMentor[] = top.map(({ mentor: m, breakdown }, idx) => {
    const isVisibilityFaded = !m.mentorVisibilityEnabled;
    const hasActiveBlock    = bookableUserIds.has(m.id);
    const isBookable         = hasActiveBlock && m.mentorVisibilityEnabled;
    const isProfileFaded    = !coreCompleteFlags[idx];
    const isFaded           = isVisibilityFaded || isProfileFaded || !isBookable;

    return {
      mentorId:        m.id,
      mentorName:      m.fullName,
      mentorAvatarUrl: m.avatarUrl,
      sectorTags:      m.sectorTags,
      skills:          m.skills,
      totalScore:      breakdown.totalScore,
      sectorScore:     breakdown.sectorScore,
      discScore:       breakdown.discScore,
      personalityKnown: personalityKnownFor(breakdown),
      confidence:      breakdown.confidence,
      isVisibilityFaded,
      isProfileFaded,
      isBookable,
      isFaded,
      isCertified:     m.memberships.length > 0,
      about:           aboutById.get(m.id) ?? null,
      archetype:       archetypeCodeFor(m.bigFiveProfile, 'MENTOR'),
    };
  });

  return {
    items,
    total: visible.length,
    poolTotal: scored.length,
    minScore: threshold ?? null,
    thresholdOutcome,
    limit,
    offset,
    sector,
    noMentorsInSector: sector !== null && visible.length === 0,
    availableSectors: summarizeAvailableSectors(withinThreshold.map((s) => s.mentor.sectorTags)),
  };
}

/**
 * Kurum yöneticisinin gördüğü havuz sayıları: eşleşme listelerine girebilen kendi üyeleri. Koşullar
 * yukarıdaki aday sorgularıyla AYNI (aktif, onaylı, bu kurumda o rolde aktif üyelik) — onay bekleyen,
 * askıdaki ve ana kurumu başka olan üye mentinin/mentörün listesinde de olmadığı için sayılmaz.
 */
export async function countOwnPool(tenantId: string): Promise<{ mentors: number; mentis: number }> {
  const countRole = (role: 'MENTOR' | 'MENTI') => prisma.user.count({
    where: {
      tenantId,
      isActive: true,
      approvalStatus: 'APPROVED',
      memberships: { some: { tenantId, role, isActive: true } },
    },
  });
  const [mentors, mentis] = await Promise.all([countRole('MENTOR'), countRole('MENTI')]);
  return { mentors, mentis };
}
