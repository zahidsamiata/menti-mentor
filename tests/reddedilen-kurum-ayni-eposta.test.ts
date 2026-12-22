/**
 * Reddedilen kurumun yöneticisi AYNI e-postayla yeniden başvurabilir.
 * Önceden ekranda "Başvurunuz Alındı" yazıyor ama başvuru oluşmuyordu. Sahiplik şifreyle kanıtlanır;
 * şifre tutmazsa yanıt GV-12'deki gibi hiçbir şey söylemez, yönlendirme yalnız e-postayla gider.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { agent, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createUser } from './helpers/factories.js';
import { resetRateLimiters } from '../src/middleware/rateLimiter.js';
import { buildReapplicationNote, buildResubmissionNote } from '../src/services/rejectedTenantReapply.js';

const mocks = vi.hoisted(() => ({ already: vi.fn(), help: vi.fn() }));

vi.mock('../src/services/emailService.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/emailService.js')>()),
  sendAlreadyRegisteredEmail: mocks.already,
  sendTenantReapplyHelpEmail: mocks.help,
}));

const SLUG = 'yeniden-basvuru';

describe('Reddedilen kurum — aynı e-postayla yeniden başvuru', () => {
  let http: TestAgent;
  let tenantId: string;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;

  beforeEach(async () => {
    await cleanDb();
    resetRateLimiters();
    vi.clearAllMocks();
    http = agent();
    tenantId = (await createTenant({ verificationStatus: 'REJECTED' })).id;
    await testPrisma.tenant.update({ where: { id: tenantId }, data: { slug: SLUG, verificationNote: 'Kanıt yetersiz' } });
    admin = await createAdminUser(tenantId);
  });

  const apply = (overrides: Record<string, unknown> = {}) =>
    http.post('/api/tenants/self-serve/register').send({
      email: admin.email, password: admin.rawPassword, name: 'Yeni Ad', tenantName: 'Yeni Kurum Adı',
      slug: SLUG, programTemplate: 'OZEL', kvkkConsent: true,
      institutionRole: 'Koordinatör', verificationNote: 'https://ornek.org/ekip', ...overrides,
    });
  const tenantRow = (id = tenantId) => testPrisma.tenant.findUniqueOrThrow({ where: { id } });

  it('doğru şifre → aynı kurum incelemeye döner, oturum açılır, ret nedeni saklanır', async () => {
    await testPrisma.tenant.update({ where: { id: tenantId }, data: { isSharedPoolActive: true } });
    const res = await apply().expect(201);

    expect(res.body.tenant).toMatchObject({ id: tenantId, slug: SLUG, name: 'Yeni Kurum Adı', verificationStatus: 'PENDING_REVIEW' });
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(await testPrisma.tenant.count()).toBe(1);
    expect(await testPrisma.user.count()).toBe(1);

    const row = await tenantRow();
    expect(row).toMatchObject({ verificationStatus: 'PENDING_REVIEW', isSharedPoolActive: false, verifiedAt: null });
    expect(JSON.parse(row.verificationNote!)).toEqual({
      institutionRole: 'Koordinatör', proof: 'https://ornek.org/ekip', reapplied: true, previousRejectionNote: 'Kanıt yetersiz',
    });
    expect(mocks.already).not.toHaveBeenCalled();
    expect(mocks.help).not.toHaveBeenCalled();
  });

  it('kurumsal alan adlı e-posta bile yeniden başvuruda otomatik onaylanmaz', async () => {
    await testPrisma.user.update({ where: { id: admin.id }, data: { email: 'baskan@dernek-ornek.org' } });
    const res = await apply({ email: 'baskan@dernek-ornek.org' }).expect(201);
    expect(res.body.tenant.verificationStatus).toBe('PENDING_REVIEW');
  });

  it('yanlış şifre → hiçbir şey değişmez, oturum açılmaz, yönlendirme e-postası gider', async () => {
    const res = await apply({ password: 'Baska1234!' }).expect(201);
    expect(res.body).toMatchObject({ tenant: null, user: null });
    expect(res.body.accessToken).toBeUndefined();
    expect(String(res.headers['set-cookie'] ?? '')).not.toContain('mm_refresh');
    expect((await tenantRow()).verificationStatus).toBe('REJECTED');
    expect(mocks.help).toHaveBeenCalledWith({ toEmail: admin.email, userName: admin.fullName });
    expect(mocks.already).not.toHaveBeenCalled();
  });

  it.each(['AUTO_APPROVED', 'APPROVED', 'PENDING_REVIEW', 'CORRECTION_REQUESTED'] as const)(
    '%s kurumun yöneticisi doğru şifreyle bile bu yoldan kurumunu değiştiremez',
    async (verificationStatus) => {
      await testPrisma.tenant.update({ where: { id: tenantId }, data: { verificationStatus } });
      const res = await apply({ slug: 'baska-adres' }).expect(201);
      expect(res.body.tenant).toBeNull();
      expect(await tenantRow()).toMatchObject({ verificationStatus, slug: SLUG });
      expect(mocks.already).toHaveBeenCalledTimes(1);
    },
  );

  it('dondurulmuş (pasif) reddedilmiş kurum doğru şifreyle bile açılmaz', async () => {
    await testPrisma.tenant.update({ where: { id: tenantId }, data: { isActive: false } });
    const res = await apply().expect(201);
    expect(res.body.tenant).toBeNull();
    expect(res.body.accessToken).toBeUndefined();
    expect(await tenantRow()).toMatchObject({ verificationStatus: 'REJECTED', isActive: false });
    expect(mocks.already).toHaveBeenCalledTimes(1);
  });

  it('eşzamanlı çift gönderim hata vermez, başvuru bir kez açılır', async () => {
    const results = await Promise.all([apply(), apply(), apply()]);
    // Geç kalan istek adresi artık incelemedeki kurumda görürse 409 alır; 500 hiçbir durumda dönmez.
    for (const r of results) expect([201, 409]).toContain(r.status);
    expect(results.filter((r) => r.body.tenant)).toHaveLength(1);
    expect(mocks.help).not.toHaveBeenCalled();
  });

  it('aynı adresi eşzamanlı isteyen iki reddedilmiş kurumdan biri 409 alır', async () => {
    const second = await createAdminUser((await createTenant({ verificationStatus: 'REJECTED' })).id);
    const results = await Promise.all([
      apply({ slug: 'ortak-adres' }),
      apply({ slug: 'ortak-adres', email: second.email, password: second.rawPassword }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await testPrisma.tenant.count({ where: { verificationStatus: 'PENDING_REVIEW' } })).toBe(1);
  });

  it('reddedilen kurumun yönetici olmayan üyesi kurumu yeniden açamaz', async () => {
    const member = await createUser({ tenantId, role: 'MENTOR' });
    const res = await apply({ email: member.email, password: member.rawPassword }).expect(201);
    expect(res.body.tenant).toBeNull();
    expect((await tenantRow()).verificationStatus).toBe('REJECTED');
  });

  it('adres başka reddedilmiş kurumdaysa ondan alınır; onaylı kurumdaysa 409', async () => {
    const other = await createTenant({ verificationStatus: 'REJECTED' });
    await testPrisma.tenant.update({ where: { id: other.id }, data: { slug: 'hedef-adres' } });
    const res = await apply({ slug: 'hedef-adres' }).expect(201);
    expect(res.body.tenant).toMatchObject({ id: tenantId, slug: 'hedef-adres' });
    expect((await tenantRow(other.id)).slug).toMatch(/^__rej_hedef-adres_\d+$/);

    await testPrisma.tenant.update({ where: { id: tenantId }, data: { verificationStatus: 'REJECTED' } });
    const live = await createTenant();
    await apply({ slug: live.slug }).expect(409);
    expect((await tenantRow()).verificationStatus).toBe('REJECTED');
  });

  it('düzeltme sonrası gönderim yeniden başvuru işaretini ve ret nedenini korur', () => {
    const reapplication = buildReapplicationNote({ proof: 'x' }, 'Kanıt yetersiz');
    expect(JSON.parse(buildResubmissionNote({ proof: 'y' }, reapplication)))
      .toEqual({ proof: 'y', reapplied: true, previousRejectionNote: 'Kanıt yetersiz' });
    expect(JSON.parse(buildResubmissionNote({ proof: 'y' }, '{"proof":"x"}'))).toEqual({ proof: 'y' });
    expect(JSON.parse(buildResubmissionNote({ proof: 'y' }, 'düz metin'))).toEqual({ proof: 'y' });
  });

  it('eski not JSON kanıtsa ret nedeni sayılmaz', () => {
    expect(JSON.parse(buildReapplicationNote({ proof: 'x' }, '{"proof":"eski"}'))).toEqual({ proof: 'x', reapplied: true });
    expect(JSON.parse(buildReapplicationNote({}, null))).toEqual({ reapplied: true });
  });
});
