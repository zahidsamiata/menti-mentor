import { timingSafeEqual } from 'crypto';
import { z } from 'zod';
import type { Request, Response } from 'express';
import { prisma } from '../db.js';
import { config } from '../config.js';
import { signToken, verifyPlatformToken, PLATFORM_AUDIENCE } from '../middleware/jwtAuth.js';
import { recordPlatformLogout } from '../services/platformSessionRevocation.js';
import { sendLoginLink, consumeLoginLink } from '../services/platformLoginLink.js';
import { logger } from '../services/logger.js';
import { auditPlatformAction } from '../services/platformAudit.js';
import { getTenantActivities } from '../services/platformTenantActivity.js';
import { detectAnomalies } from '../services/abuseDetection.service.js';
import { notifyTenantVerification } from '../services/tenantNotifications.js';
import { maskName, maskContact, maskEmail } from '../services/mask.js';
import { parsePagination, REPORT_PAGE } from '../services/pagination.js';
import { verifyTransporter, getSmtpStatus } from '../services/emailService.js';
import { validateRequest } from '../middleware/validate.js';
import { invalidateTenant } from '../services/tenantCache.js';
import { USER_CONTACT_SELECT } from '../utils/userSelect.js';
import { buildErrorTraceView } from '../services/errorTrace.js';
import { userReportReviewStatusSchema, userReportStatusSchema } from '../services/statusFieldSchemas.js';
import { CONFIRMED_HELD_WHERE } from '../services/meetingConfirmation.js';

export const PLATFORM_COOKIE = 'platform_token';
export const PLATFORM_COOKIE_OPTS = {
  httpOnly: true,
  secure:   process.env['NODE_ENV'] === 'production',
  sameSite: 'strict' as const,
  maxAge:   60 * 60 * 1000, // 1 saat (ms)
  path:     '/api/platform',
};

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  // Uzunluk farkı timing side-channel yaratmamak için sabit-zaman dummy karşılaştırma
  if (bufA.length !== bufB.length) {
    timingSafeEqual(Buffer.alloc(bufA.length), Buffer.alloc(bufA.length));
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/** Platform oturumunu açar (tek yer): şifreyle giriş ve e-posta bağlantısı aynı çerezi üretir. */
function startPlatformSession(res: Response) {
  const token = signToken(
    {
      sub: 'platform-admin',
      tenantId: '__platform__',
      role: 'ADMIN',
      fullName: 'Platform Yöneticisi',
      isPlatformAdmin: true,
    },
    { audience: PLATFORM_AUDIENCE },
  );

  res.cookie(PLATFORM_COOKIE, token, PLATFORM_COOKIE_OPTS);
  return res.json({ ok: true });
}

// POST /api/platform/auth
export async function platformLogin(req: Request, res: Response) {
  const { email, password } = req.body as { email?: string; password?: string };

  const emailOk    = !!email    && safeEqual(email,    config.platformAdminEmail);
  const passwordOk = !!password && safeEqual(password, config.platformAdminKey);

  if (!emailOk || !passwordOk) {
    // KVKK: girilen e-posta LOGLANMAZ (yanlış kutuya yazılan herkesin adresi kalıcı günlüğe düşüyordu).
    // Brute-force izi için IP + "e-posta alanı dolu muydu" yeterli.
    void logger.warn('AUTH', 'Platform login başarısız', {
      emailProvided: !!email,
      ip:            req.ip ?? 'unknown',
    });
    return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI', message: 'Geçersiz platform yönetici bilgileri.' });
  }

  return startPlatformSession(res);
}

/**
 * POST /api/platform/login-link — yöneticinin kayıtlı adresine tek kullanımlık giriş bağlantısı gönderir.
 * Herkese açık; alıcı istekten ALINMAZ ve yanıtta yazılmaz (bkz. services/platformLoginLink.ts).
 */
export async function requestPlatformLoginLink(req: Request, res: Response) {
  const result = await sendLoginLink();
  void logger.info('AUTH', 'Platform giriş bağlantısı istendi', { result, ip: req.ip ?? 'unknown' });

  if (result === 'QUOTA_EXCEEDED') {
    return res.status(429).json({
      error:   'RATE_LIMIT',
      message: 'Son bir saatte yeterince bağlantı gönderildi. E-postandaki en son bağlantı hâlâ çalışıyor olabilir.',
    });
  }
  if (result === 'NOT_SENT') {
    return res.status(503).json({
      error:   'EPOSTA_GONDERILEMEDI',
      message: 'Giriş bağlantısı gönderilemedi. Biraz sonra yeniden dene.',
    });
  }
  return res.json({ ok: true });
}

const LoginLinkSchema = z.object({ token: z.string().min(1).max(2048) });

// POST /api/platform/login-link/use — bağlantıdaki anahtarı bir kez kullanıp oturum açar.
export async function redeemPlatformLoginLink(req: Request, res: Response) {
  const parsed = validateRequest(LoginLinkSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  if (!(await consumeLoginLink(parsed.data.token))) {
    void logger.warn('AUTH', 'Platform giriş bağlantısı geçersiz', { ip: req.ip ?? 'unknown' });
    return res.status(401).json({
      error:   'BAGLANTI_GECERSIZ',
      message: 'Bu bağlantının süresi dolmuş ya da daha önce kullanılmış. Yeni bir bağlantı iste.',
    });
  }
  return startPlatformSession(res);
}

/**
 * AJ-03 — komşu uç `authController.logout` ile aynı davranış: platform oturumu tek bir
 * anahtardır (ayrı access/refresh yok, bkz. platformLogin), o anahtar da logout'ta bellek-içi
 * iptal listesine yazılır — yalnız çerezi tarayıcıdan silmek anahtarı ele geçiren biri için
 * ömrü (PLATFORM_COOKIE_OPTS.maxAge=1h) boyunca geçerli bırakıyordu.
 *
 * (`platformAuth.ts`'teki `parseCookieToken` ile aynı mantık — buradan import edilmiyor çünkü
 * o dosya zaten bu modülden `PLATFORM_COOKIE`'yi import ediyor; döngüsel import'tan kaçınmak
 * için küçük bir tekrar tercih edildi.)
 */
function extractPlatformCookieToken(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === PLATFORM_COOKIE) return decodeURIComponent(part.slice(eqIdx + 1).trim());
  }
  return null;
}

