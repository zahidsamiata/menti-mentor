import { CertificationStatus } from '@prisma/client';
import { prisma } from '../db.js';
import { selectExamQuestions } from './certExamSelection.js';
import {
  CERT_ATTEMPT_WINDOW_HOURS, CERT_ATTEMPTS_PER_WINDOW, certAttemptLock, recordAttempt,
} from './certAttemptWindow.js';

// ─────────────────────────────────────────────────────────────────────────────
// Sertifika değerlendirme motoru — "ilk-deneme oranı + red-line" modeli.
//
// Puanlama (senaryo bankası): her seçenek 0-3 (3=en doğru, 2=kabul edilebilir,
//   1=zayıf, 0=zararlı).
// İlk-deneme geçme kuralı (konu bazında, mentörün o konudaki İLK seçimi):
//   - Normal konu:  ilk seçim 3 veya 2 → geçer.
//   - Red-line konu: ilk seçim SADECE 3 → geçer.
// Sertifika eşiği: aktif konuların en az %80'inde ilk-denemede geçmek.
//
// İki farklı "tekrar" seviyesi (karıştırma):
//   - Konu içi (tek sınav oturumunda): yanlışta ceza YOK — UI aynı konunun farklı
//     varyantını sunar (öğret, eleme). İlk-deneme sonucu değişmez.
//   - Sınav seviyesi (deneme döngüsü): kayan 24 saatte en fazla 2 sınav (madde 158, I-08,
//     KARAR-135); 2 denemeden sonraki hak, ikisinin öncekisinin üzerinden 24 saat geçince
//     açılır; sonraki denemede yanlış konulara ağırlık verilir. Pencere: certAttemptWindow.ts.
//
// Tüm sertifika durumu TenantMembership'te saklanır (per-tenant).
// ─────────────────────────────────────────────────────────────────────────────

// ── Tek kaynak yapılandırma — motor, panel, deneme döngüsü ve hatırlatma bunu kullanır ──
export const CERT_CONFIG = {
  /** Aktif konuların en az bu oranı ilk-denemede geçmeli (yukarı yuvarlanır). */
  passRateThreshold: 0.8,
  /** Kurum, toplam aktif konu sayısını bu değerin altına düşüremez. */
  minActiveTopics: 5,
  /**
   * Kayan 24 saatlik pencerede değerlendirilebilecek en fazla sınav sayısı (madde 158,
   * KARAR-135). Hatırlatma cron'u da "hakları tüketmiş" eşiği olarak bunu kullanır.
   */
  attemptsBeforeCooldown: CERT_ATTEMPTS_PER_WINDOW,
  /**
   * Kayan pencerenin uzunluğu (saat). I-08 öncesi "her 2 başarısız denemede 24 saat mola"
   * anlamındaydı; artık "son 24 saatte en fazla 2 deneme" penceresidir (certAttemptWindow.ts).
   */
  cooldownHours: CERT_ATTEMPT_WINDOW_HOURS,
  /**
   * Sertifika açıldıktan (üyelik oluşumundan) kaç gün sonra, geride kalan mentör için
   * STK yöneticisine uygulama-içi bildirim gönderilir. (Mentöre otomatik mail YOK — maliyet.)
   */
  adminNotifyAfterDays: 3,
} as const;

// Geriye dönük uyum (eski import'lar için).
export const PASS_RATE_THRESHOLD = CERT_CONFIG.passRateThreshold;

const STARTING_MULTIPLIER = 1.0;  // sertifika alınınca kalite çarpanı sıfırlanır
// Eşzamanlı değerlendirme yazımı çakışırsa kaç kez yeniden okunup denenir (iyimser kilit).
// Her başarılı yazım sayacı ilerletir; pencere dolunca kapı zaten reddeder.
const CONCURRENT_WRITE_RETRIES = 3;

