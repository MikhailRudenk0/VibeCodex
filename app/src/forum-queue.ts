import { audit } from "./audit.js";

type Run = (releaseAgent: () => void, signal: AbortSignal) => Promise<void>;
type Job = { route: string; workspace: string; run: Run };
type ActiveJob = { controller: AbortController; phase: "running" | "delivering" };
export type WaitReason = "topic" | "checkout" | "capacity";
type Submission =
  | { status: "started" | "full" }
  | { status: "queued"; reason: WaitReason };

/** Separate the server's agent slots from each topic's delivery ordering. */
export class ForumQueue {
  private readonly waiting: Job[] = [];
  private readonly active = new Map<string, ActiveJob>();
  private readonly workspaces = new Set<string>();
  private agents = 0;

  constructor(private readonly maxConcurrent: number, private readonly maxWaiting = 50) {}

  busy(route: string): boolean {
    return this.active.has(route) || this.waiting.some(job => job.route === route);
  }

  status(route: string) {
    const active = this.active.get(route);
    const waiting = this.waiting.filter(job => job.route === route);
    return {
      phase: active?.phase,
      waiting: waiting.length,
      reason: waiting[0] && this.waitReason(waiting[0]),
    };
  }

  private waitReason(job: Job): WaitReason {
    if (this.active.has(job.route)) return "topic";
    if (this.workspaces.has(job.workspace)) return "checkout";
    return "capacity";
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
    const controller = this.active.get(route)?.controller;
    if (controller && !controller.signal.aborted) {
      controller.abort();
      removed++;
    }
    return removed;
  }

  submit(route: string, workspace: string, run: Run): Submission {
    if (this.waiting.length >= this.maxWaiting) return { status: "full" };
    const job = { route, workspace, run };
    this.waiting.push(job);
    audit("forum.job_queued", { route });
    this.drain();
    if (this.waiting.includes(job)) return { status: "queued", reason: this.waitReason(job) };
    return { status: "started" };
  }

  private drain(): void {
    while (this.agents < this.maxConcurrent) {
      const index = this.waiting.findIndex(job =>
        !this.active.has(job.route) && !this.workspaces.has(job.workspace));
      if (index < 0) return;
      const [job] = this.waiting.splice(index, 1);
      const controller = new AbortController();
      const active: ActiveJob = { controller, phase: "running" };
      this.active.set(job.route, active);
      this.workspaces.add(job.workspace);
      this.agents++;
      let held = true;
      const releaseAgent = () => {
        if (!held) return;
        held = false;
        active.phase = "delivering";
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
