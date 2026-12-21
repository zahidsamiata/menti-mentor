/**
 * BF-3 — Big Five senaryo akışı: sıra, ilerleme, profil hesabı ve kayıt.
 *
 * Ürün tasarımı (KARAR-57 güncellemesi 2026-12-19 + KARAR-62 C):
 *  - Herkes AYNI sırayı çözer: önce 5 çekirdek (`BF_CORE_1..5`), sonra havuz (`BF_P01..34`),
 *    banka sırasıyla. Kişiye göre seçim yok (KARAR-62 C) → "sıradaki senaryo" tek kuraldır:
 *    bankada henüz cevaplanmamış İLK senaryo.
 *  - Tüm cevaplar (çekirdek + günlük) tek profile, tek formülle girer (`scoreMostLeast`).
 *  - Profil YALNIZ 5 çekirdek bitince yazılır; öncesinde `bigFiveProfile = null` → eşleştirme
 *    DISC skoruna düşer (scoring.ts `computeTotalScore`).
 *  - İlerleme = cevaplanan / toplam senaryo. Bu bir tamamlanma oranıdır, kişilik PUANI değildir
 *    (KARAR-60 ayrı) → kişiye o/c/e/a/n değerleri HİÇBİR uçta dönmez.
 *
 * Saf fonksiyonlar (DB'siz, birim testli) üstte; DB'ye dokunan iki fonksiyon altta.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { BIG_FIVE_BANK, BIG_FIVE_CORE, type BigFiveScenario, type BigFiveOptionKey } from '../data/bigFiveBank.js';
import { scoreMostLeast } from './sjt-scorer.js';
import type { OceanKey, OceanVector } from './scoring.config.js';
import { BigFiveProfileWriteSchema, toValidatedJson } from './jsonFieldSchemas.js';
import { classifyArchetype, type ArchetypeClassification } from './archetypeClassifier.js';

export const BIG_FIVE_TOTAL = BIG_FIVE_BANK.length;
export const BIG_FIVE_CORE_TOTAL = BIG_FIVE_CORE.length;
export const BIG_FIVE_OPTION_KEYS: readonly BigFiveOptionKey[] = ['A', 'B', 'C'];

/** Sinyal gelmeyen boyutun profildeki değeri: ölçeğin ortası (ne yüksek ne düşük). */
const NEUTRAL_SCORE = 50;
const OCEAN_KEYS: readonly OceanKey[] = ['o', 'c', 'e', 'a', 'n'];
const CORE_CODES = new Set(BIG_FIVE_CORE.map((s) => s.code));
const SCENARIO_BY_CODE = new Map(BIG_FIVE_BANK.map((s) => [s.code, s]));

export interface BigFiveAnswer {
  scenarioCode: string;
  mostKey: string;
  leastKey: string;
}

export interface BigFiveProfile extends OceanVector {
  answered: number;
}

export interface BigFiveProgress {
  answered: number;
  total: number;
  coreAnswered: number;
  coreTotal: number;
  coreComplete: boolean;
  /** Tam sayı yüzde (0-100): cevaplanan / toplam. */
  completionPercent: number;
}

/** İstemciye giden senaryo: yalnız metin + şık etiketi. Etiket/ağırlık ASLA gitmez. */
export interface PublicBigFiveScenario {
  code: string;
  tier: BigFiveScenario['tier'];
  scenario: string;
  options: Array<{ key: BigFiveOptionKey; label: string }>;
}

export type BigFiveStatus =
  | { enabled: false }
  | {
      enabled: true;
      progress: BigFiveProgress;
      next: PublicBigFiveScenario | null;
      /**
       * SADE: 5 çekirdeğin bittiği an (son çekirdek cevabının zamanı, ISO) — bitmediyse null.
       * Ön yüz "günün senaryosu" penceresini kişinin ilk gününde (çekirdeği bitirdiği gün) göstermez.
       */
      coreCompletedAt: string | null;
      /**
       * PN-06: kişinin kendi sonuç kartı — ana tip + yakın tip KODU ve "şimdilik" bayrağı.
       * 5 çekirdek bitmeden null. Boyut puanı (o/c/e/a/n) ASLA dönmez (KARAR-60 A).
       */
      archetype: ArchetypeClassification | null;
    };

