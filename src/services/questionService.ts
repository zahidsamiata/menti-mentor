/**
 * Soru havuzu ve adaptif akış iş mantığı.
 *
 * Bu servis üç temel soruyu yanıtlar:
 *   1. Kullanıcı hangi soruları görmeli?          → buildQuestionList()
 *   2. Kullanıcının adaptif ilerleme durumu nedir? → calcAdaptiveProgress()
 *   3. Tek bir yanıt nasıl kaydedilir?             → upsertSingleResponse()
 *
 * ──────────────────────────────────────────────────────────────
 * Adaptif Geçiş Modeli
 * ──────────────────────────────────────────────────────────────
 *   CORE sorular: psikometrik temel (boyut başına 5 soru × 4 boyut = 20)
 *   DEEPENING sorular: güven arttırıcı (boyut başına 3 soru × 4 boyut = 12)
 *
 *   DEEPENING'e geçiş koşulu:
 *     coreAnswered >= coreThreshold
 *     coreThreshold = havuzdaki toplam aktif CORE soru sayısı
 *
 *   Bu kural admin-proof'tur: Admin CORE soru eklerse/silerse
 *   threshold otomatik güncellenir; hardcode sabite gerek kalmaz.
 *
 * ──────────────────────────────────────────────────────────────
 * DISC Vektör Güven Skoru
 * ──────────────────────────────────────────────────────────────
 *   confidence = cevaplanmış boyutsal soru sayısı / toplam aktif boyutsal soru sayısı
 *   (GENERAL boyutlu sorular vektöre katkı sağlamaz; confidence'a dahil edilmez)
 *   Tüm boyutsal sorular cevaplanınca confidence = 1.0
 */

import { prisma } from '../db.js';

// ─── Dışa aktarılan tipler ───────────────────────────────────────────────────

/**
 * Tenant'a erişilebilir aktif soru listesi meta verisi.
 * Değerler her zaman DB'den hesaplanır; sabit sayılara bağımlılık yoktur.
 */
export interface QuestionPoolMeta {
  coreCount: number;
  deepeningCount: number;
  /** DEEPENING açılması için cevaplandırılması gereken CORE soru sayısı (= coreCount) */
  coreThreshold: number;
  /** discVector confidence skoru için temel (GENERAL hariç aktif soru sayısı) */
  dimensionalTotal: number;
}

/**
 * Kullanıcının anlık adaptif ilerleme durumu.
 * Hook ve controller bu nesneyi kullanarak faz kararı verir.
 */
export interface AdaptiveProgress {
  totalAnswered: number;
  coreAnswered: number;
  deepeningAnswered: number;
  /** DEEPENING kilidinin açıldığı eşik */
  coreThreshold: number;
  /** Kullanıcı tüm CORE'ları cevaplayıp DEEPENING aşamasına geçti mi */
  isDeepening: boolean;
  /** Tüm havuz (CORE + DEEPENING) tamamlandı mı */
  isComplete: boolean;
  /** 0–100 tamamlanma yüzdesi */
  completionPercent: number;
}

// ─── Soru listesi ─────────────────────────────────────────────────────────────

/**
 * Tenant'a erişilebilir (global + tenant-özel) aktif soruları getirir.
 * Sıralama: CORE önce, her grup içinde `order` alanına göre artan.
 * Bu sıralama frontend'de yeniden sıralamaya gerek bırakmaz.
 */
export async function buildQuestionList(tenantId: string) {
  // Bu tenant tarafından gizlenmiş global soru ID'leri
  const hiddenIds = await (prisma as unknown as {
    questionHide: { findMany: (a: unknown) => Promise<Array<{ questionId: string }>> };
  }).questionHide.findMany({
    where:  { tenantId },
    select: { questionId: true },
  });
  const hiddenSet = new Set(hiddenIds.map((h) => h.questionId));

  const allQuestions = await prisma.question.findMany({
    where: {
      isActive: true,
      OR: [{ tenantId: null }, { tenantId }],
    },
    orderBy: [{ type: 'asc' }, { order: 'asc' }],
    // tenantId: yönetici ekranı global (null) / kuruma özel ayrımını bununla yapar (E-3c). PII değildir.
    select: { id: true, tenantId: true, text: true, type: true, discDimension: true, order: true, category: true, answerType: true, options: true },
  });

  // Gizlenmiş soruları listeden çıkar
  const visible = allQuestions.filter((q) => !hiddenSet.has(q.id));

  // DISC skoruna katkı sağlayan sorular vs STK özel soruları (DISC'e katılmaz)
  const questions    = visible.filter((q) => (q.category as string | null) !== 'STK_CUSTOM');
  const stkQuestions = visible.filter((q) => (q.category as string | null) === 'STK_CUSTOM');

  const meta = calcPoolMeta(questions);
  return { questions, stkQuestions, meta };
}

