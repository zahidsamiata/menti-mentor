/**
 * TT-08 — haftalık görüşme sınırının "hafta"sı: ürünün saat diliminde (Europe/Istanbul)
 * Pazartesi 00:00 – sonraki Pazartesi 00:00 takvim haftası.
 *
 * Neden: eski kova UTC epoch'tan 7 günlük dilimdi (1970-01-01 Perşembe) → hafta Perşembe 00:00 UTC
 * başlıyordu; Salı–Cuma arası aynı takvim haftasındaki dört görüşme iki ayrı kovaya düşüp sınırı
 * aşabiliyordu. Kullanıcı "haftada en fazla N" metnini takvim haftası olarak okur.
 *
 * Kova özelliği korunur: verilen anın düştüğü haftadaki TÜM görüşmeler (önceki + sonraki) birlikte
 * sayılır. Saf fonksiyonlar — DB yok, birim testli. Saat dilimi farkı `Intl` ile hesaplanır
 * (Türkiye 2016'dan beri sabit +03, ama dilim kuralı değişirse kod yine doğru kalır).
 */

/** Ürünün saat dilimi — e-posta saatleri ve müsaitlik varsayılanıyla aynı. */
export const PRODUCT_TIMEZONE = 'Europe/Istanbul';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY_INDEX: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

interface ZonedParts { year: number; month: number; day: number; weekdayIndex: number; offsetMs: number }

function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? '';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const wallAsUtc = Date.UTC(year, month - 1, day, Number(get('hour')), Number(get('minute')), Number(get('second')));
  const weekdayIndex = WEEKDAY_INDEX[get('weekday')];
  if (weekdayIndex === undefined || Number.isNaN(wallAsUtc)) {
    throw new Error('Saat dilimi bileşenleri okunamadı');
  }
  // Duvar saati − mutlak an (saniye hassasiyeti) = dilimin o andaki UTC farkı.
  const offsetMs = wallAsUtc - Math.floor(instant.getTime() / 1000) * 1000;
  return { year, month, day, weekdayIndex, offsetMs };
}

/** Verilen dilimde Y-A-G 00:00 duvar saatinin mutlak anı. */
function zonedMidnight(year: number, month: number, day: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day);
  // İki adım: önce tahminin farkı, sonra bulunan anın farkı (yaz saati geçişinde doğru kalır).
  const first = guess - zonedParts(new Date(guess), timeZone).offsetMs;
  return new Date(guess - zonedParts(new Date(first), timeZone).offsetMs);
}

/**
 * `instant`ın düştüğü takvim haftası [start, end): Pazartesi 00:00 – sonraki Pazartesi 00:00
 * (`timeZone` duvar saatiyle), mutlak anlar olarak.
 */
export function calendarWeekBounds(instant: Date, timeZone: string = PRODUCT_TIMEZONE): { start: Date; end: Date } {
  const p = zonedParts(instant, timeZone);
  // Pazartesinin tarihi: yerel takvim gününden haftanın gün sırası kadar geri (UTC tarih aritmetiği).
  const monday = new Date(Date.UTC(p.year, p.month - 1, p.day) - p.weekdayIndex * DAY_MS);
  const nextMonday = new Date(monday.getTime() + 7 * DAY_MS);
  return {
    start: zonedMidnight(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate(), timeZone),
    end:   zonedMidnight(nextMonday.getUTCFullYear(), nextMonday.getUTCMonth() + 1, nextMonday.getUTCDate(), timeZone),
  };
}
