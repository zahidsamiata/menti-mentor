/**
 * PN-16 (KARAR-98) — yanıtsız talep aşama hesabı (saf fonksiyon, DB yok).
 * 3. gün 1. hatırlatma · 7. gün 2. hatırlatma · 10. gün yönetici · 14 günden eskiye cron bakmaz.
 */

import { describe, it, expect } from 'vitest';
import {
  computeMentorReminderStage,
  daysWaiting,
  MENTOR_REMINDER_CONFIG,
  type MentorReminderState,
} from '../src/services/mentorResponseReminder.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-20T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

function state(over: Partial<MentorReminderState> = {}): MentorReminderState {
  return {
    createdAt: ago(0),
    mentorHasReplied: false,
    rejected: false,
    adminDismissed: false,
    mentorReminder1SentAt: null,
    mentorReminder2SentAt: null,
    adminEscalatedAt: null,
    ...over,
  };
}

describe('computeMentorReminderStage', () => {
  it('eşik günleri: 2.9 → yok, 3 → 1., 7 → 2., 10 → yönetici', () => {
    expect(computeMentorReminderStage(state({ createdAt: ago(2.9) }), NOW)).toBe('none');
    expect(computeMentorReminderStage(state({ createdAt: ago(3) }), NOW)).toBe('reminder1');
    expect(computeMentorReminderStage(state({ createdAt: ago(6.9) }), NOW)).toBe('reminder1');
    expect(computeMentorReminderStage(state({ createdAt: ago(7) }), NOW)).toBe('reminder2');
    expect(computeMentorReminderStage(state({ createdAt: ago(10) }), NOW)).toBe('escalate');
  });

  it('yanıtlanan, reddedilen ya da yoksayılan talep için hiçbir şey gitmez', () => {
    expect(computeMentorReminderStage(state({ createdAt: ago(4), mentorHasReplied: true }), NOW)).toBe('none');
    expect(computeMentorReminderStage(state({ createdAt: ago(8), rejected: true }), NOW)).toBe('none');
    expect(computeMentorReminderStage(state({ createdAt: ago(11), adminDismissed: true }), NOW)).toBe('none');
  });

  it('aynı aşama iki kez gitmez; geç aşama gittiyse erken aşama da gitmez', () => {
    expect(computeMentorReminderStage(state({ createdAt: ago(4), mentorReminder1SentAt: ago(1) }), NOW)).toBe('none');
    expect(computeMentorReminderStage(state({ createdAt: ago(8), mentorReminder2SentAt: ago(1) }), NOW)).toBe('none');
    expect(computeMentorReminderStage(state({ createdAt: ago(11), adminEscalatedAt: ago(1) }), NOW)).toBe('none');
    expect(computeMentorReminderStage(state({ createdAt: ago(4), mentorReminder2SentAt: ago(0) }), NOW)).toBe('none');
  });

  it('atlanan gün: 8. günde 1. hatırlatma hiç gitmediyse yalnız 2. gider', () => {
    expect(computeMentorReminderStage(state({ createdAt: ago(8) }), NOW)).toBe('reminder2');
  });

  it('cron penceresi: 14 günden eski talebe e-posta gitmez', () => {
    expect(computeMentorReminderStage(state({ createdAt: ago(MENTOR_REMINDER_CONFIG.maxCronAgeDays + 0.1) }), NOW)).toBe('none');
    expect(computeMentorReminderStage(state({ createdAt: ago(MENTOR_REMINDER_CONFIG.maxCronAgeDays - 0.1) }), NOW)).toBe('escalate');
  });
});

describe('daysWaiting', () => {
  it('tam gün sayısını aşağı yuvarlar', () => {
    expect(daysWaiting(ago(10.7), NOW)).toBe(10);
    expect(daysWaiting(ago(0.2), NOW)).toBe(0);
  });
});
