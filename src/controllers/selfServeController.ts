import { z } from 'zod';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import type { Tenant, User } from '@prisma/client';
import { prisma } from '../db.js';
import { logoUrlSchema } from '../services/logoUrl.js';
import { passwordSchema } from '../services/passwordPolicy.js';
import { signToken, TOKEN_TYPES } from '../middleware/jwtAuth.js';
import { authenticateTenantAdmin, authenticateTenantAdminForParam } from '../middleware/tenantAdminAuth.js';
import { isTenantSuspended, isTenantVerified, TENANT_CLOSED_FOR_SIGNUP_BODY } from '../middleware/tenantSuspension.js';
import { invalidateTenant } from '../services/tenantCache.js';
import { ensureMembership } from '../services/membership.js';
import { recordSignupConsent } from '../services/consentService.js';
import { hashRefreshToken } from '../services/refreshToken.js';
import { config } from '../config.js';
import {
  INVITATION_EXPIRES_IN,
  INVITATION_TTL_DAYS,
  INVITATION_TTL_SECONDS,
  isInvitationLinkActive,
  isInvitationTooOld,
  normalizeInviteEmail,
} from '../services/invitationToken.js';
import { validateRequest } from '../middleware/validate.js';
import { parseDiscVector, type DiscVector } from '../services/scoring.js';
import { invitationFormatSchema, mentorshipSideSchema, onboardingStepSchema, programTemplateSchema } from '../services/statusFieldSchemas.js';
import { sendAlreadyRegisteredEmail, sendTenantReapplyHelpEmail, sendPersonalInvitationEmail, sendTenantApplicationAlert } from '../services/emailService.js';
import { maskEmail } from '../services/mask.js';
import { takePersonalInvitationQuota } from '../middleware/rateLimiter.js';
import { setRefreshCookie, refreshTokenExpiresAt } from '../utils/authCookies.js';
import { releasedTenantSlug } from '../utils/tenantSlug.js';
import { REAPPLICANT_SELECT, buildResubmissionNote, canReapplyForTenant, reopenRejectedTenant } from '../services/rejectedTenantReapply.js';

const BCRYPT_ROUNDS = 12;

// ─── Yardımcılar ──────────────────────────────────────────────────────────────

function generateRefreshToken(): string {
  return crypto.randomBytes(64).toString('hex');
}

const GENERIC_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com',
  'hotmail.com', 'hotmail.co.uk',
  'outlook.com',
  'yahoo.com', 'yahoo.co.uk', 'ymail.com',
  'yandex.com', 'yandex.ru',
  'icloud.com', 'me.com', 'mac.com',
  'proton.me', 'protonmail.com', 'protonmail.ch',
  'live.com', 'msn.com', 'aol.com', 'mail.com',
]);

type DomainTier = 'INSTITUTION' | 'EDU' | 'GENERIC';

function classifyEmailDomain(email: string): DomainTier {
  const domain = email.split('@')[1]?.toLowerCase() ?? '';
  if (GENERIC_EMAIL_DOMAINS.has(domain)) return 'GENERIC';
  if (domain.endsWith('.edu.tr')) return 'EDU';
  return 'INSTITUTION';
}

// ─── DISC Önizleme Motoru (kural tabanlı, LLM yok) ───────────────────────────

const DISC_ARCHETYPES: Record<string, { name: string; emoji: string; power: string }> = {
  D: { name: 'Lider',          emoji: '⚡', power: 'Kararlılık ve Hız'    },
  I: { name: 'İlham Veren',    emoji: '🌟', power: 'İkna ve Enerji'       },
  S: { name: 'Denge Kurucusu', emoji: '🌿', power: 'Güven ve Sabır'       },
  C: { name: 'Analist',        emoji: '🔬', power: 'Doğruluk ve Derinlik' },
};

// Dominant DISC boyutuna göre uyumluluk katmanları
const DISC_COMPAT: Record<string, { green: string; yellow: string; red: string }> = {
  D: { green: 'S', yellow: 'I', red: 'D' },
  I: { green: 'C', yellow: 'D', red: 'I' },
  S: { green: 'D', yellow: 'C', red: 'S' },
  C: { green: 'I', yellow: 'S', red: 'C' },
};

// Toksik eşleşme nedenleri — eş boyut çakışması
const RED_NARRATIVES: Record<string, string> = {
  D: 'İki güçlü lider karakteri aynı ortamda çatışma üretir. Güç mücadelesi mentörlük ilişkisinin önüne geçer.',
  I: 'İki yüksek "I" profili dikkat için yarışır; asıl gelişim hedefi arka planda kalır.',
  S: 'İki yüksek "S" profili pasif bir ilişki dinamiği yaratır. Hiçbiri değişimi başlatmak istemez.',
  C: 'İki yüksek "C" profili analiz döngüsüne girer; kararlar ertelenir, ilerleme durur.',
};

// Güçlü sinerji açıklamaları (dominant boyut × tamamlayıcı boyut)
const GREEN_NARRATIVES: Record<string, Record<string, string>> = {
  D: {
    S: 'Sen hızlı karar alan bir lidersin; bu menti sakinliği ve güveniyle seni dengeler. Kararlılık + Sabır kombinasyonu uzun soluklu ilerleme üretir.',
    C: 'Vizyon ile hassasiyet buluşuyor. Senin hedef odaklı yapın, bu mentinin derin analizi ile tamamlanır; körü körüne hız yerine bilinçli atılım.',
  },
  I: {
    C: 'Senin ilham veren enerjin, bu mentinin titiz analitiğiyle buluştuğunda hem yaratıcı hem sağlam bir gelişim ortaya çıkar.',
    D: 'Coşku ve kararlılık güçlü bir ikili oluşturuyor. Senin fikir üretme hızın, bu mentinin uygulama gücüyle anlam kazanır.',
  },
  S: {
    D: 'Senin güçlü dinleme yeteneğin ve güvenilirliğin, bu mentinin kararlı enerjisini zemine oturtur. Sabır + Hız = Denge.',
    I: 'Sen güven zemini, onlar coşku rüzgârı. İkisi bir arada mentörlük ilişkisini canlı tutar.',
  },
  C: {
    I: 'Senin analitik derinliğin, bu mentinin yaratıcı enerjisiyle buluştuğunda projeler hem doğru hem ilham verici olur.',
    D: 'Veri ve karar birleşiyor. Senin doğruluk odaklı yapın, bu mentinin hız ve cesaretiyle güçlü sonuçlar üretir.',
  },
};

