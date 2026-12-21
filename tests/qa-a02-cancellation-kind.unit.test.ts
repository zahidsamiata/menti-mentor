/**
 * QA A-02 — iptal edilmiş görüşmenin nedeni (kategori) — saf fonksiyon, DB yok.
 * Menti "Gerçekleşmedi" yerine ret / otomatik ret / iptal / hesap kapandı ayrımını görür.
 */
import { describe, it, expect } from 'vitest';
import {
  ACCOUNT_CLOSED_NOTE,
  AUTO_DECLINED_NOTE,
  EXPIRED_PENDING_NOTE,
  MENTI_BOOKED_ELSEWHERE_NOTE,
  buildCancelNote,
  classifyCancellation,
  classifyMenteeUpdate,
} from '../src/services/meetingNotes.js';

const HOUR = 3600_000;
const endsAt = new Date('2027-01-10T10:00:00Z');
const before = new Date(endsAt.getTime() - 5 * HOUR);
const after  = new Date(endsAt.getTime() + HOUR);
const cancelled = (notes: string | null, updatedAt = before) =>
  classifyCancellation({ status: 'CANCELLED', notes, endsAt, updatedAt });

describe('classifyCancellation', () => {
  it('iptal edilmemiş görüşmede null', () => {
    expect(classifyCancellation({ status: 'SCHEDULED', notes: null, endsAt, updatedAt: before })).toBeNull();
  });
  it('mentör reddi (gerekçeli ya da gerekçesiz) → declined', () => {
    expect(cancelled(null)).toBe('declined');
    expect(cancelled('uygun değilim')).toBe('declined');
  });
  it('menti aynı saatte başka mentörle kesinleştirdi → cancelled_by_menti; mentiye bildirim yok', () => {
    expect(cancelled(MENTI_BOOKED_ELSEWHERE_NOTE)).toBe('cancelled_by_menti');
    expect(classifyMenteeUpdate({ status: 'CANCELLED', notes: MENTI_BOOKED_ELSEWHERE_NOTE, endsAt, updatedAt: before })).toBeNull();
  });
  it('aynı saat için başka talep onaylandı → auto_declined', () => {
    expect(cancelled(AUTO_DECLINED_NOTE)).toBe('auto_declined');
  });
  it('iptal eden taraf ayrılır', () => {
    expect(cancelled(buildCancelNote('mentör', 'hasta'))).toBe('cancelled_by_mentor');
    expect(cancelled(buildCancelNote('menti'))).toBe('cancelled_by_menti');
  });
  it('süre, hesap kapama ve sonradan "gerçekleşmedi"', () => {
    expect(cancelled(EXPIRED_PENDING_NOTE, after)).toBe('expired');
    expect(cancelled(ACCOUNT_CLOSED_NOTE)).toBe('account_closed');
    expect(cancelled('olmadı', after)).toBe('not_happened');
  });
  it('hesap kapama mentiye "iptal" olarak bildirilir (ret değil)', () => {
    expect(classifyMenteeUpdate({ status: 'CANCELLED', notes: ACCOUNT_CLOSED_NOTE, endsAt, updatedAt: before })).toBe('cancelled');
  });
});
