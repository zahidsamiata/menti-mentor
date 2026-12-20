/**
 * I-08 (madde 158 · KARAR-135) — sertifika sınavında kayan 24 saatte en fazla 2 deneme.
 * Sonraki hak, son iki denemenin öncekisinin üzerinden 24 saat geçince açılır.
 * Saf pencere fonksiyonları; DB'ye bağlanmaz. (DB'li uçtan uca: certification-retry.test.ts)
 */
import { describe, expect, it } from 'vitest';
import {
  CERT_ATTEMPT_WINDOW_HOURS,
  CERT_ATTEMPTS_PER_WINDOW,
  certAttemptLock,
  recordAttempt,
  type CertAttemptState,
} from '../src/services/certAttemptWindow.js';

const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-12-19T09:00:00Z');
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);

const empty: CertAttemptState = { cooldownUntil: null, certLastAttemptAt: null, certPrevAttemptAt: null };

/** Bir denemeyi uygula ve yeni durumu döndür (servisin yazdığı alanlarla). */
function attempt(state: CertAttemptState, now: Date, passed = false): CertAttemptState {
  expect(certAttemptLock(state, now)).toBeNull();
  return { ...state, ...recordAttempt(state, now, passed) };
}

describe('I-08 · kayan 24 saat — sabitler', () => {
  it('pencere 24 saat, pencere başına 2 deneme', () => {
    expect(CERT_ATTEMPT_WINDOW_HOURS).toBe(24);
    expect(CERT_ATTEMPTS_PER_WINDOW).toBe(2);
  });
});

describe('I-08 · 24 saatte en fazla 2 deneme', () => {
  it('ilk deneme mola başlatmaz; 2. deneme pencereyi doldurur, mola = 1. denemenin +24 saati', () => {
    let s = attempt(empty, at(0));
    expect(s.cooldownUntil).toBeNull();
    expect(certAttemptLock(s, at(0.1))).toBeNull(); // 2. hak hemen kullanılabilir
    s = attempt(s, at(1));
    expect(s.certPrevAttemptAt).toEqual(at(0));
    expect(s.certLastAttemptAt).toEqual(at(1));
    expect(s.cooldownUntil).toEqual(at(24)); // 2. denemenin +24'ü (at(25)) DEĞİL
  });

  it('3. deneme kilitli; kilit 1. denemenin tam +24 saatinde açılır', () => {
    let s = attempt(empty, at(0));
    s = attempt(s, at(1));
    expect(certAttemptLock(s, at(23.99))).toEqual(at(24));
    expect(certAttemptLock(s, at(24))).toBeNull();
    // Açıldıktan sonraki deneme: pencere artık [1, 24] → sonraki hak 2. denemenin +24'ü.
    s = attempt(s, at(24));
    expect(s.cooldownUntil).toEqual(at(25));
    expect(certAttemptLock(s, at(24.5))).toEqual(at(25));
    expect(certAttemptLock(s, at(25))).toBeNull();
  });

  it('takvim günü sınırında açık YOK: gece yarısı çevresinde 4 deneme yapılamaz', () => {
    // İstanbul 23:40 ve 23:50 (UTC+3) → 00:10'da (takvim günü kuralı izin verirdi) kilitli.
    let s = attempt(empty, new Date('2026-12-19T20:40:00Z'));
    s = attempt(s, new Date('2026-12-19T20:50:00Z'));
    expect(certAttemptLock(s, new Date('2026-12-19T21:10:00Z'))).toEqual(new Date('2026-12-20T20:40:00Z'));
  });

  it('aralıklı deneme cezalandırılmaz: iki deneme arası ≥ 24 saatse mola hiç başlamaz', () => {
    let s = attempt(empty, at(0));
    s = attempt(s, at(30));
    expect(s.cooldownUntil).toBeNull(); // eski kural burada 24 saat mola verirdi (2. başarısız)
    // Pencere [0..30] içinde yalnız 1 deneme (30) var → hemen bir hak daha.
    s = attempt(s, at(31));
    expect(s.cooldownUntil).toEqual(at(54)); // öncekisi (30) + 24
  });

  it('geçen deneme de sayılır: başarısız + geçti → 3. deneme yine kilitli (mola yazılmaz)', () => {
    let s = attempt(empty, at(0));
    s = attempt(s, at(0.5), true);
    expect(s.cooldownUntil).toBeNull(); // geçene mola yazılmaz
    expect(certAttemptLock(s, at(1))).toEqual(at(24));
  });

  it('I-08 öncesi yazılmış 24 saatlik mola aynen geçerli (mevcut kayıtlara dokunulmaz)', () => {
    const legacy: CertAttemptState = { ...empty, cooldownUntil: at(10) };
    expect(certAttemptLock(legacy, at(5))).toEqual(at(10));
    expect(certAttemptLock(legacy, at(10.001))).toBeNull();
  });

  it('mola ve pencere birlikteyse daha geç biten geçerli', () => {
    const s: CertAttemptState = { cooldownUntil: at(5), certPrevAttemptAt: at(0), certLastAttemptAt: at(1) };
    expect(certAttemptLock(s, at(2))).toEqual(at(24));
    expect(certAttemptLock({ ...s, cooldownUntil: at(30) }, at(2))).toEqual(at(30));
  });

  it('yalnız son deneme anı varsa (önceki yok) kilit yok', () => {
    expect(certAttemptLock({ ...empty, certLastAttemptAt: at(0) }, at(0.1))).toBeNull();
  });
});
