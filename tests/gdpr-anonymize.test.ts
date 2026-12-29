/**
 * Madde 93 — TAM anonimleştirme kapsamı (KVKK saklama-imha vaadinin kanıtı).
 *
 * Kapsam (2026-08-26, PO onaylı (c)+(iii)+(2) yolu, migration YOK):
 *  1. User PII alanları (avatarUrl/linkedinUrl/... — regresyon).
 *  2. Bağlı tablolardaki SERBEST-METİN: Message.content (iki-taraflı: A'nınki '[silindi]',
 *     B'ninki KORUNUR) · Meeting.notes/phoneNumber/requestMessage/locationText ·
 *     MeetingCheckIn.openNote/nextTopicNote · Feedback serbest metinleri · MatchRequest ·
 *     VisibilityOptIn · UserReport.description · MentorshipAgreement.mentiGoal.
 *  3. Oturum/token iptali: TenantMembership.isActive=false + RefreshToken silinir; eski
 *     access token'la işlem yapılamaz (HTTP).
 *  4. hardDeleteUser → anonimleştirmeye yönlendirir (madde 39; kullanıcı satırı SİLİNMEZ).
 *
 * DÜRÜST SINIR: userId (rastgele cuid, kişisel bilgi içermez) bağlı kayıtlarda kalır —
 * "tam geri-döndürülemez anonim" vaadi VERİLMEZ (H-9 hukukçu sorusu, KVKK 05-saklama).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createUser, createUserProfile, createMentor, createMenti } from './helpers/factories.js';
import { agent, loginAs, tenantHeaders } from './helpers/request.js';
import { anonymizeUser, exportUserData, hardDeleteUser } from '../src/services/gdprService.js';

describe('anonymizeUser → User PII alanları temizlenir', () => {
  let userId: string;
  let tenantId: string;

  beforeEach(async () => {
    await cleanDb();
    const tenant = await createTenant();
    tenantId = tenant.id;
    const user = await createUser({ tenantId, role: 'MENTOR' });
    userId = user.id;
    // Anonimleştirme öncesi PII doldur
    await testPrisma.user.update({
      where: { id: userId },
      data: {
        avatarUrl: 'https://cdn.example/uploads/foto.jpg',
        linkedinUrl: 'https://linkedin.com/in/ornek-profil',
        instagramUrl: 'https://instagram.com/ornek',
        enneagramWing: '3w4',
        discResultCard: { archetype: 'Test' },
        discVector: { D: 0.5, I: 0.2, S: 0.2, C: 0.1 },
        rejectionReason: 'GİZLİ-RET-GEREKÇESİ-xyz',
      },
    });
  });

  it('sosyal linkler + avatar + kişilik kartı anonimleştirme sonrası boş', async () => {
    await anonymizeUser(userId, tenantId);

    const u = await testPrisma.user.findUnique({ where: { id: userId } });
    expect(u).not.toBeNull();
    // Yeni kapsam (madde 93)
    expect(u!.avatarUrl).toBeNull();
    expect(u!.linkedinUrl).toBeNull();
    expect(u!.instagramUrl).toBeNull();
    expect(u!.enneagramWing).toBeNull();
    expect(u!.discResultCard).toBeNull();
    // Mevcut kapsam (regresyon)
    expect(u!.discVector).toBeNull();
    expect(u!.discType).toBeNull();
    expect(u!.email).toContain('@anon.invalid'); // gerçek e-posta değil, anonim
    expect(u!.email).not.toContain('ornek'); // orijinal PII izi yok
    expect(u!.isActive).toBe(false);
  });

  // GV-08 (güvenlik konseyi §2.B.2): password ve rejectionReason daha önce atlanıyordu —
  // KARAR-39'dan bağımsız, tartışmasız birer PII/kimlik-bilgisi bug'ıydı.
  it('GV-08: password ve rejectionReason anonimleştirme sonrası null', async () => {
    await anonymizeUser(userId, tenantId);

    const u = await testPrisma.user.findUnique({ where: { id: userId } });
    expect(u!.password).toBeNull();
    expect(u!.rejectionReason).toBeNull();
  });
});

describe('anonymizeUser → GV-08: Match arketip kopyası + UserReport.reviewNote', () => {
  it('Match.mentorArchetype/mentiArchetype anonimleşen tarafın alanı placeholder olur, karşı taraf KORUNUR', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const mentor = await createMentor(tenant.id);
    const menti = await createMenti(tenant.id);
    const mentorProfile = await createUserProfile(mentor.id, { archetype: 'M2', archetypeRole: 'MENTOR' });
    const mentiProfile = await createUserProfile(menti.id, { archetype: 'm3', archetypeRole: 'MENTI' });
    const match = await testPrisma.match.create({
      data: {
        tenantId: tenant.id, mentorId: mentorProfile.id, mentiId: mentiProfile.id,
        predictedScore: 0.8, sectorScore: 0.7, characterScore: 0.9,
        mentorArchetype: 'M2', mentiArchetype: 'm3',
      },
    });

    await anonymizeUser(mentor.id, tenant.id);

    const after = await testPrisma.match.findUnique({ where: { id: match.id } });
    expect(after!.mentorArchetype).toBe('[silindi]');
    expect(after!.mentiArchetype).toBe('m3'); // karşı tarafın verisi dokunulmadı
  });

  it('GV-08: reviewNote yazan (reviewedBy) anonimleşince not temizlenir; reporter/target etkilenmez', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const reporter = await createUser({ tenantId: tenant.id, role: 'MENTI' });
    const target = await createUser({ tenantId: tenant.id, role: 'MENTOR' });
    const admin = await createUser({ tenantId: tenant.id, role: 'ADMIN' });
    const report = await testPrisma.userReport.create({
      data: {
        tenantId: tenant.id, reporterUserId: reporter.id, targetUserId: target.id,
        reason: 'OTHER', description: 'şikayet metni',
        reviewNote: 'ADMİN-İNCELEME-NOTU-xyz', reviewedBy: admin.id, status: 'REVIEWED',
      },
    });

    await anonymizeUser(admin.id, tenant.id);

    const after = await testPrisma.userReport.findUnique({ where: { id: report.id } });
    expect(after!.reviewNote).toBeNull();
    expect(after!.description).toBe('şikayet metni'); // reporter/target anonimleşmedi, dokunulmadı
  });
});

// AJ-32 · GV-08: psikometrik profil (UserProfile OCEAN/arketip/DISC + bağlam etiketleri) ve
// DISC cevapları (UserResponse) — kod gdprService.ts'te vardı ama testsizdi; satırlar geri
// alınsa hiçbir test kırılmıyordu (bitti-dogrulama-2026-09-27 · GV-08 ⚠️).
describe('anonymizeUser → AJ-32/GV-08: UserProfile psikometrik alanları + UserResponse', () => {
  it('anonimleşen kişinin OCEAN/DISC/arketip/bağlam alanları temizlenir, cevapları silinir; analitik alanlar ve başkasının verisi KORUNUR', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const target = await createMenti(tenant.id);
    const other = await createMenti(tenant.id);
    const psychometric = {
      discD: 70, discI: 10, discS: 10, discC: 10,
      archetype: 'Kaşif', industryCode: 'TECH', yearsExp: 4,
      skillTags: ['react'], goalTags: ['liderlik'],
      schools: ['ornek-universite'], companies: ['ornek-sirket'], communities: ['ornek-topluluk'],
    };
    const ocean = { oceanO: 0.8, oceanC: 0.6, oceanE: 0.4, oceanA: 0.7, oceanN: 0.3 };
    for (const u of [target, other]) {
      await createUserProfile(u.id, psychometric);
      await testPrisma.userProfile.update({ where: { userId: u.id }, data: ocean });
    }
    const q1 = await testPrisma.question.create({ data: { tenantId: tenant.id, text: 'AJ-32 soru 1', discDimension: 'D' } });
    const q2 = await testPrisma.question.create({ data: { tenantId: tenant.id, text: 'AJ-32 soru 2', discDimension: 'I' } });
    await testPrisma.userResponse.createMany({
      data: [
        { userId: target.id, questionId: q1.id, value: 5 },
        { userId: target.id, questionId: q2.id, value: 1 },
        { userId: other.id, questionId: q1.id, value: 3 },
      ],
    });

    await anonymizeUser(target.id, tenant.id);

    const p = await testPrisma.userProfile.findUnique({ where: { userId: target.id } });
    expect(p).not.toBeNull();
    // Kişilik verisi (hassas kategori) — temizlenir
    expect([p!.discD, p!.discI, p!.discS, p!.discC]).toEqual([0, 0, 0, 0]);
    expect([p!.oceanO, p!.oceanC, p!.oceanE, p!.oceanA, p!.oceanN]).toEqual([null, null, null, null, null]);
    expect(p!.archetype).toBeNull();
    // Kimliği geri kurduran bağlam etiketleri — temizlenir
    expect(p!.schools).toEqual([]);
    expect(p!.companies).toEqual([]);
    expect(p!.communities).toEqual([]);
    // Analitik alanlar — korunur (bilinçli, gdprService yorumu)
    expect(p!.industryCode).toBe('TECH');
    expect(p!.skillTags).toEqual(['react']);
    // DISC cevapları — silinir
    expect(await testPrisma.userResponse.count({ where: { userId: target.id } })).toBe(0);

    // Negatif: başka kullanıcının profili ve cevabı DOKUNULMAZ
    const po = await testPrisma.userProfile.findUnique({ where: { userId: other.id } });
    expect(po!.archetype).toBe('Kaşif');
    expect(po!.oceanO).toBe(0.8);
    expect(po!.discD).toBe(70);
    expect(po!.schools).toEqual(['ornek-universite']);
    expect(await testPrisma.userResponse.count({ where: { userId: other.id } })).toBe(1);
  });
});

describe('anonymizeUser → bağlı serbest-metin PII temizlenir (madde 93)', () => {
  let tenantId: string;
  let userA: string; // anonimleşen
  let userB: string; // karşı taraf (korunur)
  let meetingId: string;

  const SECRET = 'GIZLI-PII-METIN-abc'; // orijinal metinlerde arayacağımız iz

  beforeEach(async () => {
    await cleanDb();
    const tenant = await createTenant();
    tenantId = tenant.id;
    const a = await createUser({ tenantId, role: 'MENTOR' });
    const b = await createUser({ tenantId, role: 'MENTI' });
    userA = a.id;
    userB = b.id;

    const conversation = await testPrisma.conversation.create({
      data: { tenantId, mentorUserId: userA, mentiUserId: userB },
    });
    await testPrisma.message.create({
      data: { conversationId: conversation.id, senderUserId: userA, content: `A yazdı ${SECRET}` },
    });
    await testPrisma.message.create({
      data: { conversationId: conversation.id, senderUserId: userB, content: `B yazdı ${SECRET}` },
    });

    const meeting = await testPrisma.meeting.create({
      data: {
        tenantId, mentorUserId: userA, mentiUserId: userB,
        startsAt: new Date(), endsAt: new Date(Date.now() + 3600_000),
        notes: `görüşme notu ${SECRET}`, requestMessage: `talep ${SECRET}`,
        phoneNumber: '+90 555 111 22 33', locationText: `adres ${SECRET}`,
        format: 'ONLINE', locationUrl: 'https://meet.google.com/gizli-link',
      },
    });
    meetingId = meeting.id;
    await testPrisma.meetingCheckIn.create({
      data: {
        meetingId, tenantId, userId: userA, role: 'MENTOR',
        overallRating: 5, progressRating: 4, continueIntent: 'EVET',
        openNote: `serbest not ${SECRET}`, nextTopicNote: `sonraki ${SECRET}`, nextStep: `adım ${SECRET}`,
      },
    });
    await testPrisma.feedback.create({
      data: {
        meetingId, tenantId, mentorId: userA, mentiId: userB,
        keyLearnings: `öğrenim ${SECRET}`, specificComments: `yorum ${SECRET}`,
        periodicCareerGrowth: `kariyer ${SECRET}`,
      },
    });
    await testPrisma.matchRequest.create({
      data: { tenantId, requesterUserId: userA, targetType: 'USER', targetId: userB, requestMessage: `talep ${SECRET}` },
    });
    await testPrisma.visibilityOptIn.create({
      data: { tenantId, mentorId: userA, mentiId: userB, iceBreaker: `buz ${SECRET}`, requestMessage: `opt ${SECRET}` },
    });
    await testPrisma.userReport.create({
      data: { tenantId, reporterUserId: userA, targetUserId: userB, reason: 'OTHER', description: `şikayet ${SECRET}` },
    });
    // mentiGoal MENTİ'nin verisidir → A'yı MENTİ olarak kur (mentiGoal A'ya ait, anonimleşince temizlenir).
    await testPrisma.mentorshipAgreement.create({
      data: {
        tenantId, mentorId: userB, mentiId: userA,
        meetingFrequency: 'WEEKLY', communicationChannel: 'ONLINE',
        durationWeeks: 12, targetMeetings: 12, mentiGoal: `hedef ${SECRET}`,
      },
    });
  });

  it('A\'nın yazdığı mesaj [silindi]; B\'nin mesajı KORUNUR (iki-taraflı)', async () => {
    await anonymizeUser(userA, tenantId);

    const msgA = await testPrisma.message.findFirst({ where: { senderUserId: userA } });
    const msgB = await testPrisma.message.findFirst({ where: { senderUserId: userB } });
    expect(msgA!.content).toBe('[silindi]');
    expect(msgB!.content).toContain(SECRET); // B'nin verisi dokunulmadı
  });

  // AN-27: zaman önerisinde talep edilen zaman da gönderenin girdisidir → A'nınki temizlenir, B'ninki KORUNUR.
  it('AN-27: A\'nın zaman önerisindeki talep edilen zaman temizlenir; B\'nin önerisi KORUNUR', async () => {
    const conversation = await testPrisma.conversation.findFirstOrThrow({ where: { mentorUserId: userA } });
    const when = new Date('2031-01-15T10:00:00.000Z');
    const pa = await testPrisma.message.create({
      data: { conversationId: conversation.id, senderUserId: userA, content: `öneri ${SECRET}`, kind: 'TIME_PROPOSAL', proposedStartAt: when },
    });
    const pb = await testPrisma.message.create({
      data: { conversationId: conversation.id, senderUserId: userB, content: `öneri ${SECRET}`, kind: 'TIME_PROPOSAL', proposedStartAt: when },
    });

    await anonymizeUser(userA, tenantId);

    const afterA = await testPrisma.message.findUniqueOrThrow({ where: { id: pa.id } });
    const afterB = await testPrisma.message.findUniqueOrThrow({ where: { id: pb.id } });
    expect(afterA.content).toBe('[silindi]');
    expect(afterA.proposedStartAt).toBeNull();
    expect(afterA.kind).toBe('TIME_PROPOSAL');
    expect(afterB.proposedStartAt?.toISOString()).toBe(when.toISOString());
    expect(afterB.content).toContain(SECRET);
  });

  it('tüm bağlı serbest-metin alanları temizlenir; MentorshipAgreement.mentiGoal placeholder', async () => {
    await anonymizeUser(userA, tenantId);

    const meeting = await testPrisma.meeting.findUnique({ where: { id: meetingId } });
    expect(meeting!.notes).toBeNull();
    expect(meeting!.requestMessage).toBeNull();
    expect(meeting!.phoneNumber).toBeNull();
    expect(meeting!.locationText).toBeNull();
    expect(meeting!.locationUrl).toBeNull(); // GV-08: daha önce atlanıyordu

    const checkIn = await testPrisma.meetingCheckIn.findFirst({ where: { userId: userA } });
    expect(checkIn!.openNote).toBeNull();
    expect(checkIn!.nextTopicNote).toBeNull();

    const feedback = await testPrisma.feedback.findFirst({ where: { mentorId: userA } });
    expect(feedback!.keyLearnings).toBeNull();
    expect(feedback!.specificComments).toBeNull();
    expect(feedback!.periodicCareerGrowth).toBeNull();

    const matchReq = await testPrisma.matchRequest.findFirst({ where: { requesterUserId: userA } });
    expect(matchReq!.requestMessage).toBeNull();

    const optIn = await testPrisma.visibilityOptIn.findFirst({ where: { mentorId: userA } });
    expect(optIn!.iceBreaker).toBeNull();
    expect(optIn!.requestMessage).toBeNull();

    const report = await testPrisma.userReport.findFirst({ where: { reporterUserId: userA } });
    expect(report!.description).toBeNull();

    const agreement = await testPrisma.mentorshipAgreement.findFirst({ where: { mentiId: userA } });
    expect(agreement!.mentiGoal).toBe('[kaldırıldı]'); // NOT NULL → placeholder

    // Analitik alan korunur (skor silinmez) — regresyon
    const checkInScore = await testPrisma.meetingCheckIn.findFirst({ where: { userId: userA } });
    expect(checkInScore!.overallRating).toBe(5);
  });

  it('YENİDEN-TANIMLAMA: A\'ya ait hiçbir kayıtta orijinal serbest-metin izi kalmaz', async () => {
    await anonymizeUser(userA, tenantId);

    // A'nın yazdığı/hakkında olan tüm serbest metinleri topla, SECRET aranmaz olmalı.
    const [msgs, meeting, checkIn, feedback, matchReq, optIn, report, agreement] = await Promise.all([
      testPrisma.message.findMany({ where: { senderUserId: userA } }),
      testPrisma.meeting.findUnique({ where: { id: meetingId } }),
      testPrisma.meetingCheckIn.findFirst({ where: { userId: userA } }),
      testPrisma.feedback.findFirst({ where: { mentorId: userA } }),
      testPrisma.matchRequest.findFirst({ where: { requesterUserId: userA } }),
      testPrisma.visibilityOptIn.findFirst({ where: { mentorId: userA } }),
      testPrisma.userReport.findFirst({ where: { reporterUserId: userA } }),
      testPrisma.mentorshipAgreement.findFirst({ where: { mentiId: userA } }),
    ]);
    const blob = JSON.stringify({ msgs, meeting, checkIn, feedback, matchReq, optIn, report, agreement });
    expect(blob).not.toContain(SECRET);
  });
});

describe('anonymizeUser → oturum/token iptali (madde 39)', () => {
  it('TenantMembership.isActive=false + RefreshToken silinir', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const user = await createUser({ tenantId: tenant.id, role: 'MENTOR' });
    await testPrisma.refreshToken.create({
      data: { token: `tok-${user.id}`, userId: user.id, expiresAt: new Date(Date.now() + 86_400_000) },
    });

    await anonymizeUser(user.id, tenant.id);

    const membership = await testPrisma.tenantMembership.findFirst({ where: { userId: user.id } });
    expect(membership!.isActive).toBe(false);
    const tokens = await testPrisma.refreshToken.count({ where: { userId: user.id } });
    expect(tokens).toBe(0);
  });

  it('HTTP: anonimleştirilen kullanıcı ESKİ access token ile işlem yapamaz (403)', async () => {
    await cleanDb();
    const http = agent();
    const tenant = await createTenant();
    const user = await createUser({ tenantId: tenant.id, role: 'MENTOR' });
    const { accessToken } = await loginAs(http, user.email, user.rawPassword);

    // Token geçerliyken erişebiliyor (kontrol)
    await http.get('/api/users/mentor-count').set(tenantHeaders(tenant.id, accessToken)).expect(200);

    // Anonimleştir → membership pasif → aynı token artık reddedilmeli
    await anonymizeUser(user.id, tenant.id);
    const res = await http.get('/api/users/mentor-count').set(tenantHeaders(tenant.id, accessToken));
    expect(res.status).toBe(403);
  });
});

describe('AN-52 — ürün-içi anket cevapları KVKK muamelesi', () => {
  it('exportUserData dışa aktarımda görünür; anonymizeUser sonrası SİLİNİR (gider)', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const menti = await createUser({ tenantId: tenant.id, role: 'MENTI' });

    await testPrisma.productSurveyResponse.create({
      data: {
        userId: menti.id,
        tenantId: tenant.id,
        questionKey: 'S1_BEKLEME',
        answerKey: 'ENDISELIYIM',
        respondedAt: new Date(),
      },
    });

    // Dışa aktarımda görünür (kendi verisi; satır anahtarı/kimlik yok)
    const exported = await exportUserData(menti.id, tenant.id);
    expect(exported.productSurveyResponses).toHaveLength(1);
    expect(exported.productSurveyResponses[0]).toMatchObject({
      tenantId: tenant.id,
      questionKey: 'S1_BEKLEME',
      answerKey: 'ENDISELIYIM',
    });
    expect(exported.productSurveyResponses[0]).not.toHaveProperty('userId');
    expect(exported.productSurveyResponses[0]).not.toHaveProperty('id');

    // Anonimleştirme sonrası gider (UserResponse/DISC ile AYNI muamele)
    await anonymizeUser(menti.id, tenant.id);
    const remaining = await testPrisma.productSurveyResponse.count({ where: { userId: menti.id } });
    expect(remaining).toBe(0);
  });
});

describe('hardDeleteUser → anonimleştirmeye yönlendirir (madde 39)', () => {
  it('kullanıcı satırı SİLİNMEZ, anonimleştirilir (anonymizedInstead=true)', async () => {
    await cleanDb();
    const tenant = await createTenant();
    const user = await createUser({ tenantId: tenant.id, role: 'MENTOR' });

    const result = await hardDeleteUser(user.id, tenant.id);
    expect(result.anonymizedInstead).toBe(true);

    // Satır hâlâ var (silinmedi) ama anonim + pasif
    const u = await testPrisma.user.findUnique({ where: { id: user.id } });
    expect(u).not.toBeNull();
    expect(u!.isActive).toBe(false);
    expect(u!.email).toContain('@anon.invalid');
    expect(u!.fullName).toBe('[Silinmiş Kullanıcı]');
  });
});
