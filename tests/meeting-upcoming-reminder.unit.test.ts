/**
 * HATIRLATMA — yaklaşan görüşme e-postası (DB'siz, sahte prisma + sahte e-posta).
 *
 * Kapsam:
 *  - ~24 saat ve ~1 saat pencereleri doğru sorgulanır (yalnız SCHEDULED, işaretsiz).
 *  - Önce işaret atomik alınır; başka koşu aldıysa (count 0) e-posta gitmez (çift gönderim yok).
 *  - Hiçbir tarafa e-posta gitmezse işaret geri alınır (SMTP yoksa hatırlatma yakılmaz).
 *  - Bir taraf giderse işaret kalır; taraflardan biri pasifse, kurum dondurulmuşsa ya da çift engelliyse gitmez.
 *  - E-posta içeriği: Türkiye saati, karşı tarafın adı, biçim, güvenli bağlantı; telefon yok.
 *
 * Tek başına koşum: npx vitest run tests/meeting-upcoming-reminder.unit.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { reminderMock, prismaMock } = vi.hoisted(() => ({
  reminderMock: vi.fn(),
  prismaMock: {
    systemLog: { create: vi.fn().mockResolvedValue({}) },
    meeting: { findMany: vi.fn(), updateMany: vi.fn() },
  },
}));

vi.mock('../src/db.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/emailService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/emailService.js')>();
  return { ...actual, sendUpcomingMeetingReminderEmail: reminderMock };
});

import { runUpcomingMeetingReminderCron, MEETING_REMINDER_WINDOWS } from '../src/services/meetingReminder.js';
import { buildMeetingWhereLine } from '../src/services/emailService.js';

const NOW = new Date('2026-12-20T09:00:00Z');

function upcoming(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    startsAt: new Date(NOW.getTime() + 22 * 60 * 60 * 1000),
    format: 'ONLINE',
    locationUrl: 'https://meet.example.com/abc',
    locationText: null,
    mentorUserId: `${id}-mentor`,
    mentiUserId: `${id}-menti`,
    tenant: { blockedPairs: null },
    mentor: { email: `${id}-mentor@example.com`, fullName: 'Örnek Mentör' },
    menti: { email: `${id}-menti@example.com`, fullName: 'Örnek Menti' },
    ...overrides,
  };
}

beforeEach(() => {
  reminderMock.mockReset();
  prismaMock.meeting.findMany.mockReset();
  prismaMock.meeting.updateMany.mockReset();
  prismaMock.meeting.updateMany.mockResolvedValue({ count: 1 });
});

describe('runUpcomingMeetingReminderCron', () => {
  it('24 saat penceresini SCHEDULED + işaretsiz görüşmelerle sorgular, iki tarafa gönderir', async () => {
    prismaMock.meeting.findMany.mockResolvedValueOnce([upcoming('m1')]).mockResolvedValueOnce([]);
    reminderMock.mockResolvedValue(true);

    await expect(runUpcomingMeetingReminderCron(NOW)).resolves.toEqual({ day: 1, hour: 0 });

    const dayQuery = prismaMock.meeting.findMany.mock.calls[0]?.[0] as { where: Record<string, unknown> };
    expect(dayQuery.where).toEqual({
      status: 'SCHEDULED',
      startsAt: {
        gte: new Date(NOW.getTime() + MEETING_REMINDER_WINDOWS.DAY.minLeadMs),
        lte: new Date(NOW.getTime() + MEETING_REMINDER_WINDOWS.DAY.maxLeadMs),
      },
      reminder24hSentAt: null,
      tenant: { isActive: true },
      mentor: { isActive: true },
      menti: { isActive: true },
    });
    const hourQuery = prismaMock.meeting.findMany.mock.calls[1]?.[0] as { where: Record<string, unknown> };
    expect(hourQuery.where).toMatchObject({ status: 'SCHEDULED', reminder1hSentAt: null });

    expect(prismaMock.meeting.updateMany).toHaveBeenCalledWith({
      where: { id: 'm1', status: 'SCHEDULED', reminder24hSentAt: null },
      data: { reminder24hSentAt: NOW },
    });
    expect(reminderMock).toHaveBeenCalledTimes(2);
    expect(reminderMock).toHaveBeenCalledWith(expect.objectContaining({
      toEmail: 'm1-mentor@example.com', otherPartyName: 'Örnek Menti', kind: 'DAY',
    }));
    expect(reminderMock).toHaveBeenCalledWith(expect.objectContaining({
      toEmail: 'm1-menti@example.com', otherPartyName: 'Örnek Mentör', kind: 'DAY',
    }));
  });

  it('negatif: işaret başka koşu tarafından alındıysa e-posta gitmez (çift gönderim yok)', async () => {
    prismaMock.meeting.findMany.mockResolvedValueOnce([upcoming('m2')]).mockResolvedValueOnce([]);
    prismaMock.meeting.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(runUpcomingMeetingReminderCron(NOW)).resolves.toEqual({ day: 0, hour: 0 });
    expect(reminderMock).not.toHaveBeenCalled();
  });

  it('negatif: hiçbir tarafa gitmezse işaret geri alınır ve sayılmaz', async () => {
    prismaMock.meeting.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([upcoming('m3')]);
    reminderMock.mockResolvedValue(false);

    await expect(runUpcomingMeetingReminderCron(NOW)).resolves.toEqual({ day: 0, hour: 0 });
    expect(prismaMock.meeting.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'm3' },
      data: { reminder1hSentAt: null },
    });
  });

  it('gönderim fırlatırsa da işaret geri alınır', async () => {
    prismaMock.meeting.findMany.mockResolvedValueOnce([upcoming('m4')]).mockResolvedValueOnce([]);
    reminderMock.mockRejectedValue(new Error('SMTP down'));

    await expect(runUpcomingMeetingReminderCron(NOW)).resolves.toEqual({ day: 0, hour: 0 });
    expect(prismaMock.meeting.updateMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.meeting.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'm4' },
      data: { reminder24hSentAt: null },
    });
  });

  it('yalnız bir tarafa gidebildiyse işaret kalır', async () => {
    prismaMock.meeting.findMany.mockResolvedValueOnce([upcoming('m5')]).mockResolvedValueOnce([]);
    reminderMock.mockImplementation(async (a: { toEmail: string }) => a.toEmail === 'm5-mentor@example.com');

    await expect(runUpcomingMeetingReminderCron(NOW)).resolves.toEqual({ day: 1, hour: 0 });
    expect(prismaMock.meeting.updateMany).toHaveBeenCalledTimes(1); // geri alma yok
  });

  it('negatif: engellenmiş çifte gitmez, işaret alınmaz', async () => {
    prismaMock.meeting.findMany
      .mockResolvedValueOnce([upcoming('m6', { tenant: { blockedPairs: [{ fromUserId: 'm6-menti', toUserId: 'm6-mentor' }] } })])
      .mockResolvedValueOnce([]);
    await expect(runUpcomingMeetingReminderCron(NOW)).resolves.toEqual({ day: 0, hour: 0 });
    expect(reminderMock).not.toHaveBeenCalled();
    expect(prismaMock.meeting.updateMany).not.toHaveBeenCalled();
  });

  it('DB hatası cron\'u düşürmez', async () => {
    prismaMock.meeting.findMany.mockRejectedValue(new Error('db down'));
    await expect(runUpcomingMeetingReminderCron(NOW)).resolves.toEqual({ day: 0, hour: 0 });
  });
});

describe('buildMeetingWhereLine — e-postadaki "nerede" satırı', () => {
  it('çevrim içi https bağlantısı link olur (HTML kaçırılmış)', () => {
    const line = buildMeetingWhereLine({ format: 'ONLINE', locationUrl: 'https://meet.example.com/a?x=1&y=2', locationText: null });
    expect(line).toContain('href="https://meet.example.com/a?x=1&amp;y=2"');
  });

  it('negatif: http(s) olmayan şema link olmaz', () => {
    const line = buildMeetingWhereLine({ format: 'ONLINE', locationUrl: 'javascript:alert(1)', locationText: null });
    expect(line).not.toContain('href');
    expect(line).not.toContain('javascript');
  });

  it('yüz yüze adres metni kaçırılarak yazılır', () => {
    const line = buildMeetingWhereLine({ format: 'IN_PERSON', locationUrl: null, locationText: '<b>Kafe</b>' });
    expect(line).toBe('Adres: &lt;b&gt;Kafe&lt;/b&gt;');
  });

  it('telefon görüşmesinde numara e-postaya girmez', () => {
    const line = buildMeetingWhereLine({ format: 'PHONE', locationUrl: null, locationText: null });
    expect(line).toBe('Ayrıntılar için Görüşmelerim sayfasına bakın.');
  });
});
