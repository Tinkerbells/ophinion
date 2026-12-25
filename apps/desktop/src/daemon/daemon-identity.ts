// Identity for one daemon process: the pid alone is not enough because pid reuse can make a
// stale record point at an unrelated process. The daemon's start timestamp disambiguates it.

export interface DaemonIdentity {
  readonly pid: number;
  readonly startedAt: string;
}

export function sameDaemonIdentity(
  left: DaemonIdentity | null | undefined,
  right: DaemonIdentity | null | undefined,
): boolean {
  if (!left || !right) return false;
  return left.pid === right.pid && left.startedAt === right.startedAt;
}
