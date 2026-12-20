/**
 * GUV-2 · OAuth akışı başlatan tarayıcıya bağlanır (giriş CSRF'i) — DB'siz birim.
 *
 * Eski açık: imzalı state hiçbir tarayıcıya bağlı değildi. Saldırgan kendi başlattığı akışın
 * dönüş adresini (`/callback?code=…&state=…`) kurbana açtırınca kurbanın tarayıcısı saldırganın
 * hesabıyla oturum açıyordu.
 * Yeni: başlangıç ucu tarayıcıya kısa ömürlü HttpOnly çerezle rastgele bir değer verir, state
 * yalnız onun özetini taşır; dönüşte çerez yoksa ya da tutmazsa GECERSIZ_STATE.
 *
 * Gerçek controller + gerçek state imzası koşar; yalnız DB ve sağlayıcı ağ çağrısı sahtedir.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const userFindUnique = vi.fn();
const refreshTokenCreate = vi.fn();

vi.mock('../src/db.js', () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a) },
    refreshToken: { create: (...a: unknown[]) => refreshTokenCreate(...a) },
    tenant: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock('../src/services/activityService.js', () => ({ recordUserActivity: vi.fn() }));

const { oauthCallback, oauthRedirect } = await import('../src/controllers/authController.js');
const { GoogleOAuthProvider } = await import('../src/services/oauth/googleProvider.js');
const { createOAuthState, verifyOAuthState, generateBrowserBinding, isStateBoundToBrowser } = await import(
  '../src/services/oauth/oauthStateService.js'
);
const { OAUTH_BINDING_COOKIE_NAME, REFRESH_COOKIE_NAME } = await import('../src/utils/authCookies.js');
const { config } = await import('../src/config.js');

const CALLBACK_PATH = new URL(config.oauth.google.redirectUri).pathname;

describe('GUV-2 · state ↔ tarayıcı bağlama (saf)', () => {
  it('aynı değer → eşleşir; başka değer / çerez yok / bağsız state → eşleşmez', () => {
    const binding = generateBrowserBinding();
    const payload = verifyOAuthState(createOAuthState('kurum', 'MENTI', undefined, false, binding))!;
    expect(isStateBoundToBrowser(payload, binding)).toBe(true);
    expect(isStateBoundToBrowser(payload, generateBrowserBinding())).toBe(false);
    expect(isStateBoundToBrowser(payload, undefined)).toBe(false);
    expect(isStateBoundToBrowser(payload, '')).toBe(false);
    const unbound = verifyOAuthState(createOAuthState('kurum', 'MENTI'))!;
    expect(isStateBoundToBrowser(unbound, binding)).toBe(false);
  });

  it('state çerez değerini AÇIK taşımaz, yalnız özetini', () => {
    const binding = generateBrowserBinding();
    const state = createOAuthState('kurum', 'MENTI', undefined, false, binding);
    const body = Buffer.from(state.split('.')[1]!, 'base64url').toString('utf8');
    expect(body).not.toContain(binding);
    expect(verifyOAuthState(state)?.browserBindingHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('GUV-2 · başlangıç ucu bağlama çerezini kurar', () => {
  it('HttpOnly + SameSite=Lax + yalnız dönüş yolu + state ömrü; state çerezle eşleşir', async () => {
    const original = config.oauth.google.clientId;
    config.oauth.google.clientId = 'test-client';
    try {
      let location = '';
      const cookie = vi.fn();
      const req = { params: { provider: 'google' }, query: { tenantSlug: 'kurum', role: 'MENTI' } } as unknown as Request;
      const res = { redirect: (url: string) => { location = url; }, cookie } as unknown as Response;
      await oauthRedirect(req, res);

      expect(cookie).toHaveBeenCalledTimes(1);
      const [name, value, options] = cookie.mock.calls[0] as [string, string, Record<string, unknown>];
      expect(name).toBe(OAUTH_BINDING_COOKIE_NAME);
      expect(options).toMatchObject({ httpOnly: true, sameSite: 'lax', path: CALLBACK_PATH, maxAge: 600_000 });
      const state = new URL(location).searchParams.get('state')!;
      expect(isStateBoundToBrowser(verifyOAuthState(state)!, value)).toBe(true);
    } finally {
      config.oauth.google.clientId = original;
    }
  });
});

describe('GUV-2 · dönüş ucu çerezi ister', () => {
  const exchange = vi.spyOn(GoogleOAuthProvider.prototype, 'exchangeCodeForProfile');

  beforeEach(() => {
    exchange.mockReset().mockResolvedValue({
      providerUserId: 'g-1',
      email: 'deneme@ornek.com',
      fullName: 'Deneme Kişi',
      provider: 'GOOGLE',
    });
    userFindUnique.mockReset().mockResolvedValue({
      id: 'u1',
      tenantId: 't1',
      role: 'MENTI',
      fullName: 'Deneme Kişi',
      approvalStatus: 'APPROVED',
      isActive: true,
      authProvider: 'GOOGLE',
    });
    refreshTokenCreate.mockReset().mockResolvedValue({ id: 'sid-1' });
  });

  async function callback(stateBinding: string, cookieHeader?: string) {
    let location = '';
    const cookie = vi.fn();
    const clearCookie = vi.fn();
    const req = {
      params: { provider: 'google' },
      query: { code: 'kod', state: createOAuthState('kurum', 'MENTI', undefined, false, stateBinding) },
      headers: cookieHeader ? { cookie: cookieHeader } : {},
    } as unknown as Request;
    const res = { redirect: (url: string) => { location = url; }, cookie, clearCookie } as unknown as Response;
    await oauthCallback(req, res);
    return { url: new URL(location), cookie, clearCookie };
  }

  it('çerez YOK → GECERSIZ_STATE, sağlayıcıya gidilmez, oturum açılmaz', async () => {
    const { url, cookie, clearCookie } = await callback(generateBrowserBinding());
    expect(url.searchParams.get('error')).toBe('GECERSIZ_STATE');
    expect(exchange).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
    expect(clearCookie).toHaveBeenCalledWith(OAUTH_BINDING_COOKIE_NAME, expect.objectContaining({ path: CALLBACK_PATH }));
  });

  it('başka tarayıcının çerezi (tutmayan değer) → GECERSIZ_STATE', async () => {
    const { url, cookie } = await callback(
      generateBrowserBinding(),
      `${OAUTH_BINDING_COOKIE_NAME}=${generateBrowserBinding()}`,
    );
    expect(url.searchParams.get('error')).toBe('GECERSIZ_STATE');
    expect(exchange).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
  });

  it('eşleşen çerez → giriş başarılı, bağlama çerezi silinir (tek kullanımlık)', async () => {
    const binding = generateBrowserBinding();
    const { url, cookie, clearCookie } = await callback(binding, `diger=1; ${OAUTH_BINDING_COOKIE_NAME}=${binding}`);
    expect(url.searchParams.get('error')).toBeNull();
    expect(url.searchParams.get('isNewUser')).toBe('false');
    expect(cookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, expect.any(String), expect.anything());
    expect(clearCookie).toHaveBeenCalledWith(OAUTH_BINDING_COOKIE_NAME, expect.objectContaining({ path: CALLBACK_PATH }));
  });
});
