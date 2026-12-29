import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { socialUrlSchema, websiteUrlSchema } from '../services/socialUrl.js';
import { fullNameSchema } from '../services/fullName.js';
import { sanitizeTags, SKILL_TAG_MAX_LENGTH } from '../services/profileTags.js';
import { sendAdminNewUserNotification } from '../services/emailService.js';
import { notifyAdminsPendingUser } from '../services/notificationService.js';
import {
  ACTIVE_MEMBERSHIP_ROLES_SELECT,
  activeMemberRoleWhere,
  ensureMembershipSafe,
  findTenantAdminUsers,
  getActiveMembershipRole,
  roleInTenant,
} from '../services/membership.js';
import { canViewerSeeDiscType, toPublicDiscResultCard } from '../services/discVisibility.js';
import { discLettersFromVector } from '../services/discLetters.js';
import { applyKAnonymity, summarizeSectorsKAnonymous } from '../services/mask.js';
import { validateRequest, sendValidationError } from '../middleware/validate.js';
import { TemperamentResultWriteSchema } from '../services/jsonFieldSchemas.js';
import { USER_CONTACT_SELECT } from '../utils/userSelect.js';
import { closeMeetingsOfInactiveMember } from '../services/adminMeetingClosure.js';
import { checkSuspensionAllowed } from '../services/memberSuspension.js';
import { canonicalSectorTags, industryCodeOf, sectorTagSchema } from '../services/sectorCatalog.js';
import { findUnlistedSector, UNLISTED_SECTOR_ERROR } from '../services/tenantSectorList.service.js';
import { rejectIfTenantUnverified } from '../services/tenantVerificationGate.js';

// ─── Security: Tag Poisoning Prevention ───────────────────────────────────────
// Etiketlerdeki XSS, injection ve kimlik gizleme girişimlerini `sectorTagSchema` önler (sectorCatalog.ts).

const SECTOR_TAGS_SCHEMA = z
  .array(sectorTagSchema)
  .max(20, 'Maksimum 20 sektör etiketi seçilebilir.')
  .optional()
  .transform((tags) => (tags ? canonicalSectorTags(tags) : undefined)); // tek yazım + tekrar eleme

