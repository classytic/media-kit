/**
 * Storage resilience: one bounded retry layer per operation (exponential backoff, full jitter), a timeout per
 * attempt, a deadline per operation, and a circuit breaker per driver. An outage ends in a typed 503
 * `media.storage.unavailable` with `retryAfter` (seconds) instead of a raw driver error or a hang, and an open
 * breaker answers at once without touching storage.
 *
 * `GCSProvider` uses it on every metadata-sized call; `withStorageResilience(driver)` applies the timeout,
 * deadline and breaker to any `StorageDriver` (its own retries stay as they are).
 */
import { MEDIA_ERROR_CODES, mediaError } from '../errors.js';
import type { HttpError } from '@classytic/repo-core/errors';
import type { StorageDriver } from '../types/storage.js';
import { isRetryableError, withRetry, type RetryOptions } from './retry.js';

export interface CircuitBreakerOptions {
  /** Consecutive failed attempts (network, timeout, 408/429/5xx) that open the breaker. Default 5. */
  failureThreshold?: number;
  /** How long an open breaker fails fast before one probe is let through. Default 30 000 ms. */
  cooldownMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export const DEFAULT_STORAGE_TIMEOUT_MS = 5_000;
export const DEFAULT_STORAGE_DEADLINE_MS = 12_000;
export const DEFAULT_BREAKER_FAILURE_THRESHOLD = 5;
export const DEFAULT_BREAKER_COOLDOWN_MS = 30_000;

/**
 * Closed: calls pass. After `failureThreshold` consecutive failures: open, every call fails fast. After
 * `cooldownMs`: half-open, ONE probe passes (others still fail fast); its success closes, its failure reopens.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.threshold = Math.max(1, options.failureThreshold ?? DEFAULT_BREAKER_FAILURE_THRESHOLD);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS);
    this.now = options.now ?? Date.now;
  }

  get state(): 'closed' | 'open' | 'half-open' {
    if (this.failures < this.threshold) return 'closed';
    return this.now() < this.openUntil ? 'open' : 'half-open';
  }

  /** Seconds until a probe is allowed (0 when calls may pass). */
  retryAfterSeconds(): number {
    return Math.max(0, Math.ceil((this.openUntil - this.now()) / 1000));
  }

  /** Whether this call may go to storage now; a half-open breaker admits one probe at a time. */
  tryAcquire(): boolean {
    const state = this.state;
    if (state === 'closed') return true;
    if (state === 'open' || this.probing) return false;
    this.probing = true;
    return true;
  }

  onSuccess(): void {
    this.failures = 0;
    this.openUntil = 0;
    this.probing = false;
  }

  onFailure(): void {
    this.probing = false;
    this.failures += 1;
    if (this.failures >= this.threshold) this.openUntil = this.now() + this.cooldownMs;
  }
}

export interface StorageGuardOptions {
  /** Provider name and bucket, for messages and `meta`. */
  label: { provider: string; bucket?: string };
  /** Per attempt. Default {@link DEFAULT_STORAGE_TIMEOUT_MS}. `0` turns the attempt timeout off. */
  timeoutMs?: number;
  /** Per operation, across retries: no attempt starts that could not finish inside it. Default {@link DEFAULT_STORAGE_DEADLINE_MS}. */
  deadlineMs?: number;
  /** Retries (backoff defaults: 3 retries, 100 ms doubling to 5 s, full jitter). `false`: one attempt. */
  retry?: RetryOptions | false;
  /** `false` turns the breaker off. */
  circuitBreaker?: CircuitBreakerOptions | false;
}

/** The typed 503 an unreachable storage gets: `retryAfter` (seconds) feeds an HTTP `Retry-After`. */
export function storageUnavailable(
  label: StorageGuardOptions['label'],
  operation: string,
  reason: string,
  retryAfter: number,
): HttpError & { retryAfter: number } {
  const err = mediaError(
    503,
    MEDIA_ERROR_CODES.STORAGE_UNAVAILABLE,
    `Storage is unavailable (${label.provider}${label.bucket ? ` '${label.bucket}'` : ''}, ${operation}): ${reason}`,
    { provider: label.provider, ...(label.bucket ? { bucket: label.bucket } : {}), operation, retryAfter },
  ) as HttpError & { retryAfter: number };
  err.retryAfter = Math.max(1, retryAfter);
  return err;
}

