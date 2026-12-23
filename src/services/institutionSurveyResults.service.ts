/**
 * Kurum anketi (STK_CUSTOM, KARAR-21 A) cevaplarının KURUM-İÇİ TOPLU sonucu — yalnız yönetici ekranı.
 *
 * Neden var: üyeler anketi cevaplıyordu ama cevaplar hiçbir ekranda okunmuyordu.
 *
 * Gizlilik (değerlendirme özetiyle aynı kural, `buildAverage` / `buildDistribution`): kişi düzeyinde
 * satır, ad ya da kimlik dönmez; K_ANONYMITY_THRESHOLD'dan az cevapta sayı dahil hiçbir değer dönmez,
 * eşik altındaki şık (ve tek gizli şıkkın çıkarılabileceği komşusu) gizlenir.
 *
 * Kurum sınırı üyelikten okunur (`TenantMembership`): global soruyu başka kurumda cevaplayan kişi
 * bu kurumun sonucuna girmez.
 */

import { prisma } from '../db.js';
import { applyKAnonymity, K_ANONYMITY_THRESHOLD } from './mask.js';
import { buildAverage, buildDistribution, type AverageCell } from './evaluationSummary.service.js';
import {
  isValidInstitutionAnswer, listVisibleInstitutionQuestions, LIKERT_MAX, LIKERT_MIN, type InstitutionAnswerType,
} from './questionService.js';

export interface InstitutionQuestionResult {
  questionId: string;
  text: string;
  /** Cevaplayan kişi sayısı; eşik altındaysa 0. */
  respondentCount: number;
  /** Cevap var ama eşik altında → sayı ve dağılım gizli. */
  suppressed: boolean;
  /** Yalnız Likert (1-5). */
  average: AverageCell['average'];
  /** `value`: Likert puanı ya da şıkkın 1'den başlayan sırası. `label`: şık metni (Likert'te null). */
  options: Array<{ value: number; label: string | null; percent: number | null; suppressed: boolean }>;
}

export interface InstitutionSurveyResults {
  minGroupSize: number;
  items: InstitutionQuestionResult[];
}

type SurveyQuestion = { id: string; text: string; answerType: InstitutionAnswerType; options: string[] };
type SurveyAnswer = { userId: string; value: number };

/** Tek sorunun toplu sonucu (saf — DB yok). Sorunun aralığı dışındaki eski değerler sayılmaz. */
export function buildInstitutionQuestionResult(
  question: SurveyQuestion,
  answers: readonly SurveyAnswer[],
): InstitutionQuestionResult {
  const valid = answers.filter((a) => isValidInstitutionAnswer(question, a.value));
  const respondents = applyKAnonymity(valid.length);
  if (respondents.suppressed) {
    return { questionId: question.id, text: question.text, respondentCount: 0, suppressed: valid.length > 0, average: null, options: [] };
  }

  const isLikert = question.answerType === 'LIKERT';
  const values = isLikert
    ? Array.from({ length: LIKERT_MAX - LIKERT_MIN + 1 }, (_, i) => LIKERT_MIN + i)
    : question.options.map((_, i) => i + 1);
  const distribution = buildDistribution(
    valid.map((a) => ({ userId: a.userId, value: String(a.value), count: 1 })),
    values.map(String),
  );
  return {
    questionId: question.id,
    text: question.text,
    respondentCount: respondents.count,
    suppressed: false,
    average: isLikert ? buildAverage(valid.map((a) => ({ userId: a.userId, sum: a.value, count: 1 }))).average : null,
    options: distribution.options.map((o) => ({ ...o, value: Number(o.value), label: isLikert ? null : question.options[Number(o.value) - 1] ?? null })),
  };
}

/** Kurumda görünen anket sorularının toplu sonuçları (kurum yalnız çağırandan, yani oturumdan gelir). */
export async function computeInstitutionSurveyResults(tenantId: string): Promise<InstitutionSurveyResults> {
  const questions = await listVisibleInstitutionQuestions(tenantId);
  const answers = questions.length
    ? await prisma.userResponse.findMany({
        where: {
          questionId: { in: questions.map((q) => q.id) },
          user: { isActive: true, memberships: { some: { tenantId, isActive: true } } },
        },
        select: { questionId: true, userId: true, value: true },
      })
    : [];
  return {
    minGroupSize: K_ANONYMITY_THRESHOLD,
    items: questions.map((q) => buildInstitutionQuestionResult(q, answers.filter((a) => a.questionId === q.id))),
  };
}
