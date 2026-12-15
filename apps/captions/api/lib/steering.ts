import { randomUUID } from "node:crypto";

// The signal belongs to one running reply, even when several chats share a computer.
// Only the current relay request may collect input for it. A rejected or undelivered
// message stays in the chat's ordinary queue.
const active = new WeakMap<AbortSignal, Steering>();
export function steerReply(signal: AbortSignal, text: string, accepted?: () => void, id?: string): Promise<boolean> {
  return active.get(signal)?.offer(text, accepted, id) ?? Promise.resolve(false);
}

export function canSteer(signal?: AbortSignal): boolean | undefined {
  return signal && active.get(signal)?.supported;
}

export class Steering {
  private input?: { id: string; text: string; finish: (accepted: boolean) => void; sent: boolean };
  private wake?: () => void;
  supported?: boolean;
  private closed = false;

  constructor(private readonly signal: AbortSignal) {
    active.set(signal, this);
  }

  offer(text: string, accepted?: () => void, id: string = randomUUID()): Promise<boolean> {
    if (this.supported === false || this.closed || this.input || this.signal.aborted || !text.trim()) return Promise.resolve(false);
    return new Promise((resolve) => {
      // A previous Mac app may have no input channel. Don't hold the sender open for it.
      const timer = setTimeout(() => {
        if (!this.input?.sent) this.ack(id, false);
      }, 15_000);
      this.input = {
        id, text, sent: false,
        finish: (ok) => {
          clearTimeout(timer);
          resolve(ok);
          if (ok) accepted?.();
        },
      };
      this.wake?.();
    });
  }

  async listen(): Promise<{ id?: string; text?: string }> {
    this.supported = true;
    if (!this.input && !this.closed) {
      this.wake?.();
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          if (this.wake === finish) this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, 15_000);
        this.wake = finish;
      });
    }
    const input = this.input;
    if (!input || this.closed) return {};
    input.sent = true;
    return { id: input.id, text: input.text };
  }

  unavailable() {
    this.supported = false;
    if (this.input && !this.input.sent) this.ack(this.input.id, false);
  }

  ack(id: string, accepted: boolean) {
    if (this.input?.id !== id) return false;
    const input = this.input;
    this.input = undefined;
    input.finish(accepted);
    return true;
  }

  close() {
    this.closed = true;
    if (active.get(this.signal) === this) active.delete(this.signal);
    if (this.input) this.ack(this.input.id, false);
    this.wake?.();
  }
}
