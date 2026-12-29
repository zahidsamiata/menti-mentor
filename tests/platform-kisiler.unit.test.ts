/** Platform "Kişiler" / "Karşılaştırma" / "Son hareketler" — saf kurallar. */
import { describe, it, expect } from 'vitest';
import {
  computePersonStep, foldForSearch, isStuck, matchesPersonQuery, type PersonFacts,
} from '../src/services/platformPeople.service.js';
import { summarizeSatisfaction } from '../src/services/platformComparison.service.js';
import { mergeActivity } from '../src/services/platformActivity.service.js';

const JOINED = new Date('2026-12-01T00:00:00Z');
const LATER = new Date('2026-12-05T00:00:00Z');

const facts = (overrides: Partial<PersonFacts> = {}): PersonFacts => ({
  isActive: true, approvalStatus: 'APPROVED', role: 'MENTI', createdAt: JOINED, personalityDone: true,
  hasAvailability: false, meetingsHeld: 0, plannedMeetingAt: null, unconfirmedMeetingAt: null,
  oldestWaitingAt: null, hasPendingMeeting: false, repliedConversationAt: null, ...overrides,
});

describe('computePersonStep', () => {
  it.each([
    ['reddedilen askıdan önce gelir', { approvalStatus: 'REJECTED', isActive: false }, 'REJECTED'],
    ['askıda', { isActive: false }, 'SUSPENDED'],
    ['üyeliği yok', { role: null }, 'NO_MEMBERSHIP'],
    ['onay bekliyor', { approvalStatus: 'PENDING', personalityDone: false }, 'WAITING_APPROVAL'],
    ['yönetici', { role: 'ADMIN', personalityDone: false }, 'ADMIN'],
    ['testi bitirmedi', { personalityDone: false }, 'TEST_PENDING'],
    ['menti talep göndermedi', {}, 'NO_REQUEST'],
    ['menti yanıt bekliyor', { oldestWaitingAt: LATER }, 'WAITING_REPLY'],
    ['bir mentör yanıtladıysa beklemede sayılmaz', { oldestWaitingAt: LATER, repliedConversationAt: LATER }, 'NO_MEETING_YET'],
    ['yanıt aldı ama görüşme talebi bekliyor', { oldestWaitingAt: LATER, hasPendingMeeting: true, repliedConversationAt: LATER }, 'WAITING_REPLY'],
    ['görüşmesi planlı', { plannedMeetingAt: LATER, meetingsHeld: 1 }, 'MEETING_PLANNED'],
    ['görüşme teyitsiz', { unconfirmedMeetingAt: LATER }, 'MEETING_UNCONFIRMED'],
    ['görüştü', { meetingsHeld: 1, unconfirmedMeetingAt: LATER }, 'MET'],
    ['mentörün yanıt borcu geçmiş görüşmeden önce gelir', { role: 'MENTOR', oldestWaitingAt: LATER, meetingsHeld: 2 }, 'REPLY_OWED'],
    ['mentör saat açmadı', { role: 'MENTOR' }, 'NO_AVAILABILITY'],
    ['mentör talep bekliyor', { role: 'MENTOR', hasAvailability: true }, 'WAITING_REQUEST'],
  ] as const)('%s', (_name, overrides, expected) => {
    expect(computePersonStep(facts(overrides)).step).toBe(expected);
  });

  it('bekleme süresi adımın kendi başlangıcından sayılır', () => {
    expect(computePersonStep(facts()).since).toEqual(JOINED);
    expect(computePersonStep(facts({ oldestWaitingAt: LATER })).since).toEqual(LATER);
  });
});

describe('isStuck', () => {
  it('üçüncü günde başlar; beklenen durumlar hiç takılı sayılmaz', () => {
    expect(isStuck('NO_REQUEST', 2)).toBe(false);
    expect(isStuck('NO_REQUEST', 3)).toBe(true);
    expect(isStuck('WAITING_REQUEST', 30)).toBe(false);
    expect(isStuck('SUSPENDED', null)).toBe(false);
  });
});

describe('arama eşleşmesi', () => {
  it('Türkçe büyük/küçük harf ve işaret farkı aramayı bozmaz', () => {
    expect(foldForSearch('IŞIK')).toBe(foldForSearch('ışık'));
    expect(foldForSearch('İĞÜÖÇ')).toBe('iguoc');
    expect(matchesPersonQuery({ fullName: 'Deneme IŞIK', email: 'a@b.co' }, 'isik')).toBe(true);
  });

  it('e-posta yalnız TAM yazılınca bulur', () => {
    const person = { fullName: 'Deneme Kişi', email: 'Gizli.Adres@ornek.test' };
    expect(matchesPersonQuery(person, 'gizli.adres@ornek.test')).toBe(true);
    expect(matchesPersonQuery(person, 'gizli')).toBe(false);
    expect(matchesPersonQuery(person, 'ornek.test')).toBe(false);
  });
});

describe('summarizeSatisfaction', () => {
  const rating = (userId: string, overallRating: number) => ({ userId, overallRating });
  it('üçten az KİŞİ varsa puan gizlenir, yanıt sayısı çok olsa da', () => {
    expect(summarizeSatisfaction([rating('a', 1), rating('a', 1), rating('a', 2), rating('b', 5)]))
      .toEqual({ average: null, responses: 0, suppressed: true });
  });
  it('üç kişiden itibaren ortalama; hiç yanıt yoksa gizleme değil boş', () => {
    expect(summarizeSatisfaction([rating('a', 5), rating('b', 4), rating('c', 4)]))
      .toEqual({ average: 4.3, responses: 3, suppressed: false });
    expect(summarizeSatisfaction([])).toEqual({ average: null, responses: 0, suppressed: false });
  });
});

describe('mergeActivity', () => {
  it('en yeni önce, sınırlı uzunlukta', () => {
    const merged = mergeActivity([[{ id: 'a', at: JOINED }], [{ id: 'c', at: LATER }, { id: 'b', at: LATER }]], 2);
    expect(merged.map((m) => m.id)).toEqual(['b', 'c']);
  });
});
