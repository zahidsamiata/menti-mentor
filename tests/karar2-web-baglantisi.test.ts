/**
 * KARAR-2 A — profilde tek serbest bağlantı (`websiteUrl`): kişi kendi profilinden kaydeder/temizler,
 * mentör kartında (aynı kurum) ve profil görünümünde görünür, KVKK dışa aktarımında yer alır,
 * anonimleştirmede silinir.
 * NEGATİF: http / javascript: reddedilir · başka kurumun mentör kartında `about` (dolayısıyla bağlantı) yok.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { anonymizeUser, exportUserData } from '../src/services/gdprService.js';
import type { User } from '@prisma/client';

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

describe('KARAR-2 A: profil serbest bağlantısı', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
  });

  it('kişi kendi profiline https bağlantısı kaydeder; kendi kaydında görür; boş dizeyle temizler', async () => {
    const headers = tenantHeaders(tenantId, tokenFor(mentor));
    const saved = await http.patch('/api/users/me/profile').set(headers)
      .send({ websiteUrl: 'https://ornek-portfolyo.com/ben' }).expect(200);
    expect(saved.body.websiteUrl).toBe('https://ornek-portfolyo.com/ben');

    const own = await http.get(`/api/users/${mentor.id}`).set(headers).expect(200);
    expect(own.body.websiteUrl).toBe('https://ornek-portfolyo.com/ben');

    await http.patch('/api/users/me/profile').set(headers).send({ websiteUrl: '' }).expect(200);
    const row = await testPrisma.user.findUnique({ where: { id: mentor.id }, select: { websiteUrl: true } });
    expect(row?.websiteUrl).toBeNull();
  });

  it('negatif: http ve javascript: bağlantısı reddedilir (400), kayıt değişmez', async () => {
    const headers = tenantHeaders(tenantId, tokenFor(mentor));
    for (const bad of ['http://ornek.com', 'javascript:alert(1)', 'https://a:b@ornek.com']) {
      const res = await http.patch('/api/users/me/profile').set(headers).send({ websiteUrl: bad });
      expect(res.status).toBe(400);
    }
    const row = await testPrisma.user.findUnique({ where: { id: mentor.id }, select: { websiteUrl: true } });
    expect(row?.websiteUrl).toBeNull();
  });

  it('aynı kurumdaki menti mentör kartında ve profil görünümünde bağlantıyı görür', async () => {
    await testPrisma.user.update({ where: { id: mentor.id }, data: { websiteUrl: 'https://ornek.com', bioSummary: 'Tanıtım' } });
    const menti = await createMenti(tenantId);
    const { accessToken } = await loginAs(http, menti.email, menti.rawPassword);
    const headers = tenantHeaders(tenantId, accessToken);

    const res = await http.get(`/api/mentis/${menti.id}/mentor-matches`).set(headers).expect(200);
    const item = (res.body as { items: Array<{ mentorId: string; about: { websiteUrl: string | null } | null }> })
      .items.find((m) => m.mentorId === mentor.id);
    expect(item?.about?.websiteUrl).toBe('https://ornek.com');

    const profile = await http.get(`/api/users/${mentor.id}`).set(headers).expect(200);
    expect(profile.body.websiteUrl).toBe('https://ornek.com');
    expect(profile.body).not.toHaveProperty('email');
  });

  it('KVKK: dışa aktarımda var, anonimleştirmede silinir', async () => {
    await testPrisma.user.update({ where: { id: mentor.id }, data: { websiteUrl: 'https://ornek.com' } });
    const exported = await exportUserData(mentor.id, tenantId, 'all');
    expect(exported.profile['websiteUrl']).toBe('https://ornek.com');

    await anonymizeUser(mentor.id, tenantId);
    const row = await testPrisma.user.findUnique({ where: { id: mentor.id }, select: { websiteUrl: true } });
    expect(row?.websiteUrl).toBeNull();
  });
});