// ─── Saf fonksiyonlar ──────────────────────────────────────────────────────────

export function isKnownScenario(code: string): boolean {
  return SCENARIO_BY_CODE.has(code);
}

/** Herkes için aynı sabit sıra (KARAR-62 C): bankada cevaplanmamış ilk senaryo. */
export function findNextScenario(answeredCodes: ReadonlySet<string>): BigFiveScenario | null {
  return BIG_FIVE_BANK.find((s) => !answeredCodes.has(s.code)) ?? null;
}

export function toPublicScenario(scenario: BigFiveScenario): PublicBigFiveScenario {
  return {
    code: scenario.code,
    tier: scenario.tier,
    scenario: scenario.scenario,
    options: scenario.options.map((o) => ({ key: o.key, label: o.label })),
  };
}

export function buildProgress(answeredCodes: ReadonlySet<string>): BigFiveProgress {
  // Bankada olmayan (ileride kaldırılmış) kod sayılmaz — oran %100'ü aşmasın.
  const known = [...answeredCodes].filter(isKnownScenario);
  const coreAnswered = known.filter((c) => CORE_CODES.has(c)).length;
  return {
    answered: known.length,
    total: BIG_FIVE_TOTAL,
    coreAnswered,
    coreTotal: BIG_FIVE_CORE_TOTAL,
    coreComplete: coreAnswered >= BIG_FIVE_CORE_TOTAL,
    completionPercent: Math.round((known.length / BIG_FIVE_TOTAL) * 100),
  };
}

/**
 * Cevaplardan profil: 5 çekirdek bitmemişse `null` (profil yok). Bitmişse tüm cevaplar
 * (çekirdek + havuz) tek formülle (`scoreMostLeast`) puanlanır; sinyal gelmeyen boyut 50.
 */
export function computeBigFiveProfile(answers: ReadonlyArray<BigFiveAnswer>): BigFiveProfile | null {
  const known = answers.filter((a) => isKnownScenario(a.scenarioCode));
  if (!buildProgress(new Set(known.map((a) => a.scenarioCode))).coreComplete) return null;

  const scored = scoreMostLeast(
    BIG_FIVE_BANK,
    known.map((a) => ({ questionCode: a.scenarioCode, mostKey: a.mostKey, leastKey: a.leastKey })),
  );
  const profile = { answered: known.length } as BigFiveProfile;
  for (const key of OCEAN_KEYS) profile[key] = scored[key] ?? NEUTRAL_SCORE;
  return profile;
}

/**
 * DB'deki `User.bigFiveProfile` Json'unu doğrulayarak okur (parseDiscVector ile aynı kapı):
 * beş boyutun hepsi sonlu sayı değilse `null` → "Big Five profili yok" (eşleştirme DISC'e düşer).
 */
export function parseBigFiveProfile(raw: unknown): OceanVector | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const out = {} as OceanVector;
  for (const key of OCEAN_KEYS) {
    const value = v[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    out[key] = value;
  }
  return out;
}

// ─── Hata türleri (controller HTTP koduna çevirir) ───────────────────────────

export class BigFiveScenarioUnknownError extends Error {
  constructor() { super('Bilinmeyen senaryo kodu'); this.name = 'BigFiveScenarioUnknownError'; }
}
export class BigFiveAlreadyAnsweredError extends Error {
  constructor() { super('Senaryo zaten cevaplandı'); this.name = 'BigFiveAlreadyAnsweredError'; }
}
export class BigFiveOutOfOrderError extends Error {
  constructor() { super('Senaryo sırası dışında'); this.name = 'BigFiveOutOfOrderError'; }
}

// ─── DB ──────────────────────────────────────────────────────────────────────

