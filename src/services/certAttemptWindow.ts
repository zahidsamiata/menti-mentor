// ─────────────────────────────────────────────────────────────────────────────
// Sertifika sınavı — KAYAN 24 SAAT deneme sınırı (madde 158 · I-08 · KARAR-135).
//
// KURAL (KARAR-135 CEVAP): herhangi bir 24 saatlik pencerede en fazla 2 değerlendirme.
// 2 deneme yapıldıysa bir sonraki hak, bu İKİ denemenin ÖNCEKİSİNİN (daha eskisinin)
// üzerinden 24 saat geçince açılır. Yani: art arda her üç deneme d1 < d2 < d3 için
// d3 − d1 ≥ 24 saat olmalıdır. Bunu bilmek için son iki denemenin anı yeterlidir:
//   certLastAttemptAt = son deneme, certPrevAttemptAt = ondan önceki deneme.
// Yeni deneme ancak certPrevAttemptAt yoksa ya da üzerinden ≥ 24 saat geçtiyse yapılır.
//
// Neden takvim günü DEĞİL (KARAR-135 "EVET, DEĞİŞİKLİKLE"): takvim gününde 23:50'de 2 +
// 00:00'dan sonra 2 deneme mümkündü; kayan pencerede 24 saatte 2'yi aşmak mümkün değil.
// Neden eski "her 2 başarısız denemede 24 saat" kuralının YERİNE geçti:
//  - Eski kural zamanı değil deneme çiftlerini sayıyordu: pazartesi 1 + çarşamba 1 deneme
//    yapan mentör çarşamba ikinci hakkını kullanamadan 24 saat bekliyordu.
//  - Geçen deneme sayılmıyordu: başarısız → geçti → başarısız → başarısız dizisi kısa
//    sürede 4 değerlendirmeye izin veriyordu (parite `certAttempts % 2` kayıyordu).
// Geçen deneme de sayılır (KARAR-136 A: sertifikalı mentörün yeniden denemesi de bir
// değerlendirmedir).
// Bu dosya DB'siz, saf fonksiyonlardır (birim testi: tests/i08-kayan-24-saat.unit.test.ts).
// ─────────────────────────────────────────────────────────────────────────────

import type { CertificationStatus, Prisma } from '@prisma/client';

/** Kayan pencerenin uzunluğu (saat). */
export const CERT_ATTEMPT_WINDOW_HOURS = 24;
/**
 * Pencere başına en fazla deneme. Yapısal olarak 2'dir: kural, saklanan iki deneme anıyla
 * (certLastAttemptAt + certPrevAttemptAt) uygulanır — artırmak yeni alan ister.
 */
export const CERT_ATTEMPTS_PER_WINDOW = 2;

const WINDOW_MS = CERT_ATTEMPT_WINDOW_HOURS * 60 * 60 * 1000;

/** TenantMembership'teki deneme penceresi alanları (yalnız okunanlar). */
export interface CertAttemptState {
  cooldownUntil: Date | null;
  certLastAttemptAt: Date | null;
  certPrevAttemptAt: Date | null;
}

/** Son iki denemenin öncekisine göre bir sonraki hakkın açıldığı an; iki deneme yoksa null. */
function windowReopensAt(state: CertAttemptState): Date | null {
  if (!state.certLastAttemptAt || !state.certPrevAttemptAt) return null;
  return new Date(state.certPrevAttemptAt.getTime() + WINDOW_MS);
}

/**
 * Yeni deneme şu an kilitli mi? Kilitliyse kilidin bittiği an, değilse null.
 * - Süren mola (cooldownUntil > now) — I-08 öncesi yazılmış 24 saatlik molalar da dahil.
 * - Son 24 saatte 2 deneme yapılmış (geçen deneme de sayılır) → öncekisinin +24 saatine kadar.
 * İkisi birden varsa daha geç biten geçerlidir.
 */
export function certAttemptLock(state: CertAttemptState, now: Date): Date | null {
  let lockedUntil: Date | null = null;
  if (state.cooldownUntil && state.cooldownUntil.getTime() > now.getTime()) lockedUntil = state.cooldownUntil;
  const reopensAt = windowReopensAt(state);
  if (reopensAt && reopensAt.getTime() > now.getTime()
      && (!lockedUntil || reopensAt.getTime() > lockedUntil.getTime())) {
    lockedUntil = reopensAt;
  }
  return lockedUntil;
}

/**
 * Değerlendirilen bir denemeden sonra yazılacak pencere alanları (deneme kilitli değilken
 * çağrılır). Son deneme "önceki" olur, şimdiki an "son" olur. Başarısız denemeyle pencere
 * dolduysa mola (cooldownUntil) öncekinin +24 saatine kadar yazılır (yönetici paneli "mola"
 * gösterir); geçen denemede mola yazılmaz (sertifika alındı) ama kilit yine iki andan hesaplanır.
 */
export function recordAttempt(
  state: CertAttemptState,
  now: Date,
  passed: boolean,
): { certLastAttemptAt: Date; certPrevAttemptAt: Date | null; cooldownUntil: Date | null } {
  const next = { certLastAttemptAt: now, certPrevAttemptAt: state.certLastAttemptAt, cooldownUntil: null };
  const reopensAt = windowReopensAt(next);
  const cooldownUntil = !passed && reopensAt && reopensAt.getTime() > now.getTime() ? reopensAt : null;
  return { ...next, cooldownUntil };
}

/**
 * Ekranda gösterilecek durum. Saklanan durum sınav sonucudur (COOLDOWN hiç yazılmaz); mola bitince
 * kaydı kimse güncellemeyeceği için "bekliyor" bilgisi okurken `cooldownUntil`den türetilir.
 */
export function displayCertificationStatus(
  m: { certificationStatus: CertificationStatus; cooldownUntil: Date | null },
  now: Date,
): CertificationStatus {
  const waiting = m.cooldownUntil !== null && m.cooldownUntil.getTime() > now.getTime();
  return m.certificationStatus === 'FAILED' && waiting ? 'COOLDOWN' : m.certificationStatus;
}

/** `displayCertificationStatus` ile aynı kuralın sorgu hâli (liste filtresi). */
export function certificationStatusWhere(status: CertificationStatus, now: Date): Prisma.TenantMembershipWhereInput {
  if (status === 'COOLDOWN') return { certificationStatus: 'FAILED', cooldownUntil: { gt: now } };
  if (status === 'FAILED') {
    return { certificationStatus: 'FAILED', OR: [{ cooldownUntil: null }, { cooldownUntil: { lte: now } }] };
  }
  return { certificationStatus: status };
}
