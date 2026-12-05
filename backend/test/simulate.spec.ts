import { backoffMs, interpretSimulate } from '../src/processing/simulate';

describe('simulate contract', () => {
  it('treats a missing value and ok as success', () => {
    expect(interpretSimulate(undefined, 1)).toEqual({ kind: 'ok' });
    expect(interpretSimulate(null, 4)).toEqual({ kind: 'ok' });
    expect(interpretSimulate('ok', 2)).toEqual({ kind: 'ok' });
  });

  it('fails the first N attempts by absolute attempt number, then succeeds', () => {
    expect(interpretSimulate('fail_then_succeed:2', 1).kind).toBe('fail');
    expect(interpretSimulate('fail_then_succeed:2', 2).kind).toBe('fail');
    expect(interpretSimulate('fail_then_succeed:2', 3)).toEqual({ kind: 'ok' });
    expect(interpretSimulate('fail_then_succeed:0', 1)).toEqual({ kind: 'ok' });
    expect(interpretSimulate('fail_then_succeed:100', 5).kind).toBe('fail');
  });

  it('honours always_fail and slow durations, including awkward numbers', () => {
    expect(interpretSimulate('always_fail', 9).kind).toBe('fail');
    expect(interpretSimulate('slow:0', 1)).toEqual({ kind: 'slow', seconds: 0 });
    expect(interpretSimulate('slow:1.5', 1)).toEqual({ kind: 'slow', seconds: 1.5 });
    expect(interpretSimulate('slow:120', 1)).toEqual({ kind: 'slow', seconds: 120 });
    expect(interpretSimulate('slow:nope', 1).kind).toBe('fail');
    expect(interpretSimulate(3, 1).kind).toBe('fail');
  });
});

describe('backoff', () => {
  it('grows exponentially and then stops at the cap', () => {
    expect(backoffMs(1, 1000, 30000)).toBe(1000);
    expect(backoffMs(2, 1000, 30000)).toBe(2000);
    expect(backoffMs(3, 1000, 30000)).toBe(4000);
    expect(backoffMs(12, 1000, 30000)).toBe(30000);
  });
});
