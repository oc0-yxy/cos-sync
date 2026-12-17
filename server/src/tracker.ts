/** Tracks in-flight local HTTP downloads so cleanup never deletes a file mid-transfer. */
export class ActiveDownloadTracker {
  private readonly counts = new Map<number, number>();

  begin(jobId: number): void {
    this.counts.set(jobId, (this.counts.get(jobId) ?? 0) + 1);
  }

  end(jobId: number): void {
    const next = (this.counts.get(jobId) ?? 0) - 1;
    if (next <= 0) {
      this.counts.delete(jobId);
    } else {
      this.counts.set(jobId, next);
    }
  }

  isActive(jobId: number): boolean {
    return this.counts.has(jobId);
  }

  get activeCount(): number {
    return this.counts.size;
  }
}
