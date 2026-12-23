/**
 * Randevu talebi — parametre matrisi (DB + HTTP).
 *
 * POST /api/meetings/book yedi bağımsız koşula bakar. Tam çarpım 2.400 durumdur; aşağıdaki 150 satır
 * herhangi ÜÇ koşulun bütün birleşimlerini en az bir kez içerir (3'lü kapsama; Microsoft PICT
 * algoritması, github.com/gmaxlev/pict-node ile üretildi). Beklenen yanıt kuraldan hesaplanır:
 * bir koşul bile bozuksa talep oluşmaz ve doğru neden döner; hepsi uygunsa tek bir bekleyen kayıt açılır.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@prisma/client';
import { signToken } from '../src/middleware/jwtAuth.js';
import { cleanDb, disconnectDb, testPrisma } from './helpers/db.js';
import { createMenti, createMentor, createTenant } from './helpers/factories.js';
import { agent, tenantHeaders } from './helpers/request.js';

const KEYS = ['time', 'locked', 'slot', 'mentor', 'busy', 'weekly', 'pair'] as const;
type Case = Record<(typeof KEYS)[number], string>;

const CASES: Case[] = `
  future yes inactive notMentor mentiElsewhere full ok
  past no fits memberOff otherMentiPending room blocked
  future no wrongHour memberOff ownPending full ok
  future yes wrongHour accountOff ownPending room blocked
  past yes inactive memberOff otherMentiPending room ok
  future no fits accountOff otherMentiPending full ok
  past no wrongDuration ok mentiElsewhere full blocked
  past no wrongFormat accountOff ownPending room ok
  future yes wrongDuration ok mentorApproved room ok
  future yes inactive pending otherMentiPending full blocked
  past no wrongHour pending mentiElsewhere room ok
  future no wrongFormat notMentor mentorApproved full blocked
  past yes wrongHour ok free full blocked
  past no wrongDay notMentor mentorApproved room ok
  future no wrongHour ok otherMentiPending room ok
  past yes wrongDuration accountOff ownPending full blocked
  past yes wrongHour notMentor otherMentiPending room blocked
  past yes fits memberOff free full ok
  past no wrongDuration ok otherMentiPending room blocked
  future yes wrongHour memberOff otherMentiPending full blocked
  past yes wrongDuration notMentor mentorApproved full blocked
  past yes wrongFormat ok otherMentiPending full ok
  future yes wrongDay memberOff otherMentiPending full blocked
  future yes fits notMentor otherMentiPending room ok
  future no fits notMentor ownPending full blocked
  future yes wrongFormat accountOff mentiElsewhere room blocked
  past yes wrongFormat pending ownPending room blocked
  future no wrongDuration memberOff mentiElsewhere full ok
  future no wrongFormat memberOff free room blocked
  future yes fits pending ownPending full ok
  past yes wrongFormat notMentor ownPending room ok
  future yes fits ok mentiElsewhere room ok
  past no inactive accountOff mentiElsewhere room blocked
  past yes wrongDay accountOff ownPending full ok
  past no fits ok mentorApproved full blocked
  past no wrongHour memberOff mentorApproved room blocked
  future yes wrongHour pending mentorApproved full ok
  future no wrongDay pending ownPending room blocked
  past no wrongDuration pending free room ok
  past no inactive memberOff ownPending full blocked
  future no wrongDuration ok free full blocked
  past no wrongFormat pending mentorApproved room ok
  future no wrongDuration ok ownPending room ok
  future no inactive pending ownPending room ok
  past no wrongFormat notMentor mentiElsewhere room ok
  future yes wrongHour memberOff free room ok
  past yes wrongDay accountOff mentiElsewhere room blocked
  future no wrongDay ok free room ok
  future yes inactive accountOff mentorApproved full ok
  past no inactive notMentor otherMentiPending room blocked
  past yes wrongDay ok ownPending full blocked
  past yes inactive accountOff ownPending room blocked
  past no wrongHour accountOff mentorApproved room blocked
  future no fits ok free room blocked
  past yes inactive pending free full blocked
  past no wrongDay ok otherMentiPending room ok
  future no wrongFormat pending otherMentiPending room ok
  future yes wrongDay notMentor free full blocked
  future yes fits pending free room blocked
  past yes wrongFormat memberOff mentorApproved full ok
  future no wrongDuration accountOff mentorApproved room ok
  future no wrongDay notMentor mentiElsewhere full ok
  future no wrongHour accountOff free full ok
  past no fits pending otherMentiPending full blocked
  future yes fits notMentor mentorApproved room ok
  future yes wrongDuration pending otherMentiPending full blocked
  past no wrongDay accountOff free room blocked
  past no wrongDuration notMentor free room ok
  future no inactive memberOff mentorApproved room blocked
  past no wrongDay memberOff free room ok
  past yes wrongDay pending mentiElsewhere full ok
  past no inactive pending mentorApproved full blocked
  future yes wrongDay pending free room ok
  past no fits pending mentiElsewhere full blocked
  past no wrongFormat memberOff otherMentiPending room blocked
  past yes fits memberOff ownPending room ok
  past yes inactive ok otherMentiPending room blocked
  future yes inactive notMentor ownPending full ok
  past yes fits notMentor free full ok
  past yes fits accountOff free room blocked
  past no fits ok ownPending full blocked
  future no fits accountOff mentorApproved full blocked
  past no wrongDay pending otherMentiPending full blocked
  future no inactive pending mentiElsewhere room ok
  future no inactive ok mentorApproved full ok
  future no wrongFormat ok mentiElsewhere room blocked
  future yes wrongDay ok mentorApproved full blocked
  future no wrongHour notMentor mentorApproved full ok
  future yes wrongHour pending free room blocked
  future yes wrongHour ok mentorApproved full ok
  past yes wrongFormat accountOff otherMentiPending room blocked
  future yes wrongDuration pending ownPending room ok
  past no fits pending mentorApproved full blocked
  future no inactive notMentor free room ok
  past yes wrongFormat pending free full ok
  past no wrongDay memberOff ownPending full blocked
  future yes wrongHour notMentor mentiElsewhere full blocked
  future no wrongDuration notMentor ownPending full blocked
  past yes wrongDay notMentor otherMentiPending full ok
  future yes wrongDuration pending mentiElsewhere room ok
  future yes wrongDay notMentor ownPending full blocked
  future no wrongDuration accountOff otherMentiPending room ok
  future no wrongDay accountOff otherMentiPending full blocked
  past yes wrongFormat memberOff mentiElsewhere full blocked
  past yes wrongDuration memberOff ownPending room blocked
  past yes wrongDuration notMentor mentiElsewhere room blocked
  future no wrongDay memberOff mentiElsewhere room ok
  past no inactive accountOff free full blocked
  future yes fits notMentor mentiElsewhere room blocked
  future yes wrongDuration accountOff free room ok
  future no inactive accountOff otherMentiPending full ok
  past yes inactive ok mentiElsewhere full blocked
  past no wrongDay accountOff mentorApproved full ok
  future yes wrongHour accountOff mentiElsewhere full ok
  future yes wrongFormat memberOff ownPending full ok
  future no wrongDay memberOff mentorApproved full blocked
  future yes wrongDuration memberOff free room blocked
  future yes wrongFormat notMentor free room ok
  past yes wrongFormat accountOff mentorApproved full blocked
  past yes wrongFormat notMentor otherMentiPending room blocked
  past yes wrongHour accountOff otherMentiPending full blocked
  future yes fits accountOff ownPending full blocked
  future no wrongDuration memberOff mentorApproved room ok
  future yes inactive memberOff free full blocked
  future yes wrongDuration pending mentorApproved room blocked
  past no inactive ok ownPending room ok
  past yes wrongHour notMentor ownPending room blocked
  future yes fits memberOff mentiElsewhere full ok
  future yes fits ok otherMentiPending room ok
  future no wrongFormat ok mentorApproved full ok
  past yes wrongDay pending mentorApproved room blocked
  past no fits accountOff mentiElsewhere full blocked
  past yes wrongHour pending ownPending room blocked
  past no wrongFormat accountOff free full ok
  past no wrongFormat ok free room blocked
  past yes inactive notMentor mentorApproved full blocked
  future no wrongFormat ok ownPending room blocked
  past no wrongHour ok ownPending room ok
  future no wrongDuration notMentor otherMentiPending full blocked
  future no wrongDuration accountOff mentiElsewhere room ok
  future no wrongHour notMentor free room blocked
  future yes wrongHour memberOff mentiElsewhere full blocked
  past yes wrongDay ok mentiElsewhere full blocked
  future no fits memberOff mentorApproved room blocked
  future no wrongHour ok mentiElsewhere full ok
  future no inactive memberOff mentiElsewhere room ok
  past no wrongHour pending otherMentiPending full blocked
  past no wrongDuration memberOff otherMentiPending full ok
  past no wrongFormat pending mentiElsewhere full blocked
  future yes inactive ok free room blocked
`.trim().split('\n').map((line) => {
  const values = line.trim().split(' ');
  return Object.fromEntries(KEYS.map((key, i) => [key, values[i]])) as Case;
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** 2-3 hafta sonraki çarşamba 10.00 (Türkiye); haftanın ortası → haftalık sınırın iki yanı da aynı haftada. */
function slotStart(): Date {
  const d = new Date(Date.now() + 14 * DAY);
  d.setUTCHours(7, 0, 0, 0);
  while (d.getUTCDay() !== 3) d.setTime(d.getTime() + DAY);
  return d;
}

