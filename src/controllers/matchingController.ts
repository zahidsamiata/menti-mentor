import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { prisma } from '../db.js';
import { rankMentisForMentor, rankMentorsForMenti, MAX_MATCH_CANDIDATES, type RankedMenti, type RankedMentor } from '../services/matching.js';
import { resolveCrossTenantTarget } from '../services/tenantSharing.js';
import { getMentorMatchDetail } from '../services/mentorMatchDetail.service.js';
import { validateRequest } from '../middleware/validate.js';
import { rejectIfCallerNotApproved } from '../middleware/approvalGate.js';
import { activeMemberRoleWhere, ACTIVE_MEMBERSHIP_ROLES_SELECT, roleInTenant } from '../services/membership.js';
import { trackMatchingFallback } from '../services/matchingFallbackStats.js';

// KARAR 3: qualityMultiplier kullanıcıya gösterilmez (gizli yorumları dolaylı sızdırır).
// DISC tipi açıklanmaz; bunun yerine nitel uyum gerekçesi üretilir.
function buildPublicItem(item: RankedMenti) {
  const { qualityMultiplier: _hidden, personalityKnown: _known, ...rest } = item;
  const reasons: string[] = [];
  if (item.sectorScore > 0) reasons.push('Ortak sektör ve ilgi alanları');
  // TT-01: bir tarafın kişilik sonucu yoksa skor nötr 50'dir — "uyumlu" denmez.
  if (item.personalityKnown && item.discScore > 0) reasons.push('İletişim tarzları uyumlu');
  return { ...rest, compatibilityReason: reasons.join(' · ') || 'Genel profil uyumu' };
}

// U-08: onay kapısı ortak yardımcıda (middleware/approvalGate.ts) — rank-mentors ile aynı kural.

const DISC_VALUES = ['D', 'I', 'S', 'C'] as const;

const RankQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  // Mentor özel filtresi: minimum uyum puanı (0-100)
  minMatchScore: z.coerce.number().min(0).max(100).optional(),
  // Mentor özel filtresi: dışlanacak DISC tipleri, virgülle ayrılmış (örn: "D,S")
  excludeDiscTypes: z
    .string()
    .optional()
    .transform((v) => {
      if (!v) return undefined;
      return v
        .split(',')
        .map((t) => t.trim().toUpperCase())
        .filter((t): t is 'D' | 'I' | 'S' | 'C' => (DISC_VALUES as readonly string[]).includes(t));
    }),
});

