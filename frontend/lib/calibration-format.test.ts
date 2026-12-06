import {describe, expect, it} from 'vitest';
import {calibrationBasis, formatCalibrated, formatEvidence, formatThresholdSource, type ScoreCalibration} from './api';

const applied: ScoreCalibration = {status: 'applied', version: 'aasist_full-v1', probability: .934, interval: [.912, .951],
  reference_prior: .5, dataset: 'ASVspoof 2019 LA dev (official partition)', outside_calibration_range: false};

describe('calibrated probability display', () => {
  it('shows the probability with its 95% range and basis', () => {
    expect(formatCalibrated(.934, applied)).toBe('93% (95% range 91%–95%)');
    expect(calibrationBasis(applied)).toBe('ASVspoof 2019 LA dev (official partition); assumes a 50% prior');
  });
  it('warns when the score is beyond the calibration data', () => {
    expect(formatCalibrated(.999, {...applied, outside_calibration_range: true})).toBe('100% (95% range 91%–95%), beyond the calibration data');
  });
  it('explains why no probability is shown', () => {
    expect(formatCalibrated(null)).toBe('Not available');
    expect(formatCalibrated(null, {status: 'not_applied', version: 'v'})).toBe('Not available (model differs from the calibrated one)');
    expect(calibrationBasis({status: 'not_applied', version: 'v'})).toBeNull();
    expect(formatCalibrated(null, {status: 'not_applied', version: 'v', reason: 'Calibrated on still images only, not on videos.'}))
      .toBe('Not available (Calibrated on still images only, not on videos)');
  });
  it('names evidence strength from the cautious end of the range', () => {
    expect(formatEvidence({...applied, evidence: {label: 'moderate', supports: 'manipulated', likelihood_ratio_at_least: 19.03, scale: 'ENFSI 2015'}}))
      .toBe('Moderate support for manipulated media (likelihood ratio ≥ 19)');
    expect(formatEvidence({...applied, evidence: {label: 'strong', supports: 'genuine', likelihood_ratio_at_least: 2450.7, scale: 'ENFSI 2015'}}))
      .toBe('Strong support for genuine media (likelihood ratio ≥ 2,450)');
    expect(formatEvidence({...applied, evidence: {label: 'inconclusive', supports: null, likelihood_ratio_at_least: null, scale: 'ENFSI 2015'}}))
      .toBe('Inconclusive (the 95% range spans the prior)');
    expect(formatEvidence(applied)).toBeNull();
  });
  it('labels threshold sources', () => {
    expect(formatThresholdSource('calibrated_fpr_cap_0_05:aasist_full-v1')).toBe('Calibrated: 5% false-alarm cap on benchmark data (aasist_full-v1)');
    expect(formatThresholdSource('default_model_decision_rule')).toBe('Default 0.5 rule');
    expect(formatThresholdSource(null)).toBe('Not reported');
  });
});

it('labels a threshold by where it came from, the same way on every page', async () => {
  const {decisionRuleTag, decisionRuleNote} = await import('./api');
  expect(decisionRuleTag('calibrated_fpr_cap_0_05:aasist_full-v2')).toBe('calibrated, aasist_full-v2');
  expect(decisionRuleNote('calibrated_fpr_cap_0_05:aasist_full-v2')).toBe('Calibrated: 5% false alarms on benchmark data (aasist_full-v2)');
  expect(decisionRuleTag('default_model_decision_rule')).toBe('development');
  expect(decisionRuleTag(undefined, true)).toBe('validated');
  expect(decisionRuleNote(null)).toBe('Development rule');
});

it('labels the separately calibrated scene threshold without the old benchmark cap', async () => {
  const {decisionRuleTag, decisionRuleNote} = await import('./api');
  const source = 'calibrated_separate:community_forensics-v1';
  expect(decisionRuleTag(source)).toBe('calibrated');
  expect(decisionRuleNote(source)).toBe('Calibrated threshold');
  expect(formatThresholdSource(source)).toBe('Calibrated threshold');
});
