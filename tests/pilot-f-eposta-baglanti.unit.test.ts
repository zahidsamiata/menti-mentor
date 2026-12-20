/**
 * PILOT-F — "sisteme giriş yapın" diyen e-postalar artık ilgili sayfaya bağlantı verir
 * (kök adres çalışma anındaki FRONTEND_URL) ve görüşme saatinin Türkiye saati olduğu yazılır.
 * /health commit alanı Dockerfile'ın 'unknown' varsayılanına takılmaz.
 * DB'siz birim testi (algorithm-adjustment-email-nps.unit.test.ts deseni).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn().mockResolvedValue({}) }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail, verify: vi.fn() }) },
  createTransport: () => ({ sendMail, verify: vi.fn() }),
}));
vi.mock('../src/config.js', () => ({
  config: {
    email: { smtpHost: 'smtp.x', smtpPort: 587, smtpSecure: false, smtpUser: 'u', smtpPass: 'p', from: 'noreply@x.org' },
    frontendBaseUrl: 'https://app.example.org/',
    nodeEnv: 'test',
  },
}));
vi.mock('../src/services/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/db.js', () => ({ prisma: {} }));
vi.mock('../src/services/cronScheduler.js', () => ({ isCronEnabled: () => false }));

import * as email from '../src/services/emailService.js';
import { resolveBuildCommit } from '../src/services/health.js';

const TO = 'alici@ornek.org';
const EVIL = '<script>x</script>';
const DATE = new Date('2026-09-25T10:00:00Z');
const lastHtml = () => (sendMail.mock.calls.at(-1)![0] as { html: string }).html;

beforeEach(() => sendMail.mockClear());

describe('PILOT-F: e-posta eylem bağlantıları', () => {
  it('buildAppUrl sondaki eğik çizgiyi tekrarlamaz', () => {
    expect(email.buildAppUrl('/login')).toBe('https://app.example.org/login');
  });

  it('görüşme talebi: mentör paneline bağlantı + Türkiye saati + ad kaçırılır', async () => {
    await email.sendMeetingRequestEmail({ toEmail: TO, mentorName: 'Mentör', mentiName: EVIL, scheduledAt: DATE });
    const html = lastHtml();
    expect(html).toContain('href="https://app.example.org/mentor"');
    expect(html).toContain('(Türkiye saati)');
    expect(html).toContain('13:00');
    expect(html).not.toContain('<script>');
  });

  it('geri bildirim hatırlatması: ilgili görüşmenin değerlendirme sayfasına gider', async () => {
    await email.sendFeedbackReminderEmail({ toEmail: TO, recipientName: EVIL, meetingId: 'm 1&x', scheduledAt: DATE });
    const html = lastHtml();
    expect(html).toContain('href="https://app.example.org/meeting-checkin?meetingId=m%201%26x"');
    expect(html).toContain('(Türkiye saati)');
    expect(html).not.toContain('<script>');
  });

  it('kayıt onayı: giriş sayfasına bağlantı; red e-postasında bağlantı yok', async () => {
    await email.sendUserApprovalNotification({ toEmail: TO, userName: 'Kişi', approved: true });
    expect(lastHtml()).toContain('href="https://app.example.org/login"');
    await email.sendUserApprovalNotification({ toEmail: TO, userName: 'Kişi', approved: false, rejectionReason: EVIL });
    expect(lastHtml()).not.toContain('href=');
    expect(lastHtml()).not.toContain('<script>');
  });

  it('yöneticiye yeni kayıt bildirimi: onay sayfasına bağlantı', async () => {
    await email.sendAdminNewUserNotification({ toEmail: TO, adminName: 'Yönetici', newUserFullName: EVIL, newUserRole: 'MENTI', tenantName: 'Kurum' });
    expect(lastHtml()).toContain('href="https://app.example.org/admin/approvals"');
    expect(lastHtml()).not.toContain('<script>');
  });
});

describe('PILOT-F: /health commit kaynağı', () => {
  it('GIT_SHA doluysa onu döner', () => {
    expect(resolveBuildCommit({ GIT_SHA: 'abc123', SOURCE_COMMIT: 'zzz' })).toBe('abc123');
  });
  it("GIT_SHA 'unknown' ya da boşsa sıradaki kaynağa geçer", () => {
    expect(resolveBuildCommit({ GIT_SHA: 'unknown', GIT_COMMIT: '', SOURCE_COMMIT: 'def456' })).toBe('def456');
    expect(resolveBuildCommit({ GIT_SHA: 'unknown', GIT_COMMIT: 'c0ffee' })).toBe('c0ffee');
  });
  it("hiçbiri yoksa 'unknown'", () => {
    expect(resolveBuildCommit({})).toBe('unknown');
  });
});
