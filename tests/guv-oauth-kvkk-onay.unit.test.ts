/**
 * GUV · Sosyal girişle YENİ hesap yalnız kayıt sayfasındaki KVKK onayıyla açılır — DB'siz birim.
 *
 * Eski açık: kayıt sayfası Google/LinkedIn düğmelerini KVKK kutusu işaretlenene kadar pasif
 * tutuyordu ama onay backend'e gitmiyordu; `GET /api/auth/google?tenantSlug=…&role=MENTI` doğrudan
 * ya da giriş sayfasındaki düğmeler yeni hesabı örtük rızayla açıyordu.
 * Yeni: onay (`consent=1`) imzalı state'e yazılır; dönüşte onaysız yeni hesap reddedilir ve
 * kullanıcı kayıt sayfasına hata koduyla döner. Mevcut hesabın girişi etkilenmez.
 *
 * Gerçek controller + gerçek state imzası koşar; yalnız DB ve sağlayıcı ağ çağrısı sahtedir.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const userFindUnique = vi.fn();
const tenantFindUnique = vi.fn();
const userCreate = vi.fn();
const refreshTokenCreate = vi.fn();

vi.mock('../src/db.js', () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a), create: (...a: unknown[]) => userCreate(...a) },
    tenant: { findUnique: (...a: unknown[]) => tenantFindUnique(...a) },
    refreshToken: { create: (...a: unknown[]) => refreshTokenCreate(...a) },
    $transaction: vi.fn(),
  },
}));
vi.mock('../src/services/activityService.js', () => ({ recordUserActivity: vi.fn() }));

const { oauthCallback, oauthRedirect } = await import('../src/controllers/authController.js');
const { GoogleOAuthProvider } = await import('../src/services/oauth/googleProvider.js');
const { createOAuthState, verifyOAuthState, generateBrowserBinding } = await import('../src/services/oauth/oauthStateService.js');
const { OAUTH_BINDING_COOKIE_NAME } = await import('../src/utils/authCookies.js');
const { OAUTH_CONSENT_REQUIRED_CODE } = await import('../src/services/oauth/oauthService.js');
const { config } = await import('../src/config.js');

// GUV-2: state bu tarayıcının bağlama çereziyle eşleşmeli — testte aynı değer iki yere konur.
const BINDING = generateBrowserBinding();

async function callback(state: string): Promise<URL> {
  let location = '';
  const req = {
    params: { provider: 'google' },
    query: { code: 'kod', state },
    headers: { cookie: `${OAUTH_BINDING_COOKIE_NAME}=${BINDING}` },
  } as unknown as Request;
  const res = { redirect: (url: string) => { location = url; }, cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;
  await oauthCallback(req, res);
  return new URL(location);
}

describe('GUV · OAuth state KVKK onayını imzalı taşır', () => {
  it('onaylı state doğrulanınca kvkkConsent true döner', () => {
    expect(verifyOAuthState(createOAuthState('kurum', 'MENTI', undefined, true))?.kvkkConsent).toBe(true);
  });

  it('onaysız state\'te kvkkConsent YOK', () => {
    expect(verifyOAuthState(createOAuthState('kurum', 'MENTI'))?.kvkkConsent).toBeUndefined();
  });

  it('başlangıç ucu: consent=1 state\'e yazılır, verilmezse yazılmaz; başka değer 400', async () => {
    const original = config.oauth.google.clientId;
    config.oauth.google.clientId = 'test-client';
    try {
      const start = async (query: Record<string, string>) => {
        let location = '';
        let status = 0;
        const req = { params: { provider: 'google' }, query } as unknown as Request;
        const res = {
          redirect: (url: string) => { location = url; },
          cookie: vi.fn(),
          status(code: number) { status = code; return this; },
          json: vi.fn(),
        } as unknown as Response;
        await oauthRedirect(req, res);
        return { status, state: location ? new URL(location).searchParams.get('state') : null };
      };
      const withConsent = await start({ tenantSlug: 'kurum', role: 'MENTI', consent: '1' });
      expect(verifyOAuthState(withConsent.state!)?.kvkkConsent).toBe(true);
      const without = await start({ tenantSlug: 'kurum', role: 'MENTI' });
      expect(verifyOAuthState(without.state!)?.kvkkConsent).toBeUndefined();
      expect((await start({ tenantSlug: 'kurum', role: 'MENTI', consent: 'true' })).status).toBe(400);
    } finally {
      config.oauth.google.clientId = original;
    }
  });
});

describe('GUV · onaysız dönüşte yeni hesap açılmaz', () => {
  beforeEach(() => {
    userFindUnique.mockReset();
    tenantFindUnique.mockReset();
    userCreate.mockReset();
    refreshTokenCreate.mockReset();
    vi.spyOn(GoogleOAuthProvider.prototype, 'exchangeCodeForProfile').mockResolvedValue({
      providerUserId: 'g-1', email: 'yeni@ornek.com', fullName: 'Yeni Kisi', provider: 'GOOGLE',
    });
  });

  it('yeni kullanıcı + onay yok → kayıt sayfasına hata koduyla döner, davet bağlantısı korunur, hesap/oturum yok', async () => {
    userFindUnique.mockResolvedValue(null);
    const url = await callback(createOAuthState('kurum', 'MENTI', 'davet.tokeni', false, BINDING));
    expect(url.origin).toBe(new URL(config.oauth.frontendCallbackUrl).origin);
    expect(url.pathname).toBe('/register');
    expect(url.searchParams.get('error')).toBe(OAUTH_CONSENT_REQUIRED_CODE);
    expect(url.searchParams.get('token')).toBe('davet.tokeni');
    expect(tenantFindUnique).not.toHaveBeenCalled();
    expect(userCreate).not.toHaveBeenCalled();
    expect(refreshTokenCreate).not.toHaveBeenCalled();
  });

  it('yeni kullanıcı + onay yok + davet yok → /register?error=… (token parametresi yok)', async () => {
    userFindUnique.mockResolvedValue(null);
    const url = await callback(createOAuthState('kurum', 'MENTI', undefined, false, BINDING));
    expect(url.pathname).toBe('/register');
    expect(url.searchParams.has('token')).toBe(false);
    expect(url.searchParams.get('error')).toBe(OAUTH_CONSENT_REQUIRED_CODE);
  });

  it('mevcut kullanıcı onaysız da giriş yapar (giriş sayfası akışı)', async () => {
    userFindUnique.mockResolvedValue({
      id: 'u1', tenantId: 't1', role: 'MENTI', fullName: 'Mevcut', authProvider: 'GOOGLE', isActive: true,
    });
    refreshTokenCreate.mockResolvedValue({});
    const url = await callback(createOAuthState('kurum', 'MENTI', undefined, false, BINDING));
    expect(url.searchParams.get('error')).toBeNull();
    expect(url.searchParams.get('isNewUser')).toBe('false');
    expect(refreshTokenCreate).toHaveBeenCalledTimes(1);
  });
});
