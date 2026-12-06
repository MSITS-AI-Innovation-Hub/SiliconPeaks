import {expect, it} from 'vitest';
import {formatScore, formatThreshold} from './api';

it('never rounds a score across its threshold or up to 1.00', () => {
  expect(formatScore(.9991, .9992615605478123)).toBe('0.999');  // was "1.00" beside threshold 0.9993, unflagged
  expect(Number(formatScore(.99935, .9992615605478123))).toBeGreaterThanOrEqual(.9992615605478123);
  expect(formatScore(.996)).toBe('0.996');
  expect(formatScore(1)).toBe('1.00');
  expect(formatScore(.77, .5)).toBe('0.77');
  expect(Number(formatScore(.4999, .5))).toBeLessThan(.5);
  expect(formatScore(.0001)).toBe('0.0001');
  expect(formatThreshold(.9903036753336588)).toBe('0.9903');
});
