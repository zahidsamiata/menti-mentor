/**
 * PN-19 — Big Five bayrağı varsayılan AÇIK; canlıda yalnız BIG_FIVE_TEST_ENABLED=false kapatır.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

async function loadFlag(raw: string | undefined): Promise<boolean> {
  vi.stubEnv('JWT_SECRET', 'test-secret-min-32-chars-for-testing-only!!');
  if (raw === undefined) vi.stubEnv('BIG_FIVE_TEST_ENABLED', undefined as unknown as string);
  else vi.stubEnv('BIG_FIVE_TEST_ENABLED', raw);
  vi.resetModules();
  const { config } = await import('../src/config.js');
  return config.features.bigFiveTestEnabled;
}

describe('BIG_FIVE_TEST_ENABLED', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('tanımsızsa AÇIK (varsayılan)', async () => {
    expect(await loadFlag(undefined)).toBe(true);
  });

  it('true / boş / başka değer → AÇIK', async () => {
    for (const raw of ['true', '', '1', 'TRUE']) expect(await loadFlag(raw)).toBe(true);
  });

  it('yalnız tam "false" KAPATIR (canlıda kapatma anahtarı)', async () => {
    expect(await loadFlag('false')).toBe(false);
  });
});