/**
 * Bu kurumun gizlediği global soruları listeler (yönetici "Gizlenen sorular" bölümü).
 *
 * Neden: buildQuestionList gizlenenleri listeden çıkarır; yönetici bir soruyu gizleyince onu
 * ekranda bir daha göremez ve geri açamazdı (DELETE /:questionId/hide vardı ama ekrana bağlı değildi).
 * Yalnız verilen tenant'ın gizleme kayıtları döner (tenant izolasyonu); explicit select.
 */
export async function listHiddenQuestions(tenantId: string) {
  const rows = await prisma.questionHide.findMany({
    where:   { tenantId },
    orderBy: { hiddenAt: 'desc' },
    select:  {
      hiddenAt: true,
      question: {
        select: { id: true, tenantId: true, text: true, type: true, discDimension: true, order: true, category: true },
      },
    },
  });
  return rows.map((r) => ({ ...r.question, hiddenAt: r.hiddenAt }));
}

/**
 * Soru listesinden pool meta verisini türetir.
 * Ayrı bir DB sorgusu gerektirmez; mevcut liste üzerinden hesaplanır.
 */
export function calcPoolMeta(
  questions: { type: string; discDimension: string }[],
): QuestionPoolMeta {
  const coreCount = questions.filter((q) => q.type === 'CORE').length;
  const deepeningCount = questions.filter((q) => q.type === 'DEEPENING').length;
  // GENERAL boyutlu sorular vektöre katkı sağlamaz; confidence hedefinden çıkar
  const dimensionalTotal = questions.filter((q) => q.discDimension !== 'GENERAL').length;

  return {
    coreCount,
    deepeningCount,
    // ⚠️ AJ-80 (G2-09 / md.102): uyarlanabilir test motoru (`adaptiveTestEngine.ts`
    // `MIN_CORE_RESPONSES = 5`) farklı eşik kullanır; farkın neden olduğu belirsizdir
    // (ikisi de gerekçesiz toplu commit de6be04). Birleştirmek DISC testinde derinleşme
    // sorularının ve bekleme odası bildiriminin (`questionController` respond ucu) ne zaman
    // tetiklendiğini değiştirir → KARAR-57'ye ("esas test hangisi") bağlı; o zamana dek
    // ayrı. Kilit testi: `tests/disc-core-threshold.unit.test.ts`.
    coreThreshold: coreCount, // tüm CORE sorular cevaplanınca DEEPENING açılır
    dimensionalTotal,
  };
}

// ─── Adaptif ilerleme ────────────────────────────────────────────────────────

/**
 * Kullanıcının cevaplanmış sorularını ve faz durumunu hesaplar.
 * Tek DB sorgusuyla hem yanıt sayısını hem havuz büyüklüğünü alır.
 */
export async function calcAdaptiveProgress(
  userId: string,
  tenantId: string,
): Promise<AdaptiveProgress> {
  const [{ questions, meta }, userResponses] = await Promise.all([
    buildQuestionList(tenantId),
    prisma.userResponse.findMany({
      where: { userId },
      select: { questionId: true },
    }),
  ]);

  const answeredSet = new Set(userResponses.map((r) => r.questionId));
  // Yalnızca havuzdaki sorulara verilen yanıtları say
  const poolIds = new Set(questions.map((q) => q.id));
  const poolAnsweredIds = [...answeredSet].filter((id) => poolIds.has(id));

  // Boyut bazlı cevap sayıları için O(1) lookup haritası
  const questionTypeMap = new Map(questions.map((q) => [q.id, q.type]));

  let coreAnswered = 0;
  let deepeningAnswered = 0;
  for (const id of poolAnsweredIds) {
    const type = questionTypeMap.get(id);
    if (type === 'CORE') coreAnswered++;
    else if (type === 'DEEPENING') deepeningAnswered++;
  }

  const totalAnswered = coreAnswered + deepeningAnswered;
  const totalInPool = meta.coreCount + meta.deepeningCount;

  /**
   * isDeepening — Tek yönlü ilerleme (monotonic) kuralı:
   *
   * Sorun: Admin yeni CORE sorular eklediğinde coreThreshold artar.
   * Eski kural (coreAnswered >= coreThreshold) bunu regresyon yapar:
   *   - Kullanıcı 20/20 CORE cevapladı → isDeepening: true ✅
   *   - Admin 5 CORE ekledi → threshold 25 oldu
   *   - 20 < 25 → isDeepening: false ❌ (kullanıcı CORE'a geri düşer!)
   *
   * Düzeltme:
   *   1. Eğer kullanıcı herhangi bir DEEPENING sorusu cevapladıysa zaten DEEPENING'dedir.
   *      Bu durum geri alınamaz — admin ne kadar soru eklerse eklesin.
   *   2. CORE eşiği yalnızca yeni kullanıcılar için referans alınır.
   */
  const isDeepening = coreAnswered >= meta.coreThreshold || deepeningAnswered > 0;
  const isComplete = totalAnswered >= totalInPool && totalInPool > 0;
  const completionPercent = totalInPool > 0
    ? Math.round((totalAnswered / totalInPool) * 100)
    : 0;

  return {
    totalAnswered,
    coreAnswered,
    deepeningAnswered,
    coreThreshold: meta.coreThreshold,
    isDeepening,
    isComplete,
    completionPercent,
  };
}

