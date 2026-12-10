import { describe, expect, it } from 'vitest';
import { grade, parseNumber, type Question } from '../eval/grade.js';

const q = (kind: Question['kind'], expected: Question['expected']): Question => ({ id: 'x', question: 'x', kind, expected });

describe('eval grader', () => {
  it('reads numbers the way people write them', () => {
    expect(parseNumber('$6,956,951.93', 'currency')).toBe(6956951.93);
    expect(parseNumber('$6.96M', 'currency')).toBe(6960000);
    expect(parseNumber('24.5%', 'ratio')).toBeCloseTo(0.245);
    expect(parseNumber('0.245', 'ratio')).toBe(0.245);
    expect(parseNumber('-3.2%', 'ratio')).toBeCloseTo(-0.032);
    expect(parseNumber('15,327', 'count')).toBe(15327);
  });

  it('allows rounding for money and ratios but not for counts', () => {
    expect(grade(q('currency', 6956951.93), '$6.96M').pass).toBe(true);
    expect(grade(q('currency', 6956951.93), '$7.1M').pass).toBe(false);
    expect(grade(q('ratio', 0.440962), '44.1%').pass).toBe(true);
    expect(grade(q('ratio', 0.440962), '44.3%').pass).toBe(false);
    expect(grade(q('count', 15327), '15,327').pass).toBe(true);
    expect(grade(q('count', 15327), '15,300').pass).toBe(false);
  });

  it('checks names and refusals', () => {
    expect(grade(q('text', ['2025-12', 'December']), 'December 2025').pass).toBe(true);
    expect(grade(q('text', ['Camping']), 'Footwear').pass).toBe(false);
    expect(grade(q('refuse', null), 'CANNOT_ANSWER').pass).toBe(true);
    expect(grade(q('refuse', null), '$120,000').pass).toBe(false);
    expect(grade(q('count', 2656), 'CANNOT_ANSWER').pass).toBe(false);
    expect(grade(q('count', 2656), null).pass).toBe(false);
  });
});