/** Uçtaki kontrol sırasıyla aynı: kullanıcı ilk bozuk koşulun nedenini görür. */
function expected(c: Case): { status: number; reason?: RegExp } {
  if (c.time === 'past') return { status: 400, reason: /Geçmiş bir zamana/ };
  if (c.locked === 'yes') return { status: 403, reason: /ORYANTASYON_KILIDI/ };
  if (c.mentor !== 'ok' || ['wrongDay', 'wrongHour', 'inactive'].includes(c.slot)) return { status: 409, reason: /müsaitlik aralığına/ };
  if (c.slot === 'wrongFormat' || c.slot === 'wrongDuration') return { status: 409, reason: /format veya süre/ };
  if (c.busy === 'ownPending') return { status: 409, reason: /zaten bir talebin/ };
  if (c.busy === 'mentorApproved' || c.busy === 'mentiElsewhere') return { status: 409, reason: /onaylanmış bir görüşme/ };
  if (c.weekly === 'full') return { status: 409, reason: /limitinize ulaştınız/ };
  if (c.pair === 'blocked') return { status: 403, reason: /ISLEM_YAPILAMIYOR/ };
  return { status: 201 };
}

const token = (u: User) => signToken({ sub: u.id, tenantId: u.tenantId, role: u.role, fullName: u.fullName });

