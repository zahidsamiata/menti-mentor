import { z } from 'zod';
import type { Response } from 'express';
import type { RequestWithTenant } from '../types.js';
import { config } from '../config.js';
import { sendValidationError, validateRequest } from '../middleware/validate.js';
import {
  BIG_FIVE_OPTION_KEYS,
  BigFiveAlreadyAnsweredError,
  BigFiveOutOfOrderError,
  BigFiveScenarioUnknownError,
  getBigFiveStatus,
  submitBigFiveAnswer,
} from '../services/bigFiveProfileService.js';
import { triggerWaitingRoomNotificationIfNeeded } from './questionController.js';
import { logger } from '../services/logger.js';
import { listApproachGuides } from '../services/approachGuide.service.js';

// GET /api/personality/status
// Bayrak kapalıysa `{ enabled: false }` — ön yüz bu yanıtla eski DISC akışını gösterir
// (tek kaynak: sunucu bayrağı; ön yüzde ayrı bir env bayrağı yok).
export async function getStatus(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });
  if (!config.features.bigFiveTestEnabled) return res.json({ enabled: false });
  return res.json(await getBigFiveStatus(req.auth.userId, req.auth.role));
}

const optionKey = z.enum(BIG_FIVE_OPTION_KEYS as [string, ...string[]]);

const AnswerBodySchema = z
  .object({
    scenarioCode: z.string().min(1).max(32),
    mostKey: optionKey,
    leastKey: optionKey,
  })
  .refine((b) => b.mostKey !== b.leastKey, {
    message: '"En çok ben" ve "en az ben" aynı şık olamaz.',
    path: ['leastKey'],
  });

// POST /api/personality/answers
// Kimlik OTURUMDAN alınır (req.auth.userId) — gövdede başka bir userId gönderilse de yok sayılır
// (Komşu Uç Karşılaştırması: surveyController.respond ile aynı desen). Kişi yalnız kendi
// profiline yazar; kişilik verisi kişi-geneli olduğundan kurum filtresi gerekmez.
export async function postAnswer(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });
  if (!config.features.bigFiveTestEnabled) return res.status(404).json({ error: 'NOT_FOUND' });

  const parsed = validateRequest(AnswerBodySchema, req.body ?? {}, res);
  if (!parsed.success) return parsed.response;

  try {
    const status = await submitBigFiveAnswer({ userId: req.auth.userId, role: req.auth.role, ...parsed.data });
    // Çekirdek bu cevapla bittiyse onay bekleyen kişi için yöneticiye "kişilik testi tamamlandı"
    // bildirimi (eski DISC yolundaki bekleme odası tetiği ile aynı, idempotent).
    if (status.enabled && status.progress.coreComplete && status.progress.answered === status.progress.coreTotal) {
      void triggerWaitingRoomNotificationIfNeeded(req.auth.userId, req.tenant.tenantId).catch((err) =>
        void logger.error('SYSTEM', 'Bekleme odası bildirimi tetiklenemedi', {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return res.status(201).json(status);
  } catch (err) {
    if (err instanceof BigFiveScenarioUnknownError) {
      return sendValidationError(res, 'Geçersiz senaryo.');
    }
    if (err instanceof BigFiveAlreadyAnsweredError) {
      return res.status(409).json({ error: 'ZATEN_YANITLANDI', message: 'Bu senaryo daha önce cevaplandı.' });
    }
    if (err instanceof BigFiveOutOfOrderError) {
      return res.status(409).json({
        error: 'SIRA_DISI',
        message: 'Bu senaryo şu an sırada değil. Sayfayı yenileyip sıradaki senaryoyu cevaplayın.',
      });
    }
    throw err;
  }
}

// GET /api/personality/approach-guides — I-01: onaylı görüşmesi olan karşı tarafların arketip kodu
// ("nasıl yaklaşılır" metni ön yüzde koda bağlı). Bayrak kapalıyken boş liste (Big Five profili yok).
export async function getApproachGuides(req: RequestWithTenant, res: Response) {
  if (!req.auth) return res.status(401).json({ error: 'KIMLIK_DOGRULANMADI' });
  if (!config.features.bigFiveTestEnabled) return res.json({ items: [] });
  return res.json({ items: await listApproachGuides(req.auth.userId, req.tenant.tenantId) });
}
