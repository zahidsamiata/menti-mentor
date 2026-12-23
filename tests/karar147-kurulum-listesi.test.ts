/** KARAR-147 — GET /api/admin/setup-checklist: adımlar kurumun kendi verisinden hesaplanır. */
import { describe, it, expect, beforeEach } from 'vitest';
import type { User } from '@prisma/client';
import { agent, tenantHeaders } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createAdminUser, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { buildTenantNotification } from '../src/services/tenantNotifications.js';
import { buildSetupChecklist } from '../src/services/setupChecklist.service.js';

const headers = (u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>) =>
  tenantHeaders(u.tenantId, signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName }));

describe('KARAR-147 kurulum listesi', () => {
  const http = agent();
  beforeEach(async () => { await cleanDb(); });

  const doneSteps = async (admin: User): Promise<string[]> => {
    const res = await http.get('/api/admin/setup-checklist').set(headers(admin)).expect(200);
    expect(res.body.steps).toHaveLength(5);
    return (res.body.steps as { key: string; done: boolean }[]).filter((s) => s.done).map((s) => s.key);
  };

  it('boş kurumda hiçbir adım tamam değil; başka kurumun verisi sayılmaz', async () => {
    const mine = await createTenant();
    const other = await createTenant();
    await testPrisma.tenant.update({ where: { id: other.id }, data: { logoUrl: '/uploads/x.png' } });
    await createMentor(other.id);
    await createMenti(other.id);
    expect(await doneSteps(await createAdminUser(mine.id))).toEqual([]);
  });

  it('logo, davet ve yapılmış görüşme adımları işaretlenir', async () => {
    const { id: tenantId } = await createTenant();
    const admin = await createAdminUser(tenantId);
    await testPrisma.tenant.update({ where: { id: tenantId }, data: { logoUrl: '/uploads/x.png' } });
    const expiresAt = new Date(Date.now() + 86_400_000);
    // Sihirbazın kendiliğinden oluşturduğu toplu bağlantı davet sayılmaz.
    await testPrisma.invitationLink.create({ data: { tenantId, role: 'MENTOR', expiresAt } });
    expect(await doneSteps(admin)).toEqual(['logo']);
    await testPrisma.invitationLink.create({ data: { tenantId, role: 'MENTOR', expiresAt, email: 'davetli@test.local' } });
    expect(await doneSteps(admin)).toEqual(['logo', 'invite_mentors']);

    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    await testPrisma.user.update({ where: { id: mentor.id }, data: { bigFiveProfile: { o: 50 } } });
    await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'COMPLETED', format: 'ONLINE',
        startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 3_600_000),
        checkIns: { create: { tenantId, userId: menti.id, role: 'MENTI', overallRating: 5, progressRating: 5, continueIntent: 'EVET' } },
      },
    });
    const res = await http.get('/api/admin/setup-checklist').set(headers(admin)).expect(200);
    expect(res.body.completed).toBe(true);
  });

  it('mentör ve menti erişemez', async () => {
    const { id } = await createTenant();
    await http.get('/api/admin/setup-checklist').set(headers(await createMentor(id))).expect(403);
    await http.get('/api/admin/setup-checklist').set(headers(await createMenti(id))).expect(403);
  });

  it('test adımı: az mentörlü kurumda hepsi, kalabalıkta ilk üçü yeter', () => {
    const base = { hasLogo: false, mentis: 0, mentorInvited: false, mentiInvited: false, meetingsHeld: 0 };
    const done = (mentors: number, mentorsTested: number) =>
      buildSetupChecklist({ ...base, mentors, mentorsTested }).steps.find((s) => s.key === 'mentor_tests')!.done;
    expect(done(0, 0)).toBe(false);
    expect(done(2, 1)).toBe(false);
    expect(done(2, 2)).toBe(true);
    expect(done(10, 2)).toBe(false);
    expect(done(10, 3)).toBe(true);
  });

  it('kurum onay e-postasında 5 adım ve panel bağlantısı var; düzeltme e-postasında yok', () => {
    const mail = (kind: 'APPROVED' | 'CORRECTION_REQUESTED') =>
      buildTenantNotification({ kind, tenantName: 'Test Kurumu', adminName: 'Yönetici', note: 'Not' }).html;
    expect(mail('APPROVED').match(/<li>/g)).toHaveLength(5);
    expect(mail('APPROVED')).toContain('/login');
    expect(mail('CORRECTION_REQUESTED')).not.toContain('<li>');
  });
});
