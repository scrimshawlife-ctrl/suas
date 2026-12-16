import { vi } from 'vitest';
import { SESSION_CHANNEL } from '../app/session-broadcast';

/**
 * In-memory BroadcastChannel for tests: a message reaches every other open channel of the same
 * name, never the sender, as in browsers. Install it before the app first opens a channel.
 */
export class FakeBroadcastChannel extends EventTarget {
  static open: FakeBroadcastChannel[] = [];

  constructor(readonly name: string) {
    super();
    FakeBroadcastChannel.open.push(this);
  }

  postMessage(data: unknown): void {
    for (const other of FakeBroadcastChannel.open) {
      if (other !== this && other.name === this.name) {
        other.dispatchEvent(new MessageEvent('message', { data }));
      }
    }
  }

  close(): void {
    FakeBroadcastChannel.open = FakeBroadcastChannel.open.filter((channel) => channel !== this);
  }
}

export function installFakeBroadcastChannel(): void {
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
}

/** A channel standing in for another open tab; `received` collects what it heard. */
export function otherTab(): { channel: FakeBroadcastChannel; received: unknown[] } {
  const channel = new FakeBroadcastChannel(SESSION_CHANNEL);
  const received: unknown[] = [];
  channel.addEventListener('message', (event) => received.push((event as MessageEvent).data));
  return { channel, received };
}