/**
 * Verilen AKTİF konu sayısı için ilk-denemede geçilmesi gereken minimum konu sayısı.
 * Payda ASLA sabit 10 değil — kurumda AÇIK olan konu sayısıdır. Küsurat YUKARI yuvarlanır.
 * Örn. 4 konu × 0.8 = 3.2 → 4;  7 × 0.8 = 5.6 → 6;  5 × 0.8 = 4 → 4.
 */
export function requiredToPass(activeTopicCount: number): number {
  return Math.ceil(activeTopicCount * CERT_CONFIG.passRateThreshold);
}

/** Konu aç/kapat kısıt hatası — controller HTTP durumuna map'ler. */
export class CertTopicError extends Error {
  constructor(
    public code: 'UNKNOWN_TOPIC' | 'RED_LINE_LOCKED' | 'MIN_TOPICS' | 'TENANT_NOT_FOUND',
    message: string,
  ) {
    super(message);
    this.name = 'CertTopicError';
  }
}

// PO kararı 2026-09-04: kritik (red-line) konularda eşik
// === 3 → >= 2. Kritik 4 konuda 3 VE 2 geçer, 1 ve 0 eler.
// Red-line'ın diğer iki işlevi KORUNUR: garantili gelme
// (madde 149) + RED_LINE_FAILED ayrı eleme işareti.
// ⚠️ Yazılı sertifika içeriğinin 88 şıkkı (docs/raporlar/icerik/sertifika-oturum1-3,
// KARAR-46 bekliyor) bu eşiğe göre yazıldı (1↔2 çizgisi = prensip uygulandı mı);
// bugünkü seed'de (prisma/seed-certification.ts) 80 şık var (20 senaryo × 4). Detay: madde 164/72.
/**
 * Bir seçeneğin ilk-denemede "geçer" olup olmadığı.
 * `_isRedLine` bugün eşiği ETKİLEMEZ (2026-09-04 kararı kritik ve normal konuda eşiği
 * birleştirdi); eşik yeniden ayrışırsa çağıranlar değişmesin diye imzada tutuluyor.
 */
export function isFirstAttemptPass(competencyScore: number, _isRedLine: boolean): boolean {
  return competencyScore >= 2;
}

/** Kurumun kapattığı sertifika konusu slug'ları (per-tenant). Boş = tüm konular aktif. */
async function getDisabledTopics(tenantId: string): Promise<Set<string>> {
  const t = await prisma.tenant.findUnique({
    where:  { id: tenantId },
    select: { disabledCertTopics: true },
  });
  return new Set(t?.disabledCertTopics ?? []);
}

export interface CertAnswer {
  questionCode: string;
  optionKey: string;
}

export type CertFailReason =
  | 'BELOW_THRESHOLD'   // aktif konuların %80'i geçilemedi
  | 'RED_LINE_FAILED'   // en az bir açık red-line konu ilk denemede geçilemedi (eşik: 2 ve üstü)
  | 'NO_ACTIVE_TOPICS'  // kurumda açık konu yok (değerlendirilemez)
  | 'COOLDOWN_ACTIVE'   // bekleme süresi dolmadan yeni deneme yapılamaz
  | null;

/** KARAR-55 B: sınav SONUNDA konu bazlı geri bildirim — bir şık (metin + değerlendirme + açıklama). */
export interface CertReviewOption {
  label: string;
  outcome: string | null;      // "correct" | "acceptable" | "wrong"
  explanation: string | null;
}

/** KARAR-55 B: konunun puanlanan sorusu için sonda gösterilen inceleme (seçilen + en iyi şık). */
export interface CertTopicReview {
  questionCode: string;
  scenario: string;
  chosen: CertReviewOption;
  /** En yüksek yetkinlik puanlı şık; seçilen şıkla aynıysa null (tekrar gösterilmez). */
  best: CertReviewOption | null;
}

export interface CertTopicResult {
  topic: string;
  isRedLine: boolean;
  firstScore: number;
  passed: boolean;
  review: CertTopicReview;
}

type ReviewableOption = { key: string; label: string; outcome: string | null; explanation: string | null; competencyScore: number };

