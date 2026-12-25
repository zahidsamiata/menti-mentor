/**
 * Platform Admin — Kurum Derin Görünüm (deep panel) endpoint'leri.
 *
 * GÜVENLİK (DevSecOps — her handler için geçerli):
 *  • YETKİ: Tüm route'lar requirePlatformAdmin arkasında (platformRoutes). Ek olarak
 *    her handler platform token'ının aud:'platform' + isPlatformAdmin taşıdığını guard'dan
 *    geçmiş kabul eder; guard tek savunma olmasın diye handler'lar da salt-okuma + maskeli.
 *  • TENANT İZOLASYONU: Her sorgu `where: { tenantId }` ile filtrelidir; başka kurumun
 *    verisi sızamaz.
 *  • KVKK MASKELEME: E-posta maskeli döner (maskEmail); ham DISC vektörü / Big Five profili /
 *    selfProfile / temperamentJson ASLA seçilmez/döndürülmez. Kişi bazında kişilik tipi de
 *    DÖNMEZ (KARAR-86 A): yalnız toplu, k-anonim kurum analizi.
 *  • AUDIT (KVKK Md.12): Her görüntüleme, veri gönderilmeden ÖNCE SystemLog'a AUDIT olarak
 *    yazılır (actor + action + targetTenantId). "Loglanmadan gösterme" ilkesi.
 *  • VERİ MİNİMİZASYONU: Response'lar yalnızca panelin ihtiyacı olan alanları taşır.
 *
 * VERİ KAYNAĞI KARARLARI (keşif + kullanıcı onayı):
 *  • Kurum-içi mentör/menti AYRIMI ve SAYIMI → TenantMembership.role (User.role değil):
 *    rol kurum-bazlıdır; sertifika/journey de bu tabloda tutulur → tek tutarlı kaynak.
 *  • Görüşmeler → Meeting modeli (taraflar User; durum/tarih burada).
 *  • Kişilik analizi → Big Five açıkken (varsayılan) testi bitiren sayısı; kapalıyken eski
 *    User.discType kategorik dağılımı (ham profil yok).
 */

import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { config } from '../config.js';
import { isCellSuppressed, maskDefaultProfileRate } from '../services/mask.js';
import { displayCertificationStatus } from '../services/certAttemptWindow.js';
import { maskEmail } from '../services/mask.js';
import { getMatchingFallbackRate } from '../services/matchingFallbackStats.js';
import { auditPlatformAction } from '../services/platformAudit.js';
import { buildPasswordResetUrl, issuePasswordResetToken, RESET_TOKEN_EXPIRY_MINUTES } from '../services/passwordReset.js';
import { ACTIVE_KVKK_CONSENT_SELECT, hasActiveKvkkConsent } from '../services/consentIndicator.js';

const ROLES = ['ADMIN', 'MENTOR', 'MENTI'] as const;
const MEETING_STATUSES = [
  'PENDING',
  'SCHEDULED',
  'IN_PROGRESS',
  'APPROVED',
  'COMPLETED',
  'CANCELLED',
] as const;

type Role = (typeof ROLES)[number];
type MeetingStatusStr = (typeof MEETING_STATUSES)[number];

export const PAGE_SIZE = 50;

/** Denetim kaydını veri gönderilmeden ÖNCE yaz (loglanmadan gösterme). Ortak yardımcıya delege eder. */
async function audit(
  action: string,
  targetTenantId: string,
  req: Request,
  extra?: Record<string, unknown>,
): Promise<void> {
  await auditPlatformAction(action, req, { targetType: 'TENANT', targetTenantId, ...extra });
}

function parsePage(raw: unknown): number {
  const n = Number(raw ?? 1);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/** Kurum var mı? Yoksa 404 döndürüp null verir (çağıran erken çıkar). */
async function requireTenant(
  tenantId: string,
  res: Response,
): Promise<{ id: string } | null> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { id: true },
  });
  if (!tenant) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Kurum bulunamadı.' });
    return null;
  }
  return tenant;
}