const timeoutError = (ms: number) =>
  Object.assign(new Error(`storage request timed out after ${ms} ms`), { code: 'ETIMEDOUT' });

/** Rejects with an `ETIMEDOUT` error after `ms` (the underlying request is left to finish on its own). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (!(ms > 0)) return promise;
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeoutError(ms)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface StorageGuard {
  /**
   * Run one storage operation: breaker check, attempts with timeout and retries inside the deadline.
   * `timeout: false` (body transfers): no attempt timeout and no deadline; retries and breaker still apply.
   */
  run<T>(operation: string, fn: () => Promise<T>, options?: { timeout?: boolean }): Promise<T>;
  /** Fail fast when the breaker is open (for calls that are not wrapped, e.g. opening a read stream). */
  assertAvailable(operation: string): void;
  readonly breaker: CircuitBreaker | null;
}

export function createStorageGuard(options: StorageGuardOptions): StorageGuard {
  const timeoutMs = options.timeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_STORAGE_DEADLINE_MS;
  const breaker = options.circuitBreaker === false ? null : new CircuitBreaker(options.circuitBreaker);
  const retry: RetryOptions =
    options.retry === false
      ? { maxRetries: 0 }
      : { maxRetries: 3, baseDelay: 100, maxDelay: 5000, backoffMultiplier: 2, jitter: 'full', ...options.retry };
  const decides = retry.isRetryable ?? isRetryableError;

  const unavailable = (operation: string, reason: string) =>
    storageUnavailable(options.label, operation, reason, breaker?.retryAfterSeconds() || 1);

  function assertAvailable(operation: string): void {
    if (breaker && breaker.state === 'open') throw unavailable(operation, 'circuit open after repeated failures');
  }

  async function run<T>(operation: string, fn: () => Promise<T>, runOptions?: { timeout?: boolean }): Promise<T> {
    const started = Date.now();
    const attemptMs = runOptions?.timeout === false ? 0 : timeoutMs;
    let lastTransient: Error | undefined;
    const attempt = async () => {
      if (breaker && !breaker.tryAcquire()) {
        throw Object.assign(unavailable(operation, 'circuit open after repeated failures'), { breakerOpen: true });
      }
      try {
        const result = await withTimeout(fn(), attemptMs);
        breaker?.onSuccess();
        return result;
      } catch (err) {
        const transient = decides(err as Error);
        if (transient) {
          lastTransient = err as Error;
          breaker?.onFailure();
        } else {
          // Storage answered (404, 403, ...): it is reachable.
          breaker?.onSuccess();
        }
        throw err;
      }
    };
    try {
      return await withRetry(attempt, {
        ...retry,
        isRetryable: (err) => {
          if ((err as { breakerOpen?: boolean }).breakerOpen) return false;
          if (!decides(err)) return false;
          // Room for one more whole attempt inside the deadline (a call without an attempt timeout, a body
          // transfer, has no deadline either: its length depends on its size).
          return !(deadlineMs > 0) || !attemptMs || Date.now() - started + attemptMs <= deadlineMs;
        },
      });
    } catch (err) {
      if ((err as { breakerOpen?: boolean }).breakerOpen) throw err;
      if (lastTransient === err) throw unavailable(operation, (err as Error).message);
      throw err;
    }
  }

  return { run, assertAvailable, breaker };
}

export type StorageResilienceOptions = Omit<StorageGuardOptions, 'label'>;

/**
 * Any driver behind a timeout, a deadline and a circuit breaker: `stat`, `exists`, `delete`, `copy` and `move`
 * run through the guard (`retry` defaults to none here: the driver keeps its own); `read` and `write` fail fast
 * while the breaker is open. Other members pass through.
 */
export function withStorageResilience<D extends StorageDriver>(driver: D, options: StorageResilienceOptions = {}): D {
  const guard = createStorageGuard({ retry: false, ...options, label: { provider: driver.name } });
  const guarded = new Set(['stat', 'exists', 'delete', 'copy', 'move']);
  const gated = new Set(['read', 'write']);
  return new Proxy(driver, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      if (guarded.has(prop)) {
        return (...args: unknown[]) =>
          guard.run(prop, () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      }
      if (gated.has(prop)) {
        return (...args: unknown[]) => {
          guard.assertAvailable(prop);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}
