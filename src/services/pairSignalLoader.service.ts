/**
 * Eşleşme başına risk sinyali — son görüşmelerin değerlendirmelerini okuyup saf kurala (pairSignal) verir.
 * Tek sorgu, kurum kapsamlı. Yalnız yönetici ekranları kullanır; kişi kendi sinyalini görmez.
 */
import { prisma } from '../db.js';
import { computePairSignalFromCheckIns, PAIR_SIGNAL_CONFIG, type PairSignalResult } from './pairSignal.service.js';

export async function loadPairSignals(
  tenantId: string,
  matchIds: readonly string[],
): Promise<Map<string, PairSignalResult>> {
  const signals = new Map<string, PairSignalResult>();
  if (matchIds.length === 0) return signals;

  const meetings = await prisma.meeting.findMany({
    where:   { tenantId, matchId: { in: [...matchIds] }, status: 'COMPLETED' },
    orderBy: { startsAt: 'desc' },
    select:  { matchId: true, checkIns: { select: { overallRating: true, continueIntent: true } } },
  });

  const recentByMatch = new Map<string, (typeof meetings)[number]['checkIns'][]>();
  for (const { matchId, checkIns } of meetings) {
    if (!matchId) continue;
    const recent = recentByMatch.get(matchId) ?? [];
    if (recent.length >= PAIR_SIGNAL_CONFIG.recentMeetingsWindow) continue;
    recentByMatch.set(matchId, [...recent, checkIns]);
  }
  for (const [matchId, recent] of recentByMatch) {
    signals.set(matchId, computePairSignalFromCheckIns(recent.flat()));
  }
  return signals;
}