// POST /api/platform/logout
export async function platformLogout(req: Request, res: Response) {
  const token = extractPlatformCookieToken(req.headers.cookie);
  // AJ-87: platform çerezi platform türünde doğrulanır (erişim doğrulayıcısı platform anahtarını reddeder).
  const payload = token ? verifyPlatformToken(token) : null;
  if (payload?.jti && payload.exp) {
    // AJ-51: iptal bellek listesine + SystemLog'a yazılır (sunucu yeniden başlasa da geçerli —
    // bkz. services/platformSessionRevocation.ts). DB yazımı başarısız olursa çıkış yine
    // tamamlanır (çerez silinir, bu süreçte bellek iptali geçerli); hata kalıcı olarak loglanır.
    try {
      await recordPlatformLogout(payload.jti, payload.exp);
    } catch {
      void logger.error('AUTH', 'Platform çıkış kaydı DB\'ye yazılamadı — iptal yalnız bellekte');
    }
  }

  res.clearCookie(PLATFORM_COOKIE, { ...PLATFORM_COOKIE_OPTS, maxAge: 0 });
  return res.json({ ok: true });
}

// GET /api/platform/stats
export async function getPlatformStats(_req: Request, res: Response) {
  const [
    tenantCount,
    userCount,
    mentorCount,
    mentiCount,
    mentorMembershipCount,
    mentiMembershipCount,
    adminCount,
    meetingCount,
    pendingMeetingCount,
    completedMeetingCount,
    pendingTenantCount,
    unreviewedReportCount,
    recentLogs,
    tenants,
  ] = await Promise.all([
    prisma.tenant.count(),
    prisma.user.count(),
    // KARAR-124 C: iki sayı birden — "kişi" (en az bir kurumda aktif MENTOR/MENTI üyeliği olan tekil
    // kullanıcı) ve "üyelik" (aktif kurum-rol çifti; kurum panellerinin toplamıyla tutarlı). Kaynak
    // kurum-içi roldür (TenantMembership.role), User.role değil (CLAUDE.md "Veri Modeli").
    prisma.user.count({ where: { memberships: { some: { role: 'MENTOR', isActive: true } } } }),
    prisma.user.count({ where: { memberships: { some: { role: 'MENTI', isActive: true } } } }),
    prisma.tenantMembership.count({ where: { role: 'MENTOR', isActive: true } }),
    prisma.tenantMembership.count({ where: { role: 'MENTI', isActive: true } }),
    prisma.user.count({ where: { role: 'ADMIN' } }),
    prisma.meeting.count(),
    prisma.meeting.count({ where: { status: 'PENDING' } }),
    // Teyitli yapılmış görüşme (PO 2026-12-21): saat geçti ama kimse değerlendirmediyse sayılmaz.
    prisma.meeting.count({ where: { ...CONFIRMED_HELD_WHERE } }),
    prisma.tenant.count({ where: { verificationStatus: 'PENDING_REVIEW' } }),
    prisma.suspicionReport.count({ where: { reviewed: false } }),
    // KVKK (madde 88, madde 80 ile aynı desen): SystemLog.meta (Json) hata stack + userId/tenantId
    // içerebilir → PII sızma riski. Explicit select ile ham `meta` KASITLI dışarıda bırakılır;
    // stats panelindeki "son loglar" kartı level/category/message/tarih ile admin işini görür.
    prisma.systemLog.findMany({
      select: { id: true, level: true, category: true, message: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 10,
    }),
    prisma.tenant.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        displayName: true,
        primaryColor: true,
        logoUrl: true,
        isSharedPoolActive: true,
        isActive: true,
        verificationStatus: true,
        createdAt: true,
        _count: { select: { users: true, meetings: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return res.json({
    totals: {
      tenants: tenantCount,
      users: userCount,
      mentors: mentorCount,
      mentis: mentiCount,
      mentorMemberships: mentorMembershipCount,
      mentiMemberships: mentiMembershipCount,
      admins: adminCount,
      meetings: meetingCount,
      pendingMeetings: pendingMeetingCount,
      completedMeetings: completedMeetingCount,
      pendingTenants: pendingTenantCount,
      unreviewedReports: unreviewedReportCount,
    },
    tenants,
    recentLogs,
  });
}

// GET /api/platform/health
export async function getPlatformHealth(_req: Request, res: Response) {
  try {
    await prisma.$queryRaw`SELECT 1`;
    const mem = process.memoryUsage();

    // F-25: config-var varlığı DEĞİL, gerçek SMTP el sıkışması (verify) sonucu. Platform
    // sağlığı admin-tetikli ve seyrek; verify() 5sn timeout'lu (gönderim YAPILMAZ, yalnız handshake).
    await verifyTransporter();
    const mailConfigured = getSmtpStatus() === 'verified';

    // Son 24 saatteki kritik hata sayısı (SystemLog ERROR) — "kırmızı" sinyali.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentErrors = await prisma.systemLog.count({ where: { level: 'ERROR', createdAt: { gte: since } } });

    return res.json({
      status: 'ok',
      db: 'connected',
      mail: mailConfigured ? 'configured' : 'not_configured',
      recentErrors,
      env: config.nodeEnv,
      uptime: process.uptime(),
      memory: {
        heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
        rss: Math.round(mem.rss / 1024 / 1024),
      },
      nodeVersion: process.version,
    });
  } catch {
    return res.status(503).json({ status: 'error', db: 'disconnected' });
  }
}

// GET /api/platform/logs
export async function getPlatformLogs(req: Request, res: Response) {
  const limit = Math.min(Number(req.query['limit'] ?? 100), 500);
  const level = req.query['level'] as string | undefined;
  const category = req.query['category'] as string | undefined;

  const where: Record<string, unknown> = {};
  if (level) where['level'] = level;
  if (category) where['category'] = category;

  // KVKK: SystemLog.meta (Json) hata stack + userId/tenantId vb. içerebilir → PII sızma riski.
  // CLAUDE.md "Loglar PII içermemeli" der ama yazım tarafında guard yok; okuma tarafında
  // explicit select ile `meta` KASITLI dışarıda bırakılır (denetim panelinde level/category/
  // message/tarih admin işini görür, ham meta response'a hiç girmez).
  const [logs, total] = await Promise.all([
    prisma.systemLog.findMany({
      where,
      select: { id: true, level: true, category: true, message: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
    }),
    prisma.systemLog.count({ where }),
  ]);

  // Y-02 (KVKK Md.12): platform okuma uçları da iz bırakır — kim, ne zaman, hangi filtreyle (PII yok).
  await auditPlatformAction('VIEW_PLATFORM_LOGS', req, { count: logs.length, level, category });
  return res.json({ items: logs, total });
}

const LogTraceParamsSchema = z.object({ id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/) });
const TRACE_NOT_FOUND = { error: 'NOT_FOUND', message: 'İz kaydı bulunamadı.' } as const;

// GET /api/platform/logs/:id/trace
// DK-03 (KARAR-24 → B): tek bir HATA kaydının kişisel veri temizlenmiş iz kaydı (stack).
// `/logs` listesi meta döndürmemeye DEVAM eder (AJ-102); iz yalnız bu tek-kayıtlık, denetim izli
// uçtan ve yalnız izin listesindeki alanlarla verilir — ham meta response'a hiç girmez
// (bkz. services/errorTrace.ts). ERROR dışı kayıt / geçersiz no → 404 (ayrım sızdırılmaz).
export async function getPlatformLogTrace(req: Request, res: Response) {
  const parsed = LogTraceParamsSchema.safeParse(req.params);
  if (!parsed.success) return res.status(404).json(TRACE_NOT_FOUND);

  const row = await prisma.systemLog.findUnique({
    where: { id: parsed.data.id },
    select: { id: true, level: true, category: true, message: true, createdAt: true, meta: true },
  });
  const view = row ? buildErrorTraceView(row) : null;
  if (!view) return res.status(404).json(TRACE_NOT_FOUND);

  // Y-02 (KVKK Md.12): iz kaydını açmak da denetim izi bırakır — yalnız kayıt no (PII yok).
  await auditPlatformAction('VIEW_PLATFORM_LOG_TRACE', req, { targetType: 'SystemLog', targetId: view.id });
  return res.json(view);
}

/** listPendingTenants satırının maskelenmiş görünüm biçimi (birim testi için saf fonksiyona ayrıldı). */
type PendingTenantRow = {
  id: string;
  name: string;
  displayName: string | null;
  slug: string;
  isActive: boolean;
  verificationStatus: string;
  verificationNote: string | null;
  createdAt: Date;
  users: { fullName: string | null; email: string }[];
};

/**
 * KVKK (madde 89): başvuran kurum yöneticisinin KİMLİĞİ (fullName + email) platform admin'e
 * maskeli döner; ham PII response'a girmez. Onay/red/düzeltme akışı yalnız tenant ID ile çalışır
 * (approveTenant/rejectTenant/requestTenantCorrection) ve bildirim e-postası `notifyTenantVerification`
 * içinde ADMIN e-postasını yeniden çekerek gönderilir — yani ham e-posta bu listede İŞ İÇİN GEREKMEZ.
 * `maskEmail` domain'i korur → admin başvuru domain'ini (ör. `@kurum.com`) doğrulayabilir, kimlik gizli kalır.
 * Diğer platform-admin PII listeleriyle (suspicion/user-reports) aynı desen. Saf fonksiyon — DB gerektirmez.
 * ⚠️ GÜNCELLEME (2026-12-20, B-08): `listPendingTenants` artık bunu değil `toPendingReviewRow`'u
 * kullanır (inceleme için ad/e-posta açık — gerekçe orada). Maskeleme deseni karantinadaki komşu uç
 * (`adminSettingsController` super-admin pending) ile aynı kalsın diye fonksiyon korunur.
 */
export function maskPendingTenantRow(t: PendingTenantRow) {
  return {
    ...t,
    users: t.users.map((u) => ({
      fullName: maskName(u.fullName),
      email: maskEmail(u.email),
    })),
  };
}

/** Başvuru kanıtının ayrıştırılmış hâli — platform inceleme ekranı görev ve kanıtı ayrı satırda gösterir. */
export interface ParsedVerificationNote {
  institutionRole: string | null;
  proof: string | null;
  /** Yalnız `http:`/`https:` şemalı kanıt adresi; aksi hâlde null (javascript: vb. link olmaz). */
  proofUrl: string | null;
  /** Kurum daha önce reddedilip yeniden mi başvurdu? */
  reapplied: boolean;
  /** Önceki rette platform yöneticisinin yazdığı neden (yazılmadıysa null). */
  previousRejectionNote: string | null;
}

function toSafeHttpUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * B-08: `verificationNote` kurum kaydında `JSON.stringify({ institutionRole, proof })` olarak yazılır
 * (`selfServeController.selfServeRegister`); eski kayıtlarda düz metin olabilir. Saf fonksiyon.
 */
export function parseVerificationNote(note: string | null): ParsedVerificationNote {
  if (!note) return { institutionRole: null, proof: null, proofUrl: null, reapplied: false, previousRejectionNote: null };
  let institutionRole: string | null = null;
  let proof: string | null = note;
  let reapplied = false;
  let previousRejectionNote: string | null = null;
  try {
    const parsed: unknown = JSON.parse(note);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      institutionRole = typeof obj['institutionRole'] === 'string' && obj['institutionRole'] ? obj['institutionRole'] : null;
      proof = typeof obj['proof'] === 'string' && obj['proof'] ? obj['proof'] : null;
      reapplied = obj['reapplied'] === true;
      previousRejectionNote = typeof obj['previousRejectionNote'] === 'string' && obj['previousRejectionNote'] ? obj['previousRejectionNote'] : null;
    }
  } catch {
    // düz metin kanıt (eski kayıt) — olduğu gibi
  }
  return { institutionRole, proof, proofUrl: toSafeHttpUrl(proof), reapplied, previousRejectionNote };
}

/**
 * B-08 (2026-12-20): bekleyen başvuru listesi platform yöneticisinin İNCELEME işidir — kimi onayladığını
 * bilmesi (ad) ve gerekirse başvuranla iletişime geçebilmesi (e-posta) gerekir; maskeli "D***" ile
 * inceleme yapılamıyordu. Bu yüzden YALNIZ bu listede (yalnız platform oturumu, `requirePlatformAdmin`)
 * başvuran yöneticinin adı ve e-postası açık döner; her okuma `VIEW_PENDING_TENANTS` ile denetim izine
 * yazılır. Diğer platform PII listeleri (şüphe/kullanıcı bildirimleri) ve karantinadaki komşu uç
 * `/api/super-admin/tenants/pending` maskeli kalır (`maskPendingTenantRow`). Saf fonksiyon.
 */
export function toPendingReviewRow(t: PendingTenantRow) {
  return {
    ...t,
    ...parseVerificationNote(t.verificationNote),
    users: t.users.map((u) => ({ fullName: u.fullName ?? '', email: u.email })),
  };
}

// GET /api/platform/tenants/pending
export async function listPendingTenants(req: Request, res: Response) {
  const tenants = await prisma.tenant.findMany({
    where: { verificationStatus: 'PENDING_REVIEW' },
    select: {
      id: true,
      name: true,
      displayName: true,
      slug: true,
      isActive: true,
      verificationStatus: true,
      verificationNote: true,
      createdAt: true,
      users: {
        where: { role: 'ADMIN' },
        select: USER_CONTACT_SELECT,
        take: 1,
      },
    },
    orderBy: { createdAt: 'asc' },
  });

  const items = tenants.map(toPendingReviewRow);
  await auditPlatformAction('VIEW_PENDING_TENANTS', req, { count: items.length });
  return res.json({ items, total: items.length });
}

// GET /api/platform/tenants
export async function listAllTenants(req: Request, res: Response) {
  const page = Math.max(1, Number(req.query['page'] ?? 1));
  const limit = Math.min(Number(req.query['limit'] ?? 50), 200);
  const skip = (page - 1) * limit;

  const [items, total] = await Promise.all([
    prisma.tenant.findMany({
      skip,
      take: limit,
      select: {
        id: true,
        name: true,
        displayName: true,
        slug: true,
        isActive: true,
        verificationStatus: true,
        plan: true,
        createdAt: true,
        _count: { select: { users: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.tenant.count(),
  ]);

  const activities = await getTenantActivities(items.map((t) => t.id));
  const rows = items.map((t) => ({ ...t, activity: activities.get(t.id) }));

  await auditPlatformAction('VIEW_ALL_TENANTS', req, { count: items.length, page });
  return res.json({ items: rows, total, page, limit });
}

// POST /api/platform/tenants/:id/approve
export async function approveTenant(req: Request, res: Response) {
  const tenant = await prisma.tenant.findUnique({ where: { id: req.params['id'] as string } });
  if (!tenant) return res.status(404).json({ error: 'NOT_FOUND' });

  await prisma.tenant.update({
    where: { id: tenant.id },
    data: { verificationStatus: 'APPROVED', verifiedAt: new Date() },
  });

  invalidateTenant(tenant.id); // Y1-B9: askı kapısı önbellekten okur
  await auditPlatformAction('APPROVE_TENANT', req, { targetType: 'TENANT', targetTenantId: tenant.id });

  // FAZ 3 (#37): onay bildirimi — gönderim bayrak arkasında KAPALI (TENANT_NOTIFICATIONS_ENABLED).
  void notifyTenantVerification({ tenantId: tenant.id, kind: 'APPROVED' });

  return res.json({ ok: true });
}

// POST /api/platform/tenants/:id/reject
const RejectTenantSchema = z.object({ note: z.string().min(1).optional() });

export async function rejectTenant(req: Request, res: Response) {
  const tenant = await prisma.tenant.findUnique({ where: { id: req.params['id'] as string } });
  if (!tenant) return res.status(404).json({ error: 'NOT_FOUND' });

  const parsed = RejectTenantSchema.safeParse(req.body);
  const note = parsed.success ? (parsed.data.note ?? null) : null;

  await prisma.tenant.update({
    where: { id: tenant.id },
    data: {
      verificationStatus: 'REJECTED',
      verificationNote: note,
      verifiedAt: new Date(),
    },
  });

  invalidateTenant(tenant.id); // Y1-B9: askı kapısı önbellekten okur
  await auditPlatformAction('REJECT_TENANT', req, { targetType: 'TENANT', targetTenantId: tenant.id });

  // FAZ 3 (#37): red bildirimi — KARAR-23 gereği e-posta GİTMEZ (notifyTenantVerification yalnız log'lar).
  void notifyTenantVerification({ tenantId: tenant.id, kind: 'REJECTED', note: note ?? undefined });

  return res.json({ ok: true });
}

// POST /api/platform/tenants/:id/request-correction
// #37: Reddetmek yerine "düzeltme iste" — kurum bilgilerini revize edip tekrar gönderir.
// Kişi tarafındaki requestCorrection deseninin kurum karşılığı (adminController.requestCorrection).
// Not: düzeltme notu AYRI `correctionNote` alanına yazılır; başvuru kanıtı `verificationNote` KORUNUR.
const RequestCorrectionSchema = z.object({
  // Kuruma gösterilecek serbest metin. PII yazılmamalı (FE'de uyarı verilir). 10–1000 karakter.
  note: z.string().trim().min(10, 'Düzeltme notu en az 10 karakter olmalı').max(1000, 'Düzeltme notu en fazla 1000 karakter olabilir'),
});

export async function requestTenantCorrection(req: Request, res: Response) {
  const tenant = await prisma.tenant.findUnique({
    where: { id: req.params['id'] as string },
    select: { id: true, verificationStatus: true },
  });
  if (!tenant) return res.status(404).json({ error: 'NOT_FOUND' });

  // Onaylanmış kuruma düzeltme istenmez (kişi tarafı deseniyle tutarlı: APPROVED'a düzeltme yok).
  if (tenant.verificationStatus === 'APPROVED' || tenant.verificationStatus === 'AUTO_APPROVED') {
    return res.status(409).json({
      error: 'ZATEN_ONAYLANDI',
      message: 'Onaylanmış kuruma düzeltme isteği gönderilemez.',
    });
  }

  const parsed = validateRequest(RequestCorrectionSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  await prisma.tenant.update({
    where: { id: tenant.id },
    data: {
      verificationStatus: 'CORRECTION_REQUESTED',
      correctionNote: parsed.data.note, // AYRI alan — verificationNote (kanıt) ezilmez
      verifiedAt: new Date(),
    },
  });

  invalidateTenant(tenant.id); // Y1-B9: askı kapısı önbellekten okur
  await auditPlatformAction('REQUEST_TENANT_CORRECTION', req, { targetType: 'TENANT', targetTenantId: tenant.id });

  // FAZ 3: bildirim altyapısı — gönderim bayrak arkasında (TENANT_NOTIFICATIONS_ENABLED, varsayılan kapalı).
  void notifyTenantVerification({ tenantId: tenant.id, kind: 'CORRECTION_REQUESTED', note: parsed.data.note });

  return res.json({ ok: true });
}

// POST /api/platform/tenants/:id/freeze
export async function freezeTenant(req: Request, res: Response) {
  const tenant = await prisma.tenant.findUnique({ where: { id: req.params['id'] as string } });
  if (!tenant) return res.status(404).json({ error: 'NOT_FOUND' });

  await prisma.tenant.update({ where: { id: tenant.id }, data: { isActive: false } });
  invalidateTenant(tenant.id); // Y1-B9: askı kapısı önbellekten okur
  await auditPlatformAction('FREEZE_TENANT', req, { targetType: 'TENANT', targetTenantId: tenant.id });
  return res.json({ ok: true });
}

// POST /api/platform/tenants/:id/activate
export async function activateTenant(req: Request, res: Response) {
  const tenant = await prisma.tenant.findUnique({ where: { id: req.params['id'] as string } });
  if (!tenant) return res.status(404).json({ error: 'NOT_FOUND' });

  await prisma.tenant.update({ where: { id: tenant.id }, data: { isActive: true } });
  invalidateTenant(tenant.id); // Y1-B9: askı kapısı önbellekten okur
  await auditPlatformAction('ACTIVATE_TENANT', req, { targetType: 'TENANT', targetTenantId: tenant.id });
  return res.json({ ok: true });
}

// GET /api/platform/suspicion-reports
export async function listSuspicionReports(req: Request, res: Response) {
  const reviewedParam = req.query['reviewed'];
  const reviewed = reviewedParam === 'true' ? true : reviewedParam === 'false' ? false : undefined;

  const where = reviewed !== undefined ? { reviewed } : {};
  // KVKK: raporlayan KİMLİĞİ (reporterName/contact) platform admin'e maskeli döner; ham PII response'a girmez.
  // Rapor İÇERİĞİ (tenantName/description/durum/tarih) admin işini yapabilsin diye korunur.
  const rows = await prisma.suspicionReport.findMany({
    where,
    select: {
      id: true,
      tenantName: true,
      reporterRole: true,
      description: true,
      reviewed: true,
      reviewNote: true,
      createdAt: true,
      reporterName: true,
      contact: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  const items = rows.map(({ reporterName, contact, ...rest }) => ({
    ...rest,
    reporterName: maskName(reporterName),
    contact: maskContact(contact),
  }));

  await auditPlatformAction('VIEW_SUSPICION_REPORTS', req, { count: items.length });
  return res.json({ items, total: items.length });
}

// POST /api/platform/suspicion-reports/:id/review
const ReviewReportSchema = z.object({ note: z.string().optional() });

export async function reviewSuspicionReport(req: Request, res: Response) {
  const report = await prisma.suspicionReport.findUnique({ where: { id: req.params['id'] as string } });
  if (!report) return res.status(404).json({ error: 'NOT_FOUND' });

  const parsed = ReviewReportSchema.safeParse(req.body);
  const note = parsed.success ? parsed.data.note : undefined;

  await prisma.suspicionReport.update({
    where: { id: report.id },
    data: { reviewed: true, reviewNote: note },
  });

  await auditPlatformAction('REVIEW_SUSPICION_REPORT', req, { targetType: 'SUSPICION_REPORT', targetId: report.id });
  return res.json({ ok: true });
}

// ─── Kullanıcı Şikayetleri (sistem-geneli) + Otomatik Tespit ──────────────────

/** listUserReports satırının maskelenmiş görünüm biçimi (birim testi için saf fonksiyona ayrıldı). */
type UserReportRow = {
  id: string;
  tenantId: string;
  reason: string;
  description: string | null;
  status: string;
  reviewNote: string | null;
  createdAt: Date;
  reporter: { fullName: string | null } | null;
  target: { fullName: string | null } | null;
};

/**
 * KVKK: raporlayan/raporlanan KİMLİĞİ (fullName) platform admin'e maskeli döner; ham PII response'a girmez.
 * Rapor İÇERİĞİ (reason/description/durum/tarih/kurum) admin işini yapabilsin diye korunur.
 * Saf fonksiyon — DB gerektirmez, birim testi kolaydır.
 */
export function maskUserReportRow(r: UserReportRow, tenantNameById: Map<string, string>) {
  return {
    ...r,
    reporter: { fullName: maskName(r.reporter?.fullName) },
    target: { fullName: maskName(r.target?.fullName) },
    tenantName: tenantNameById.get(r.tenantId) ?? r.tenantId,
  };
}

// GET /api/platform/user-reports?status=OPEN|REVIEWED|DISMISSED
export async function listUserReports(req: Request, res: Response) {
  // Geçersiz/eksik status → filtresiz liste (önceki davranış korunur; 400 DÖNMEZ).
  const statusParsed = userReportStatusSchema.safeParse(req.query['status']);
  const status = statusParsed.success ? statusParsed.data : undefined;

  const { limit, offset } = parsePagination(req.query['limit'], req.query['offset'], REPORT_PAGE);
  const where = status ? { status } : {};
  const [reports, total] = await Promise.all([
    prisma.userReport.findMany({
      where,
      select: {
        id: true, tenantId: true, reason: true, description: true, status: true, reviewNote: true, createdAt: true,
        reporter: { select: { fullName: true } },
        target: { select: { fullName: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    }),
    prisma.userReport.count({ where }),
  ]);

  // Kurum adlarını tek sorguda ekle (UserReport'ta Tenant ilişkisi yok — hafif join).
  const tenantIds = [...new Set(reports.map((r) => r.tenantId))];
  const tenants = await prisma.tenant.findMany({
    where: { id: { in: tenantIds } },
    select: { id: true, name: true, displayName: true },
  });
  const nameById = new Map(tenants.map((t) => [t.id, t.displayName ?? t.name]));
  const items = reports.map((r) => maskUserReportRow(r, nameById));

  // KVKK: platform admin kullanıcı şikayetlerini (PII içerir) görüntüledi → denetim izi.
  await auditPlatformAction('VIEW_USER_REPORTS', req, { count: items.length });

  return res.json({ items, total, limit, offset });
}

// PATCH /api/platform/user-reports/:id
const PlatformReviewReportSchema = z.object({
  status: userReportReviewStatusSchema,
  note: z.string().trim().max(1000).optional(),
});

export async function reviewUserReport(req: Request, res: Response) {
  const parsed = validateRequest(PlatformReviewReportSchema, req.body, res);
  if (!parsed.success) return parsed.response;

  const report = await prisma.userReport.findUnique({ where: { id: req.params['id'] as string }, select: { id: true } });
  if (!report) return res.status(404).json({ error: 'NOT_FOUND' });

  await prisma.userReport.update({
    where: { id: report.id },
    data: { status: parsed.data.status, reviewNote: parsed.data.note, reviewedBy: 'platform-admin' },
  });

  await auditPlatformAction('REVIEW_USER_REPORT', req, { targetType: 'USER_REPORT', targetId: report.id });
  return res.json({ ok: true });
}

// GET /api/platform/anomalies — basit otomatik tespit (sistem-geneli işaretli kullanıcılar)
export async function getAnomalies(req: Request, res: Response) {
  const items = await detectAnomalies();
  await auditPlatformAction('VIEW_ANOMALIES', req, { count: items.length });
  return res.json({ items, total: items.length });
}
