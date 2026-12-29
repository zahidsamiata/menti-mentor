/**
 * Sertifika bankası yazımı + yeni bankayla uçtan uca sınav (izole test DB).
 * Canlıya yazılacak betiğin SİLMEDİĞİNİ, eski soruları pasifleştirdiğini ve tekrar
 * çalıştırılabildiğini kilitler.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createMentor, createTenant } from './helpers/factories.js';
import { CERT_QUESTIONS } from '../prisma/certification-bank.js';
import { seedCertification } from '../prisma/seed-certification.js';
import { evaluateCertification, getCertificationQuestions } from '../src/services/certification.service.js';

const bank = new Map(CERT_QUESTIONS.map((q) => [q.code, q]));

/** Sınavda her konunun ilk gösterilen sorusuna verilen puana göre cevap üretir. */
async function answersFor(tenantId: string, scoreFor: (topic: string) => number) {
  const shown = await getCertificationQuestions(tenantId);
  const firstByTopic = new Map<string, string>();
  for (const q of shown) if (!firstByTopic.has(q.topic!)) firstByTopic.set(q.topic!, q.code);
  return [...firstByTopic].map(([topic, code]) => ({
    questionCode: code,
    optionKey: bank.get(code)!.options.find((o) => o.competencyScore === scoreFor(topic))!.key,
  }));
}

describe('sertifika bankası yazımı', () => {
  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await cleanDb();
    await testPrisma.certificationQuestion.deleteMany({});
    await testPrisma.certificationQuestion.create({
      data: {
        code: 'ESKI_1', dimension: 'topic1', topic: 'topic1', variant: 'A', scenario: 'Eski soru',
        options: { create: { key: 'A', label: 'Eski şık', competencyScore: 3 } },
      },
    });
    await seedCertification();
  });

  it('22 soru / 88 şık aktif; eski soru silinmez, pasifleşir', async () => {
    expect(await testPrisma.certificationQuestion.count({ where: { isActive: true } })).toBe(22);
    expect(await testPrisma.certificationOption.count({ where: { question: { isActive: true } } })).toBe(88);
    const old = await testPrisma.certificationQuestion.findUnique({ where: { code: 'ESKI_1' }, include: { options: true } });
    expect(old?.isActive).toBe(false);
    expect(old?.options).toHaveLength(1);
  });

  it('ikinci çalıştırma kopya üretmez', async () => {
    await seedCertification();
    expect(await testPrisma.certificationQuestion.count()).toBe(23);
    expect(await testPrisma.certificationOption.count()).toBe(89);
  });

  it('11 konuluk sınav: hepsi 2 puan geçer; tek kritik konuda 1 puan eler', async () => {
    const tenant = await createTenant();
    const passing = await createMentor(tenant.id);
    const failing = await createMentor(tenant.id);

    const passed = await evaluateCertification(passing.id, tenant.id, await answersFor(tenant.id, () => 2));
    expect(passed).toMatchObject({ passed: true, totalTopics: 11, required: 9, passedTopics: 11 });

    const failed = await evaluateCertification(
      failing.id, tenant.id, await answersFor(tenant.id, (t) => (t === 'kriz-yonetimi' ? 1 : 3)),
    );
    expect(failed).toMatchObject({ passed: false, failReason: 'RED_LINE_FAILED', passedTopics: 10 });
  });
});