type CompatTier = 'green' | 'yellow' | 'red';

function buildNarrative(
  adminDim: string,
  personaDim: string,
  tier: CompatTier,
): { headline: string; body: string; blockedReason: string | null } {
  const aA = DISC_ARCHETYPES[adminDim];
  const pA = DISC_ARCHETYPES[personaDim];

  if (tier === 'red') {
    return {
      headline: '⚠️ Toksik Eşleşme Engellendi',
      body: RED_NARRATIVES[adminDim] ?? 'Bu DISC kombinasyonu sistematik olarak engellenir.',
      blockedReason: 'DISC_CONFLICT',
    };
  }

  if (tier === 'yellow') {
    return {
      headline: `${aA?.emoji} ${aA?.name} + ${pA?.emoji} ${pA?.name} → Orta Uyum`,
      body: 'Her iki profilin güçlü yanları farklı alanlarda kendini gösterir. Beklentiler net tanımlandığında başarılı bir ilişki mümkün; bilinçli çaba gerektirir.',
      blockedReason: null,
    };
  }

  const specificBody = GREEN_NARRATIVES[adminDim]?.[personaDim]
    ?? `${aA?.power} ve ${pA?.power} birbirini tamamlayan farklı güçler. Gelişim için ideal zemin.`;

  return {
    headline: `${aA?.emoji} ${aA?.name} + ${pA?.emoji} ${pA?.name} → Güçlü Sinerji`,
    body: specificBody,
    blockedReason: null,
  };
}

function getDominantDimension(discVector: Pick<DiscVector, 'D' | 'I' | 'S' | 'C'>): string {
  const dims = ['D', 'I', 'S', 'C'] as const;
  return dims.reduce<(typeof dims)[number]>((best, dim) => (
    discVector[dim] > discVector[best] ? dim : best
  ), 'D');
}

function buildMockPersonas(adminDim: string) {
  const compat = DISC_COMPAT[adminDim] ?? { green: 'S', yellow: 'I', red: adminDim };

  const PERSONA_NAMES   = ['Ayşe K.', 'Burak T.', 'Canan M.'];
  const PERSONA_GOALS   = [
    'Teknik liderliğe geçiş yaparak ekibini büyütmek',
    'Girişimcilik fikrini olgunlaştırıp ilk yatırımcıyla tanışmak',
    'Kariyerinde yurt dışı fırsatları araştırmak',
  ];
  // Sabit skorlar — önizleme tutarlı kalmalı, her yenilemede farklılaşmamalı
  const SCORES = { green: 88, yellow: 57, red: 18 };

  const tiers: CompatTier[] = ['green', 'yellow', 'red'];
  return tiers.map((tier, i) => {
    const personaDim = compat[tier];
    return {
      personaId:  `mock-${tier}-0${i + 1}`,
      name:       PERSONA_NAMES[i],
      discType:   personaDim,
      archetype:  DISC_ARCHETYPES[personaDim],
      goal:       PERSONA_GOALS[i],
      matchScore: SCORES[tier],
      tier,
      ...buildNarrative(adminDim, personaDim, tier),
    };
  });
}

// ─── GET /api/self-serve/check-slug?slug=xxx ─────────────────────────────────
// Herkese açık — kimlik doğrulama gerektirmez.
// Onboarding wizard'da anlık slug müsaitlik kontrolü için kullanılır.

const SlugQuerySchema = z.object({
  slug: z
    .string()
    .min(2)
    .max(50)
    .regex(/^[a-z0-9-]+$/, 'Slug yalnızca küçük harf, rakam ve tire içerebilir'),
});

export async function checkSlugAvailability(req: Request, res: Response) {
  // AJ-43: ortak hata biçimi ({ error: 'VALIDATION', details }). Ön yüz (Step1Slug) başarısız yanıtın
  // gövdesini okumaz; format regex'i istemcide zaten kontrol edilir.
  const parsed = validateRequest(SlugQuerySchema, req.query, res);
  if (!parsed.success) return parsed.response;

  const exists = await prisma.tenant.findUnique({
    where:  { slug: parsed.data.slug },
    select: { verificationStatus: true },
  });

  // KR-20: reddedilen kurumun adresi yeniden alınabilir — selfServeRegister ile AYNI kural.
  const available = !exists || exists.verificationStatus === 'REJECTED';
  return res.json({ available, slug: parsed.data.slug });
}

// ─── POST /api/tenants/self-serve/register ────────────────────────────────────

const SelfServeRegisterSchema = z.object({
  email:            z.string().email('Geçerli bir e-posta adresi girin'),
  password:         passwordSchema,
  name:             z.string().min(2, 'Ad soyad zorunlu').max(120),
  tenantName:       z.string().min(2, 'Kurum adı zorunlu').max(120),
  slug:             z
    .string()
    .min(2, 'Slug en az 2 karakter olmalı')
    .max(50)
    .regex(/^[a-z0-9-]+$/, 'Slug yalnızca küçük harf, rakam ve tire içerebilir'),
  programTemplate:  programTemplateSchema.default('OZEL'),
  // KVKK Md.5 — açık rıza zorunlu.
  kvkkConsent:      z.literal(true, { message: 'KVKK onayı zorunludur.' }),
  // Doğrulama alanları — .edu.tr veya generic domain için zorunlu hale gelir (frontend kontrolü)
  institutionRole:  z.string().min(1).max(200).optional(),
  verificationNote: z.string().min(1).max(1000).optional(),
});

const SLUG_TAKEN_BODY = {
  error:   'SLUG_MEVCUT',
  message: 'Bu kurum adresi (slug) zaten kullanılıyor. Farklı bir tane deneyin.',
} as const;