// ─── Tek soru yanıtı ─────────────────────────────────────────────────────────

/**
 * Kullanıcının tek bir soruya verdiği yanıtı kaydeder veya günceller.
 * İdempotent: aynı soru için tekrar çağrılırsa değeri günceller.
 *
 * @returns Kaydedilen yanıt nesnesi
 */
export async function upsertSingleResponse(
  userId: string,
  questionId: string,
  value: number,
) {
  return prisma.userResponse.upsert({
    where: { userId_questionId: { userId, questionId } },
    create: { userId, questionId, value },
    update: { value },
  });
}

// ─── Yeniden cevap sınırı (KARAR-122 B) ──────────────────────────────────────

/**
 * KARAR-122 B: kişi bir profil sorusuna verdiği cevabı en fazla 30 günde bir DEĞİŞTİREBİLİR —
 * istediği profili çıkarana kadar cevap oynatıp eşleşmeyi kaydırmasın. Aynı değeri yeniden
 * göndermek (yeniden deneme, çift tıklama) serbesttir. Şema değişmez: son değişiklik zamanı
 * mevcut `UserResponse.updatedAt`'tir. (Big Five senaryoları zaten tek seferliktir —
 * `BigFiveAlreadyAnsweredError` — bu kural eski profil sorusu yolunu kapsar.)
 */
export const REANSWER_COOLDOWN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReanswerLock {
  questionId: string;
  nextAllowedAt: Date;
}

/** Saf: mevcut cevaplara göre değiştirilmesi henüz yasak olanlar. */
export function findReanswerLocks(
  existing: ReadonlyArray<{ questionId: string; value: number; updatedAt: Date }>,
  incoming: ReadonlyArray<{ questionId: string; value: number }>,
  now: Date = new Date(),
): ReanswerLock[] {
  const byId = new Map(existing.map((e) => [e.questionId, e]));
  const locks: ReanswerLock[] = [];
  for (const r of incoming) {
    const prev = byId.get(r.questionId);
    if (!prev || prev.value === r.value) continue;
    const nextAllowedAt = new Date(prev.updatedAt.getTime() + REANSWER_COOLDOWN_DAYS * DAY_MS);
    if (nextAllowedAt > now) locks.push({ questionId: r.questionId, nextAllowedAt });
  }
  return locks;
}

/** Kişinin kendi cevapları üzerinden kilitleri bulur (userId çağıranda oturumdan gelir). */
export async function checkReanswerLocks(
  userId: string,
  incoming: ReadonlyArray<{ questionId: string; value: number }>,
): Promise<ReanswerLock[]> {
  if (incoming.length === 0) return [];
  const existing = await prisma.userResponse.findMany({
    where: { userId, questionId: { in: incoming.map((r) => r.questionId) } },
    select: { questionId: true, value: true, updatedAt: true },
  });
  return findReanswerLocks(existing, incoming);
}

/**
 * Soru ID'lerinin bu tenant'a erişilebilir ve aktif olup olmadığını doğrular.
 * @returns Geçersiz ID'lerin listesi (boşsa tüm ID'ler geçerlidir)
 */