// Mentor, sistemin ürettiği sıralı menti listesini görür.
// Opsiyonel filtreler: ?minMatchScore=70&excludeDiscTypes=D,S
export async function getRankedMentisForMentor(req: RequestWithTenant, res: Response) {
  const mentorId = req.params['mentorId'] as string;

  // IDOR koruması: route ADMIN|MENTOR'a açık ama bir MENTOR yalnızca KENDİ aday
  // listesini görebilmeli; başka bir mentörün mentorId'sini geçerek onun aday
  // havuzunu (PII/skor) görmesi engellenir. ADMIN kendi tenant'ındaki her mentörü görür.
  const isAdmin = req.auth?.role === 'ADMIN';
  const isOwner = req.auth?.userId === mentorId;
  if (!isAdmin && !isOwner) {
    return res.status(403).json({
      error: 'YETKISIZ',
      message: 'Yalnızca kendi aday listenizi görüntüleyebilirsiniz.',
    });
  }

  if (await rejectIfCallerNotApproved(req, res)) return;

  const parsed = validateRequest(RankQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const result = await rankMentisForMentor({
    mentorId,
    mentorTenantId: req.tenant.tenantId,
    limit: parsed.data.limit,
    minMatchScore: parsed.data.minMatchScore,
    excludeDiscTypes: parsed.data.excludeDiscTypes,
  });

  // AJ-111: kurum + gün + kademe sayacı (kişi kaydı yok). Boş sonuç sayılmaz — mentör bulunamadı,
  // havuz boş ya da açık eşik herkesi eledi: bu "gevşetme" değil aday yokluğudur.
  // Yangın-ve-unut: yanıtı bekletmez, yazım hatası yanıtı değiştirmez.
  if (result.items.length > 0) trackMatchingFallback(req.tenant.tenantId, result.fallbackLevel);

  return res.json({
    items: result.items.map(buildPublicItem),
    fallbackLevel: result.fallbackLevel,
  });
}

// ─── Menti → Mentör uyum kartı (menti-facing, KARAR 5 güvenli) ────────────────
// KARAR 5: menti mentörün DISC tipini GÖRMEZ — yalnız uyum skorunu (yüzde) + jenerik
// gerekçe görür. buildMentiFacingMentorItem çıktısında discType YOK, discScore YOK ve
// compatibilityReason harf içermez ("İletişim tarzları uyumlu" — hangi DISC olduğu belli değil).
function buildMentiFacingMentorItem(m: RankedMentor) {
  const reasons: string[] = [];
  if (m.sectorScore > 0) reasons.push('Ortak sektör ve ilgi alanları');
  // jenerik — DISC harfi/tipi sızmaz; TT-01: iki tarafta kişilik sonucu yoksa (nötr 50) gösterilmez
  if (m.personalityKnown && m.discScore > 0) reasons.push('İletişim tarzları uyumlu');
  return {
    mentorId:        m.mentorId,
    mentorName:      m.mentorName,
    mentorAvatarUrl: m.mentorAvatarUrl,
    sectorTags:      m.sectorTags,
    skills:          m.skills,
    matchScore:      Math.round(m.totalScore), // menti'ye yüzde olarak gösterilir
    compatibilityReason: reasons.join(' · ') || 'Genel profil uyumu',
    // AN-28: kart soluk mu (KARAR-80/M7 — meşgul VEYA profili eksik, kart GİZLENMEZ) +
    // "Randevu Al" gösterilebilir mi (KARAR-32 revizyonu — değilse yalnız mesaj). İç sebep
    // detayı (isVisibilityFaded/isProfileFaded) menti'ye sızmaz, yalnız nihai iki bayrak döner.
    isFaded:    m.isFaded,
    isBookable: m.isBookable,
    // AJ-66 · KARAR 4: sertifika mahrem değil, herkes görür; ön yüz yalnız true'da rozet gösterir.
    isCertified: m.isCertified,
    // QA A-05: mentörün mentilere yazdığı tanıtım (yalnız aynı kurum; boş alanlar null).
    about: m.about,
    // KARAR-54 (54.1 A): arketip kodu (Big Five açıkken); ön yüz adı + rozeti gösterir. Ham puan yok.
    archetype: m.archetype,
  };
}

// Sektör filtresi metni üst sınırı — serbest metin etiketler için makul tavan (uzun girdi reddedilir).
const MAX_SECTOR_FILTER_LENGTH = 64;

const MentorMatchQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  // AJ-90: sayfalama — kaçıncı mentörden başlanacağı. Tavan: skorlanabilen aday tavanı.
  offset: z.coerce.number().int().min(0).max(MAX_MATCH_CANDIDATES).optional(),
  // SEKTÖR filtresi (KARAR-103). Sektör etiketleri serbest metin (User.sectorTags) — sabit enum
  // yok; bu yüzden sınırlı uzunlukta düz metin kabul edilir. Boş metin = filtre yok.
  sector: z.string().trim().max(MAX_SECTOR_FILTER_LENGTH).optional(),
});