export async function selfServeRegister(req: Request, res: Response) {
  const parsed = validateRequest(SelfServeRegisterSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const { email, password, name, tenantName, slug, programTemplate, institutionRole, verificationNote } = parsed.data;

  const domainTier = classifyEmailDomain(email);
  const verificationStatus = domainTier === 'INSTITUTION' ? 'AUTO_APPROVED' : 'PENDING_REVIEW';

  const [slugExists, emailExists] = await Promise.all([
    prisma.tenant.findUnique({
      where: { slug },
      select: { id: true, verificationStatus: true },
    }),
    // eslint-disable-next-line no-restricted-syntax -- bilinçli global e-posta araması: e-posta tüm kurumlarda tekil (kayıt tekilliği), yanıt kayıtlı/kayıtsız için aynı
    prisma.user.findUnique({ where: { email }, select: REAPPLICANT_SELECT }),
  ]);

  if (slugExists && slugExists.verificationStatus !== 'REJECTED') {
    return res.status(409).json(SLUG_TAKEN_BODY);
  }
  // Kurum adresi (slug) çakışması AÇIK kalır: kurum adresi zaten herkese açık bir bilgidir
  // (üyeler /join/<slug> linkiyle katılır; check-slug ucu da aynı bilgiyi public verir) → kişi
  // hakkında bir şey sızdırmaz. E-posta ise kişiye aittir → aşağıda gizlenir.

  // bcrypt, e-posta dalından ÖNCE hesaplanır: kayıtlı e-posta dalı hash'i atlarsa yanıt süresi
  // belirgin kısalır ve "bu e-posta kayıtlı" bilgisi zamanlamadan okunabilir.
  // Yeniden başvuru adayında hash YERİNE karşılaştırma yapılır (aynı maliyet) → süre yine ayırt etmez.
  const reapplicant = emailExists && canReapplyForTenant(emailExists) ? emailExists : null;
  const ownsRejectedTenant = reapplicant ? await bcrypt.compare(password, reapplicant.password) : false;
  const hashedPassword = reapplicant ? '' : await bcrypt.hash(password, BCRYPT_ROUNDS);

  const successMessage = verificationStatus === 'AUTO_APPROVED'
    ? 'Kurumunuz başarıyla oluşturuldu.'
    : 'Başvurunuz alındı. Platform ekibimiz en kısa sürede inceleyecektir.';

  // Reddedilen kurumun yöneticisi aynı e-posta + kendi şifresiyle geldi → başvurusu yeniden açılır.
  if (reapplicant && ownsRejectedTenant) {
    const reopened = await reopenRejectedTenant(reapplicant, {
      fullName: name, tenantName, slug, programTemplate, institutionRole, proof: verificationNote,
      slugHolderId: slugExists && slugExists.id !== reapplicant.tenantId ? slugExists.id : undefined,
    });
    if (reopened === 'SLUG_TAKEN') return res.status(409).json(SLUG_TAKEN_BODY);
    if (reopened) {
      notifyPlatformAdmin(reopened.tenant, { isNew: false });
      return respondWithAdminSession(res, 'Başvurunuz alındı. Platform ekibimiz en kısa sürede inceleyecektir.', reopened);
    }
  }

  if (emailExists) {
    // GV-12 — E-posta numaralandırmasını önle (komşu uç authController.register ile AYNI desen):
    // kayıtlı e-postaya "zaten kayıtlı" DEMEYİZ; aynı durum kodu + aynı mesaj döner, hesap
    // sahibine bilgilendirme e-postası gider. Kurum OLUŞTURULMAZ, oturum AÇILMAZ (başkasının
    // e-postasıyla kurum kurup o hesabın adına yönetici oturumu almak mümkün olmamalı).
    // Bilinen sınır: gövdede tenant/accessToken yok (null) — komşu uçtaki `user: null` ile aynı
    // kalıntı; tam ayırt-edilemezlik oturumsuz kayıt (ürün kararı) gerektirir.
    // Şifresi tutmayan yeniden başvuruya ne yapacağı yalnız E-POSTAYLA söylenir (yanıt aynı kalır).
    const notify = reapplicant && !ownsRejectedTenant ? sendTenantReapplyHelpEmail : sendAlreadyRegisteredEmail;
    void notify({ toEmail: email, userName: emailExists.fullName });
    return res.status(201).json({
      message: successMessage,
      tenant:  null,
      user:    null,
    });
  }

  const combinedNote = (institutionRole || verificationNote)
    ? JSON.stringify({ institutionRole, proof: verificationNote })
    : undefined;

  // Atomic transaction: tenant + admin kullanıcı + üyelik
  const { tenant, user } = await prisma.$transaction(async (tx) => {
    // KR-20: adres reddedilmiş bir kurumdaysa önce serbest bırakılır; `slug` tekil olduğundan
    // aksi hâlde aşağıdaki create hata verirdi (500). Durum koşulu tx içinde yeniden denetlenir:
    // kurum bu arada onaylandıysa adresi elinden alınmaz.
    if (slugExists) {
      await tx.tenant.updateMany({
        where: { id: slugExists.id, slug, verificationStatus: 'REJECTED' },
        data:  { slug: releasedTenantSlug(slug) },
      });
    }

    const tenant = await tx.tenant.create({
      data: {
        name:               tenantName,
        slug,
        plan:               'FREE',
        // KR-23 / KARAR-81 (PO, 2026-09-25): "kurulum tamamlandı" işareti kurum kaydıyla AYNI
        // transaction'da yazılır. Önceden işaret ayrı bir PATCH ile (sihirbazın son adımı) yazılıyordu;
        // o istek düşerse kurum taslakta kalıyor ve 96 saatlik taslak temizliği onu siliyordu.
        onboardingStep:     'DONE',
        programTemplate,
        unsubscribeToken:   crypto.randomUUID(),
        kvkkConsentAt:      new Date(),
        verificationStatus,
        verificationNote:   combinedNote,
      },
    });

    const user = await tx.user.create({
      data: {
        tenantId:       tenant.id,
        email,
        password:       hashedPassword,
        authProvider:   'LOCAL',
        fullName:       name,
        role:           'ADMIN',
        approvalStatus: 'APPROVED', // Kurumu kuran yönetici direkt onaylıdır
        isActive:       true,
        // KVKK Md.5 (ispat yükü): SelfServeRegisterSchema kvkkConsent zorunlu; rıza
        // TOPLANIYOR ama User'a anı yazılmıyordu (yalnız Tenant'a). Kurucu admin de
        // birey — kendi User kaydında rıza anı kanıtlanmalı. Bkz. K2 (yol haritası v1-A).
        kvkkConsentAt:  new Date(),
      },
      select: {
        id: true, email: true, fullName: true,
        role: true, tenantId: true,
      },
    });

    // requireTenant middleware'inin TenantMembership.isActive kontrolü için zorunlu.
    // b3: ortak helper (DRY) — tx İÇİNDE, atomik (kurucu admin için membership zorunlu).
    await ensureMembership(tx, user.id, tenant.id, 'ADMIN');

    // KVKK tipli rıza (G1-07) — dual-write. Hem KURUM (tenant) hem KURUCU BİREY (user)
    // için AYDINLATMA + ACIK_RIZA, aynı transaction'da atomik. kvkkConsentAt legacy kalır.
    await recordSignupConsent({ tenantId: tenant.id }, 'SELF_SERVE', { db: tx });
    await recordSignupConsent({ userId: user.id }, 'SELF_SERVE', { db: tx });

    return { tenant, user };
  });

  if (slugExists) invalidateTenant(slugExists.id); // adres değişti; önbellekteki kopya eskidi

  notifyPlatformAdmin(tenant, { isNew: true });

  return respondWithAdminSession(res, successMessage, { tenant, user });
}

/** Platform yöneticisine başvuru haberi. Beklenmez: `send` hata fırlatmaz, kayıt yanıtı gecikmez. */
function notifyPlatformAdmin(tenant: Pick<Tenant, 'name' | 'verificationStatus'>, { isNew }: { isNew: boolean }) {
  void sendTenantApplicationAlert({
    toEmail:     config.platformAdminEmail,
    tenantName:  tenant.name,
    isNew,
    needsReview: tenant.verificationStatus === 'PENDING_REVIEW',
  });
}

/** Kurum başvurusunun ortak sonu: kurucu yönetici için oturum açar ve kayıt yanıtını döner. */
async function respondWithAdminSession(
  res: Response,
  message: string,
  { tenant, user }: {
    tenant: Tenant;
    user: Pick<User, 'id' | 'email' | 'fullName' | 'role'>;
  },
) {
  // AJ-31: önce oturum kaydı, sonra id'sini `sid` olarak taşıyan anahtar (bkz. jwtAuth.ts).
  const rawRefresh = generateRefreshToken();
  const session = await prisma.refreshToken.create({
    data: {
      token:     hashRefreshToken(rawRefresh),
      userId:    user.id,
      expiresAt: refreshTokenExpiresAt(),
    },
    select: { id: true },
  });

  const accessToken = signToken({
    sub:      user.id,
    tenantId: tenant.id,
    role:     'ADMIN',
    fullName: user.fullName,
    sid:      session.id,
  });

  setRefreshCookie(res, rawRefresh);

  return res.status(201).json({
    message,
    tenant: {
      id:                 tenant.id,
      name:               tenant.name,
      slug:               tenant.slug,
      plan:               tenant.plan,
      onboardingStep:     tenant.onboardingStep,
      programTemplate:    tenant.programTemplate,
      verificationStatus: tenant.verificationStatus,
    },
    user: {
      id:       user.id,
      email:    user.email,
      fullName: user.fullName,
      role:     user.role,
    },
    accessToken,
    expiresIn: 3600,
  });
}

// ─── PATCH /api/tenants/:id/onboarding ───────────────────────────────────────

const UpdateOnboardingSchema = z
  .object({
    onboardingStep:  onboardingStepSchema.optional(),
    logoUrl:         logoUrlSchema.optional(),
    primaryColor:    z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Geçerli bir hex renk kodu girin')
      .optional(),
    limits:          z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export async function updateOnboarding(req: Request, res: Response) {
  const ctx = await authenticateTenantAdminForParam(req, res, 'Başka bir kurumun onboarding adımını güncelleyemezsiniz.');
  if (!ctx) return;
  const { tenantId } = ctx;

  const parsed = validateRequest(UpdateOnboardingSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const { onboardingStep, logoUrl, primaryColor, limits } = parsed.data;

  // Hiçbir alan gönderilmemişse 400 dön
  if (!onboardingStep && !logoUrl && !primaryColor && !limits) {
    return res.status(400).json({
      error:   'BOSH_ISTEK',
      message: 'En az bir güncelleme alanı gönderilmelidir.',
    });
  }

  const updated = await prisma.tenant.update({
    where: { id: tenantId },
    data: {
      ...(onboardingStep !== undefined && { onboardingStep }),
      ...(logoUrl        !== undefined && { logoUrl }),
      ...(primaryColor   !== undefined && { primaryColor }),
      ...(limits         !== undefined && { limits }),
    },
    select: {
      id: true, name: true, slug: true,
      plan: true, onboardingStep: true,
      logoUrl: true, primaryColor: true,
      limits: true, programTemplate: true,
    },
  });

  invalidateTenant(tenantId);

  return res.json({ message: 'Onboarding adımı güncellendi.', tenant: updated });
}

// ─── POST /api/tenants/self-serve/resubmit ───────────────────────────────────
// #37: Platform admin "düzeltme iste" dedikten sonra kurum yöneticisi bilgilerini revize edip
// başvurusunu TEKRAR gönderir. Durum CORRECTION_REQUESTED → PENDING_REVIEW. Yalnız kurumun kendi
// ADMIN'i (authenticateTenantAdmin → payload.tenantId, IDOR-safe). correctionNote SİLİNMEZ (geçmiş korunur).
const ResubmitSchema = z.object({
  institutionRole:  z.string().trim().max(200).optional(),
  // Güncellenmiş başvuru kanıtı (görev/ispat). En az 1, en fazla 1000 karakter.
  verificationNote: z.string().trim().min(1, 'Başvuru bilgisi boş olamaz').max(1000),
});

export async function resubmitTenantApplication(req: Request, res: Response) {
  const payload = await authenticateTenantAdmin(req, res);
  if (!payload) return;

  const parsed = validateRequest(ResubmitSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const tenant = await prisma.tenant.findUnique({
    where:  { id: payload.tenantId },
    select: { id: true, verificationStatus: true, verificationNote: true },
  });
  if (!tenant) {
    return res.status(404).json({ error: 'TENANT_BULUNAMADI', message: 'Kurum bulunamadı.' });
  }

  // Yalnız düzeltme istenen kurum tekrar gönderebilir (durum geçişi net kalsın).
  if (tenant.verificationStatus !== 'CORRECTION_REQUESTED') {
    return res.status(409).json({
      error:   'DUZELTME_BEKLENMIYOR',
      message: 'Kurumunuz için bekleyen bir düzeltme talebi bulunmuyor.',
    });
  }

  const { institutionRole, verificationNote } = parsed.data;
  // Kanıtı kayıt akışıyla AYNI biçimde sakla (JSON: görev + ispat).
  const combinedNote = buildResubmissionNote({ institutionRole, proof: verificationNote }, tenant.verificationNote);

  const resubmitted = await prisma.tenant.update({
    where: { id: tenant.id },
    data: {
      verificationNote:   combinedNote,     // güncel kanıt
      verificationStatus: 'PENDING_REVIEW', // tekrar incelemeye
      // correctionNote'a DOKUNULMAZ → düzeltme geçmişi korunur (kişi tarafı red-geçmişi deseni gibi).
    },
    select: { name: true, verificationStatus: true },
  });

  invalidateTenant(tenant.id);
  notifyPlatformAdmin(resubmitted, { isNew: false });

  return res.json({
    message: 'Başvurunuz güncellendi ve tekrar incelemeye gönderildi.',
    verificationStatus: 'PENDING_REVIEW',
  });
}

// ─── GET /api/tenants/:slug/preview ──────────────────────────────────────────

// AJ-55: bu uç `authenticateTenantAdminForParam` KULLANMAZ — URL'de kurum kimliği değil `slug` var;
// eşleşme ancak slug → kurum çözüldükten sonra yapılabilir (aşağıda `payload.tenantId !== tenant.id`).
// Kimlik yine oturumdan gelir, URL yalnız eşleştirilir. Tek slug-ucu olduğu için ayrı yardımcı açılmadı;
// ikinci bir `/:slug/...` kurum-yönetici ucu eklenirse eşleşmeyi `tenantAdminAuth.ts`'e taşı.
export async function getTenantPreview(req: Request, res: Response) {
  const payload = await authenticateTenantAdmin(req, res);
  if (!payload) return;

  const slug = req.params['slug'] as string;

  const tenant = await prisma.tenant.findUnique({
    where:  { slug },
    select: { id: true, name: true, slug: true, plan: true, programTemplate: true },
  });
  if (!tenant) {
    return res.status(404).json({ error: 'TENANT_BULUNAMADI', message: 'Kurum bulunamadı.' });
  }

  if (payload.tenantId !== tenant.id) {
    return res.status(403).json({
      error:   'YETKI_YOK',
      message: 'Bu kurumun önizlemesine erişim yetkiniz yok.',
    });
  }

  // Admin'in DISC vektörünü oku (findUnique → RLS extension filtrelemez, doğrudan güvenli)
  // eslint-disable-next-line no-restricted-syntax -- kişinin kendi kaydı, kimlik oturumdan (doğrulanmış token payload.sub)
  const admin = await prisma.user.findUnique({
    where:  { id: payload.sub },
    select: { discVector: true, discType: true },
  });

  // AJ-95 (AJ-94 7b eki): vektör doğrulanarak okunur — doğrulamasız `as Record<string, number>`
  // bozuk kayıtta (metin/NaN/eksik anahtar) baskın boyutu sessizce yanlış seçiyordu. Bozuk ya da
  // eski (confidence'sız) vektör eşleştirmedeki gibi "vektör yok" sayılır → aynı 422 yolu.
  const discVector = parseDiscVector(admin?.discVector ?? null);
  if (!discVector) {
    return res.status(422).json({
      error:   'DISC_TESTI_EKSIK',
      message: 'Önizleme için önce DISC kişilik testini tamamlamanız gerekmektedir.',
      hint:    '/api/questions endpoint\'inden sorular alınabilir.',
    });
  }

  const dominantDim = getDominantDimension(discVector);
  const adminArch   = DISC_ARCHETYPES[dominantDim];
  const personas    = buildMockPersonas(dominantDim);

  const blockedCount = personas.filter((p) => p.tier === 'red').length;
  const matchedCount = personas.length - blockedCount;

  return res.json({
    preview: true,
    tenant:  { id: tenant.id, name: tenant.name, slug: tenant.slug },
    adminProfile: {
      dominantDimension: dominantDim,
      archetype:         adminArch,
      discVector,
    },
    personas,
    meta: {
      total:        personas.length,
      matchedCount,
      blockedCount,
      message: `${adminArch?.emoji} ${adminArch?.name} profilinizle sistemimiz ${matchedCount} uyumlu eşleşme üretti ve ${blockedCount} toksik eşleşmeyi engelledi.`,
    },
  });
}

// ─── Davet Token Yardımcıları ─────────────────────────────────────────────────

interface InvitationTokenClaims {
  tenantId:        string;
  role:            'MENTOR' | 'MENTI';
  type:            'invitation';
  typ:             'invitation'; // AJ-87
  invitedByName?:  string;
  invitedByTitle?: string;
  lid?:            string; // U-12B — InvitationLink.id
  iat?:            number;
  exp?:            number;
}

function signInvitationToken(
  tenantId: string,
  role: 'MENTOR' | 'MENTI',
  linkId: string,
  invitedByName?: string,
  invitedByTitle?: string,
): string {
  // AJ-87: `typ` ortak tür alanı (erişim/state anahtarlarıyla aynı desen); `type` davet doğrulamasının ilk koşuludur.
  const payload: Omit<InvitationTokenClaims, 'iat' | 'exp'> = { tenantId, role, type: 'invitation', typ: TOKEN_TYPES.INVITATION, lid: linkId };
  if (invitedByName) payload.invitedByName = invitedByName;
  if (invitedByTitle) payload.invitedByTitle = invitedByTitle;
  return jwt.sign(payload, config.jwt.secret, { expiresIn: INVITATION_EXPIRES_IN } as jwt.SignOptions);
}

function verifyInvitationToken(token: string): InvitationTokenClaims | null {
  try {
    const decoded = jwt.verify(token, config.jwt.secret) as InvitationTokenClaims;
    // type guard: normal auth token'larının bu endpoint'e geçmesini engelle.
    // AJ-98: tür-siz eski davetlerin 7 günlük ömrü doldu; `typ` artık zorunlu.
    if (decoded.type !== 'invitation' || decoded.typ !== TOKEN_TYPES.INVITATION) return null;
    // U-12: 30 günlük `exp` taşıyan eski bağlantılar da 7. günde kapanır (services/invitationToken.ts).
    return isInvitationTooOld(decoded.iat) ? null : decoded;
  } catch {
    return null;
  }
}

// ─── POST /api/tenants/:id/invitations ───────────────────────────────────────

const CreateInvitationSchema = z.object({
  role:            z.enum(['MENTOR', 'MENTI']),
  invitedByName:   z.string().max(100).optional(),
  invitedByTitle:  z.string().max(100).optional(),
});

export async function createInvitation(req: Request, res: Response) {
  const ctx = await authenticateTenantAdminForParam(req, res, 'Başka bir kurumun davet linkini oluşturamazsınız.');
  if (!ctx) return;
  const { tenantId } = ctx;

  const parsed = validateRequest(CreateInvitationSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const tenant = await prisma.tenant.findUnique({
    where:  { id: tenantId },
    select: { id: true, name: true, displayName: true, slug: true, verificationStatus: true },
  });
  if (!tenant) {
    return res.status(404).json({ error: 'TENANT_BULUNAMADI', message: 'Kurum bulunamadı.' });
  }

  // B-06: düzeltme istenen (CORRECTION_REQUESTED) kurum da onaylı değildir → davet yok.
  if (!isTenantVerified(tenant.verificationStatus)) {
    return res.status(403).json({
      error:   'TENANT_ONAY_BEKLENIYOR',
      message: 'Kurumunuzun başvurusu henüz onaylanmadı. Onay alındıktan sonra davet gönderebilirsiniz.',
    });
  }

  const { role, invitedByName, invitedByTitle } = parsed.data;
  // U-12B: önce kayıt (iptal edilebilsin), sonra kaydın id'sini taşıyan token.
  const link = await prisma.invitationLink.create({
    data: {
      tenantId,
      role,
      createdById: ctx.payload.sub,
      expiresAt:   new Date(Date.now() + INVITATION_TTL_SECONDS * 1000),
    },
    select: { id: true },
  });
  const invitationToken = signInvitationToken(tenantId, role, link.id, invitedByName, invitedByTitle);
  const invitationLink  = `${config.frontendBaseUrl}/join?token=${invitationToken}`;

  return res.status(201).json({
    invitationLink,
    token:     invitationToken,
    expiresIn: INVITATION_EXPIRES_IN,
    role,
    invitedByName:  invitedByName ?? null,
    invitedByTitle: invitedByTitle ?? null,
    tenant: {
      id:   tenant.id,
      name: tenant.displayName ?? tenant.name,
      slug: tenant.slug,
    },
  });
}

// ─── U-12B (KARAR-82 B): toplu davet bağlantıları — listele / iptal et ──────────

/** Listede gösterilen geçmiş: süresi dolmuş ve iptal edilmiş bağlantılar da 30 gün görünür (iz). */
const INVITATION_LINK_LIST_DAYS = 30;
const INVITATION_LINK_LIST_LIMIT = 50;

// GET /api/tenants/:id/invitations — kurumun bağlantıları (tokenın kendisi DÖNMEZ; yalnız kayıt bilgisi).
export async function listInvitationLinks(req: Request, res: Response) {
  const ctx = await authenticateTenantAdminForParam(req, res, 'Başka bir kurumun davet linklerini göremezsiniz.');
  if (!ctx) return;

  const since = new Date(Date.now() - INVITATION_LINK_LIST_DAYS * 24 * 60 * 60 * 1000);
  // U-12C: kişiye özel davetin e-postası ve kullanım anı da döner (yalnız aynı kurumun yöneticisine;
  // e-postayı zaten bu yönetici yazdı). Davetle oluşan kullanıcının id'si (usedById) DÖNMEZ.
  const links = await prisma.invitationLink.findMany({
    where:   { tenantId: ctx.tenantId, createdAt: { gte: since } },
    select:  { id: true, role: true, createdAt: true, expiresAt: true, revokedAt: true, email: true, usedAt: true },
    orderBy: { createdAt: 'desc' },
    take:    INVITATION_LINK_LIST_LIMIT,
  });
  const now = Date.now();
  return res.json({
    items: links.map((l) => ({
      ...l,
      kind:   l.email ? 'PERSONAL' : 'BULK',
      status: invitationLinkStatus(l, now),
    })),
  });
}

/** Liste durumu (saf): iptal > kullanıldı (U-12C) > süresi doldu > geçerli. */
export function invitationLinkStatus(
  link: { revokedAt: Date | null; usedAt: Date | null; expiresAt: Date },
  nowMs: number,
): 'REVOKED' | 'USED' | 'EXPIRED' | 'ACTIVE' {
  if (link.revokedAt) return 'REVOKED';
  if (link.usedAt) return 'USED';
  if (link.expiresAt.getTime() <= nowMs) return 'EXPIRED';
  return 'ACTIVE';
}

// POST /api/tenants/:id/invitations/:linkId/revoke — bağlantıyı iptal et (geri alınmaz; yeni link üretilir).
export async function revokeInvitationLink(req: Request, res: Response) {
  const ctx = await authenticateTenantAdminForParam(req, res, 'Başka bir kurumun davet linkini iptal edemezsiniz.');
  if (!ctx) return;

  const linkId = req.params['linkId'] as string;
  // Kurum filtresi sorguda: başka kurumun bağlantısı 0 satır günceller → 404 (var/yok ayrımı verilmez).
  // U-12C: kullanılmış kişiye özel davet iptal edilmez (iptal edilecek bir erişim kalmadı).
  const result = await prisma.invitationLink.updateMany({
    where: { id: linkId, tenantId: ctx.tenantId, revokedAt: null, usedAt: null },
    data:  { revokedAt: new Date(), revokedById: ctx.payload.sub },
  });
  if (result.count === 0) {
    return res.status(404).json({ error: 'DAVET_BULUNAMADI', message: 'Davet linki bulunamadı ya da zaten iptal edilmiş.' });
  }
  return res.json({ ok: true });
}

// ─── U-12C (KARAR-82 C): kişiye özel, e-postaya bağlı, tek kullanımlık davet ──────

/** Bir kurum 24 saatte en fazla bu kadar kişiye özel davet gönderebilir (e-posta maliyeti/spam). */
const PERSONAL_INVITATION_DAILY_LIMIT = 50;
const PERSONAL_INVITATION_EMAIL_MAX = 254;

const CreatePersonalInvitationSchema = z.object({
  email: z.string().trim().max(PERSONAL_INVITATION_EMAIL_MAX).email('Geçerli bir e-posta adresi girin'),
  role:  z.enum(['MENTOR', 'MENTI']),
}).strict();

/**
 * POST /api/tenants/:id/invitations/personal — kurum yöneticisi bir e-posta + rol girer; o adrese
 * yalnız o adresle, bir kez, 7 gün içinde çalışan davet bağlantısı gider.
 * Komşu uç (toplu bağlantı, createInvitation) ile aynı kapılar: yalnız KENDİ kurumunun yöneticisi
 * (authenticateTenantAdminForParam), kurum onaylı olmalı. Ek: yönetici başı dakikalık + kurum başı
 * günlük sınır. Aynı e-postaya önceki kullanılmamış davetler iptal edilir (yalnız en son bağlantı çalışır).
 * Token'a e-posta KONMAZ (JWT gövdesi okunabilir) — yalnız kayıt id'si (`lid`).
 */
export async function createPersonalInvitation(req: Request, res: Response) {
  const ctx = await authenticateTenantAdminForParam(req, res, 'Başka bir kurum adına davet gönderemezsiniz.');
  if (!ctx) return;
  const { tenantId } = ctx;

  const parsed = validateRequest(CreatePersonalInvitationSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  if (!takePersonalInvitationQuota(ctx.payload.sub)) {
    return res.status(429).json({ error: 'RATE_LIMIT', message: 'Çok sık davet gönderdiniz. Lütfen bir dakika sonra tekrar deneyin.', retryAfter: 60 });
  }

  const tenant = await prisma.tenant.findUnique({
    where:  { id: tenantId },
    select: { id: true, name: true, displayName: true, verificationStatus: true },
  });
  if (!tenant) {
    return res.status(404).json({ error: 'TENANT_BULUNAMADI', message: 'Kurum bulunamadı.' });
  }
  if (!isTenantVerified(tenant.verificationStatus)) {
    return res.status(403).json({
      error:   'TENANT_ONAY_BEKLENIYOR',
      message: 'Kurumunuzun başvurusu henüz onaylanmadı. Onay alındıktan sonra davet gönderebilirsiniz.',
    });
  }

  const sentToday = await prisma.invitationLink.count({
    where: { tenantId, email: { not: null }, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
  });
  if (sentToday >= PERSONAL_INVITATION_DAILY_LIMIT) {
    return res.status(429).json({
      error:   'GUNLUK_SINIR',
      message: `Kurumunuz bir günde en fazla ${PERSONAL_INVITATION_DAILY_LIMIT} kişiye özel davet gönderebilir. Toplu davet bağlantısını kullanabilirsiniz.`,
    });
  }

  const email = normalizeInviteEmail(parsed.data.email);
  const { role } = parsed.data;

  // Zaten bu kurumun üyesiyse davet anlamsız. Yalnız BU kurumun üyeliğine bakılır (yönetici kendi
  // üyelerini zaten görür) — e-postanın platformda başka kurumda kayıtlı olup olmadığı SIZDIRILMAZ.
  const alreadyMember = await prisma.tenantMembership.findFirst({
    where:  { tenantId, user: { email: { equals: email, mode: 'insensitive' } } },
    select: { id: true },
  });
  if (alreadyMember) {
    return res.status(409).json({ error: 'ZATEN_UYE', message: 'Bu e-posta adresi zaten kurumunuzun üyesi.' });
  }

  const now = new Date();
  const link = await prisma.$transaction(async (tx) => {
    // Aynı adrese önceki kullanılmamış davetler kapanır → ortada tek geçerli bağlantı kalır.
    await tx.invitationLink.updateMany({
      where: { tenantId, email, revokedAt: null, usedAt: null },
      data:  { revokedAt: now, revokedById: ctx.payload.sub },
    });
    return tx.invitationLink.create({
      data: {
        tenantId,
        role,
        email,
        createdById: ctx.payload.sub,
        expiresAt:   new Date(now.getTime() + INVITATION_TTL_SECONDS * 1000),
      },
      select: { id: true, expiresAt: true },
    });
  });

  const invitationToken = signInvitationToken(tenantId, role, link.id);
  const invitationLink  = `${config.frontendBaseUrl}/join?token=${invitationToken}`;
  const tenantName      = tenant.displayName ?? tenant.name;

  const emailSent = await sendPersonalInvitationEmail({
    toEmail: email, tenantName, role, invitationLink, validDays: INVITATION_TTL_DAYS,
  });

  // emailSent=false (SMTP kapalı/hatalı): yönetici bağlantıyı kişiye kendisi iletebilsin diye döner.
  // Bağlantı yine yalnız bu e-postayla, bir kez çalışır — başkasının eline geçse onay kazandırmaz.
  return res.status(201).json({
    id:        link.id,
    email,
    role,
    expiresAt: link.expiresAt,
    emailSent,
    invitationLink,
  });
}

// ─── GET /api/invitations/:token/join ────────────────────────────────────────

export async function joinViaInvitation(req: Request, res: Response) {
  const rawToken = req.params['token'] as string;

  // U-12B: iptal edilmiş bağlantı da "geçersiz" sayılır (aynı yanıt — iptal mi süre mi ayrımı verilmez).
  const verified = verifyInvitationToken(rawToken);
  const claims = verified && (await isInvitationLinkActive(verified)) ? verified : null;
  if (!claims) {
    // PILOT-F: "yöneticinizden yeni link isteyin" yönlendirmesini davet/kayıt ekranı kendisi yazar;
    // burada da yazılınca ekranda iki kez görünüyordu.
    return res.status(401).json({
      error:   'TOKEN_GECERSIZ',
      message: 'Davet linki geçersiz veya süresi dolmuş.',
      valid:   false,
    });
  }

  const tenant = await prisma.tenant.findUnique({
    where:  { id: claims.tenantId },
    select: {
      name:            true,
      displayName:     true,
      slug:            true,
      logoUrl:         true,
      primaryColor:    true,
      programTemplate: true,
      plan:            true,
      isActive:           true,
      verificationStatus: true,
    },
  });

  if (!tenant) {
    return res.status(404).json({
      error:   'TENANT_BULUNAMADI',
      message: 'Bu davet linki artık geçerli bir kuruma ait değil.',
      valid:   false,
    });
  }

  // Y1-B9: dondurulmuş / reddedilmiş kurumun davet linki kayda götürmez (kayıt ucu da kapalı;
  // burada kapatmak kullanıcıyı boşuna form doldurtmaz). Token imzalı → numaralandırma yok.
  if (isTenantSuspended(tenant)) {
    return res.status(403).json({ ...TENANT_CLOSED_FOR_SIGNUP_BODY, valid: false });
  }

  // B-06: onaylanmamış (inceleme / düzeltme bekleyen) kurumun daha önce üretilmiş davet linki de
  // kayda götürmez — kayıt ucundaki TENANT_ONAY_BEKLENIYOR kapısıyla aynı.
  if (!isTenantVerified(tenant.verificationStatus)) {
    return res.status(403).json({
      error:   'TENANT_ONAY_BEKLENIYOR',
      message: 'Bu kurum henüz platform tarafından onaylanmamıştır. Onaylandığında kayıt olabilirsiniz.',
      valid:   false,
    });
  }

  // U-12C: kişiye özel davette kayıt ekranı "bu davet yalnız a***@alan.com için" uyarısı gösterir.
  // E-postanın TAMAMI dönmez — bağlantı sızarsa davetlinin adresi de sızmasın.
  const personalEmail = claims.lid
    ? (await prisma.invitationLink.findUnique({ where: { id: claims.lid }, select: { email: true } }))?.email ?? null
    : null;

  return res.json({
    valid:           true,
    personal:        personalEmail !== null,
    emailHint:       personalEmail ? maskEmail(personalEmail) : null,
    role:            claims.role,
    tenantName:      tenant.displayName ?? tenant.name,
    slug:            tenant.slug,
    logoUrl:         tenant.logoUrl,
    primaryColor:    tenant.primaryColor ?? '#6366f1',
    programTemplate: tenant.programTemplate,
    plan:            tenant.plan,
    invitedByName:   claims.invitedByName ?? null,
    invitedByTitle:  claims.invitedByTitle ?? null,
  });
}

// ─── GET /api/tenants/unsubscribe?token=<uuid> ────────────────────────────────

/**
 * Faz 3 — E-posta aboneliğinden çıkma.
 * Auth gerektirmez; token yeterlidir (e-postaya gönderilen link).
 * KVKK: pazarlama/kurtarma e-postalarında unsubscribe linki ZORUNLU.
 */
export async function unsubscribeTenant(req: Request, res: Response) {
  const token = req.query['token'] as string | undefined;
  if (!token || typeof token !== 'string' || token.length < 10) {
    return res.status(400).json({ error: 'GECERSIZ_TOKEN', message: 'Geçersiz token.' });
  }

  const tenant = await prisma.tenant.findUnique({
    where:  { unsubscribeToken: token },
    select: { id: true, unsubscribedAt: true },
  });

  if (!tenant) {
    return res.status(404).json({ error: 'TOKEN_BULUNAMADI', message: 'Token bulunamadı veya zaten geçersiz.' });
  }

  if (tenant.unsubscribedAt) {
    return res.json({ message: 'Bu kurum zaten e-posta listesinden çıkmıştı.' });
  }

  await prisma.tenant.update({
    where: { id: tenant.id },
    data:  { unsubscribedAt: new Date() },
  });

  return res.json({ message: 'E-posta aboneliğiniz iptal edildi. Artık kurtarma e-postası almayacaksınız.' });
}

// ─── Davet Şablonu CRUD ───────────────────────────────────────────────────────

const SaveTemplateSchema = z.object({
  role:    mentorshipSideSchema,
  format:  invitationFormatSchema,
  content: z.string().min(10).max(5000),
});

// GET /api/tenants/:id/invitation-templates
export async function getInvitationTemplates(req: Request, res: Response) {
  const ctx = await authenticateTenantAdminForParam(req, res, 'Başka bir kurumun davet şablonlarını göremezsiniz.');
  if (!ctx) return;
  const { tenantId } = ctx;

  const templates = await prisma.invitationTemplate.findMany({ where: { tenantId } });
  return res.json({ items: templates });
}

// PUT /api/tenants/:id/invitation-templates
export async function saveInvitationTemplate(req: Request, res: Response) {
  const ctx = await authenticateTenantAdminForParam(req, res, 'Başka bir kurumun davet şablonunu kaydedemezsiniz.');
  if (!ctx) return;
  const { tenantId } = ctx;

  const parsed = validateRequest(SaveTemplateSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const { role, format, content } = parsed.data;
  const template = await prisma.invitationTemplate.upsert({
    where:  { tenantId_role_format: { tenantId, role, format } },
    create: { tenantId, role, format, content },
    update: { content },
  });

  return res.json(template);
}
