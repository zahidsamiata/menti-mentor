/**
 * "Görüşme yapıldı mı?" teyidi — tek kaynak (PO 2026-12-21).
 *
 * Neden var: bitiş saati geçen SCHEDULED görüşme cron ile otomatik COMPLETED olur
 * (cronScheduler.ts runAutoCompleteMeetingsCron) — yani COMPLETED "saat geçti" demektir,
 * "görüşme gerçekten yapıldı" demek DEĞİLDİR. Migration'sız teyit kuralı:
 *   - en az bir taraf değerlendirme (MeetingCheckIn) gönderdiyse → yapıldığı TEYİTLİ;
 *   - kimse göndermediyse → "teyit bekliyor";
 *   - bir taraf "yapılmadı" derse → CANCELLED + NOT_HELD_NOTE (meetingNotes.ts).
 *
 * KPI / tutunma sorguları "tamamlanan görüşme" sayarken status === 'COMPLETED' yerine
 * bu kuralı kullanmalı (isConfirmedHeld / CONFIRMED_HELD_WHERE).
 */

/** "Yapılmadı" bildirimi, görüşme bittikten sonra en fazla bu kadar gün içinde yapılabilir. */
export const NOT_HELD_REPORT_WINDOW_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export type MeetingForConfirmation = {
  status:      string;
  /** Görüşmeye ait değerlendirme (MeetingCheckIn) sayısı — iki tarafın toplamı. */
  checkInCount: number;
};

/** Görüşme gerçekten yapıldı mı: COMPLETED ve en az bir taraf değerlendirdi. */
export function isConfirmedHeld(m: MeetingForConfirmation): boolean {
  return m.status === 'COMPLETED' && m.checkInCount > 0;
}

/** Saat geçti (COMPLETED) ama kimse değerlendirmedi → "Teyit bekliyor". */
export function isConfirmationPending(m: MeetingForConfirmation): boolean {
  return m.status === 'COMPLETED' && m.checkInCount === 0;
}

/** "Hayır, yapılmadı" bildirimi hâlâ açık mı (teyit bekliyor + pencere içinde). */
export function canReportNotHeld(m: MeetingForConfirmation & { endsAt: Date }, now: Date = new Date()): boolean {
  return isConfirmationPending(m) && now.getTime() - m.endsAt.getTime() <= NOT_HELD_REPORT_WINDOW_DAYS * DAY_MS;
}

/**
 * Prisma `where` parçası — teyitli yapılmış görüşmeler. KPI sorgularında
 * `{ status: 'COMPLETED' }` yerine `{ ...CONFIRMED_HELD_WHERE }` kullanılır.
 */
export const CONFIRMED_HELD_WHERE = {
  status:   'COMPLETED' as const,
  checkIns: { some: {} },
};
