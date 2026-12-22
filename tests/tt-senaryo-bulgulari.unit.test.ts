/**
 * QA-TT saf fonksiyonları: TT-08 takvim haftası kovası, TT-04 eşleşme durum kararı,
 * TT-03b bekleyen görüşme talebi hatırlatma penceresi.
 */
import { describe, it, expect } from 'vitest';
import { calendarWeekBounds } from '../src/services/weekBucket.js';
import { decideMatchStatus, isMatchIdleForCompletion, MATCH_AUTO_COMPLETE_IDLE_DAYS } from '../src/services/meetingMatch.service.js';
import { computePendingMeetingReminderStage } from '../src/services/mentorResponseReminder.js';

describe('TT-08 calendarWeekBounds (Europe/Istanbul, Pazartesi–Pazar)', () => {
  it('Salı ve Cuma aynı haftada; hafta Pazartesi 00:00 İstanbul (= Pazar 21:00 UTC) başlar', () => {
    const tue = calendarWeekBounds(new Date('2026-12-22T10:00:00+03:00'));
    const fri = calendarWeekBounds(new Date('2026-12-25T23:30:00+03:00'));
    expect(tue.start.toISOString()).toBe('2026-12-20T21:00:00.000Z');
    expect(tue.end.toISOString()).toBe('2026-12-27T21:00:00.000Z');
    expect(fri).toEqual(tue);
  });

  it('Pazar 23:59 ile Pazartesi 00:00 farklı haftalar', () => {
    const sun = calendarWeekBounds(new Date('2026-12-27T23:59:00+03:00'));
    const mon = calendarWeekBounds(new Date('2026-12-28T00:00:00+03:00'));
    expect(sun.end).toEqual(mon.start);
    expect(sun.start).not.toEqual(mon.start);
  });

  it('UTC\'de Pazar olan ama İstanbul\'da Pazartesi olan an yeni haftadadır', () => {
    // 2026-12-27T22:30Z = 28 Aralık Pazartesi 01:30 İstanbul
    expect(calendarWeekBounds(new Date('2026-12-27T22:30:00Z')).start.toISOString()).toBe('2026-12-27T21:00:00.000Z');
  });

  it('yıl dönümü: 31 Aralık Perşembe ile 3 Ocak Pazar aynı hafta', () => {
    expect(calendarWeekBounds(new Date('2026-12-31T12:00:00+03:00')))
      .toEqual(calendarWeekBounds(new Date('2027-01-03T12:00:00+03:00')));
  });
});

describe('TT-04 decideMatchStatus', () => {
  it('ACTIVE + sayılan görüşme yok → DISSOLVED', () => {
    expect(decideMatchStatus('ACTIVE', false, false)).toBe('DISSOLVED');
    expect(decideMatchStatus('ACTIVE', true, false)).toBeNull();
  });
  it('DISSOLVED yalnız onay yolunda ve sayılan görüşme varsa yeniden açılır', () => {
    expect(decideMatchStatus('DISSOLVED', true, true)).toBe('ACTIVE');
    expect(decideMatchStatus('DISSOLVED', true, false)).toBeNull();
    expect(decideMatchStatus('DISSOLVED', false, true)).toBeNull();
  });
  it('EARLY_EXIT hiç değişmez', () => {
    expect(decideMatchStatus('EARLY_EXIT', true, true)).toBeNull();
    expect(decideMatchStatus('EARLY_EXIT', false, false)).toBeNull();
  });
  it('KARAR-146: COMPLETED yalnız onay yolunda ve sayılan görüşme varsa yeniden açılır', () => {
    expect(decideMatchStatus('COMPLETED', true, true)).toBe('ACTIVE');
    expect(decideMatchStatus('COMPLETED', true, false)).toBeNull();
    expect(decideMatchStatus('COMPLETED', false, true)).toBeNull();
    expect(decideMatchStatus('COMPLETED', false, false)).toBeNull();
  });
});

describe('KARAR-146 isMatchIdleForCompletion (son görüşmeden 40 gün)', () => {
  const now = new Date('2026-12-22T12:00:00Z');
  const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
  it('eşik 40 gün', () => {
    expect(MATCH_AUTO_COMPLETE_IDLE_DAYS).toBe(40);
  });
  it.each([
    [39.9, false], [40.01, true], [90, true], [-3, false],
  ])('son görüşme %s gün önce bitti → %s', (days, expected) => {
    expect(isMatchIdleForCompletion(ago(days), now)).toBe(expected);
  });
  it('hiç görüşmesi yoksa dokunulmaz', () => {
    expect(isMatchIdleForCompletion(null, now)).toBe(false);
  });
});

describe('TT-03b computePendingMeetingReminderStage (günlük pencere)', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
  it.each([
    [2.9, 'none'], [3, 'reminder1'], [3.99, 'reminder1'], [4, 'none'],
    [7.2, 'reminder2'], [8, 'none'], [10.5, 'escalate'], [11, 'none'],
  ])('%s gün → %s', (days, stage) => {
    expect(computePendingMeetingReminderStage(ago(days), now)).toBe(stage);
  });
});
