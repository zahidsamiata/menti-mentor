/**
 * PN-12 (KARAR-44 C md.6) — genel öneri / hata bildirimi.
 *
 * Giriş yapmış her üye her sayfadan platform hakkında kısa bir metin gönderir; YALNIZ platform
 * yöneticisi okur. Gönderen (userId) ve kurum (tenantId) çağıran uçta OTURUMDAN verilir.
 * Kötüye kullanım: uçta dakikalık hız sınırı (rateLimiter.platformFeedbackRateLimiter) + burada
 * kullanıcı başına 24 saatlik üst sınır (tablo dolmasın).
 * KVKK: metin serbest yazıdır, kişisel veri içerebilir → PII (dışa aktarılır, anonimleştirmede silinir).
 */
import { prisma } from '../db.js';
import { maskName } from './mask.js';

export const PLATFORM_FEEDBACK_MESSAGE_MIN = 5;
export const PLATFORM_FEEDBACK_MESSAGE_MAX = 2000;
export const PLATFORM_FEEDBACK_PATH_MAX = 300;
/** Kullanıcı başına 24 saatte en fazla bu kadar bildirim (meşru kullanım için bol, doldurma için dar). */
export const PLATFORM_FEEDBACK_DAILY_LIMIT = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Sayfa yolunu saklanabilir hâle getirir (saf, DB'siz test edilir):
 * - sorgu dizesi ve # parçası ATILIR — `/join?token=…`, sıfırlama bağlantısı vb. sır taşıyabilir;
 * - yalnız "/" ile başlayan göreli yol kabul edilir (tam adres, "//alan" kabul edilmez);
 * - izinli karakter dışında bir şey varsa ya da uzunsa → null (bildirim yine kaydedilir, yolsuz).
 */
export function sanitizePagePath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const path = raw.trim().split(/[?#]/, 1)[0] ?? '';
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  if (path.length > PLATFORM_FEEDBACK_PATH_MAX) return null;
  if (!/^[A-Za-z0-9\-._~/%@:+()\[\]]*$/.test(path)) return null;
  return path;
}

export class PlatformFeedbackDailyLimitError extends Error {
  constructor() {
    super('PLATFORM_FEEDBACK_DAILY_LIMIT');
  }
}

export async function createPlatformFeedback(args: {
  userId: string;
  tenantId: string;
  message: string;
  pagePath: string | null;
}): Promise<{ id: string; createdAt: Date }> {
  const since = new Date(Date.now() - DAY_MS);
  const recent = await prisma.platformFeedback.count({ where: { userId: args.userId, createdAt: { gte: since } } });
  if (recent >= PLATFORM_FEEDBACK_DAILY_LIMIT) throw new PlatformFeedbackDailyLimitError();

  return prisma.platformFeedback.create({
    data: {
      userId: args.userId,
      tenantId: args.tenantId,
      message: args.message,
      pagePath: sanitizePagePath(args.pagePath),
    },
    select: { id: true, createdAt: true },
  });
}

/**
 * Platform yöneticisi listesi — en yeni önce, sayfalı. Gönderenin kimliği MASKELİ (yalnız adın ilk
 * harfi; e-posta hiç seçilmez) — şüphe bildirimi listesiyle aynı veri-minimizasyonu deseni.
 * Kurum adı ve rol, bildirimi bağlama oturtmak için döner.
 */
export async function listPlatformFeedback(page: { limit: number; offset: number }) {
  const [rows, total] = await Promise.all([
    prisma.platformFeedback.findMany({
      select: {
        id: true,
        message: true,
        pagePath: true,
        createdAt: true,
        tenant: { select: { name: true, displayName: true } },
        user: { select: { fullName: true, role: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: page.limit,
      skip: page.offset,
    }),
    prisma.platformFeedback.count(),
  ]);
  const items = rows.map((r) => ({
    id: r.id,
    message: r.message,
    pagePath: r.pagePath,
    createdAt: r.createdAt,
    tenantName: r.tenant.displayName ?? r.tenant.name,
    senderRole: r.user.role,
    senderName: maskName(r.user.fullName),
  }));
  return { items, total };
}
