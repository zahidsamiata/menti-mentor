/**
 * PILOT-E — görüşme not biçimi + menti güncelleme sınıflandırması (saf fonksiyon, DB yok).
 */
import { describe, it, expect } from 'vitest';
import {
  EXPIRED_PENDING_NOTE,
  buildCancelNote,
  classifyMenteeUpdate,
} from '../src/services/meetingNotes.js';

const HOUR = 3600_000;
const endsAt = new Date('2027-01-10T10:00:00Z');
const before = new Date(endsAt.getTime() - 5 * HOUR);
const after  = new Date(endsAt.getTime() + HOUR);

describe('buildCancelNote', () => {
  it('gerekçeli ve gerekçesiz biçim', () => {
    expect(buildCancelNote('mentör', 'hasta')).toBe('İptal (mentör): hasta');
    expect(buildCancelNote('menti')).toBe('İptal edildi (menti).');
  });
});

describe('classifyMenteeUpdate', () => {
  const base = { endsAt, updatedAt: before };
  it('SCHEDULED → approved', () => {
    expect(classifyMenteeUpdate({ ...base, status: 'SCHEDULED', notes: null })).toBe('approved');
  });
  it('süre notu → expired', () => {
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: EXPIRED_PENDING_NOTE, updatedAt: after })).toBe('expired');
  });
  it('mentör iptali → cancelled; menti kendi iptali → null', () => {
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: buildCancelNote('mentör', 'x') })).toBe('cancelled');
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: buildCancelNote('mentör') })).toBe('cancelled');
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: buildCancelNote('menti') })).toBeNull();
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: buildCancelNote('menti', 'y') })).toBeNull();
  });
  it('görüşme bitmeden CANCELLED (gerekçeli/gerekçesiz) → declined', () => {
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: null })).toBe('declined');
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: 'yoğunum' })).toBe('declined');
  });
  it('görüşme bittikten sonra CANCELLED ("gerçekleşmedi") → null', () => {
    expect(classifyMenteeUpdate({ ...base, status: 'CANCELLED', notes: 'gelmedi', updatedAt: after })).toBeNull();
  });
  it('diğer statüler → null', () => {
    expect(classifyMenteeUpdate({ ...base, status: 'COMPLETED', notes: null })).toBeNull();
    expect(classifyMenteeUpdate({ ...base, status: 'PENDING', notes: null })).toBeNull();
  });
});