// GET /api/platform/tenants/:id/overview
export async function getTenantOverview(req: Request, res: Response) {
  const tenantId = req.params['id'] as string;
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      name: true,
      slug: true,
      verificationStatus: true,
      plan: true,
      isActive: true,
      createdAt: true,
    },
  });
  if (!tenant) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kurum bulunamadı.' });
  }

  const [membersByRole, meetingsByStatusRaw, lastMeeting, lastMember] = await Promise.all([
    // Kurum-içi rol sayımı: TenantMembership.role (aktif üyelikler)
    prisma.tenantMembership.groupBy({
      by: ['role'],
      where: { tenantId, isActive: true },
      _count: { _all: true },
    }),
    prisma.meeting.groupBy({
      by: ['status'],
      where: { tenantId },
      _count: { _all: true },
    }),
    prisma.meeting.findFirst({
      where: { tenantId },
      orderBy: { startsAt: 'desc' },
      select: { startsAt: true },
    }),
    prisma.tenantMembership.findFirst({
      where: { tenantId, isActive: true },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
  ]);

  const roleCount = (r: Role): number =>
    membersByRole.find((m) => m.role === r)?._count._all ?? 0;

  const meetingsByStatus: Record<string, number> = {};
  let meetingTotal = 0;
  for (const row of meetingsByStatusRaw) {
    meetingsByStatus[row.status] = row._count._all;
    meetingTotal += row._count._all;
  }

  const mentors = roleCount('MENTOR');
  const mentis = roleCount('MENTI');
  const admins = roleCount('ADMIN');

  await audit('VIEW_TENANT_OVERVIEW', tenantId, req);

  return res.json({
    tenant,
    counts: {
      mentors,
      mentis,
      admins,
      members: mentors + mentis + admins,
      meetings: meetingTotal,
      meetingsByStatus,
    },
    activity: {
      lastMeetingAt: lastMeeting?.startsAt ?? null,
      lastMemberJoinedAt: lastMember?.createdAt ?? null,
    },
  });
}

// GET /api/platform/tenants/:id/members?role=&page=
export async function getTenantMembers(req: Request, res: Response) {
  const tenantId = req.params['id'] as string;
  if (!(await requireTenant(tenantId, res))) return;

  const roleParam = req.query['role'] as string | undefined;
  const role = roleParam && (ROLES as readonly string[]).includes(roleParam)
    ? (roleParam as Role)
    : undefined;
  const page = parsePage(req.query['page']);

  const where = { tenantId, isActive: true, ...(role ? { role } : {}) };

  const [total, memberships] = await Promise.all([
    prisma.tenantMembership.count({ where }),
    prisma.tenantMembership.findMany({
      where,
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      // AJ-119: eşit createdAt'te sıra belirsizdi → offset sayfalamasında sayfa sınırında
      // üye tekrar eder/kaybolur. İkincil anahtar id (birincil yönle aynı) sırayı tekil kılar.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        role: true,
        isActive: true,
        createdAt: true,
        certificationStatus: true,
        cooldownUntil: true,
        isCertified: true,
        learningJourneyCompletedAt: true,
        // Yalnızca kimlik + KVKK rıza durumu. Kişilik tipi/profil alanları SEÇİLMEZ (KARAR-86 A).
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            // AJ-88: rıza durumu Consent tablosundan (aktif ACIK_RIZA) — eski kvkkConsentAt DEĞİL.
            consents: ACTIVE_KVKK_CONSENT_SELECT,
          },
        },
      },
    }),
  ]);

  const now = new Date();
  const members = memberships.map((m) => ({
    id: m.user.id,
    fullName: m.user.fullName,
    role: m.role,
    isActive: m.isActive,
    joinedAt: m.createdAt,
    emailMasked: maskEmail(m.user.email), // KVKK: ham e-posta response'a girmez
    certificationStatus: displayCertificationStatus(m, now),
    isCertified: m.isCertified,
    learningJourneyCompletedAt: m.learningJourneyCompletedAt,
    hasKvkkConsent: hasActiveKvkkConsent(m.user.consents),
  }));

  await audit('VIEW_TENANT_MEMBERS', tenantId, req, { role: role ?? 'ALL', page });

  return res.json({ total, page, members });
}

// GET /api/platform/tenants/:id/users/:userId — tek kullanıcı drill-down (F-24/G4-08).
// Alan kümesi BİLEREK getTenantMembers ile AYNIDIR — platform panelinin bugün zaten üye
// listesinde gösterdiği kategori dışına çıkılmaz (ör. kişilik tipi/profili — KARAR-86 A —,
// mesaj/geri bildirim metni, telefon burada da YOK). Yeni bir PII kategorisi eklenmez.
export async function getTenantUserDetail(req: Request, res: Response) {
  const tenantId = req.params['id'] as string;
  const userId = req.params['userId'] as string;
  if (!(await requireTenant(tenantId, res))) return;

  // Üyelik tenantId+userId ile filtrelenir: başka kurumun kullanıcısı bu yoldan asla
  // dönmez (IDOR/kurum sızıntısı yok) — 404, kurum var/yok ile aynı mesaj (enumeration-safe).
  const membership = await prisma.tenantMembership.findFirst({
    where: { tenantId, userId, isActive: true },
    select: {
      role: true,
      isActive: true,
      createdAt: true,
      certificationStatus: true,
      cooldownUntil: true,
      isCertified: true,
      learningJourneyCompletedAt: true,
      // Yalnızca kimlik + KVKK rıza durumu. Kişilik tipi/profil alanları SEÇİLMEZ (KARAR-86 A).
      user: {
        select: {
          id: true,
          fullName: true,
          email: true,
          // AJ-88: rıza durumu Consent tablosundan (aktif ACIK_RIZA) — eski kvkkConsentAt DEĞİL.
          consents: ACTIVE_KVKK_CONSENT_SELECT,
        },
      },
    },
  });

  if (!membership) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bu kurumda bulunamadı.' });
  }

  await audit('VIEW_TENANT_USER', tenantId, req, { userId });

  return res.json({
    id: membership.user.id,
    fullName: membership.user.fullName,
    role: membership.role,
    isActive: membership.isActive,
    joinedAt: membership.createdAt,
    emailMasked: maskEmail(membership.user.email), // KVKK: ham e-posta response'a girmez
    certificationStatus: displayCertificationStatus(membership, new Date()),
    isCertified: membership.isCertified,
    learningJourneyCompletedAt: membership.learningJourneyCompletedAt,
    hasKvkkConsent: hasActiveKvkkConsent(membership.user.consents),
  });
}