const ListUsersQuerySchema = z.object({
  role: z.enum(['ADMIN', 'MENTOR', 'MENTI']).optional(),
  isActive: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v !== 'false')),
  // Sayfalama (adminListUsers deseniyle aynı): sınırsız findMany ölçekte OOM/timeout riski.
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export async function listUsers(req: RequestWithTenant, res: Response) {
  // KVKK: ADMIN olmayan çağıranın onay durumunu kontrol et.
  // PENDING kullanıcı bu endpoint'e doğrudan istek atarsa PII sızdırılmamalı.
  // countApprovedMentors zaten PII-free alternatifi sunuyor.
  if (req.auth && req.auth.role !== 'ADMIN') {
    const caller = await prisma.user.findFirst({
      where: { id: req.auth.userId, tenantId: req.tenant.tenantId },
      select: { approvalStatus: true },
    });
    if (caller?.approvalStatus !== 'APPROVED') {
      return res.status(403).json({
        error: 'ONAY_BEKLENIYOR',
        message: 'Kullanıcı listesine erişmek için yönetici onayı gerekli.',
      });
    }
  }

  const parsed = validateRequest(ListUsersQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const { role, isActive, page, pageSize } = parsed.data;
  const skip = (page - 1) * pageSize;

  const where = {
    tenantId: req.tenant.tenantId,
    // Peer havuzu kuralı: onaylanmamış (PENDING/REJECTED) üye başka üyelere GÖRÜNMEZ.
    // "Yönetici onayına kadar havuzda görünmez" ilkesi — mentör→menti yönü zaten filtreli
    // (matching.ts APPROVED); bu satır menti→mentör yönünü de aynı kurala bağlar (rol-bağımsız).
    // Admin PENDING'i AYRI endpoint'ten görür (adminListUsers → /api/admin/users); bu endpoint
    // yalnız peer taramasıdır, admin akışını etkilemez.
    approvalStatus: 'APPROVED' as const,
    // AJ-105: rol filtresi bu kurumdaki AKTİF üyelik rolünden (User.role kişi-genel).
    ...(role !== undefined && activeMemberRoleWhere(req.tenant.tenantId, role)),
    ...(isActive !== undefined && { isActive }),
  };

  const [items, total] = await Promise.all([
    prisma.user.findMany({
      where,
      // KVKK/over-fetch: bu endpoint menti'nin mentör-tarama kartını besler
      // (matchingApi.listMentors → /api/users?role=MENTOR). Kart yalnızca fullName,
      // discType, sectorTags, avatarUrl gösterir. Doğrudan PII (email) ve serbest-metin
      // alanlar (bioSummary/expertiseDetails/targetAudience) peer'a DÖNMEZ — profil
      // detayı yalnızca getUser'da (self/admin) sunulur.
      select: {
        id: true,
        role: true,
        ...ACTIVE_MEMBERSHIP_ROLES_SELECT,
        fullName: true,
        isActive: true,
        sectorTags: true,
        discType: true,
        skills: true,
        needsOrientation: true,
        avatarUrl: true, // Kart/havuz gösterimi — public profil görseli (PII değil)
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: pageSize,
      skip,
    }),
    prisma.user.count({ where }),
  ]);

  // KARAR 5 (PII/mahremiyet): discType bakan-rol + hedef-rol çiftine göre kısıtlanır.
  // Menti→mentör yönünde mentörün DISC tipi response'ta HİÇ dönmez (alan tamamen çıkarılır),
  // yalnızca uyum skoru kalır. Mentör→menti ve admin yönlerinde tip korunur. Merkezi kural:
  // discVisibility.canViewerSeeDiscType. Frontend gizleme ek katmandır; asıl kapatma burada.
  // AJ-105: hedef rol bu kurumdaki üyelikten; üyelik yoksa null → yalnız ADMIN görür (kısıtlayıcı taraf).
  // Yanıttaki `role` da kurum-içi roldür (üyelik yoksa eski davranış: User.role).
  const viewerRole = req.auth?.role;
  const safeItems = items.map(({ memberships, ...u }) => {
    const memberRole = roleInTenant(memberships, req.tenant.tenantId);
    const item = { ...u, role: memberRole ?? u.role };
    if (canViewerSeeDiscType(viewerRole, memberRole)) return item;
    const { discType: _hiddenDisc, ...rest } = item;
    return rest;
  });

  return res.json({ items: safeItems, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
}

/**
 * GET /api/users/mentor-count — PENDING dahil tüm kimliği doğrulanmış kullanıcılara açık.
 * Toplam onaylı mentor sayısı + isimsiz alan dağılımı (Y1-B8, KARAR-101 EK) döner — PII yok.
 * Menti bekleme odası "N mentor profili tespit edildi" için kullanılır.
 * KVKK: mentor isimleri/e-postaları hiç gönderilmez.
 *
 * k-anonimlik: eşik (K_ANONYMITY_THRESHOLD) altındaki GERÇEK sayı response'a HİÇ girmez.
 * Küçük kurumda "1 mentor var" bilgisi, kurumu tanıyan biri için kimlik çıkarımıdır.
 * Bu kapı BACKEND'de durmak zorunda: uç `requireAuth()` ile PENDING kullanıcıya da açık
 * (bkz. userRoutes.ts) ve istemci onu doğrudan çağırabilir — frontend guard tek başına yetmez.
 */
export async function countApprovedMentors(req: RequestWithTenant, res: Response) {
  // P-16: kurum-içi rol/sayım kaynağı TenantMembership.role (CLAUDE.md "Veri Modeli") —
  // User.role değil. Bu kurumda aktif MENTOR üyeliği olan, aktif ve onaylı kullanıcılar sayılır.
  // Y1-B8: alan dağılımı için yalnız `sectorTags` okunur (analitik alan, PII değil — backend CLAUDE.md);
  // ad/fotoğraf/profil hiç seçilmez.
  const mentors = await prisma.tenantMembership.findMany({
    where: {
      tenantId: req.tenant.tenantId,
      role:     'MENTOR',
      isActive: true,
      user:     { isActive: true, approvalStatus: 'APPROVED' },
    },
    select: { user: { select: { sectorTags: true } } },
  });
  const total = applyKAnonymity(mentors.length);
  return res.json({
    ...total,
    sectors: summarizeSectorsKAnonymous(mentors.map((m) => m.user.sectorTags), total.suppressed),
  });
}

// GET /api/users/:id — profil detayı.
// IDOR/KVKK: requireAuth tek başına yetmez. Ownership/rol kapısı olmadan aynı tenant'taki
// herhangi bir üye, ID tahmin ederek başkasının HAM PII'sini (discVector, temperamentJson,
// selfProfile, e-posta, CV alanları) çekebilirdi. Çözüm: yalnızca KENDİ kaydı veya ADMIN tam
// veri alır; diğerleri kart/detay için GÜVENLİ minimal set alır (ham DISC vektörü ASLA sızmaz).
// Tenant izolasyonu (where.tenantId) ikinci savunma katmanı olarak korunur (cross-tenant → 404).

// Herkese açık minimal set — havuz kartı/detay için yeterli, ham psikometri/iletişim/CV içermez.
const USER_PUBLIC_SELECT = {
  id: true,
  role: true,
  fullName: true,
  isActive: true,
  sectorTags: true,
  discType: true,            // gösterilebilir DISC tipi (rozet) — ham vektör değil
  discResultCard: true,      // "Aha Anı" kartı (arketip) — peer yanıtında toPublicDiscResultCard ile ham alanlar süzülür (AJ-21)
  skills: true,
  bioSummary: true,
  expertiseDetails: true,
  targetAudience: true,
  websiteUrl: true,          // KARAR-2 A — kişinin kendi koyduğu serbest bağlantı (mentör kartında da görünür)
  avatarUrl: true,
  createdAt: true,
} as const;

// Yalnızca kendi kaydı veya ADMIN — ham PII dahil tam profil.
const USER_FULL_SELECT = {
  ...USER_PUBLIC_SELECT,
  tenantId: true,
  email: true,
  discVector: true,
  temperamentJson: true,
  selfProfile: true,
  volunteerHistory: true,
  pastProjects: true,
  education: true,
  needsOrientation: true,
  expectationCategories: true,
  approvalStatus: true,
  mentorVisibilityEnabled: true,
  // KR-06: profil formu bu uçtan dolduruluyor; iki alan eksik olduğu için form boş açılıyor ve
  // kayıtta null gönderilerek bağlantılar siliniyordu. Yalnız kendi kaydı / yönetici görür.
  linkedinUrl: true,
  instagramUrl: true,
  websiteUrl: true, // KARAR-2 A — profil formu bu uçtan dolar
  // SADE: "Eşleşmeni güçlendir" paneli kartı (üç soru) cevaplandıysa gizlenir — kişi kendi
  // cevabını görür; yalnız kendi kaydı / yönetici (peer seçiminde YOK).
  supportApproach: true,
  priorityValue: true,
  updatedAt: true,
} as const;

export async function getUser(req: RequestWithTenant, res: Response) {
  const targetId = req.params['id'] as string;
  const fullAccess = req.auth?.userId === targetId || req.auth?.role === 'ADMIN';

  // GV-24: komşu uç listUsers ile aynı iki kapı. (1) Onaylanmamış (PENDING/REJECTED) çağıran
  // başkasının kaydını göremez — kendi kaydı (panel/profil formu bu uçtan dolar) serbest kalır.
  // (2) Onaylanmamış hedef yalnız kendisine ve ADMIN'e görünür; peer için "yok" (404) — listede
  // de hiç görünmediği için varlığını sızdırmamak üzere 403 yerine 404 döner.
  if (!fullAccess) {
    // `?? ''`: Prisma'da id: undefined filtreyi düşürür (rastgele kayıt eşleşir) — boş dize eşleşmez.
    const caller = await prisma.user.findFirst({
      where: { id: req.auth?.userId ?? '', tenantId: req.tenant.tenantId },
      select: { approvalStatus: true },
    });
    if (caller?.approvalStatus !== 'APPROVED') {
      return res.status(403).json({
        error: 'ONAY_BEKLENIYOR',
        message: 'Diğer kullanıcıların profillerini görmek için yönetici onayı gerekli.',
      });
    }
  }

  const user = await prisma.user.findFirst({
    where: {
      id: targetId,
      tenantId: req.tenant.tenantId,
      ...(!fullAccess && { approvalStatus: 'APPROVED' as const }),
    },
    select: fullAccess ? USER_FULL_SELECT : USER_PUBLIC_SELECT,
  });

  if (!user) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }

  // AJ-105: hedefin rolü bu kurumdaki AKTİF üyelikten (User.role kişi-genel). Üyelik yoksa DISC
  // kararı kısıtlayıcı tarafa düşer (yalnız ADMIN görür); yanıttaki `role` kurum-içi rol (yoksa User.role).
  const memberRole = await getActiveMembershipRole(user.id, req.tenant.tenantId);
  user.role = memberRole ?? user.role;

  // KARAR 5: public (self/admin olmayan) bakışta discType + discResultCard bakan-rol/hedef-rol
  // çiftine göre kısıtlanır. Menti→mentör detayında ikisi de response'tan çıkarılır (sızıntı yok).
  // fullAccess yolunda (self/admin) USER_FULL_SELECT zaten hepsini içerir — dokunulmaz.
  if (!fullAccess && !canViewerSeeDiscType(req.auth?.role, memberRole)) {
    const { discType: _hiddenDisc, discResultCard: _hiddenCard, ...rest } = user;
    return res.json(rest);
  }

  // #12: self/admin (fullAccess) → DISC çoklu-harf türetilir (USER_FULL_SELECT'te discVector var).
  if ('discVector' in user) {
    return res.json({ ...user, discLetters: discLettersFromVector(user.discVector) });
  }

  // AJ-21: peer (ör. mentör→menti) yönünde USER_PUBLIC_SELECT'te üst düzey discVector yok, AMA
  // eski onboarding kayıtlarında discResultCard içinde ham discVector + rawScores gömülü duruyor.
  // Kart yalnız arketip alanlarıyla döner; ham psikometri peer'a sızmaz.
  return res.json({ ...user, discResultCard: toPublicDiscResultCard(user.discResultCard) });
}

const EXPECTATION_CATEGORY_VALUES = [
  'KARIYER_YONLENDIRME',
  'TEKNIK_BECERI',
  'IS_STAJ_BAGLANTISI',
  'GIRISIMCILIK',
  'KISISEL_GELISIM',
  'SEKTOR_TANIMA',
] as const;

// Serbest-biçim JSON alanları (temperamentJson/volunteerHistory/pastProjects/education)
// için boyut sınırı — JSON bomba (dev boyut / derin nesting) koruması. Bu alanlar admin-only
// yollardan (createUser/updateUser) geliyor ama patchSelfProfile'daki 50-anahtar/100-char
// guard'ıyla aynı ruhta sınırlanır. selfProfile düz obje olduğundan anahtar-sayımı yeterliydi;
// bu alanlar nesne/dizi olabildiğinden serialize-boyut sınırı daha sağlam bir üst sınırdır.
const MAX_JSON_BYTES = 20_000; // ~20KB — meşru CV/mizaç verisi için bol, bomba için dar.
const boundedJson = z
  .any()
  .optional()
  .refine(
    (v) => v === undefined || v === null || JSON.stringify(v).length <= MAX_JSON_BYTES,
    { message: `Alan çok büyük (maksimum ${MAX_JSON_BYTES} karakter).` },
  );

// AJ-95a: temperamentJson psikometrik alan — serbest `boundedJson` yerine mizaç sonucu şeması
// (strict, `jsonFieldSchemas.ts`). Yapısı bozuk gövde 400 VALIDATION alır, yazım yapılmaz.
// `null` artık 400: eskiden `z.any()` geçiriyordu ama Prisma nullable Json alanına çıplak `null`
// kabul etmez (JsonNull ister) → istek zaten 500 ile düşüyordu; alan silme ayrı bir yol değildi.
const TEMPERAMENT_JSON_INPUT = TemperamentResultWriteSchema.optional();

const UpdateUserSchema = z.object({
  fullName: z.string().min(2).max(200).optional(),
  sectorTags: SECTOR_TAGS_SCHEMA,
  discType: z.enum(['D', 'I', 'S', 'C']).nullable().optional(),
  temperamentJson: TEMPERAMENT_JSON_INPUT,
  volunteerHistory: boundedJson,
  pastProjects: boundedJson,
  education: boundedJson,
  skills: z.array(z.string().max(100)).max(30).optional(),
  isActive: z.boolean().optional(),
  expectationCategories: z
    .array(z.enum(EXPECTATION_CATEGORY_VALUES))
    .max(2, 'Maksimum 2 beklenti kategorisi seçilebilir.')
    .optional(),
  // Zengin profil alanları
  bioSummary: z.string().max(2000).nullable().optional(),
  expertiseDetails: z.string().max(2000).nullable().optional(),
  targetAudience: z.string().max(1000).nullable().optional(),
}).strict();

export async function updateUser(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(UpdateUserSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const existing = await prisma.user.findFirst({
    where: { id: req.params['id'] as string, tenantId: req.tenant.tenantId },
    select: { id: true },
  });
  if (!existing) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }

  // B-07 komşu uç: pasife alma `POST /api/admin/users/:id/suspend` ile AYNI korumayı uygular —
  // yönetici kendini ya da kurumun son yöneticisini pasife alamaz.
  if (parsed.data.isActive === false) {
    const check = await checkSuspensionAllowed(req.auth?.userId, existing.id, req.tenant.tenantId);
    if (!check.ok) return res.status(check.status).json({ error: check.error, message: check.message });
  }

  // KVKK/over-fetch (madde 38): select'siz update ham User objesini (password hash +
  // discVector + selfProfile + tüm PII) response'a taşırdı. Bu uç ADMIN-only profil
  // düzenlemesidir → USER_FULL_SELECT ile döner (password global omit + select ile iki kat
  // dışarıda), AYRICA ham psikometri (discVector/temperamentJson/selfProfile) — düzenleme
  // onayı için gereksiz, veri-minimizasyonu — getUser'ın KARAR 5 desenindeki gibi çıkarılır.
  const updated = await prisma.user.update({
    where: { id: existing.id },
    data: parsed.data,
    select: USER_FULL_SELECT,
  });

  // GV-10: pasife alınan kullanıcının oturumu yenilenemez. Elindeki access token'ı
  // requireTenant bir sonraki istekte reddeder (User.isActive=false → 401).
  if (parsed.data.isActive === false) {
    await prisma.refreshToken.deleteMany({ where: { userId: existing.id } });
    await closeMeetingsOfInactiveMember(existing.id, req.tenant.tenantId);
  }

  const { discVector: _dv, temperamentJson: _tj, selfProfile: _sp, ...safe } = updated;
  return res.json(safe);
}

const CreateUserSchema = z.object({
  role: z.enum(['ADMIN', 'MENTOR', 'MENTI']),
  email: z.string().email().max(254),
  fullName: z.string().min(2).max(200),
  sectorTags: SECTOR_TAGS_SCHEMA,
  discType: z.enum(['D', 'I', 'S', 'C']).optional(),
  temperamentJson: TEMPERAMENT_JSON_INPUT,
  expectationCategories: z
    .array(z.enum(EXPECTATION_CATEGORY_VALUES))
    .max(2, 'Maksimum 2 beklenti kategorisi seçilebilir.')
    .optional(),
  // Menti CV
  volunteerHistory: boundedJson,
  pastProjects: boundedJson,
  education: boundedJson,
  skills: z.array(z.string().max(100)).max(30).optional(),
  // Zengin profil alanları
  bioSummary: z.string().max(2000).optional(),
  expertiseDetails: z.string().max(2000).optional(),
  targetAudience: z.string().max(1000).optional(),
});

// ─── PATCH /users/me/profile ──────────────────────────────────────────────────
// Kullanıcı KENDİ profilini düzenler. Roller, onay durumu, DISC tipi bu
// endpoint'ten değiştirilemez — .strict() ile whitelist korunur.
//
// Prisma Json? alanlar (education, pastProjects, volunteerHistory):
//   string → doğrudan kaydedilir, boş string → alan temizlenir (Prisma.DbNull), gönderilmezse dokunulmaz.
// Prisma String? alanlar: null doğrudan kabul edilir.

const NULLABLE_STR = (max: number) =>
  z.preprocess((v) => (v === '' ? null : v), z.string().max(max).nullable().optional());

/** Json? kolonuna yazılacak değer: boş metin alanı temizler, `undefined` alana dokunmaz. */
function jsonTextValue(text: string | null | undefined) {
  return text === null ? Prisma.DbNull : text;
}

const UpdateMyProfileSchema = z.object({
  // PILOT-A: kullanıcı kendi görünen adını düzeltebilir (kayıtta yanlış girildiyse).
  fullName:         fullNameSchema.optional(),
  // String? alanlar — null doğrudan Prisma'ya geçebilir
  bioSummary:       NULLABLE_STR(1000),
  expertiseDetails: NULLABLE_STR(1000),
  targetAudience:   NULLABLE_STR(500),
  linkedinUrl:      socialUrlSchema('linkedin'),
  instagramUrl:     socialUrlSchema('instagram'),
  // KARAR-2 A: tek serbest bağlantı — yalnız https, gömülü kimlik bilgisi yok (services/socialUrl.ts).
  websiteUrl:       websiteUrlSchema(),
  // Json? alanlar — null için Prisma.DbNull dönüşümü controller'da yapılır
  education:        NULLABLE_STR(2000),
  pastProjects:     NULLABLE_STR(2000),
  volunteerHistory: NULLABLE_STR(2000),
  // Array alanlar
  skills:    z.array(z.string().min(1).max(100)).max(30).optional(),
  sectorTags: SECTOR_TAGS_SCHEMA,
  // AN-28: mentörün menti havuzunda GÖRÜNÜR kalmayı istemesi — yalnız MENTOR rolü için
  // anlamlı (aşağıda ROL_UYUMSUZ kontrolü, onboardingController.submitMatchingPreferences
  // ile aynı desen). MENTI/ADMIN gönderirse 403.
  mentorVisibilityEnabled: z.boolean().optional(),
}).strict();

/** Beceri ya da sektör değiştiyse UserProfile'daki karşılıkları aynı yazımda güncellenir. */
function userProfileUpsert(skills: string[] | undefined, sectorTags: string[] | undefined) {
  if (skills === undefined && sectorTags === undefined) return {};
  const data = {
    ...(skills     !== undefined && { skillTags:    sanitizeTags(skills, SKILL_TAG_MAX_LENGTH) }),
    ...(sectorTags !== undefined && { industryCode: industryCodeOf(sectorTags) }),
  };
  return { userProfile: { upsert: { create: data, update: data } } };
}

export async function updateMyProfile(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const parsed = validateRequest(UpdateMyProfileSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const user = await prisma.user.findFirst({
    where: { id: req.auth.userId, tenantId: req.tenant.tenantId },
    select: { id: true, sectorTags: true },
  });
  if (!user) return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });

  if (parsed.data.sectorTags && await findUnlistedSector(req.tenant.tenantId, parsed.data.sectorTags, user.sectorTags)) {
    return res.status(400).json(UNLISTED_SECTOR_ERROR);
  }

  const { education, pastProjects, volunteerHistory, mentorVisibilityEnabled, ...rest } = parsed.data;

  // Rol uyumu (komşu uç: onboardingController.submitMatchingPreferences): kurum-içi rol KAYNAĞI
  // TenantMembership'tir (req.auth.role, middleware/tenant.ts'te üyelikten okunur) — User.role
  // DEĞİL (CLAUDE.md § Veri Modeli). Çapraz-tenant/shared-pool üyelikte User.role "ev" tenant'ına
  // ait olduğundan işlem yapılan tenant'taki gerçek rolden farklı olabilir (bağımsız inceleme
  // bulgusu, AN-28 PR #146). Yalnız MENTOR kendi görünürlüğünü değiştirebilir — MENTI/ADMIN bu
  // alanı gönderirse yanlış-rol sinyali reddedilir.
  if (mentorVisibilityEnabled !== undefined && req.auth.role !== 'MENTOR') {
    return res.status(403).json({
      error: 'ROL_UYUMSUZ',
      message: 'Yalnızca mentörler görünürlük tercihini değiştirebilir.',
    });
  }

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      ...rest,
      education:        jsonTextValue(education),
      pastProjects:     jsonTextValue(pastProjects),
      volunteerHistory: jsonTextValue(volunteerHistory),
      ...(mentorVisibilityEnabled !== undefined && { mentorVisibilityEnabled }),
      // "Sınırlı" etiketi UserProfile.skillTags'e bakar. Yalnız User.skills yazılırsa kayıttan sonra
      // profilinden beceri ekleyen mentörün etiketi hiç kalkmaz; iki alan aynı yazımda güncellenir.
      ...userProfileUpsert(rest.skills, rest.sectorTags),
    },
    select: {
      id:               true,
      fullName:         true,
      bioSummary:       true,
      expertiseDetails: true,
      targetAudience:   true,
      education:        true,
      pastProjects:     true,
      volunteerHistory: true,
      skills:           true,
      sectorTags:       true,
      linkedinUrl:      true,
      instagramUrl:     true,
      websiteUrl:       true,
      mentorVisibilityEnabled: true,
      updatedAt:        true,
    },
  });

  return res.json(updated);
}

