/** U-12C — kişiye özel davet saf kararları (DB'siz). */
import { describe, it, expect } from 'vitest';
import { isInvitationLinkUsable, normalizeInviteEmail, personalInviteEmailMatches } from '../src/services/invitationToken.js';
import { invitationLinkStatus } from '../src/controllers/selfServeController.js';

describe('U-12C personalInviteEmailMatches', () => {
  it('toplu bağlantı (email null) her e-postaya açık', () => {
    expect(personalInviteEmailMatches(null, 'kim@ornek.com')).toBe(true);
  });
  it('kişiye özel: büyük/küçük harf ve baş/son boşluk farkı önemsiz', () => {
    expect(personalInviteEmailMatches('davetli@ornek.com', '  Davetli@Ornek.COM ')).toBe(true);
  });
  it('kişiye özel: farklı adres eşleşmez (alt adres / benzer alan adı dahil)', () => {
    expect(personalInviteEmailMatches('davetli@ornek.com', 'davetli+x@ornek.com')).toBe(false);
    expect(personalInviteEmailMatches('davetli@ornek.com', 'davetli@ornek.com.tr')).toBe(false);
    expect(personalInviteEmailMatches('davetli@ornek.com', '')).toBe(false);
  });
  it('normalizeInviteEmail', () => {
    expect(normalizeInviteEmail(' A@B.Com ')).toBe('a@b.com');
  });
});

describe('U-12C isInvitationLinkUsable (tek kullanım + süre)', () => {
  const now = new Date('2026-12-21T10:00:00Z');
  const base = { tenantId: 't1', revokedAt: null, usedAt: null, expiresAt: new Date('2026-12-28T10:00:00Z') };
  it('kullanılmamış, süresi içinde → geçerli', () => {
    expect(isInvitationLinkUsable({ tenantId: 't1', lid: 'l1' }, base, now)).toBe(true);
  });
  it('kullanılmış → geçersiz', () => {
    expect(isInvitationLinkUsable({ tenantId: 't1', lid: 'l1' }, { ...base, usedAt: now }, now)).toBe(false);
  });
  it('kayıttaki süre dolmuş → geçersiz', () => {
    expect(isInvitationLinkUsable({ tenantId: 't1', lid: 'l1' }, { ...base, expiresAt: now }, now)).toBe(false);
  });
});

describe('U-12C invitationLinkStatus', () => {
  const nowMs = Date.parse('2026-12-21T10:00:00Z');
  const future = new Date(nowMs + 1000);
  const past = new Date(nowMs - 1000);
  it('öncelik: iptal > kullanıldı > süresi doldu > geçerli', () => {
    expect(invitationLinkStatus({ revokedAt: past, usedAt: past, expiresAt: past }, nowMs)).toBe('REVOKED');
    expect(invitationLinkStatus({ revokedAt: null, usedAt: past, expiresAt: past }, nowMs)).toBe('USED');
    expect(invitationLinkStatus({ revokedAt: null, usedAt: null, expiresAt: past }, nowMs)).toBe('EXPIRED');
    expect(invitationLinkStatus({ revokedAt: null, usedAt: null, expiresAt: future }, nowMs)).toBe('ACTIVE');
  });
});
