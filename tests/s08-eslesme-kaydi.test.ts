/**
 * S-08 — ilk onaylanan görüşmede eşleşme (Match) kaydı + yönetici sayımları + geriye dönük doldurma.
 *
 * Senaryo (QA B-02): menti takvimden randevu alır → mentör onaylar → yönetici "Eşleşmeler" boş,
 * KPI "Aktif Eşleşme 0", görüşen menti "Mentörsüz" sayılıyordu. Fabrika kullanıcılarının
 * UserProfile satırı YOK → eksik profil yolu da ölçülür.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti, createAdminUser, createUserProfile } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { runMatchBackfill, buildMatchScores, UNKNOWN_ARCHETYPE } from '../src/services/meetingMatch.service.js';
import type { User } from '@prisma/client';

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

const HOUR = 3600_000;
const LINK = { locationUrl: 'https://meet.google.com/abc-defg-hij' };

describe('S-08: görüşme onayı → eşleşme kaydı', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let admin: Awaited<ReturnType<typeof createAdminUser>>;

  async function pending(startOffsetH: number, mentiId = menti.id) {
    const startsAt = new Date(Date.now() + startOffsetH * HOUR);
    return testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: mentiId, status: 'PENDING', format: 'ONLINE',
        startsAt, endsAt: new Date(startsAt.getTime() + HOUR),
      },
    });
  }
  const approve = (id: string) =>
    http.post(`/api/meetings/${id}/approve`).set(tenantHeaders(tenantId, tokenFor(mentor))).send(LINK);

  async function adminToken() {
    return (await loginAs(http, admin.email, admin.rawPassword)).accessToken;
  }

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    mentor = await createMentor(tenantId);
    menti = await createMenti(tenantId);
    admin = await createAdminUser(tenantId);
  });

  it('onay eşleşme açar, görüşmeyi bağlar; profil yoksa varsayılanla oluşturur', async () => {
    const m = await pending(48);
    const res = await approve(m.id).expect(200);

    const matches = await testPrisma.match.findMany({ include: { mentor: true, menti: true } });
    expect(matches).toHaveLength(1);
    const match = matches[0]!;
    expect(match.tenantId).toBe(tenantId);
    expect(match.status).toBe('ACTIVE');
    expect(match.mentor.userId).toBe(mentor.id);
    expect(match.menti.userId).toBe(menti.id);
    // Arketip yok → nötr karakter skoru + "UNKNOWN" yer tutucu.
    expect(match.characterScore).toBe(50);
    expect(match.mentorArchetype).toBe(UNKNOWN_ARCHETYPE);

    const meeting = await testPrisma.meeting.findUnique({ where: { id: m.id }, select: { matchId: true } });
    expect(meeting?.matchId).toBe(match.id);
    expect(res.body.meeting.matchId).toBe(match.id);
  });

  it('idempotent: aynı çiftin ikinci onayı yeni eşleşme açmaz, aynı kayda bağlar', async () => {
    const a = await pending(48);
    const b = await pending(72);
    await approve(a.id).expect(200);
    await approve(b.id).expect(200);

    expect(await testPrisma.match.count()).toBe(1);
    const match = await testPrisma.match.findFirstOrThrow();
    const linked = await testPrisma.meeting.count({ where: { matchId: match.id } });
    expect(linked).toBe(2);
  });

  it('arketip varsa skor motoru kullanılır', async () => {
    await createUserProfile(mentor.id, { archetype: 'M1', archetypeRole: 'MENTOR' });
    await createUserProfile(menti.id, { archetype: 'm2' });
    const m = await pending(48);
    await approve(m.id).expect(200);
    const match = await testPrisma.match.findFirstOrThrow();
    expect(match.mentorArchetype).toBe('M1');
    expect(match.mentiArchetype).toBe('m2');
    expect(match.characterScore).toBe(100); // COMPATIBILITY_MATRIX M1_m2
  });

  it('yönetici: Eşleşmeler listesi, KPI aktif eşleşme ve Mentörsüz Menti doğru sayar', async () => {
    const otherMenti = await createMenti(tenantId);
    const token = await adminToken();

    const before = await http.get('/api/admin/health-metrics').set(tenantHeaders(tenantId, token)).expect(200);
    expect(before.body.mentorlessMenti.count).toBe(2);

    const m = await pending(48);
    await approve(m.id).expect(200);

    const list = await http.get('/api/admin/matches').set(tenantHeaders(tenantId, token)).expect(200);
    expect(list.body.total).toBe(1);
    // PO 2026-12-21: "Görüşme" sütunu yalnız TEYİTLİ yapılmış görüşmeyi sayar — onaylı (planlı) görüşme 0.
    expect(list.body.items[0].meetingCount).toBe(0);

    const kpi = await http.get('/api/admin/kpi').set(tenantHeaders(tenantId, token)).expect(200);
    expect(kpi.body.stats.matching.activeMatches).toBe(1);

    const after = await http.get('/api/admin/health-metrics').set(tenantHeaders(tenantId, token)).expect(200);
    expect(after.body.mentorlessMenti.count).toBe(1);
    expect(after.body.mentorlessMenti.items.map((i: { id: string }) => i.id)).toEqual([otherMenti.id]);
  });

  it('başka kurumun yöneticisi bu eşleşmeyi görmez (tenant izolasyonu)', async () => {
    const m = await pending(48);
    await approve(m.id).expect(200);
    const other = await createTenant();
    const otherAdmin = await createAdminUser(other.id);
    const { accessToken } = await loginAs(http, otherAdmin.email, otherAdmin.rawPassword);
    const list = await http.get('/api/admin/matches').set(tenantHeaders(other.id, accessToken)).expect(200);
    expect(list.body.total).toBe(0);
  });
});

describe('S-08: geriye dönük doldurma (runMatchBackfill)', () => {
  beforeEach(async () => {
    await cleanDb();
  });

  it('dry-run yazmaz; apply eşleşme açar + görüşmeleri bağlar; ikinci apply no-op', async () => {
    const tenant = await createTenant();
    const mentor = await createMentor(tenant.id);
    const menti = await createMenti(tenant.id);
    const menti2 = await createMenti(tenant.id);
    const past = (h: number) => new Date(Date.now() - h * HOUR);
    const mk = (mentiUserId: string, status: 'COMPLETED' | 'SCHEDULED' | 'PENDING' | 'CANCELLED', h: number) =>
      testPrisma.meeting.create({
        data: { tenantId: tenant.id, mentorUserId: mentor.id, mentiUserId, status, format: 'ONLINE', startsAt: past(h), endsAt: past(h - 1) },
      });
    await mk(menti.id, 'COMPLETED', 72);
    await mk(menti.id, 'SCHEDULED', 48);
    await mk(menti2.id, 'PENDING', 30);   // onaysız → eşleşme doğurmaz
    await mk(menti2.id, 'CANCELLED', 20); // iptal → eşleşme doğurmaz

    const dry = await runMatchBackfill({ apply: false });
    expect(dry).toMatchObject({ tenants: 1, pairs: 1, missingMatches: 1, created: 0, linkedMeetings: 2 });
    expect(await testPrisma.match.count()).toBe(0);
    expect(await testPrisma.userProfile.count()).toBe(0);

    const applied = await runMatchBackfill({ apply: true });
    expect(applied).toMatchObject({ missingMatches: 1, created: 1, linkedMeetings: 2, otherTenant: 0 });
    expect(await testPrisma.match.count()).toBe(1);
    expect(await testPrisma.meeting.count({ where: { matchId: { not: null } } })).toBe(2);

    const again = await runMatchBackfill({ apply: true });
    expect(again).toMatchObject({ missingMatches: 0, created: 0, linkedMeetings: 0 });
    expect(await testPrisma.match.count()).toBe(1);
  });
});

describe('S-08: buildMatchScores (saf)', () => {
  it('hard-gate çiftinde nötr karakter skoru kullanır, arketipleri korur', () => {
    const s = buildMatchScores('M4', 'm3', 80);
    expect(s.characterScore).toBe(50);
    expect(s.predictedScore).toBe(68); // 0.6×80 + 0.4×50
    expect(s.mentorArchetype).toBe('M4');
  });
});
