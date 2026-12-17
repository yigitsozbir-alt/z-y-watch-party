/**
 * Server-synchronised clock. Both phones compute "where the video should be
 * now" from a timestamp, so they must agree on what "now" is even when one
 * device clock is a few seconds off.
 */
export class ServerClock {
  private offset = 0;
  private synced = false;

  constructor(private readonly fetchServerMs: () => Promise<number>) {}

  now(): number {
    return Date.now() + this.offset;
  }

  isSynced(): boolean {
    return this.synced;
  }

  getOffset(): number {
    return this.offset;
  }

  /** NTP-style estimate: keep the sample with the smallest round trip. */
  async sync(samples = 3): Promise<{ rtt: number; offset: number } | null> {
    let best: { rtt: number; offset: number } | null = null;
    for (let i = 0; i < samples; i++) {
      const t0 = Date.now();
      try {
        const server = await this.fetchServerMs();
        const t1 = Date.now();
        const rtt = t1 - t0;
        const offset = server - (t0 + rtt / 2);
        if (Number.isFinite(offset) && rtt >= 0 && (!best || rtt < best.rtt)) best = { rtt, offset };
      } catch {
        /* keep previous offset */
      }
    }
    if (best) {
      this.offset = best.offset;
      this.synced = true;
    }
    return best;
  }
}