// GET /api/platform/tenants/:id/meetings?status=&page=
export async function getTenantMeetings(req: Request, res: Response) {
  const tenantId = req.params['id'] as string;
  if (!(await requireTenant(tenantId, res))) return;

  const statusParam = req.query['status'] as string | undefined;
  const status = statusParam && (MEETING_STATUSES as readonly string[]).includes(statusParam)
    ? (statusParam as MeetingStatusStr)
    : undefined;
  const page = parsePage(req.query['page']);

  const where = { tenantId, ...(status ? { status } : {}) };

  const [total, meetings] = await Promise.all([
    prisma.meeting.count({ where }),
    prisma.meeting.findMany({
      where,
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      // AJ-119: eşit startsAt'te kararlı sayfalama için ikincil anahtar id (birincil yönle aynı).
      orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        startsAt: true,
        status: true,
        format: true,
        hasFeedback: true,
        _count: { select: { checkIns: true } },
        mentor: { select: { id: true, fullName: true } },
        menti: { select: { id: true, fullName: true } },
      },
    }),
  ]);

  await audit('VIEW_TENANT_MEETINGS', tenantId, req, { status: status ?? 'ALL', page });

  // S-11 (2026-12-20): pilotta değerlendirme check-in'e yazılır ve Meeting.hasFeedback'i
  // değiştirmez (yalnız eski /feedback yolu yazar) → liste check-in yapılmış görüşmede de
  // "Geri bildirim: Yok" diyordu. Yanıttaki alan "eski geri bildirim VEYA en az bir check-in"
  // olarak türetilir; DB kolonu ve anlamı değişmez. Yanıt şekli aynı (_count dışarı verilmez).
  const rows = meetings.map(({ _count, hasFeedback, ...m }) => ({
    ...m,
    hasFeedback: hasFeedback || _count.checkIns > 0,
  }));

  return res.json({ total, page, meetings: rows });
}