export async function validateQuestionIds(
  questionIds: string[],
  tenantId: string,
): Promise<string[]> {
  if (questionIds.length === 0) return [];

  const valid = await prisma.question.findMany({
    where: {
      id: { in: questionIds },
      isActive: true,
      // KARAR-21 A: bu yol 1-5 ölçek cevabı yazar → çoktan seçmeli soru buradan cevaplanamaz
      // (şık sayısı 5'ten az olabilir). O sorular /api/questions/institution yolundan cevaplanır.
      answerType: 'LIKERT',
      OR: [{ tenantId: null }, { tenantId }],
    },
    select: { id: true },
  });
  const validSet = new Set(valid.map((q) => q.id));
  return questionIds.filter((id) => !validSet.has(id));
}

// ─── KARAR-21 A — kurum anketi (STK_CUSTOM) soruları: listele + cevapla ─────────

/** Likert ölçeği uçları (UserResponse.value). */
export const LIKERT_MIN = 1;
export const LIKERT_MAX = 5;
/** Çoktan seçmeli şık sınırları — kurum yöneticisinin soru formu ve sunucu doğrulaması aynı değerleri kullanır. */
export const CHOICE_OPTIONS_MIN = 2;
export const CHOICE_OPTIONS_MAX = 10;
export const CHOICE_OPTION_TEXT_MAX = 200;

export type InstitutionAnswerType = 'LIKERT' | 'MULTIPLE_CHOICE';

/**
 * Saf: cevap değeri sorunun tipine uyuyor mu? LIKERT → 1..5; MULTIPLE_CHOICE → 1..şık sayısı
 * (seçilen şıkkın 1'den başlayan sırası). Şıksız çoktan seçmeli soru (bozuk kayıt) hiçbir değeri kabul etmez.
 */
export function isValidInstitutionAnswer(
  question: { answerType: InstitutionAnswerType; options: readonly string[] },
  value: number,
): boolean {
  if (!Number.isInteger(value)) return false;
  if (question.answerType === 'MULTIPLE_CHOICE') return value >= 1 && value <= question.options.length;
  return value >= LIKERT_MIN && value <= LIKERT_MAX;
}

const INSTITUTION_QUESTION_SELECT = {
  id: true, text: true, answerType: true, options: true, isRequired: true, order: true,
} as const;

/**
 * Kurumda görünen aktif kurum anketi soruları (kurumun kendi + gizlenmemiş global STK_CUSTOM).
 * Tenant izolasyonu: yalnız `tenantId` ya da global soru.
 */
export async function listVisibleInstitutionQuestions(tenantId: string) {
  const [hidden, questions] = await Promise.all([
    prisma.questionHide.findMany({ where: { tenantId }, select: { questionId: true } }),
    prisma.question.findMany({
      where: { isActive: true, category: 'STK_CUSTOM', OR: [{ tenantId: null }, { tenantId }] },
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      select: INSTITUTION_QUESTION_SELECT,
    }),
  ]);
  const hiddenSet = new Set(hidden.map((h) => h.questionId));
  return questions.filter((q) => !hiddenSet.has(q.id));
}

/** Üyenin gördüğü kurum anketi: görünen sorular ve kişinin YALNIZ kendi cevabı. */
export async function listInstitutionQuestions(userId: string, tenantId: string) {
  const visible = await listVisibleInstitutionQuestions(tenantId);
  const answers = visible.length
    ? await prisma.userResponse.findMany({
        where: { userId, questionId: { in: visible.map((q) => q.id) } },
        select: { questionId: true, value: true },
      })
    : [];
  const answerById = new Map(answers.map((a) => [a.questionId, a.value]));
  return visible.map((q) => ({ ...q, myValue: answerById.get(q.id) ?? null }));
}

/** Kişinin kurumunda cevaplanabilir (aktif, STK_CUSTOM, kurumun ya da gizlenmemiş global) tek soru; yoksa null. */
export async function findAnswerableInstitutionQuestion(questionId: string, tenantId: string) {
  const question = await prisma.question.findFirst({
    where: { id: questionId, isActive: true, category: 'STK_CUSTOM', OR: [{ tenantId: null }, { tenantId }] },
    select: { id: true, tenantId: true, answerType: true, options: true },
  });
  if (!question) return null;
  if (question.tenantId === null) {
    const hidden = await prisma.questionHide.findUnique({
      where: { questionId_tenantId: { questionId, tenantId } },
      select: { id: true },
    });
    if (hidden) return null;
  }
  return question;
}
