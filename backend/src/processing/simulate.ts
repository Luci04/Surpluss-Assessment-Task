export type SimulateOutcome =
  | { kind: 'ok' }
  | { kind: 'fail'; reason: string }
  | { kind: 'slow'; seconds: number };

/**
 * Contract for data.simulate. Attempt numbers are absolute and start at 1.
 * fail_then_succeed:N fails while attemptNumber <= N, then succeeds.
 */
export function interpretSimulate(simulate: unknown, attemptNumber: number): SimulateOutcome {
  if (simulate === undefined || simulate === null || simulate === 'ok') {
    return { kind: 'ok' };
  }
  if (typeof simulate !== 'string') {
    return { kind: 'fail', reason: 'simulate must be a string' };
  }
  if (simulate === 'always_fail') {
    return { kind: 'fail', reason: 'simulated always_fail' };
  }

  const failMatch = /^fail_then_succeed:(\d+)$/.exec(simulate);
  if (failMatch) {
    const threshold = Number(failMatch[1]);
    if (attemptNumber <= threshold) {
      return {
        kind: 'fail',
        reason: `simulated failure on attempt ${attemptNumber}; succeeds after ${threshold}`,
      };
    }
    return { kind: 'ok' };
  }

  const slowMatch = /^slow:(\d+(?:\.\d+)?)$/.exec(simulate);
  if (slowMatch) {
    const seconds = Number(slowMatch[1]);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return { kind: 'fail', reason: `invalid slow duration: ${simulate}` };
    }
    return { kind: 'slow', seconds };
  }

  return { kind: 'fail', reason: `unsupported simulate value: ${simulate}` };
}

/** Exponential backoff from the attempt that just failed. Capped, no jitter, so retries are predictable. */
export function backoffMs(attemptNumber: number, baseMs: number, maxMs: number): number {
  const exponent = Math.max(0, attemptNumber - 1);
  const delay = baseMs * 2 ** exponent;
  return Math.min(maxMs, delay);
}
