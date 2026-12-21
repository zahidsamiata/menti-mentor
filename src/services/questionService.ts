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
    select: { id: true, tenantId: true, text: true, type: true, discDimension: true, order: true, category: true },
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
      OR: [{ tenantId: null }, { tenantId }],
    },
    select: { id: true },
  });
  const validSet = new Set(valid.map((q) => q.id));
  return questionIds.filter((id) => !validSet.has(id));
}
