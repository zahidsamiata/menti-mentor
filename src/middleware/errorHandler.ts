import type { NextFunction, Request, Response } from 'express';
import { logger } from '../services/logger.js';
import { maskUrlForLog } from '../services/logUrl.js';
import { scrubStackTrace } from '../services/logSanitizer.js';
import { captureError } from '../services/errorMonitor.js';
import { scrubMonitorUrl } from '../services/errorMonitorScrub.js';
import type { RequestWithTenant } from '../types.js';

export function notFoundHandler(_req: Request, res: Response) {
  res.status(404).json({ error: 'NOT_FOUND', message: 'Endpoint bulunamadı.' });
}

// Express 4-param imzası: error handler olarak tanınması için 4 parametre şart.
export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  // V-02: bir 500'ün hangi ekran/kurum/kullanıcı olduğu log'dan ayırt edilebilsin.
  // KVKK/log kuralı: yalnız userId + tenantId — e-posta/ad ASLA loglanmaz.
  const r = req as Partial<RequestWithTenant>;
  void logger.error('HTTP', 'Beklenmedik sunucu hatası', {
    // DK-03: iz kaydı platform paneline açıldığı için (KARAR-24 → B) mesaj + stack yazılmadan
    // ÖNCE geniş süzgeçten geçer (JWT, sorgu değeri, tırnaklı değer, telefon, e-posta).
    message: scrubStackTrace(err instanceof Error ? err.message : String(err)),
    stack: err instanceof Error && err.stack ? scrubStackTrace(err.stack) : undefined,
    url: maskUrlForLog(req.originalUrl), // GV-14: davet/OAuth/abonelik token'ı günlüğe düşmesin
    method: req.method,
    userId: r.auth?.userId,
    tenantId: r.tenant?.tenantId,
  });
  // DK-01: dış hata izleme (SENTRY_DSN yoksa no-op). Olay ayrıca `errorMonitorScrub` süzgecinden geçer.
  captureError(err, {
    source: 'http',
    // Dış servise giden adres: sorgu tamamen düşer, token/kimlik parçaları gizlenir (SystemLog'dan sıkı).
    url: scrubMonitorUrl(req.originalUrl),
    method: req.method,
    userId: r.auth?.userId,
    tenantId: r.tenant?.tenantId,
  });

  if (res.headersSent) return;

  // Güvenlik: iç hata detayını (DB hatası, dosya yolu, stack, kütüphane mesajı) client'a
  // SIZDIRMA. Ayrıntı yalnızca sunucu log'unda kalır; client'a jenerik mesaj döner.
  res.status(500).json({ error: 'INTERNAL', message: 'Beklenmedik bir sunucu hatası oluştu.' });
}