describe('Randevu talebi parametre matrisi', () => {
  const http = agent();
  let tenantId: string;
  let otherMentor: User;
  let otherMenti: User;

  beforeAll(async () => {
    await cleanDb();
    tenantId = (await createTenant()).id;
    otherMentor = await createMentor(tenantId);
    otherMenti = await createMenti(tenantId);
  });
  afterAll(async () => { await cleanDb(); await disconnectDb(); });

  async function arrange(c: Case) {
    const mentor = await createMentor(tenantId);
    const menti = await createMenti(tenantId);
    const start = c.time === 'past' ? new Date(slotStart().getTime() - 28 * DAY) : slotStart();
    const end = new Date(start.getTime() + HOUR);

    if (c.locked === 'yes') await testPrisma.user.update({ where: { id: menti.id }, data: { needsOrientation: true } });
    await testPrisma.availabilityBlock.create({
      data: {
        tenantId, userId: mentor.id, timezone: 'Europe/Istanbul',
        weekday: c.slot === 'wrongDay' ? 'THU' : 'WED',
        startTime: c.slot === 'wrongHour' ? '10:30' : '09:00',
        endTime: '17:00',
        format: c.slot === 'wrongFormat' ? 'PHONE' : 'ONLINE',
        durationMin: c.slot === 'wrongDuration' ? 30 : 60,
        isActive: c.slot !== 'inactive',
      },
    });

    const where = { userId_tenantId: { userId: mentor.id, tenantId } };
    if (c.mentor === 'accountOff') await testPrisma.user.update({ where: { id: mentor.id }, data: { isActive: false } });
    if (c.mentor === 'pending') await testPrisma.user.update({ where: { id: mentor.id }, data: { approvalStatus: 'PENDING' } });
    if (c.mentor === 'memberOff') await testPrisma.tenantMembership.update({ where, data: { isActive: false } });
    if (c.mentor === 'notMentor') await testPrisma.tenantMembership.update({ where, data: { role: 'MENTI' } });

    const meeting = (mentorUserId: string, mentiUserId: string, status: 'SCHEDULED' | 'PENDING', offset = 0) =>
      testPrisma.meeting.create({
        data: {
          tenantId, mentorUserId, mentiUserId, status, format: 'ONLINE',
          startsAt: new Date(start.getTime() + offset), endsAt: new Date(end.getTime() + offset),
        },
      });
    if (c.busy === 'mentorApproved') await meeting(mentor.id, otherMenti.id, 'SCHEDULED');
    if (c.busy === 'otherMentiPending') await meeting(mentor.id, otherMenti.id, 'PENDING');
    if (c.busy === 'ownPending') await meeting(mentor.id, menti.id, 'PENDING');
    if (c.busy === 'mentiElsewhere') await meeting(otherMentor.id, menti.id, 'SCHEDULED');
    if (c.weekly === 'full') {
      // Varsayılan sınır haftada 2: biri iki gün önce, biri iki gün sonra (aynı takvim haftası).
      await meeting(otherMentor.id, menti.id, 'SCHEDULED', -2 * DAY);
      await meeting(otherMentor.id, menti.id, 'SCHEDULED', 2 * DAY);
    }
    await testPrisma.tenant.update({
      where: { id: tenantId },
      data: {
        blockedPairs: c.pair === 'blocked'
          ? [{ fromUserId: menti.id, toUserId: mentor.id, blockedAt: new Date(0).toISOString(), blockedBy: 'admin' }]
          : [],
      },
    });
    return { mentor, menti, start, end };
  }

  it.each(CASES.map((c, i) => [i + 1, KEYS.map((k) => c[k]).join(' '), c] as const))('%i. %s', async (_no, _ad, c) => {
    const { mentor, menti, start, end } = await arrange(c);
    const mine = { tenantId, mentorUserId: mentor.id, mentiUserId: menti.id };
    const before = await testPrisma.meeting.count({ where: mine });

    const res = await http.post('/api/meetings/book').set(tenantHeaders(tenantId, token(menti))).send({
      mentorUserId: mentor.id, format: 'ONLINE', startsAt: start.toISOString(), endsAt: end.toISOString(),
      requestMessage: 'Ürün yönetimine geçiş için yol haritamı birlikte gözden geçirmek istiyorum.',
    });

    const want = expected(c);
    expect(res.status, JSON.stringify(res.body)).toBe(want.status);
    if (want.reason) expect(JSON.stringify(res.body)).toMatch(want.reason);
    expect(await testPrisma.meeting.count({ where: mine }) - before).toBe(want.status === 201 ? 1 : 0);
  });
});