export async function patchSelfProfile(req: RequestWithTenant, res: Response) {
  const userId  = req.params['id'] as string;
  const isAdmin = req.auth?.role === 'ADMIN';
  const isSelf  = req.auth?.userId === userId;

  if (!isSelf && !isAdmin) {
    return res.status(403).json({ error: 'YETKISIZ', message: 'Yalnızca kendi profilinizi düzenleyebilirsiniz.' });
  }

  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId: req.tenant.tenantId },
    select: { id: true, selfProfile: true },
  });

  if (!user) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
  }

  if (typeof req.body !== 'object' || Array.isArray(req.body)) {
    return sendValidationError(res, 'Body bir JSON objesi olmalıdır.');
  }

  // Security: selfProfile bomba koruması — maksimum 50 anahtar, 100 char key
  const bodyKeys = Object.keys(req.body as object);
  if (bodyKeys.length > 50) {
    return sendValidationError(res, 'selfProfile en fazla 50 anahtar içerebilir.');
  }
  if (bodyKeys.some((k) => k.length > 100)) {
    return sendValidationError(res, 'selfProfile anahtarları en fazla 100 karakter olabilir.');
  }

  const existing = (user.selfProfile as Record<string, unknown>) ?? {};
  const merged = { ...existing, ...req.body };

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { selfProfile: merged },
    select: { id: true, selfProfile: true, updatedAt: true },
  });

  return res.json(updated);
}

