import { describe, it, expect } from 'vitest';
import { isConfirmedHeld, isConfirmationPending, canReportNotHeld } from '../src/services/meetingConfirmation.js';
import { classifyCancellation, NOT_HELD_NOTE } from '../src/services/meetingNotes.js';

const DAY = 24 * 60 * 60 * 1000;

describe('meetingConfirmation', () => {
  it('COMPLETED + en az bir değerlendirme = teyitli yapıldı', () => {
    expect(isConfirmedHeld({ status: 'COMPLETED', checkInCount: 1 })).toBe(true);
    expect(isConfirmedHeld({ status: 'COMPLETED', checkInCount: 0 })).toBe(false);
    expect(isConfirmedHeld({ status: 'CANCELLED', checkInCount: 2 })).toBe(false);
  });
  it('teyit bekliyor yalnız COMPLETED + değerlendirmesiz', () => {
    expect(isConfirmationPending({ status: 'COMPLETED', checkInCount: 0 })).toBe(true);
    expect(isConfirmationPending({ status: 'SCHEDULED', checkInCount: 0 })).toBe(false);
  });
  it('"yapılmadı" bildirimi 14 gün içinde açık', () => {
    const now = new Date();
    expect(canReportNotHeld({ status: 'COMPLETED', checkInCount: 0, endsAt: new Date(now.getTime() - 13 * DAY) }, now)).toBe(true);
    expect(canReportNotHeld({ status: 'COMPLETED', checkInCount: 0, endsAt: new Date(now.getTime() - 15 * DAY) }, now)).toBe(false);
  });
  it('NOT_HELD_NOTE → not_happened (saatten bağımsız)', () => {
    const endsAt = new Date(Date.now() + DAY);
    expect(classifyCancellation({ status: 'CANCELLED', notes: NOT_HELD_NOTE, endsAt, updatedAt: new Date() })).toBe('not_happened');
  });
});