/** Kişinin cevapları. `db` transaction içinde tx'tir; dışarıda varsayılan istemci. */
type AnswerReader = { bigFiveResponse: Pick<typeof prisma.bigFiveResponse, 'findMany'> };

async function readAnswers(userId: string, db: AnswerReader = prisma) {
  return db.bigFiveResponse.findMany({
    where: { userId },
    select: { scenarioCode: true, mostKey: true, leastKey: true, createdAt: true },
  });
}

type AnswerWithTime = { scenarioCode: string; createdAt: Date };

/** Çekirdek bittiyse son çekirdek cevabının zamanı; bitmediyse null (saf). */
export function findCoreCompletedAt(answers: ReadonlyArray<AnswerWithTime>): Date | null {
  const core = answers.filter((a) => CORE_CODES.has(a.scenarioCode));
  if (new Set(core.map((a) => a.scenarioCode)).size < BIG_FIVE_CORE_TOTAL) return null;
  return core.reduce<Date>((latest, a) => (a.createdAt > latest ? a.createdAt : latest), core[0]!.createdAt);
}

type StoredAnswer = AnswerWithTime & { mostKey: string; leastKey: string };

/** Rol: mentör ailesi yalnız MENTOR'da; diğerleri menti ailesi (`archetypeFamily`). */
function statusFrom(answers: ReadonlyArray<StoredAnswer>, role: string): BigFiveStatus {
  const answeredCodes = new Set(answers.map((a) => a.scenarioCode));
  const next = findNextScenario(answeredCodes);
  const profile = computeBigFiveProfile(answers);
  return {
    enabled: true,
    progress: buildProgress(answeredCodes),
    next: next ? toPublicScenario(next) : null,
    coreCompletedAt: findCoreCompletedAt(answers)?.toISOString() ?? null,
    archetype: profile ? classifyArchetype(profile, role) : null,
  };
}

/** Kişinin kendi durumu (ilerleme + sıradaki senaryo + sonuç kartı kodu). Bayrak kontrolü çağıranda. */
export async function getBigFiveStatus(userId: string, role: string): Promise<BigFiveStatus> {
  return statusFrom(await readAnswers(userId), role);
}

/**
 * Bir cevabı kaydeder ve profili yeniden hesaplar (tek transaction). Yalnız SIRADAKİ senaryo
 * kabul edilir — herkes aynı sırayı çözer (KARAR-62 C); atlama/geri dönme yok.
 * Bildirim YOK (KARAR-57 md.7): profil sessizce güncellenir.
 */
export async function submitBigFiveAnswer(args: { userId: string; role: string } & BigFiveAnswer): Promise<BigFiveStatus> {
  if (!isKnownScenario(args.scenarioCode)) throw new BigFiveScenarioUnknownError();

  try {
    const answers = await prisma.$transaction(async (tx) => {
      const existing = await readAnswers(args.userId, tx);
      const codes = new Set(existing.map((a) => a.scenarioCode));
      if (codes.has(args.scenarioCode)) throw new BigFiveAlreadyAnsweredError();
      if (findNextScenario(codes)?.code !== args.scenarioCode) throw new BigFiveOutOfOrderError();

      const created = await tx.bigFiveResponse.create({
        data: {
          userId: args.userId,
          scenarioCode: args.scenarioCode,
          mostKey: args.mostKey,
          leastKey: args.leastKey,
        },
        select: { scenarioCode: true, mostKey: true, leastKey: true, createdAt: true },
      });

      const all = [...existing, created];
      const profile = computeBigFiveProfile(all);
      if (profile) {
        await tx.user.update({
          where: { id: args.userId },
          data: { bigFiveProfile: toValidatedJson('bigFiveProfile', BigFiveProfileWriteSchema, profile) },
          select: { id: true },
        });
      }
      return all;
    });
    return statusFrom(answers, args.role);
  } catch (err) {
    // İki sekmeden aynı anda gönderim: benzersiz indeks yakalar.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new BigFiveAlreadyAnsweredError();
    }
    throw err;
  }
}