// GET /mentis/:mentiId/mentor-matches — menti, kendisine uygun mentörleri uyum skoruyla görür.
// Route: requireRole('ADMIN','MENTI') + requireSelfOrAdmin('mentiId') (IDOR: başka menti'nin
// listesi görülemez). SALT-OKUMA; canlı eşleştirme yolunu (rankMentisForMentor) değiştirmez.
export async function getRankedMentorsForMenti(req: RequestWithTenant, res: Response) {
  const mentiId = req.params['mentiId'] as string;

  if (await rejectIfCallerNotApproved(req, res)) return;

  const parsed = validateRequest(MentorMatchQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const result = await rankMentorsForMenti({
    mentiId,
    mentiTenantId: req.tenant.tenantId,
    limit: parsed.data.limit,
    offset: parsed.data.offset,
    sector: parsed.data.sector || undefined,
  });

  // GÜVENLİK: iç RankedMentor (discScore taşır) DOĞRUDAN dönmez — menti-safe DTO'ya map edilir.
  // AJ-90: total/limit/offset EK alanlardır — yalnız `items` okuyan eski çağıranlar kırılmaz.
  return res.json({
    items:  result.items.map(buildMentiFacingMentorItem),
    total:  result.total,
    limit:  result.limit,
    offset: result.offset,
    sector: result.sector,
    noMentorsInSector: result.noMentorsInSector,
    availableSectors: result.availableSectors,
  });
}

// GET /mentis/:mentiId/mentor-matches/:mentorId — I-11: menti, listesindeki bir mentörün ayrıntısını
// açar ("Neden bu mentör?"). Kapılar listeyle aynı; mentör mentinin listesinde değilse 404.
export async function getMentorMatchDetailForMenti(req: RequestWithTenant, res: Response) {
  if (await rejectIfCallerNotApproved(req, res)) return;

  const detail = await getMentorMatchDetail({
    mentiId: req.params['mentiId'] as string,
    mentorId: req.params['mentorId'] as string,
    tenantId: req.tenant.tenantId,
  });
  if (!detail) return res.status(404).json({ error: 'NOT_FOUND', message: 'Mentör bulunamadı.' });

  return res.json({ mentor: buildMentiFacingMentorItem(detail.mentor), commonGround: detail.commonGround });
}

const OptInSchema = z.object({
  mentiId: z.string().min(5),
  status: z.enum(['APPROVED', 'REJECTED']).default('APPROVED'),
});

// Rule 2: Mentor, mentilere visibility opt-in verir (Akış A).
// Ice-breaker LLM çağrısı kaldırıldı — menti kendi requestMessage'ını MatchRequest aşamasında yazar.
export async function setVisibilityOptIn(req: RequestWithTenant, res: Response) {
  const mentorId = req.params['mentorId'] as string;
  const parsed = validateRequest(OptInSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const mentor = await prisma.user.findFirst({
    // AJ-105: rol bu kurumdaki üyelikten (User.role değil).
    where: { id: mentorId, tenantId: req.tenant.tenantId, isActive: true, ...activeMemberRoleWhere(req.tenant.tenantId, 'MENTOR') },
    select: { id: true },
  });
  if (!mentor) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Mentor bulunamadı.' });
  }

  if (mentor.id === parsed.data.mentiId) {
    return res.status(400).json({
      error: 'SELF_MATCH_YASAK',
      message: 'Mentör kendini aday listesine ekleyemez.',
    });
  }

  // cross-tenant kasıtlı: menti farklı tenant'tan olabilir (shared pool).
  // resolveCrossTenantTarget hemen ardından izin kontrolünü yapar. AJ-103: paylaşım kapısı
  // rol/aktiflik kontrolünden ÖNCE ve "menti yok" ile AYNI 404'ü verir → paylaşımı kapalı
  // kurumdaki kişinin durumu sızmaz.
  // eslint-disable-next-line no-restricted-syntax -- kurumlar arası erişim (paylaşılan havuz), ardından resolveCrossTenantTarget paylaşım iznini zorlar
  const mentiRow = await prisma.user.findUnique({
    where: { id: parsed.data.mentiId },
    select: { id: true, isActive: true, tenantId: true, ...ACTIVE_MEMBERSHIP_ROLES_SELECT },
  });
  const menti = await resolveCrossTenantTarget(mentiRow, req.tenant.tenantId);
  if (!menti) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Menti bulunamadı.' });
  }

  // AJ-105: rol, kişinin erişimin verildiği kurumdaki (ana kurum — paylaşım izni onun üzerinden)
  // üyeliğinden okunur; User.role kişi-genel olduğu için başka kurumdaki rolü olabilir.
  if (roleInTenant(menti.memberships, menti.tenantId) !== 'MENTI' || !menti.isActive) {
    return res.status(400).json({
      error: 'GECERSIZ_ROL',
      message: 'Hedef kullanıcı aktif bir menti değil.',
    });
  }

  const record = await prisma.visibilityOptIn.upsert({
    where: { mentorId_mentiId: { mentorId: mentor.id, mentiId: menti.id } },
    update: {
      status: parsed.data.status,
      initiatedBy: 'MENTOR',
      tenantId: req.tenant.tenantId,
    },
    create: {
      tenantId: req.tenant.tenantId,
      mentorId: mentor.id,
      mentiId: menti.id,
      status: parsed.data.status,
      initiatedBy: 'MENTOR',
    },
  });

  return res.json(record);
}
