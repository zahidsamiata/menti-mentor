import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getUploadsStatus } from '../src/services/health.js';

describe('getUploadsStatus — fotoğraf klasörü kalıcı diskte mi', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'uploads-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('kökle aynı diskteyse ephemeral', async () => {
    expect(await getUploadsStatus(dir, tmpdir())).toBe('ephemeral');
  });

  it('kökten ayrı bir aygıttaysa persistent', async () => {
    // /proc her Linux'ta ayrı bir aygıttır; gerçek volume bağlamadan "farklı aygıt" durumunu verir.
    expect(await getUploadsStatus(dir, '/proc')).toBe('persistent');
  });

  it('klasör yoksa unwritable', async () => {
    expect(await getUploadsStatus(join(dir, 'yok'))).toBe('unwritable');
  });
});
