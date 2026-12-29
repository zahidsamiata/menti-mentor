import { PrismaClient } from '@prisma/client';
import { CERT_QUESTIONS } from './certification-bank.js';

const prisma = new PrismaClient();

// ─────────────────────────────────────────────────────────────────────────────
// Mentör sertifika bankasını veritabanına yazar (statik içerik — AI/token YOK).
// İçerik: certification-bank.ts. Puanlama/eşik motoru: certification.service.ts.
//
// SİLME YOK. Yeni sorular önce PASİF yazılır; hepsi tamamlanınca tek işlemde yeni banka
// açılır, bankada olmayan sorular pasifleşir. Yarıda kesilirse canlı sınav değişmemiş olur.
// ⚠️ Canlı içeriği değiştirir → yalnız PO onayı + tarihli yedek sonrası (README § seed).
// ─────────────────────────────────────────────────────────────────────────────

/** Puan → sonuç ekranı rozeti. */
function outcomeFor(score: number): string {
  if (score === 3) return 'correct';
  if (score === 2) return 'acceptable';
  return 'wrong'; // 1 (zayıf) ve 0 (zararlı)
}

export async function seedCertification(): Promise<void> {
  console.log('\n🎓 Sertifikasyon senaryo bankası yazılıyor...');

  for (const q of CERT_QUESTIONS) {
    const content = {
      dimension: q.topic, // zorunlu legacy alan — konu slug'ı ile doldurulur
      topic: q.topic,
      variant: q.variant,
      scenario: q.scenario,
      isRedLine: q.isRedLine,
    };
    const question = await prisma.certificationQuestion.upsert({
      where: { code: q.code },
      update: content,
      create: { code: q.code, ...content, isActive: false },
    });

    for (const opt of q.options) {
      const optionContent = {
        label: opt.label,
        competencyScore: opt.competencyScore,
        explanation: opt.explanation,
        outcome: outcomeFor(opt.competencyScore),
      };
      await prisma.certificationOption.upsert({
        where: { questionId_key: { questionId: question.id, key: opt.key } },
        update: optionContent,
        create: { questionId: question.id, key: opt.key, ...optionContent },
      });
    }
  }

  const activeCodes = CERT_QUESTIONS.map((q) => q.code);
  const [activated, deactivated] = await prisma.$transaction([
    prisma.certificationQuestion.updateMany({
      where: { code: { in: activeCodes } },
      data: { isActive: true },
    }),
    prisma.certificationQuestion.updateMany({
      where: { code: { notIn: activeCodes }, isActive: true },
      data: { isActive: false },
    }),
  ]);

  console.log(
    `✅ Sertifikasyon bankası hazır: ${activated.count} aktif soru ` +
    `(${CERT_QUESTIONS.filter((q) => q.isRedLine).length} red-line), ` +
    `${deactivated.count} eski soru pasifleştirildi.`,
  );
}

// Doğrudan çalıştırma desteği (npx tsx prisma/seed-certification.ts)
const isDirectRun = process.argv[1]?.includes('seed-certification');
if (isDirectRun) {
  seedCertification()
    .catch((e) => {
      console.error(e);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
