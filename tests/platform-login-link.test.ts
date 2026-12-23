/**
 * Platform yöneticisinin e-posta bağlantısıyla girişi (gerçek DB) ve yeni kurum başvurusu haberi.
 * SMTP mock'lanır; bağlantı, gerçekten gönderilecek e-postanın içinden okunur.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import supertest from 'supertest';

const mail = vi.hoisted(() => ({
  sendMail: vi.fn(),
}));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: mail.sendMail, verify: vi.fn() }) },
}));

import { config } from '../src/config.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { createTestApp } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import {
  LOGIN_LINK_MAX_PER_WINDOW,
  LOGIN_LINK_TTL_MINUTES,
  __resetLoginLinkQuotaForTests,
  sendLoginLink,
  signLoginLinkToken,
} from '../src/services/platformLoginLink.js';

const OWNER = 'sahip@kurum-ornek.org';
type SentMail = { to: string; subject: string; html: string };

const sentMails = () => mail.sendMail.mock.calls.map((c) => c[0] as SentMail);

function tokenFromMail(html: string): string {
  const match = /\/platform\/login#giris=([^"&<\s]+)/.exec(html);
  expect(match).not.toBeNull();
  return decodeURIComponent(match![1]!);
}

describe('Platform girişi — e-posta bağlantısı', () => {
  let http: ReturnType<typeof supertest>;

  beforeEach(async () => {
    await cleanDb();
    __resetLoginLinkQuotaForTests();
    mail.sendMail.mockReset().mockResolvedValue({});
    Object.assign(config, { platformAdminEmail: OWNER });
    Object.assign(config.email, { smtpHost: 'smtp.ornek.org', smtpUser: 'u', smtpPass: 'p' });
    http = supertest(createTestApp());
  });

  const requestLink = () => http.post('/api/platform/login-link').send({});
  const redeem = (token: unknown) => http.post('/api/platform/login-link/use').send({ token });

  it('bağlantı yalnız ayardaki adrese gider; istekteki adres yok sayılır, yanıtta adres yok', async () => {
    const res = await http.post('/api/platform/login-link').send({ email: 'saldirgan@kotu.org' }).expect(200);
    expect(sentMails().map((m) => m.to)).toEqual([OWNER]);
    expect(res.body).toEqual({ ok: true });
  });

  it('bağlantı oturum açar ve ikinci kez çalışmaz', async () => {
    await requestLink().expect(200);
    const token = tokenFromMail(sentMails()[0]!.html);

    const res = await redeem(token).expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toMatch(/HttpOnly/i);
    await http.get('/api/platform/stats').set('Cookie', cookie.split(';')[0]!).expect(200);

    const again = await redeem(token).expect(401);
    expect(again.headers['set-cookie']).toBeUndefined();
  });

  it('eşzamanlı kullanımda yalnız bir istek oturum açar', async () => {
    const token = signLoginLinkToken();
    const statuses = await Promise.all([1, 2, 3, 4].map(async () => (await redeem(token)).status));
    expect(statuses.sort()).toEqual([200, 401, 401, 401]);
  });

  it('süresi dolmuş, başka türden, başka sırla imzalı ya da bozuk anahtar reddedilir', async () => {
    const claims = { typ: 'platform_login_link', jti: 'x' };
    const audience = 'platform-login-link';
    const session = { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN' as const, fullName: 'x', isPlatformAdmin: true };
    const bad = [
      jwt.sign(claims, config.jwt.secret, { audience, expiresIn: -1 }),
      jwt.sign(claims, 'baska-bir-sir-en-az-32-karakter-uzun!!', { audience, expiresIn: 60 }),
      jwt.sign(claims, config.jwt.secret, { expiresIn: 60 }),
      jwt.sign({ ...claims, typ: 'invitation' }, config.jwt.secret, { audience, expiresIn: 60 }),
      signToken(session, { audience: 'platform' }),
      signToken({ ...session, isPlatformAdmin: undefined }),
      'bozuk',
    ];
    for (const token of bad) {
      const res = await redeem(token).expect(401);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    await redeem(undefined).expect(400);
  });

  it('bağlantı anahtarı doğrudan platform çerezi olarak kullanılamaz', async () => {
    await http.get('/api/platform/stats').set('Cookie', `platform_token=${signLoginLinkToken()}`).expect(403);
  });

  it('saatlik gönderim sınırı: fazlası gönderilmez, pencere dolunca yeniden açılır', async () => {
    const start = Date.now();
    const results = await Promise.all(Array.from({ length: LOGIN_LINK_MAX_PER_WINDOW + 1 }, () => sendLoginLink(start)));
    expect(results.filter((r) => r === 'SENT')).toHaveLength(LOGIN_LINK_MAX_PER_WINDOW);
    expect(mail.sendMail).toHaveBeenCalledTimes(LOGIN_LINK_MAX_PER_WINDOW);
    await requestLink().expect(429);
    expect(await sendLoginLink(start + LOGIN_LINK_TTL_MINUTES * 60_000)).toBe('SENT');
  });

  it('gönderilemezse "gönderildi" denmez ve hak yanmaz', async () => {
    Object.assign(config, { platformAdminEmail: 'admin@platform.local' });
    for (let i = 0; i <= LOGIN_LINK_MAX_PER_WINDOW; i++) await requestLink().expect(503);
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it('günlük kaydında adres ve anahtar yok', async () => {
    await requestLink().expect(200);
    const token = tokenFromMail(sentMails()[0]!.html);
    await redeem(token).expect(200);
    await vi.waitFor(async () => expect(await testPrisma.systemLog.count()).toBeGreaterThanOrEqual(2));
    const logs = JSON.stringify(await testPrisma.systemLog.findMany());
    expect(logs).not.toContain(OWNER);
    expect(logs).not.toContain(token);
  });

  it('yeni kurum başvurusunda yöneticiye haber gider; başvuranın kişisel bilgisi yazılmaz', async () => {
    const application = (email: string, slug: string) => ({
      email, slug, password: 'Test1234!', name: 'Basvuran Kisi', tenantName: `Kurum ${slug}`,
      programTemplate: 'OZEL', kvkkConsent: true, institutionRole: 'Koordinatör', verificationNote: 'https://ornek.org/ekip',
    });
    await http.post('/api/tenants/self-serve/register').send(application('basvuran@gmail.com', 'bekleyen')).expect(201);
    await http.post('/api/tenants/self-serve/register').send(application('basvuran@dernek-ornek.org', 'otomatik')).expect(201);

    await vi.waitFor(() => expect(sentMails().filter((m) => m.to === OWNER)).toHaveLength(2));
    const [pending, auto] = sentMails().filter((m) => m.to === OWNER);
    expect(pending!.subject).toBe('Yeni kurum kaydı');
    expect(pending!.html).toContain('Kurum bekleyen');
    expect(pending!.html).toContain('onayını bekliyor');
    expect(auto!.html).toContain('kendiliğinden onaylandı');
    for (const m of [pending!, auto!]) expect(m.html + m.subject).not.toMatch(/basvuran@|Basvuran Kisi/);
  });
});
