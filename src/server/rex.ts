import type { RexDelivery } from "../shared/types";

type Target = { agent: string; host: string; rexBlock?: string | null };
type Send = (delivery: RexDelivery) => void;
type Pending = {
  watcher: Send;
  delivery: RexDelivery;
  finish: (ok: boolean) => void;
};

function key(target: Target): string {
  return JSON.stringify([target.agent.toLowerCase(), target.host.toLowerCase(), target.rexBlock]);
}

/** A private channel per explicitly enrolled pane. Never replay claims on the public event stream. */
export class RexWatchers {
  private watchers = new Map<string, Send>();
  private pending = new Map<string, Pending>();

  constructor(private changed: () => void, private timeoutMs = 15_000) {}

  connected(target: Target): boolean {
    return Boolean(target.rexBlock && this.watchers.has(key(target)));
  }

  register(target: Target, send: Send): () => void {
    const id = key(target);
    this.watchers.set(id, send);
    this.changed();
    return () => {
      for (const p of this.pending.values()) {
        if (p.watcher === send) p.finish(false);
      }
      if (this.watchers.get(id) === send) {
        this.watchers.delete(id);
        this.changed();
      }
    };
  }

  deliver(target: Target, delivery: RexDelivery): Promise<boolean> {
    const watcher = this.watchers.get(key(target));
    if (!watcher) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        this.pending.delete(delivery.claim);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), this.timeoutMs);
      this.pending.set(delivery.claim, { watcher, delivery, finish });
      try {
        watcher(delivery);
      } catch {
        finish(false);
      }
    });
  }

  acknowledge(postId: string, replyId: string, claim: string, ok: boolean): boolean {
    const pending = this.pending.get(claim);
    if (!pending || pending.delivery.postId !== postId || pending.delivery.replyId !== replyId) return false;
    pending.finish(ok);
    return true;
  }

  stop(): void {
    for (const p of this.pending.values()) p.finish(false);
    this.watchers.clear();
  }
}
