/**
 * S-11 (2026-12-20) — platform kurum detayı görüşme listesi: check-in yapılmış görüşme
 * "Geri bildirim: Var" görünür (pilotta değerlendirme check-in'e yazılır, Meeting.hasFeedback
 * yalnız eski /feedback yolunda dolar). Yanıt şekli aynı: iç sayaç (_count) dışarı çıkmaz.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken, PLATFORM_AUDIENCE } from '../src/middleware/jwtAuth.js';

function platformCookie(): string {
  const token = signToken(
    { sub: 'platform-admin', tenantId: '__platform__', role: 'ADMIN', fullName: 'Platform Yöneticisi', isPlatformAdmin: true },
    { audience: PLATFORM_AUDIENCE },
  );
  return `platform_token=${encodeURIComponent(token)}`;
}

describe('S-11: platform görüşme listesi geri bildirim sütunu', () => {
  let http: TestAgent;
  beforeEach(async () => { await cleanDb(); http = agent(); });

  it('check-in varsa hasFeedback=true, yoksa false; _count yanıtta yok', async () => {
    const tenant = await createTenant();
    const mentor = await createMentor(tenant.id);
    const menti = await createMenti(tenant.id);
    const base = { tenantId: tenant.id, mentorUserId: mentor.id, mentiUserId: menti.id, status: 'COMPLETED' as const, format: 'ONLINE' as const };
    const withCheckIn = await testPrisma.meeting.create({
      data: { ...base, startsAt: new Date('2026-12-01T10:00:00Z'), endsAt: new Date('2026-12-01T11:00:00Z') },
    });
    const without = await testPrisma.meeting.create({
      data: { ...base, startsAt: new Date('2026-12-02T10:00:00Z'), endsAt: new Date('2026-12-02T11:00:00Z') },
    });
    await testPrisma.meetingCheckIn.create({
      data: { meetingId: withCheckIn.id, tenantId: tenant.id, userId: menti.id, role: 'MENTI', overallRating: 5, progressRating: 4, continueIntent: 'EVET' },
    });

    const res = await http.get(`/api/platform/tenants/${tenant.id}/meetings`).set('Cookie', platformCookie()).expect(200);
    const byId = new Map((res.body.meetings as Array<{ id: string; hasFeedback: boolean; _count?: unknown }>).map((m) => [m.id, m]));
    expect(byId.get(withCheckIn.id)?.hasFeedback).toBe(true);
    expect(byId.get(without.id)?.hasFeedback).toBe(false);
    expect(byId.get(withCheckIn.id)?._count).toBeUndefined();
  });
});