/** Saf: seçilen şık + (farklıysa) en iyi şık. İç not (internalNote) ve puan DIŞARI çıkmaz. */
export function buildTopicReview(
  question: { code: string; scenario: string; options: ReviewableOption[] },
  chosenKey: string,
): CertTopicReview | null {
  const chosen = question.options.find((o) => o.key === chosenKey);
  if (!chosen) return null;
  const best = [...question.options].sort((a, b) => b.competencyScore - a.competencyScore || a.key.localeCompare(b.key))[0]!;
  const view = (o: ReviewableOption): CertReviewOption => ({ label: o.label, outcome: o.outcome, explanation: o.explanation });
  return {
    questionCode: question.code,
    scenario: question.scenario,
    chosen: view(chosen),
    best: best.key === chosen.key || best.competencyScore <= chosen.competencyScore ? null : view(best),
  };
}

export interface CertResult {
  certScore: number;        // ilk-deneme geçme oranı (0-100)
  passRate: number;         // 0-1
  totalTopics: number;      // aktif (açık) konu sayısı = oransal eşik paydası
  passedTopics: number;
  required: number;         // geçmek için gereken minimum konu (ceil(total × %80))
  redLineOk: boolean;       // tüm açık red-line konular ilk-denemede geçildi mi
  passed: boolean;
  status: CertificationStatus;
  qualityMultiplier: number;
  failReason: CertFailReason;
  attempts: number;
  cooldownUntil: Date | null; // bekleme süresi bitiş anı (varsa)
  topicResults: CertTopicResult[];
}

/**
 * Sertifikayı değerlendirir ve sonucu TenantMembership'e yazar.
 *
 * @param answers Mentörün konu-bazında İLK seçimleri (sırayla). Aynı konudan
 *   birden fazla cevap gelirse yalnızca İLK'i (ilk-deneme) dikkate alınır;
 *   sonrakiler (öğrenme amaçlı varyant tekrarları) skora katılmaz.
 */
export async function evaluateCertification(
  userId: string,
  tenantId: string,
  answers: CertAnswer[],
): Promise<CertResult> {
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new Error('answers must be a non-empty array.');
  }
  return evaluateOnce(userId, tenantId, answers, CONCURRENT_WRITE_RETRIES);
}

