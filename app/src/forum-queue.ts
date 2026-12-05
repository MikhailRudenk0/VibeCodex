import { audit } from "./audit.js";

type Run = (releaseAgent: () => void, signal: AbortSignal) => Promise<void>;

/** Separate the server's agent slots from each topic's delivery ordering. */
export class ForumQueue {
  private readonly waiting: { route: string; workspace: string; run: Run }[] = [];
  private readonly active = new Map<string, AbortController>();
  private readonly workspaces = new Set<string>();
  private agents = 0;

  constructor(private readonly maxConcurrent: number, private readonly maxWaiting = 50) {}

  busy(route: string): boolean {
    return this.active.has(route) || this.waiting.some(job => job.route === route);
  }

  cancel(route: string): number {
    let removed = 0;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      if (this.waiting[i].route === route) {
        this.waiting.splice(i, 1);
        audit("forum.job_finished", { route, outcome: "cancelled" });
        removed++;
      }
    }
    const active = this.active.get(route);
    if (active && !active.signal.aborted) {
      active.abort();
      removed++;
    }
    return removed;
  }

  submit(route: string, workspace: string, run: Run): boolean {
    if (this.waiting.length >= this.maxWaiting) return false;
    this.waiting.push({ route, workspace, run });
    audit("forum.job_queued", { route });
    this.drain();
    return true;
  }

  private drain(): void {
    while (this.agents < this.maxConcurrent) {
      const index = this.waiting.findIndex(job =>
        !this.active.has(job.route) && !this.workspaces.has(job.workspace));
      if (index < 0) return;
      const [job] = this.waiting.splice(index, 1);
      const controller = new AbortController();
      this.active.set(job.route, controller);
      this.workspaces.add(job.workspace);
      this.agents++;
      let held = true;
      const releaseAgent = () => {
        if (!held) return;
        held = false;
        this.workspaces.delete(job.workspace);
        this.agents--;
        this.drain();
      };
      void Promise.resolve().then(() => job.run(releaseAgent, controller.signal))
        .catch(err => console.error("Forum task failed:", err instanceof Error ? err.name : "UnknownError"))
        .finally(() => {
          this.active.delete(job.route);
          audit("forum.job_finished", { route: job.route });
          releaseAgent();
          this.drain();
        });
    }
  }
}
