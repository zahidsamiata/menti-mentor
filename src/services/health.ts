import { constants } from 'fs';
import { access, stat } from 'fs/promises';
import { prisma } from '../db.js';
import { config } from '../config.js';
import { logger } from './logger.js';
import { getSmtpStatus, type SmtpStatus } from './emailService.js';
import { isCronEnabled } from './cronScheduler.js';

/** Profil fotoğraflarının yazıldığı klasörün durumu: ayrı diskte mi, konteynerin içinde mi. */
export type UploadsStatus = 'persistent' | 'ephemeral' | 'unwritable';

export interface HealthStatus {
  ok: boolean;
  db: 'up' | 'down';
  // V-01: son SMTP verify sonucu (önbellekli); V-11: zamanlanmış görevler açık mı.
  smtp: SmtpStatus;
  cron: 'enabled' | 'disabled';
  // 'ephemeral' = klasör konteynerin kendi diskinde; her dağıtımda fotoğraflar silinir.
  uploads: UploadsStatus;
  env: string;
  ts: string;
  version: string;
  // V-16: canlıda hangi backend commit'inin koştuğunu gösterir. `GIT_SHA` build-arg'ı
  // Dockerfile'da ENV'e yazılır; wire edilmemişse (ör. Dokploy build-arg'ı henüz
  // ayarlanmadıysa) 'unknown' döner — sabit ama yanlış bir sürüm göstermekten iyidir.
  commit: string;
  uptime: number;
}

/**
 * PILOT-F: çalışan commit'i ilk dolu kaynaktan al. Dockerfile `GIT_SHA`'yı build-arg verilmezse
 * 'unknown' olarak ENV'e yazdığı için `??` zinciri yetmez — 'unknown'/boş değer atlanır.
 * `GIT_COMMIT` / `SOURCE_COMMIT` dağıtım aracının çalışma anında verebileceği alternatif adlardır.
 */
export function resolveBuildCommit(env: NodeJS.ProcessEnv): string {
  for (const key of ['GIT_SHA', 'GIT_COMMIT', 'SOURCE_COMMIT'] as const) {
    const value = env[key]?.trim();
    if (value && value !== 'unknown') return value;
  }
  return 'unknown';
}

/**
 * Klasör kök dosya sisteminden ayrı bir aygıttaysa bağlı bir volume'dur ve dağıtımlar arasında kalır.
 * `ok`'u etkilemez: fotoğraf diski bozukken uygulamanın tamamı "sağlıksız" sayılıp kapatılmasın.
 */
export async function getUploadsStatus(dir: string, rootDir = '/'): Promise<UploadsStatus> {
  try {
    await access(dir, constants.W_OK);
    const [uploads, root] = await Promise.all([stat(dir), stat(rootDir)]);
    return uploads.dev === root.dev ? 'ephemeral' : 'persistent';
  } catch {
    return 'unwritable';
  }
}

/**
 * Sağlık durumu — HAFİF DB canlılık kontrolü (SELECT 1) dahil. (W denetimi §4#8)
 *
 * Neden: `/health` Docker healthcheck (`docker-compose.yml`) tarafından kullanılıyor ve
 * frontend `depends_on: service_healthy` ona güveniyor. Eskiden uç DB'ye HİÇ bakmıyordu →
 * Postgres düşse bile konteyner "healthy" görünüyor, kimse uyarılmıyordu (yalancı sağlık).
 *
 * - Sorgu HAFİF tutulur (`SELECT 1`) — healthcheck sık çağrılır, ağır sorgu YAZILMAZ.
 * - DB erişilemezse uygulama ÇÖKMEZ (try/catch); yalnız `db:'down'` + `ok:false` döner,
 *   çağıran uç 503 verir → orchestrator gerçek durumu görür.
 */
export async function getHealthStatus(): Promise<HealthStatus> {
  let db: 'up' | 'down' = 'down';
  try {
    await prisma.$queryRaw`SELECT 1`;
    db = 'up';
  } catch (err) {
    void logger.warn('DB', 'health-check DB canlılık sorgusu başarısız', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return {
    ok: db === 'up',
    db,
    smtp: getSmtpStatus(),
    cron: isCronEnabled() ? 'enabled' : 'disabled',
    uploads: await getUploadsStatus(config.upload.dir),
    env: config.nodeEnv,
    ts: new Date().toISOString(),
    version: process.env.npm_package_version ?? '0.1.0',
    commit: resolveBuildCommit(process.env),
    uptime: Math.floor(process.uptime()),
  };
}
