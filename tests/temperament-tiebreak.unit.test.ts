/** KARAR-108 A — DISC eşitliğinde sıra her yerde D > I > S > C (diğer DISC yollarıyla aynı). */
import { describe, it, expect } from 'vitest';
import { analyzeTemperament } from '../src/services/temperamentAnalysis.js';

const answers = (letters: string) =>
  [...letters].map((selectedDisc) => ({ selectedDisc }) as Parameters<typeof analyzeTemperament>[0][number]);

describe('analyzeTemperament — eşitlik sırası', () => {
  it.each([
    ['CCSS', 'S'],
    ['SSII', 'I'],
    ['CCDD', 'D'],
    ['CCCS', 'C'],
  ])('%s → %s', (input, expected) => {
    expect(analyzeTemperament(answers(input)).dominantDisc).toBe(expected);
  });
});
