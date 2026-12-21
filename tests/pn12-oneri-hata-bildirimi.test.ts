/**
 * PN-12 (KARAR-44 C md.6) — genel öneri / hata bildirimi.
 * Her giriş yapmış üye gönderir; gönderen + kurum OTURUMDAN; yalnız platform yöneticisi okur (maskeli).
 * NEGATİF: girişsiz 401 · gövdede userId/tenantId → 400 (strict) · çok uzun metin 400 · kurum yöneticisi
 * ve üyeler listeyi okuyamaz · dakikalık hız sınırı 429 · günlük üst sınır 429 · sorgu dizesi saklanmaz.
 * KVKK: dışa aktarımda var, anonimleştirmede silinir.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor, createMenti } from './helpers/factories.js';
import { signToken, PLATFORM_AUDIENCE } from '../src/middleware/jwtAuth.js';
import { resetRateLimiters } from '../src/middleware/rateLimiter.js';
import { anonymizeUser, exportUserData } from '../src/services/gdprService.js';
import { PLATFORM_FEEDBACK_DAILY_LIMIT, PLATFORM_FEEDBACK_MESSAGE_MAX } from '../src/services/platformFeedback.js';
import type { User } from '@prisma/client';

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}
function platformCookie(): string {
  const token = signToken(
    { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN', fullName: 'Platform Yöneticisi', isPlatformAdmin: true },
    { audience: PLATFORM_AUDIENCE },
  );
  return `platform_token=${encodeURIComponent(token)}`;
}

describe('PN-12: öneri / hata bildirimi', () => {
  let http: TestAgent;
  let tenantId: string;
  let menti: User;

  beforeEach(async () => {
    await cleanDb();
    resetRateLimiters();
    process.env['PLATFORM_FEEDBACK_RATE_RPM'] = '100';
    http = agent();
    tenantId = (await createTenant()).id;
    menti = await createMenti(tenantId);
  });
  afterEach(() => {
    delete process.env['PLATFORM_FEEDBACK_RATE_RPM'];
  });

  function send(u: User, body: Record<string, unknown>) {
    return http.post('/api/platform-feedback').set(tenantHeaders(u.tenantId, tokenFor(u))).send(body);
  }

  it('üye gönderir; gönderen ve kurum oturumdan yazılır; sayfa yolunun sorgu dizesi saklanmaz', async () => {
    const res = await send(menti, { message: '  Takvimde saat dilimi yanlış görünüyor.  ', pagePath: '/meetings?token=gizli#x' });
    expect(res.status).toBe(201);
    const row = await testPrisma.platformFeedback.findUnique({ where: { id: res.body.id } });
    expect(row).toMatchObject({ userId: menti.id, tenantId, message: 'Takvimde saat dilimi yanlış görünüyor.', pagePath: '/meetings' });
  });

  it('geçersiz sayfa yolu (tam adres) bildirimi engellemez, yol boş kaydedilir', async () => {
    const res = await send(menti, { message: 'Bir öneri metni', pagePath: 'https://kotu.example/x' });
    expect(res.status).toBe(201);
    const row = await testPrisma.platformFeedback.findUnique({ where: { id: res.body.id } });
    expect(row?.pagePath).toBeNull();
  });

  it('negatif: girişsiz istek 401, kayıt yok', async () => {
    const res = await http.post('/api/platform-feedback').set({ 'X-Tenant-Id': tenantId }).send({ message: 'Girişsiz deneme' });
    expect(res.status).toBe(401);
    expect(await testPrisma.platformFeedback.count()).toBe(0);
  });

  it('negatif: gövdede başka userId/tenantId gönderilirse 400 (kimlik yalnız oturumdan)', async () => {
    const other = await createMentor(tenantId);
    const res = await send(menti, { message: 'Başkası adına deneme', userId: other.id });
    expect(res.status).toBe(400);
    const res2 = await send(menti, { message: 'Başka kurum adına deneme', tenantId: 'baska-kurum' });
    expect(res2.status).toBe(400);
    expect(await testPrisma.platformFeedback.count()).toBe(0);
  });

  it('negatif: çok uzun ya da çok kısa metin 400', async () => {
    expect((await send(menti, { message: 'a'.repeat(PLATFORM_FEEDBACK_MESSAGE_MAX + 1) })).status).toBe(400);
    expect((await send(menti, { message: 'ab' })).status).toBe(400);
    expect(await testPrisma.platformFeedback.count()).toBe(0);
  });

  it('yalnız platform yöneticisi okur: kimlik maskeli, e-posta yok; kurum yöneticisi/üye okuyamaz', async () => {
    await send(menti, { message: 'Mesaj ekranı yavaş açılıyor.', pagePath: '/messages' }).expect(201);

    const list = await http.get('/api/platform/feedback').set('Cookie', platformCookie()).expect(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0]).toMatchObject({
      message: 'Mesaj ekranı yavaş açılıyor.', pagePath: '/messages', senderRole: 'MENTI',
    });
    expect(list.body.items[0].senderName).toMatch(/^.\*\*\*$/);
    expect(JSON.stringify(list.body)).not.toContain(menti.email);
    expect(list.body.items[0]).not.toHaveProperty('userId');

    const admin = await createAdminUser(tenantId);
    for (const u of [admin, menti]) {
      const r = await http.get('/api/platform/feedback').set(tenantHeaders(tenantId, tokenFor(u)));
      expect([401, 403]).toContain(r.status);
    }
    // Üye tarafında okuma ucu yok.
    const r = await http.get('/api/platform-feedback').set(tenantHeaders(tenantId, tokenFor(admin)));
    expect(r.status).toBe(404);
  });

  it('dakikalık hız sınırı aşılınca 429', async () => {
    process.env['PLATFORM_FEEDBACK_RATE_RPM'] = '2';
    await send(menti, { message: 'Birinci bildirim' }).expect(201);
    await send(menti, { message: 'İkinci bildirim' }).expect(201);
    const res = await send(menti, { message: 'Üçüncü bildirim' });
    expect(res.status).toBe(429);
  });

  it('24 saatlik üst sınır aşılınca 429 (GUNLUK_SINIR)', async () => {
    await testPrisma.platformFeedback.createMany({
      data: Array.from({ length: PLATFORM_FEEDBACK_DAILY_LIMIT }, (_, i) => ({ userId: menti.id, tenantId, message: `eski ${i}` })),
    });
    const res = await send(menti, { message: 'Sınırı aşan bildirim' });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('GUNLUK_SINIR');
  });

  it('KVKK: kişinin kendi dışa aktarımında var; anonimleştirmede silinir', async () => {
    await send(menti, { message: 'Dışa aktarma deneme metni', pagePath: '/profile' }).expect(201);
    const exported = await exportUserData(menti.id, tenantId, 'all');
    expect(exported.platformFeedbacks).toHaveLength(1);
    expect(exported.platformFeedbacks[0]).toMatchObject({ message: 'Dışa aktarma deneme metni', pagePath: '/profile' });
    expect(exported.platformFeedbacks[0]).not.toHaveProperty('userId');

    await anonymizeUser(menti.id, tenantId);
    expect(await testPrisma.platformFeedback.count({ where: { userId: menti.id } })).toBe(0);
  });
});
