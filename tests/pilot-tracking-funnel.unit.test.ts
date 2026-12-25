import { describe, it, expect } from 'vitest';
import { buildPilotFunnel, type PilotMemberRow } from '../src/services/pilotTracking.service.js';

function row(over: Partial<PilotMemberRow>): PilotMemberRow {
  return {
    userId: 'u', fullName: 'X', role: 'MENTI', approvalStatus: 'APPROVED', isActive: true,
    personalityDone: false, availabilityCount: null, requestsSent: 0, meetingsCompleted: 0,
    evaluationsGiven: 0, goalAgreed: false, lastLoginAt: null, createdAt: new Date(0).toISOString(), ...over,
  };
}

describe('PILOT-C — buildPilotFunnel', () => {
  it('boş listede tüm adımlar 0', () => {
    expect(buildPilotFunnel([])).toEqual({
      registered: 0, personalityDone: 0, requested: 0, meetingHeld: 0, evaluated: 0, goalAgreed: 0,
    });
  });

  it('her adımı ayrı sayar; mentörün null talep sayısı talep sayılmaz', () => {
    const funnel = buildPilotFunnel([
      row({ personalityDone: true, requestsSent: 2, meetingsCompleted: 1, evaluationsGiven: 1, goalAgreed: true }),
      row({ personalityDone: true, requestsSent: 0 }),
      row({ role: 'MENTOR', requestsSent: null, availabilityCount: 3, meetingsCompleted: 1 }),
    ]);
    expect(funnel).toEqual({ registered: 3, personalityDone: 2, requested: 1, meetingHeld: 2, evaluated: 1, goalAgreed: 1 });
  });
});
