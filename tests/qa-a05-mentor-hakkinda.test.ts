/**
 * QA A-05 — menti, talep göndermeden önce mentörün tanıtımını (Hakkımda / Uzmanlık /
 * Kimler benimle görüşmeli) görebilir. Yalnız bu üç alan (+ KARAR-2 A serbest bağlantı) döner; e-posta, kişilik verisi YOK.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';

describe('QA A-05 mentör kartı "Hakkında"', () => {
  beforeEach(async () => { await cleanDb(); });

  it('aynı kurumdaki mentörün tanıtım metinleri yalnız `about` içinde döner', async () => {
    const tenant = await createTenant();
    const menti = await createMenti(tenant.id);
    const mentor = await createMentor(tenant.id);
    await testPrisma.user.update({
      where: { id: mentor.id },
      data: { bioSummary: 'On yıllık yazılım deneyimi.', expertiseDetails: 'Kariyer planlama', targetAudience: null },
    });
    const http = agent();
    const { accessToken } = await loginAs(http, menti.email, menti.rawPassword);
    const res = await http.get(`/api/mentis/${menti.id}/mentor-matches`)
      .set(tenantHeaders(tenant.id, accessToken)).expect(200);
    const item = (res.body as { items: Array<Record<string, unknown>> }).items.find((m) => m['mentorId'] === mentor.id);
    expect(item).toBeDefined();
    expect(item!['about']).toEqual({
      bioSummary: 'On yıllık yazılım deneyimi.', expertiseDetails: 'Kariyer planlama', targetAudience: null,
      websiteUrl: null, // KARAR-2 A — bağlantı girilmemiş
    });
    expect(item).not.toHaveProperty('email');
    expect(item).not.toHaveProperty('bioSummary');
  });
});
