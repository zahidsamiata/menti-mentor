/**
 * AJ-29 — `trust proxy`: Traefik arkasında IP bazlı sınır kişi başına çalışır; sahte
 * X-Forwarded-For ile sınır aşılamaz; yerelde başlığa güvenilmez.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { resolveTrustProxy, applyTrustProxy } from '../src/utils/trustProxy.js';
import { loginRateLimiter, resetRateLimiters } from '../src/middleware/rateLimiter.js';

function appWith(setting: number | false) {
  const app = express();
  applyTrustProxy(app, setting);
  app.post('/login', loginRateLimiter, (_req, res) => res.status(200).json({ ok: true }));
  return supertest(app);
}

describe('resolveTrustProxy', () => {
  it('production varsayılanı 1, diğer ortamlar kapalı', () => {
    expect(resolveTrustProxy(undefined, 'production')).toBe(1);
    expect(resolveTrustProxy('', 'production')).toBe(1);
    expect(resolveTrustProxy(undefined, 'development')).toBe(false);
    expect(resolveTrustProxy(undefined, 'test')).toBe(false);
  });
  it('açık değer: sayı ya da false; geçersiz değer kapalı', () => {
    expect(resolveTrustProxy('2', 'production')).toBe(2);
    expect(resolveTrustProxy('false', 'production')).toBe(false);
    expect(resolveTrustProxy('0', 'production')).toBe(false);
    expect(resolveTrustProxy('true', 'production')).toBe(false);
    expect(resolveTrustProxy('99', 'production')).toBe(false);
  });
});

describe('vekil arkasında giriş sınırı', () => {
  const original = process.env['LOGIN_RATE_RPM'];
  beforeEach(() => {
    resetRateLimiters();
    process.env['LOGIN_RATE_RPM'] = '2';
    return () => { process.env['LOGIN_RATE_RPM'] = original; };
  });

  it('trust proxy=1: farklı istemciler ayrı kovada — birinin kilidi diğerini etkilemez', async () => {
    const http = appWith(1);
    for (let i = 0; i < 2; i++) await http.post('/login').set('X-Forwarded-For', '203.0.113.10').expect(200);
    await http.post('/login').set('X-Forwarded-For', '203.0.113.10').expect(429);
    await http.post('/login').set('X-Forwarded-For', '198.51.100.7').expect(200);
  });

  it('trust proxy=1: istemcinin başa eklediği sahte adres sınırı aşmaya yaramaz', async () => {
    const http = appWith(1);
    for (let i = 0; i < 2; i++) await http.post('/login').set('X-Forwarded-For', `10.9.9.${i}, 203.0.113.10`).expect(200);
    await http.post('/login').set('X-Forwarded-For', '10.9.9.99, 203.0.113.10').expect(429);
  });

  it('trust proxy kapalı: başlık yok sayılır (yerel/varsayılan)', async () => {
    const http = appWith(false);
    for (let i = 0; i < 2; i++) await http.post('/login').set('X-Forwarded-For', `203.0.113.${i}`).expect(200);
    await http.post('/login').set('X-Forwarded-For', '203.0.113.200').expect(429);
  });
});
