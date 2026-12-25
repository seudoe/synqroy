import { limits } from '@synqroy/core';

/** Every extension limit in one object (prompt 05 §5.5). The runtime monitor shows these. */
export interface ExtensionLimits {
  readonly activateTimeoutMs: number;
  readonly idleShutdownMs: number;
  readonly deactivateGraceMs: number;
  readonly maxActiveHosts: number;
  readonly heartbeatEveryMs: number;
  readonly heartbeatDeadMs: number;
  readonly jobBudgetMs: number;
  readonly memoryPollMs: number;
  readonly memoryWarnBytes: number;
  readonly memoryKillBytes: number;
  readonly maxInFlight: number;
  readonly maxMessageBytes: number;
  readonly maxUpsertMany: number;
  readonly kvValueBytes: number;
  readonly kvTotalLocalBytes: number;
  readonly kvTotalSyncedBytes: number;
  readonly secretValueBytes: number;
  readonly quarantineCrashes: number;
  readonly quarantineWindowMs: number;
  readonly violationsToQuarantine: number;
  readonly rate: {
    readonly read: RateLimit;
    readonly write: RateLimit;
    readonly notify: RateLimit;
    readonly status: RateLimit;
    readonly network: RateLimit;
    readonly other: RateLimit;
  };
  readonly network: {
    readonly timeoutMs: number;
    readonly maxResponseBytes: number;
    readonly maxConcurrent: number;
    readonly maxRedirects: number;
  };
}

/** `perSecond` tokens refill per second up to `burst`. */
export interface RateLimit {
  readonly perSecond: number;
  readonly burst: number;
}

export const DEFAULT_LIMITS: ExtensionLimits = {
  activateTimeoutMs: 10_000,
  idleShutdownMs: 5 * 60_000,
  deactivateGraceMs: 5_000,
  maxActiveHosts: 4,
  heartbeatEveryMs: 5_000,
  heartbeatDeadMs: 15_000,
  jobBudgetMs: 60_000,
  memoryPollMs: 10_000,
  memoryWarnBytes: 256 * 1024 * 1024,
  memoryKillBytes: 512 * 1024 * 1024,
  maxInFlight: 64,
  maxMessageBytes: 1024 * 1024,
  maxUpsertMany: 2000,
  kvValueBytes: 256 * 1024,
  kvTotalLocalBytes: 5 * 1024 * 1024,
  kvTotalSyncedBytes: limits.extDataPerExtensionMaxBytes,
  secretValueBytes: 16 * 1024,
  quarantineCrashes: 3,
  quarantineWindowMs: 10 * 60_000,
  violationsToQuarantine: 50,
  rate: {
    read: { perSecond: 50, burst: 100 },
    write: { perSecond: 10, burst: 40 },
    notify: { perSecond: 1 / 60, burst: 3 },
    status: { perSecond: 2, burst: 6 },
    network: { perSecond: 10, burst: 20 },
    other: { perSecond: 20, burst: 40 },
  },
  network: {
    timeoutMs: 30_000,
    maxResponseBytes: 10 * 1024 * 1024,
    maxConcurrent: 6,
    maxRedirects: 5,
  },
};

/** Reserved path inside every `synqroy-ext://<id>/` origin for our trusted bootstrap files. */
export const HOST_PREFIX = '/__host/';
export const EXT_SCHEME = 'synqroy-ext';

/**
 * What `engines.synqroy` in a manifest is compared with. The app itself is still unreleased
 * (0.0.0), so the extension platform states its own compatibility version.
 */
export const EXT_COMPAT_VERSION = '1.1.0';
