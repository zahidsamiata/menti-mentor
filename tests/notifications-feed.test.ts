/**
 * GET /api/notifications — çan paneli (PO 2026-12-21, türetilmiş akış, tablosuz).
 *
 * Kural: kullanıcı yalnız KENDİ görüşmelerinden, kendi rolüne uygun bildirimleri görür;
 * başka kurumun ya da tarafı olmadığı görüşme sızmaz; mentörün ret gerekçesi menti'ye dönmez;
 * karşı taraftan yalnız ilk ad döner.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { signToken } from '../src/middleware/jwtAuth.js';
import { buildCancelNote, AUTO_DECLINED_NOTE } from '../src/services/meetingNotes.js';
import type { User } from '@prisma/client';

function tokenFor(u: Pick<User, 'id' | 'tenantId' | 'role' | 'fullName'>): string {
  return signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });
}

const HOUR = 60 * 60 * 1000;
const REJECT_REASON = 'Gizli ret gerekcesi metni';

type Item = { id: string; meetingId: string; kind: string; title: string; otherName: string; href: string };

describe('GET /api/notifications', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;
  let menti: Awaited<ReturnType<typeof createMenti>>;
  let outsider: Awaited<ReturnType<typeof createMenti>>;
  const ids: Record<string, string> = {};

  async function meeting(key: string, data: { status: string; notes?: string; startsAt: Date; endsAt: Date; mentiUserId?: string }) {
    const m = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: mentor.id, mentiUserId: data.mentiUserId ?? menti.id,
        status: data.status as never, format: 'ONLINE', notes: data.notes ?? null,
        startsAt: data.startsAt, endsAt: data.endsAt,
      },
    });
    ids[key] = m.id;
    return m;
  }

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    const tenant = await createTenant();
    tenantId = tenant.id;
    mentor   = await createMentor(tenantId);
    menti    = await createMenti(tenantId);
    outsider = await createMenti(tenantId);
    await testPrisma.user.update({ where: { id: mentor.id }, data: { fullName: 'Mentorad Soyadmentor' } });
    await testPrisma.user.update({ where: { id: menti.id },  data: { fullName: 'Mentiad Soyadmenti' } });

    const future = Date.now() + 48 * HOUR;
    const past   = Date.now() - 3 * HOUR;
    await meeting('pending',   { status: 'PENDING',   startsAt: new Date(future), endsAt: new Date(future + HOUR) });
    await meeting('scheduled', { status: 'SCHEDULED', startsAt: new Date(future + 2 * HOUR), endsAt: new Date(future + 3 * HOUR) });
    // Ret: görüşme saatinden önce, serbest metin gerekçeyle (mentörün iç notu)
    await meeting('declined',  { status: 'CANCELLED', notes: REJECT_REASON, startsAt: new Date(future + 4 * HOUR), endsAt: new Date(future + 5 * HOUR) });
    await meeting('auto',      { status: 'CANCELLED', notes: AUTO_DECLINED_NOTE, startsAt: new Date(future + 6 * HOUR), endsAt: new Date(future + 7 * HOUR) });
    await meeting('menteeCancel', { status: 'CANCELLED', notes: buildCancelNote('menti'), startsAt: new Date(future + 8 * HOUR), endsAt: new Date(future + 9 * HOUR) });
    await meeting('completed', { status: 'COMPLETED', startsAt: new Date(past), endsAt: new Date(past + HOUR) });
    // Tarafı olmadığımız görüşme (aynı kurum, başka menti)
    await meeting('foreign',   { status: 'PENDING', mentiUserId: outsider.id, startsAt: new Date(future + 10 * HOUR), endsAt: new Date(future + 11 * HOUR) });
  });

  it('mentör: yeni talep, menti iptali, değerlendirme hatırlatması; menti ilk adıyla', async () => {
    const res = await http.get('/api/notifications').set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    const items = res.body.items as Item[];
    const byMeeting = (k: string) => items.filter((i) => i.meetingId === ids[k]).map((i) => i.kind);
    expect(byMeeting('pending')).toEqual(['new_request']);
    expect(byMeeting('menteeCancel')).toEqual(['mentee_cancelled']);
    expect(byMeeting('completed')).toEqual(['checkin_due']);
    expect(byMeeting('scheduled')).toEqual([]);
    expect(byMeeting('declined')).toEqual([]);
    // Bekleyen talebi foreign menti'den de görür (o da mentörün görüşmesi) — bu tasarım gereği.
    expect(byMeeting('foreign')).toEqual(['new_request']);
    const pending = items.find((i) => i.meetingId === ids['pending'])!;
    expect(pending.otherName).toBe('Mentiad');
    expect(pending.href).toBe('/mentor');
    expect(JSON.stringify(res.body)).not.toContain('Soyadmenti');
  });

  it('menti: onay, ret, otomatik ret, değerlendirme; ret gerekçesi ve kendi iptali dönmez', async () => {
    const res = await http.get('/api/notifications').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    const items = res.body.items as Item[];
    const kinds = Object.fromEntries(items.map((i) => [i.meetingId, i.kind]));
    expect(kinds[ids['scheduled']!]).toBe('approved');
    expect(kinds[ids['declined']!]).toBe('declined');
    expect(kinds[ids['auto']!]).toBe('auto_declined');
    expect(kinds[ids['completed']!]).toBe('checkin_due');
    expect(kinds[ids['menteeCancel']!]).toBeUndefined();
    expect(kinds[ids['pending']!]).toBeUndefined();
    expect(kinds[ids['foreign']!]).toBeUndefined();
    const titles = items.map((i) => i.title);
    expect(titles).toContain('Talebin kabul edilmedi');
    expect(titles).toContain('Mentör bu saat için başka bir talebi onayladı');
    const checkin = items.find((i) => i.kind === 'checkin_due')!;
    expect(checkin.href).toBe(`/meeting-checkin?meetingId=${ids['completed']}`);
    expect(checkin.otherName).toBe('Mentorad');
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(REJECT_REASON);
    expect(body).not.toContain('Soyadmentor');
    expect(body).not.toContain('"notes"');
  });

  it('kendi değerlendirmesini yapan için hatırlatma düşer', async () => {
    await testPrisma.meetingCheckIn.create({
      data: { meetingId: ids['completed']!, tenantId, userId: menti.id, role: 'MENTI', overallRating: 4, progressRating: 4, continueIntent: 'EVET' },
    });
    const res = await http.get('/api/notifications').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    expect((res.body.items as Item[]).some((i) => i.kind === 'checkin_due')).toBe(false);
    const resMentor = await http.get('/api/notifications').set(tenantHeaders(tenantId, tokenFor(mentor))).expect(200);
    expect((resMentor.body.items as Item[]).some((i) => i.kind === 'checkin_due')).toBe(true);
  });

  it('negatif: görüşmenin tarafı olmayan kurum üyesi hiçbir şey görmez', async () => {
    const third = await createMenti(tenantId);
    const res = await http.get('/api/notifications').set(tenantHeaders(tenantId, tokenFor(third))).expect(200);
    expect(res.body.items).toEqual([]);
  });

  it('negatif: başka kurumun bağlamında (kendi kurumunda) bu görüşmeler sızmaz', async () => {
    const other = await createTenant();
    const otherMentor = await createMentor(other.id);
    const res = await http.get('/api/notifications').set(tenantHeaders(other.id, tokenFor(otherMentor))).expect(200);
    expect(res.body.items).toEqual([]);
  });

  it('negatif: 30 günden eski değişiklik listelenmez', async () => {
    await testPrisma.$executeRaw`UPDATE "Meeting" SET "updatedAt" = NOW() - INTERVAL '40 days' WHERE id = ${ids['scheduled']}`;
    const res = await http.get('/api/notifications').set(tenantHeaders(tenantId, tokenFor(menti))).expect(200);
    expect((res.body.items as Item[]).some((i) => i.meetingId === ids['scheduled'])).toBe(false);
  });

  it('negatif: kimliksiz istek 401', async () => {
    await http.get('/api/notifications').set(tenantHeaders(tenantId)).expect(401);
  });
});
