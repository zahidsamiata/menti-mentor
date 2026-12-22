/**
 * I-11 — eşleşme detayı ("Neden bu mentör"): menti mentör kartındaki `sharedSectors`.
 *
 * Yeni uç YOK — komşu uç `GET /api/mentis/:mentiId/mentor-matches` tek ek alanla genişledi.
 * Güvence altına alınanlar:
 *  - sharedSectors = mentörün kartta ZATEN görünen sectorTags'inin menti ile ortak alt kümesi
 *    (harf duyarsız; mentörün yazdığı hâliyle; tekrar yok).
 *  - Üç soru cevapları (mentiNeeds · mentorStrengths · supportApproach · priorityValue) yanıtta YOK.
 *  - IDOR: başka menti bu listeyi (ve dolayısıyla ortak sektörleri) göremez → 403.
 *  - Kurum izolasyonu: başka kurumun oturumu bu kurumun listesine ulaşamaz; havuz dışı kurumun
 *    mentörü (menti'ye görünmeyen mentör) listeye ve ortak sektörlere girmez.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { agent, loginAs, tenantHeaders, type TestAgent } from './helpers/request.js';
import { cleanDb, testPrisma } from './helpers/db.js';
import { createTenant, createMentor, createMenti } from './helpers/factories.js';
import { sharedSectorTags } from '../src/services/matching.js';
import type { Tenant } from '@prisma/client';

type Item = { mentorId: string; sharedSectors: string[]; sectorTags: string[] } & Record<string, unknown>;

describe('sharedSectorTags — saf fonksiyon', () => {
  it('harf duyarsız kesişim; mentörün yazımı korunur; tekrar ve boş etiket dönmez', () => {
    expect(sharedSectorTags(['teknoloji', 'Finans'], ['Teknoloji', 'finans', 'sağlık', 'TEKNOLOJI', ' '])).toEqual([
      'Teknoloji',
      'finans',
    ]);
  });
  it('menti etiketi yoksa ya da kesişim boşsa boş dizi', () => {
    expect(sharedSectorTags([], ['teknoloji'])).toEqual([]);
    expect(sharedSectorTags(['eğitim'], ['teknoloji'])).toEqual([]);
  });
});

describe('GET /mentis/:mentiId/mentor-matches — I-11 sharedSectors', () => {
  let http: TestAgent;
  let tenant: Tenant;

  beforeEach(async () => {
    await cleanDb();
    http = agent();
    tenant = await createTenant();
    await testPrisma.tenant.update({ where: { id: tenant.id }, data: { minMatchScoreThreshold: 0 } });
  });

  it('ortak sektörler mentörün kart etiketlerinin alt kümesi; üç soru cevapları yanıtta yok', async () => {
    const menti = await createMenti(tenant.id, { sectorTags: ['teknoloji', 'eğitim'] });
    const mentor = await createMentor(tenant.id, { sectorTags: ['Teknoloji', 'finans'] });
    const other = await createMentor(tenant.id, { sectorTags: ['sağlık'] });
    await testPrisma.user.update({
      where: { id: menti.id },
      data: { mentiNeeds: ['GUVENMIYORUM'], supportApproach: 'DINLEME', priorityValue: 'LEARNING' },
    });
    await testPrisma.user.update({
      where: { id: mentor.id },
      data: { mentorStrengths: ['OZGUVEN'], supportApproach: 'YOL_GOSTERME' },
    });
    const { accessToken } = await loginAs(http, menti.email, menti.rawPassword);

    const res = await http
      .get(`/api/mentis/${menti.id}/mentor-matches`)
      .set(tenantHeaders(tenant.id, accessToken))
      .expect(200);
    const items = (res.body as { items: Item[] }).items;
    const byId = new Map(items.map((i) => [i.mentorId, i]));

    expect(byId.get(mentor.id)?.sharedSectors).toEqual(['Teknoloji']);
    expect(byId.get(other.id)?.sharedSectors).toEqual([]);
    for (const item of items) {
      for (const s of item.sharedSectors) expect(item.sectorTags).toContain(s);
      for (const key of ['mentiNeeds', 'mentorStrengths', 'supportApproach', 'priorityValue']) {
        expect(item).not.toHaveProperty(key);
      }
    }
    const raw = JSON.stringify(res.body);
    for (const secret of ['GUVENMIYORUM', 'OZGUVEN', 'YOL_GOSTERME', 'DINLEME', 'LEARNING', 'eğitim']) {
      expect(raw).not.toContain(secret);
    }
  });

  it('IDOR: başka menti bu menti\'nin listesini (ortak sektörlerini) göremez → 403', async () => {
    const owner = await createMenti(tenant.id);
    const intruder = await createMenti(tenant.id);
    await createMentor(tenant.id);
    const { accessToken } = await loginAs(http, intruder.email, intruder.rawPassword);
    await http
      .get(`/api/mentis/${owner.id}/mentor-matches`)
      .set(tenantHeaders(tenant.id, accessToken))
      .expect(403);
  });

  it('kurum izolasyonu: başka kurumun mentisi bu kurum başlığıyla listeye ulaşamaz (200 yok)', async () => {
    const otherTenant = await createTenant();
    const outsiderMenti = await createMenti(otherTenant.id);
    await createMentor(tenant.id);
    const { accessToken } = await loginAs(http, outsiderMenti.email, outsiderMenti.rawPassword);
    const res = await http
      .get(`/api/mentis/${outsiderMenti.id}/mentor-matches`)
      .set(tenantHeaders(tenant.id, accessToken));
    expect([401, 403, 404]).toContain(res.status);
  });

  it('görünmeyen mentör: havuz dışı kurumun mentörü listeye ve ortak sektörlere girmez', async () => {
    const menti = await createMenti(tenant.id, { sectorTags: ['teknoloji'] });
    const visible = await createMentor(tenant.id, { sectorTags: ['finans'] });
    const otherTenant = await createTenant();
    const hidden = await createMentor(otherTenant.id, { sectorTags: ['teknoloji'] });
    const { accessToken } = await loginAs(http, menti.email, menti.rawPassword);

    const res = await http
      .get(`/api/mentis/${menti.id}/mentor-matches`)
      .set(tenantHeaders(tenant.id, accessToken))
      .expect(200);
    const items = (res.body as { items: Item[] }).items;
    expect(items.map((i) => i.mentorId)).toContain(visible.id);
    expect(items.map((i) => i.mentorId)).not.toContain(hidden.id);
    expect(items.flatMap((i) => i.sharedSectors)).toEqual([]);
  });
});