export async function createUser(req: RequestWithTenant, res: Response) {
  const parsed = validateRequest(CreateUserSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  // B-06: onaysız kurumda yönetici doğrudan üye açamaz (davet/kayıt kapısıyla aynı kural).
  if (await rejectIfTenantUnverified(req.tenant.tenantId, res)) return;

  const user = await prisma.user.create({
    data: {
      tenantId: req.tenant.tenantId,
      role: parsed.data.role,
      email: parsed.data.email.toLowerCase(),
      fullName: parsed.data.fullName,
      sectorTags: parsed.data.sectorTags ?? [],
      discType: parsed.data.discType,
      temperamentJson: parsed.data.temperamentJson,
      expectationCategories: parsed.data.expectationCategories ?? [],
      volunteerHistory: parsed.data.volunteerHistory,
      pastProjects: parsed.data.pastProjects,
      education: parsed.data.education,
      skills: parsed.data.skills ?? [],
      bioSummary: parsed.data.bioSummary,
      expertiseDetails: parsed.data.expertiseDetails,
      targetAudience: parsed.data.targetAudience,
    },
    // Explicit select: ham create objesi password/discVector/selfProfile gibi hassas
    // alanları da taşır. Response'ta ve iç mantıkta yalnızca gereken güvenli alanlar.
    select: {
      id: true,
      tenantId: true,
      role: true,
      email: true,
      fullName: true,
      sectorTags: true,
      discType: true,
      isActive: true,
      approvalStatus: true,
      avatarUrl: true,
      createdAt: true,
    },
  });

  // b3: Kurum üyeliğini garanti et. GÜVENLİK: non-fatal — kullanıcı oluşturmayı bozmaz.
  await ensureMembershipSafe(prisma, user.id, user.tenantId, user.role);

  // MENTOR/MENTI kayıtları PENDING başlar — tenant adminlerine bildirim gönder
  if (user.role === 'MENTOR' || user.role === 'MENTI') {
    const [admins, tenantRecord] = await Promise.all([
      // AJ-105: alıcılar bu kurumun AKTİF ADMIN üyeleri (User.role + ana kurum değil).
      findTenantAdminUsers(req.tenant.tenantId, USER_CONTACT_SELECT),
      prisma.tenant.findUnique({
        where: { id: req.tenant.tenantId },
        select: { name: true },
      }),
    ]);
    const tenantName = tenantRecord?.name ?? req.tenant.tenantId;
    for (const admin of admins) {
      void sendAdminNewUserNotification({
        toEmail: admin.email,
        adminName: admin.fullName,
        newUserFullName: user.fullName,
        newUserRole: user.role,
        tenantName,
      });
    }
    void notifyAdminsPendingUser({
      tenantId: req.tenant.tenantId,
      newUserFullName: user.fullName,
      newUserRole: user.role,
    });
  }

  return res.status(201).json(user);
}

// ─── POST /users/me/orientation-completed ────────────────────────────────────

// Menti, görüşme rehberini tamamladıktan sonra bu endpoint'i çağırır.
// needsOrientation=false → kilit kalkar, yeni görüşme alabilir.
export async function completedOrientation(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });

  const user = await prisma.user.findFirst({
    where: { id: req.auth.userId, tenantId: req.tenant.tenantId },
    select: { id: true, needsOrientation: true },
  });
  if (!user) return res.status(404).json({ error: 'NOT_FOUND' });

  if (!user.needsOrientation) {
    return res.json({ message: 'Oryantasyon kilidi zaten açık.', needsOrientation: false });
  }

  await prisma.user.update({
    where: { id: user.id },
    data:  { needsOrientation: false },
  });

  return res.json({ message: 'Görüşme rehberi tamamlandı, kilit kaldırıldı.', needsOrientation: false });
}