async function evaluateOnce(
  userId: string,
  tenantId: string,
  answers: CertAnswer[],
  retriesLeft: number,
): Promise<CertResult> {
  // Sertifikasyon verisi TenantMembership'ten okunur (per-tenant).
  const membership = await prisma.tenantMembership.findUnique({
    where: { userId_tenantId: { userId, tenantId } },
  });
  if (!membership) {
    throw new Error(`TenantMembership bulunamadı: userId=${userId} tenantId=${tenantId}`);
  }

  // ── Deneme kapısı (madde 158): süren mola VEYA son 24 saatte 2 deneme → değerlendirilmez ──
  // (Deneme sayacı artmaz, membership'e yazılmaz — sadece reddedilir.)
  const now = new Date();
  const lockedUntil = certAttemptLock(membership, now);
  if (lockedUntil) {
    return {
      certScore: membership.certScore ?? 0, passRate: 0, totalTopics: 0, passedTopics: 0,
      required: 0, redLineOk: false, passed: false, status: membership.certificationStatus,
      qualityMultiplier: membership.qualityMultiplier, failReason: 'COOLDOWN_ACTIVE',
      attempts: membership.certAttempts, cooldownUntil: lockedUntil, topicResults: [],
    };
  }

  // Aktif soru havuzu (seçenek puanları + konu/kritiklik).
  const questions = await prisma.certificationQuestion.findMany({
    where:   { isActive: true },
    include: { options: true },
  });
  const byCode = new Map(questions.map((q) => [q.code, q]));

  // Kurumun kapattığı konular değerlendirmeye girmez (per-tenant).
  const disabled = await getDisabledTopics(tenantId);

  // Açık konular + konu-bazında red-line türetimi (bir konunun herhangi bir sorusu
  // red-line ise o konu red-line'dır). Payda = AÇIK konu sayısı (sabit değil).
  const topicRedLine = new Map<string, boolean>();
  for (const q of questions) {
    if (!q.topic || disabled.has(q.topic)) continue;
    topicRedLine.set(q.topic, (topicRedLine.get(q.topic) ?? false) || q.isRedLine);
  }
  const totalTopics = topicRedLine.size;

  // ── Sıfır guard: açık konu yoksa değerlendirilemez (membership'e YAZMA) ──────
  if (totalTopics === 0) {
    return {
      certScore: 0, passRate: 0, totalTopics: 0, passedTopics: 0, required: 0,
      redLineOk: false, passed: false, status: CertificationStatus.FAILED,
      qualityMultiplier: membership.qualityMultiplier, failReason: 'NO_ACTIVE_TOPICS',
      attempts: membership.certAttempts, cooldownUntil: null, topicResults: [],
    };
  }

  // ── Konu bazında İLK-deneme değerlendirmesi (yalnızca açık konular) ─────────
  const firstByTopic = new Map<string, CertTopicResult>();
  for (const ans of answers) {
    const q = byCode.get(ans.questionCode);
    if (!q || !q.topic) continue;
    if (disabled.has(q.topic)) continue;      // kapalı konu sayılmaz
    if (firstByTopic.has(q.topic)) continue;  // yalnızca ilk-deneme
    const opt = q.options.find((o) => o.key === ans.optionKey);
    const review = buildTopicReview(q, ans.optionKey);
    if (!opt || !review) continue;
    firstByTopic.set(q.topic, {
      topic:      q.topic,
      isRedLine:  q.isRedLine,
      firstScore: opt.competencyScore,
      passed:     isFirstAttemptPass(opt.competencyScore, q.isRedLine),
      review,
    });
  }

  const topicResults = [...firstByTopic.values()];
  const passedTopics = topicResults.filter((t) => t.passed).length;
  const passRate     = passedTopics / totalTopics;
  const certScore    = Math.round(passRate * 1000) / 10; // 0-100, 1 ondalık

  // Oransal eşik: geçen konu >= ceil(açık konu × %80).
  const required   = requiredToPass(totalTopics);
  const passRateOk = passedTopics >= required;

  // Red-line MUTLAK kapı: her AÇIK red-line konu ilk-denemede geçilmiş olmalı (oran değil).
  const openRedLineTopics = [...topicRedLine.entries()].filter(([, rl]) => rl).map(([t]) => t);
  const redLineOk = openRedLineTopics.every((t) => firstByTopic.get(t)?.passed === true);

  const passed = passRateOk && redLineOk;
  // Red-line ihlali önceliklidir (mutlak kapı), sonra oransal eşik.
  const failReason: CertFailReason = passed
    ? null
    : !redLineOk
      ? 'RED_LINE_FAILED'
      : 'BELOW_THRESHOLD';
  const newAttempts = membership.certAttempts + 1;
  const status = passed ? CertificationStatus.CERTIFIED : CertificationStatus.FAILED;

  // ── Sınav-seviyesi deneme döngüsü (konu-içi öğrenme akışından AYRI) ──────────
  // Son iki deneme anı kayar; pencere başarısız denemeyle dolduysa mola = öncekinin +24 saati.
  const attemptWindow = recordAttempt(membership, now, passed);
  const cooldownUntil = attemptWindow.cooldownUntil;

  // Sonraki denemede ağırlıklandırmak için bu denemede geçilemeyen konular.
  // Geçince temizlenir; başarısızsa güncel yanlış liste yazılır.
  const wrongTopics = passed ? [] : topicResults.filter((t) => !t.passed).map((t) => t.topic);

  // İyimser kilit: okuduğumuzdan beri başka bir değerlendirme yazıldıysa (çift gönderim)
  // bu yazım düşer ve değerlendirme güncel durumla yeniden yapılır — eşzamanlı iki
  // istek 24 saatlik sınırı aşamasın.
  const written = await prisma.tenantMembership.updateMany({
    where: { userId, tenantId, certAttempts: membership.certAttempts },
    data: {
      certScore,
      isCertified:         passed,
      certificationStatus: status,
      certifiedAt:         passed ? now : null,
      certAttempts:        newAttempts,
      cooldownUntil,
      certLastAttemptAt:   attemptWindow.certLastAttemptAt,
      certPrevAttemptAt:   attemptWindow.certPrevAttemptAt,
      certWrongTopics:     wrongTopics,
      ...(passed ? { qualityMultiplier: STARTING_MULTIPLIER } : {}),
    },
  });
  if (written.count === 0) {
    if (retriesLeft > 0) return evaluateOnce(userId, tenantId, answers, retriesLeft - 1);
    throw new Error('Sertifika değerlendirmesi eşzamanlı güncelleme nedeniyle yazılamadı.');
  }

  return {
    certScore,
    passRate,
    totalTopics,
    passedTopics,
    required,
    redLineOk,
    passed,
    status,
    qualityMultiplier: passed ? STARTING_MULTIPLIER : membership.qualityMultiplier,
    failReason,
    attempts: newAttempts,
    cooldownUntil,
    topicResults,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Öğrenme akışı için okuma yardımcıları (frontend)
// ─────────────────────────────────────────────────────────────────────────────

export interface CertQuestionPublic {
  code: string;
  topic: string | null;
  variant: string | null;
  isRedLine: boolean;
  scenario: string;
  options: { key: string; label: string }[];
}

/**
 * Aktif sertifika sorularını öğrenme akışı için döndürür (kurumun kapattığı konular hariç).
 * GÜVENLİK: doğru cevabı sızdırmamak için explanation / outcome / competencyScore
 * DÖNMEZ — KARAR-55 B: bunlar yalnız sınav SONUNDA certify yanıtındaki `review` ile verilir.
 *
 * Seçim ve sıra kuralları `certExamSelection.ts`'tedir (kritik konu garantisi · yanlış
 * konu önceliği · tekrar denemede sahne değişimi). Puanlama bu fonksiyondan ETKİLENMEZ.
 *
 * @param priorityTopics Önceki denemede geçilemeyen konular — listenin BAŞINA alınır.
 * @param attemptNumber  Daha önce değerlendirilen sınav sayısı (certAttempts); her konunun
 *   ilk gösterilen varyantı buna göre döner. 0 (varsayılan) = ilk sınav, davranış değişmez.
 */
export async function getCertificationQuestions(
  tenantId: string,
  priorityTopics: string[] = [],
  attemptNumber = 0,
): Promise<CertQuestionPublic[]> {
  const disabled = await getDisabledTopics(tenantId);
  const questions = await prisma.certificationQuestion.findMany({
    where:   { isActive: true },
    orderBy: [{ topic: 'asc' }, { variant: 'asc' }],
    select: {
      code:      true,
      topic:     true,
      variant:   true,
      isRedLine: true,
      scenario:  true,
      options: {
        select:  { key: true, label: true },
        orderBy: { key: 'asc' },
      },
    },
  });
  const active = questions.filter((q) => !q.topic || !disabled.has(q.topic));
  return selectExamQuestions(active, { priorityTopics, attemptNumber });
}

// ─────────────────────────────────────────────────────────────────────────────
// STK admin: konu aç/kapat (kurum senaryo ekleyemez/düzenleyemez, sadece seçer)
// ─────────────────────────────────────────────────────────────────────────────

export interface CertTopicInfo {
  topic: string;
  isRedLine: boolean;
  variantCount: number;
  enabled: boolean;
  locked: boolean;   // red-line → kapatılamaz (UI kilitli gösterir, backend reddeder)
}

/** Kurumun sertifika konularını (aç/kapat + kilit durumuyla) listeler. */
export async function listCertificationTopics(tenantId: string): Promise<CertTopicInfo[]> {
  const disabled = await getDisabledTopics(tenantId);
  const qs = await prisma.certificationQuestion.findMany({
    where:  { isActive: true },
    select: { topic: true, isRedLine: true },
  });
  const map = new Map<string, { isRedLine: boolean; count: number }>();
  for (const q of qs) {
    if (!q.topic) continue;
    const e = map.get(q.topic) ?? { isRedLine: false, count: 0 };
    e.count += 1;
    e.isRedLine = e.isRedLine || q.isRedLine;
    map.set(q.topic, e);
  }
  return [...map.entries()]
    .map(([topic, e]) => ({
      topic,
      isRedLine: e.isRedLine,
      variantCount: e.count,
      enabled: !disabled.has(topic),
      locked: e.isRedLine,          // red-line konular kilitli (kapatılamaz)
    }))
    .sort((a, b) => a.topic.localeCompare(b.topic));
}

export interface TopicsOverview {
  topics: CertTopicInfo[];
  activeCount: number;      // o an açık konu sayısı
  requiredToPass: number;   // sertifika için geçilmesi gereken konu (ceil(activeCount × %80))
  minActiveTopics: number;  // izin verilen en düşük açık konu sayısı
  threshold: number;        // oransal eşik (0-1)
}

/** Panel için tek kaynak özet — UI kendi başına eşik HESAPLAMAZ, bunu gösterir. */
export async function getTopicsOverview(tenantId: string): Promise<TopicsOverview> {
  const topics = await listCertificationTopics(tenantId);
  const activeCount = topics.filter((t) => t.enabled).length;
  return {
    topics,
    activeCount,
    requiredToPass: requiredToPass(activeCount),
    minActiveTopics: CERT_CONFIG.minActiveTopics,
    threshold: CERT_CONFIG.passRateThreshold,
  };
}

/**
 * Bir konuyu kurum için açar/kapatır. Yalnızca MEVCUT (aktif) konular hedeflenebilir —
 * kurum yeni konu/senaryo ekleyemez, yalnızca var olanı seçer/kaldırır.
 *
 * Korumalar (backend son sözü söyler — frontend yalnızca görsel):
 *   - Red-line konu KAPATILAMAZ (RED_LINE_LOCKED).
 *   - Toplam açık konu CERT_CONFIG.minActiveTopics altına düşürülemez (MIN_TOPICS).
 */
export async function setCertificationTopic(
  tenantId: string,
  topic: string,
  enabled: boolean,
): Promise<CertTopicInfo[]> {
  const topicQuestions = await prisma.certificationQuestion.findMany({
    where:  { isActive: true, topic },
    select: { isRedLine: true },
  });
  if (topicQuestions.length === 0) {
    throw new CertTopicError('UNKNOWN_TOPIC', `Bilinmeyen sertifika konusu: ${topic}`);
  }
  const isRedLineTopic = topicQuestions.some((q) => q.isRedLine);

  const t = await prisma.tenant.findUnique({
    where:  { id: tenantId },
    select: { disabledCertTopics: true },
  });
  if (!t) throw new CertTopicError('TENANT_NOT_FOUND', `Tenant bulunamadı: ${tenantId}`);

  if (!enabled) {
    // Red-line kapatılamaz.
    if (isRedLineTopic) {
      throw new CertTopicError('RED_LINE_LOCKED', 'Kritik (red-line) konular kapatılamaz.');
    }
    // Min konu sınırı: yalnızca hâlihazırda AÇIK bir konuyu kapatırken kontrol et.
    const current = await listCertificationTopics(tenantId);
    const activeCount = current.filter((c) => c.enabled).length;
    const isCurrentlyOpen = current.find((c) => c.topic === topic)?.enabled ?? false;
    if (isCurrentlyOpen && activeCount - 1 < CERT_CONFIG.minActiveTopics) {
      throw new CertTopicError(
        'MIN_TOPICS',
        `En az ${CERT_CONFIG.minActiveTopics} konu açık kalmalı.`,
      );
    }
  }

  const set = new Set(t.disabledCertTopics);
  if (enabled) set.delete(topic);
  else set.add(topic);

  await prisma.tenant.update({
    where: { id: tenantId },
    data:  { disabledCertTopics: [...set] },
  });
  return listCertificationTopics(tenantId);
}