// GET /api/platform/tenants/:id/analytics
export async function getTenantAnalytics(req: Request, res: Response) {
  const tenantId = req.params['id'] as string;
  if (!(await requireTenant(tenantId, res))) return;

  const bigFive = config.features.bigFiveTestEnabled;
  const memberships = await prisma.tenantMembership.findMany({
    where: { tenantId, isActive: true },
    select: { user: { select: { discType: true } } },
  });

  // DISC dağılımı yalnız Big Five KAPALIYKEN (eski ölçüm). Açıkken eski DISC tipi arşiv verisidir
  // (KARAR-58 A) — dağılım gösterilmez, yerine "kişilik testini bitiren" sayısı döner.
  // Ham DISC vektörü/profil ASLA okunmaz — yalnızca discType sayımı.
  const tally: Record<string, number> = {};
  if (!bigFive) {
    for (const m of memberships) {
      const d = m.user.discType;
      if (d) tally[d] = (tally[d] ?? 0) + 1;
    }
  }
  // V-05 k-anonimlik: eşiğin altındaki DISC grupları listeden ÇIKARILIR (küçük kurumda tek
  // kişinin tipi okunmasın). Toplam da yalnız görünen gruplardan hesaplanır — aksi hâlde
  // "toplam − görünenler" farkından gizlenen grubun sayısı çıkarılabilirdi.
  // KARAR-132 C: tamamlayıcı kural — "testli üye − grup" da eşik altındaysa grup gizlenir
  // (ör. üyelerin hepsi aynı tipse dağılım her kişinin tipini açığa vururdu).
  const typedTotal = Object.values(tally).reduce((sum, c) => sum + c, 0);
  const visible = Object.entries(tally)
    .filter(([, count]) => !isCellSuppressed(count, typedTotal))
    .map(([discType, count]) => ({ discType, count }))
    .sort((a, b) => b.count - a.count);
  const suppressedGroups = Object.keys(tally).length - visible.length;

  // AJ-79 (md.111): profili olmayan üye oranı. Big Five KAPALI: DISC vektörü HİÇ OLMAYAN (SQL NULL
  // ya da JSON null) üye — eşleştirmede varsayılana düşer. Big Five AÇIK (PN-19): Big Five profili
  // olmayan (5 çekirdek senaryoyu bitirmemiş) üye. Yalnız varlık filtresiyle SAYILIR — ham
  // vektör/profil uygulamaya OKUNMAZ (dosya başı KVKK kuralı). Şekli bozuk vektör bu sayıma
  // GİRMEZ — metrik alt sınırdır.
  const withoutVector = await prisma.tenantMembership.count({
    where: {
      tenantId,
      isActive: true,
      user: bigFive ? { bigFiveProfile: { equals: Prisma.AnyNull } } : { discVector: { equals: Prisma.AnyNull } },
    },
  });
  const defaultProfile = maskDefaultProfileRate(withoutVector, memberships.length);

  // AJ-111 (md.111): son 30 günde eşleştirme isteklerinin yüzde kaçı gevşetilmiş kurallarla
  // (fallbackLevel > 0) sonuçlandı. Kaynak kurum+gün+kademe toplu sayacıdır — kişi yok, k-anonimlik
  // maskesi gerekmez; az istekte oran yanıltıcı olduğu için `insufficientData` ile gizlenir.
  const matchingFallback = await getMatchingFallbackRate(tenantId);

  await audit('VIEW_TENANT_ANALYTICS', tenantId, req);

  return res.json({
    // Ekran hangi ölçümün metnini göstereceğini buradan bilir (platform yöneticisi kurum kullanıcısı
    // değildir; /api/personality/status'u okuyamaz).
    personalityModel: bigFive ? 'BIG_FIVE' : 'DISC',
    totalWithDisc: visible.reduce((sum, d) => sum + d.count, 0),
    discDistribution: visible,
    suppressedGroups,
    defaultProfile,
    matchingFallback,
  });
}

// POST /api/platform/tenants/:id/users/:userId/password-reset-link — U-15 (KARAR-84 B).
// E-posta çalışmadığında şifresini unutan kişi geri giremiyordu. Bağlantıyı YALNIZ platform yöneticisi
// üretir (router: requirePlatformAdmin) ve kişiye kendisi iletir; kurum yöneticisi ve kullanıcı üretemez.
// Token, e-posta akışıyla AYNI (services/passwordReset.ts: 60 dk, tek kullanımlık, DB'de yalnız özeti).
// Her üretim, bağlantı gönderilmeden ÖNCE iz kaydına yazılır (dosya başı AUDIT ilkesi); iz kaydında
// token/e-posta yok, yalnız hedef kimlikler.
export async function issueUserPasswordResetLink(req: Request, res: Response) {
  const tenantId = req.params['id'] as string;
  const userId = req.params['userId'] as string;
  if (!(await requireTenant(tenantId, res))) return;

  // getTenantUserDetail ile aynı kapsam: üyelik tenantId+userId ile → başka kurumun kişisi 404.
  const membership = await prisma.tenantMembership.findFirst({
    where: { tenantId, userId, isActive: true },
    select: { user: { select: { id: true, isActive: true, authProvider: true } } },
  });
  if (!membership) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Kullanıcı bu kurumda bulunamadı.' });
  }
  // forgotPassword ile aynı koşul: yalnız aktif, şifreyle giren hesap.
  if (!membership.user.isActive) {
    return res.status(409).json({ error: 'HESAP_PASIF', message: 'Hesap aktif değil; sıfırlama bağlantısı üretilemez.' });
  }
  if (membership.user.authProvider !== 'LOCAL') {
    return res.status(409).json({
      error: 'SOSYAL_GIRIS',
      message: 'Bu kişi Google/LinkedIn ile giriş yapıyor; şifre sıfırlama gerekmez.',
    });
  }

  await audit('ISSUE_PASSWORD_RESET_LINK', tenantId, req, { userId });
  const rawToken = await issuePasswordResetToken(userId);

  // Bağlantı geçici bir sırdır: ara katmanlarda saklanmasın.
  res.setHeader('Cache-Control', 'no-store');
  return res.status(201).json({
    resetUrl: buildPasswordResetUrl(rawToken),
    expiresInMinutes: RESET_TOKEN_EXPIRY_MINUTES,
  });
}
