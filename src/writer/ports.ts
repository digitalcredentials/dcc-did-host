/**
 * The writer's own bookkeeping, kept beside the key record: who is
 * reconciling now, and since when each subject's mint has been due. Neither
 * is part of the core; each has a DynamoDB adapter
 * (`src/adapters/aws/dynamodb-run-state.ts`).
 */

/**
 * Lets one reconcile work at a time. A lease expires, so a run that died
 * without releasing it does not block the others for long.
 */
export interface LeasePort {
  /**
   * Take the lease for `owner` until `expiresAt`, if nobody holds it or the
   * holder's lease has expired by `now`. False if it is held.
   */
  tryAcquire(owner: string, now: Date, expiresAt: Date): Promise<boolean>
  /** Give the lease up. Does nothing if `owner` no longer holds it. */
  release(owner: string): Promise<void>
}

/**
 * Since when each subject's mint has been due, by subject name, as ISO
 * times; only subjects whose mint is not done are in it.
 */
export type DueSince = Readonly<Record<string, string>>

export interface DueTimesPort {
  read(): Promise<DueSince>
  write(since: DueSince): Promise<void>
}
