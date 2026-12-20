/**
 * GUV-2 · OAuth tarayıcı bağlama — HTTP uçtan uca (gerçek Express çerez başlıkları + test DB).
 *
 * Başlangıç ucunun yazdığı `Set-Cookie` başlığı gerçek biçimiyle okunur, dönüş ucuna aynı
 * tarayıcı gibi (çerezle) ya da başka tarayıcı gibi (çerezsiz / başka çerezle) gidilir.
 * Yalnız sağlayıcının ağ çağrısı (kod → profil) sahtedir.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import supertest from 'supertest';
import express from 'express';
import authRoutes from '../src/routes/authRoutes.js';
import { config } from '../src/config.js';
import { GoogleOAuthProvider } from '../src/services/oauth/googleProvider.js';
import { OAUTH_BINDING_COOKIE_NAME } from '../src/utils/authCookies.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant } from './helpers/factories.js';
import type { Tenant } from '@prisma/client';

const app = express();
app.use('/api/auth', authRoutes);

const CALLBACK_PATH = new URL(config.oauth.google.redirectUri).pathname;

async function start(tenant: Tenant) {
  const res = await supertest(app)
    .get('/api/auth/google')
    .query({ tenantSlug: tenant.slug, role: 'MENTI', consent: '1' });
  expect(res.status).toBe(302);
  const setCookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const bindingCookie = setCookies.find((c) => c.startsWith(`${OAUTH_BINDING_COOKIE_NAME}=`));
  const state = new URL(res.headers['location'] as string).searchParams.get('state')!;
  return { bindingCookie: bindingCookie!, cookiePair: bindingCookie!.split(';')[0]!, state };
}

function callback(state: string, cookie?: string) {
  const req = supertest(app).get('/api/auth/google/callback').query({ code: 'kod', state });
  return cookie ? req.set('Cookie', cookie) : req;
}

function errorOf(location: string): string | null {
  return new URL(location).searchParams.get('error');
}

describe('GUV-2 · OAuth akışı başlatan tarayıcıya bağlı (HTTP)', () => {
  let tenant: Tenant;
  let email: string;
  const originalClientId = config.oauth.google.clientId;

  beforeEach(async () => {
    await cleanDb();
    tenant = await createTenant();
    email = `guv2-${Date.now()}@test.local`;
    config.oauth.google.clientId = 'test-client';
    vi.spyOn(GoogleOAuthProvider.prototype, 'exchangeCodeForProfile').mockResolvedValue({
      providerUserId: `g-${Date.now()}`,
      email,
      fullName: 'Bağlama Deneme',
      provider: 'GOOGLE',
    });
  });

  afterEach(() => {
    config.oauth.google.clientId = originalClientId;
    vi.restoreAllMocks();
  });

  it('başlangıç: bağlama çerezi HttpOnly, SameSite=Lax, yalnız dönüş yolunda', async () => {
    const { bindingCookie } = await start(tenant);
    expect(bindingCookie).toMatch(/HttpOnly/i);
    expect(bindingCookie).toMatch(/SameSite=Lax/i);
    expect(bindingCookie).toContain(`Path=${CALLBACK_PATH}`);
  });

  it('çerezsiz dönüş (başka tarayıcı) → GECERSIZ_STATE, hesap açılmaz', async () => {
    const { state } = await start(tenant);
    const res = await callback(state);
    expect(res.status).toBe(302);
    expect(errorOf(res.headers['location'] as string)).toBe('GECERSIZ_STATE');
    expect(await testPrisma.user.count({ where: { email } })).toBe(0);
  });

  it('başka akışın çereziyle dönüş → GECERSIZ_STATE, hesap açılmaz', async () => {
    const victim = await start(tenant);
    const attacker = await start(tenant);
    const res = await callback(attacker.state, victim.cookiePair);
    expect(errorOf(res.headers['location'] as string)).toBe('GECERSIZ_STATE');
    expect(await testPrisma.user.count({ where: { email } })).toBe(0);
  });

  it('aynı tarayıcı (eşleşen çerez) → hesap açılır, oturum çerezi kurulur, bağlama çerezi silinir', async () => {
    const { state, cookiePair } = await start(tenant);
    const res = await callback(state, cookiePair);
    expect(errorOf(res.headers['location'] as string)).toBeNull();
    const setCookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(setCookies.some((c) => c.startsWith('mm_refresh='))).toBe(true);
    const cleared = setCookies.find((c) => c.startsWith(`${OAUTH_BINDING_COOKIE_NAME}=`));
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(await testPrisma.user.count({ where: { email } })).toBe(1);
  });
});
