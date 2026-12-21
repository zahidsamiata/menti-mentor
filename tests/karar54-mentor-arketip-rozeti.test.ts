/**
 * KARAR-54 (54.1 A) — menti mentör kartında mentörün arketip ADINI rozet olarak görür. Yanıtta
 * yalnız arketip KODU (M1-M4) döner; ham OCEAN puanı dönmez (KARAR-60 A). Big Five kapalıyken
 * (DISC) alan null — "menti mentörün DISC tipini görmez" kuralı orada aynen geçerli.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { config } from '../src/config.js';

const ORIGINAL_FLAG = config.features.bigFiveTestEnabled;
const setBigFive = (on: boolean) => { (config.features as { bigFiveTestEnabled: boolean }).bigFiveTestEnabled = on; };

type Item = { mentorId: string; archetype: string | null } & Record<string, unknown>;

describe('KARAR-54: mentör kartında arketip rozeti', () => {
  let http: TestAgent;
  let tenantId: string;
  let mentor: Awaited<ReturnType<typeof createMentor>>;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenantId = (await createTenant()).id;
    mentor = await createMentor(tenantId);
    await testPrisma.user.update({
      where: { id: mentor.id },
      data: { bigFiveProfile: { o: 61, c: 52, e: 50, a: 47, n: 44, answered: 5 } },
    });
  });
  afterEach(() => setBigFive(ORIGINAL_FLAG));

  async function itemFor(): Promise<Item | undefined> {
    const menti = await createMenti(tenantId);
    const { accessToken } = await loginAs(http, menti.email, menti.rawPassword);
    const res = await http.get(`/api/mentis/${menti.id}/mentor-matches`).set(tenantHeaders(tenantId, accessToken)).expect(200);
    return (res.body as { items: Item[] }).items.find((m) => m.mentorId === mentor.id);
  }

  it('Big Five açık: arketip kodu döner (M1-M4), ham puan dönmez', async () => {
    setBigFive(true);
    const item = await itemFor();
    expect(item?.archetype).toMatch(/^M[1-4]$/);
    expect(JSON.stringify(item)).not.toContain('bigFiveProfile');
    expect(JSON.stringify(item)).not.toContain('"o":');
  });

  it('Big Five kapalı (DISC): arketip null', async () => {
    setBigFive(false);
    const item = await itemFor();
    expect(item).toBeDefined();
    expect(item?.archetype).toBeNull();
  });
});
