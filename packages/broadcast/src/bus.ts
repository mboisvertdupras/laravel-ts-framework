import type { BroadcastBus } from "@tamarak/laravel-ts-core";
import type { ReverbHub } from "./reverb.js";

export class RuntimeBroadcastBus implements BroadcastBus {
  constructor(private readonly hub: ReverbHub) {}

  async broadcast(
    channels: string | readonly string[],
    event: string,
    payload: unknown,
    options?: { readonly excludeSocketId?: string },
  ): Promise<void> {
    await this.hub.broadcast(channels, event, payload, options);
  }
}

export interface BroadcastedEventRecord {
  readonly channels: readonly string[];
  readonly event: string;
  readonly payload: unknown;
  readonly excludeSocketId?: string;
}

/**
 * In-memory BroadcastBus test fake with channel/event assertions.
 */
export class FakeBroadcast implements BroadcastBus {
  readonly sent: BroadcastedEventRecord[] = [];

  async broadcast(
    channels: string | readonly string[],
    event: string,
    payload: unknown,
    options?: { readonly excludeSocketId?: string },
  ): Promise<void> {
    const list = typeof channels === "string" ? [channels] : [...channels];
    this.sent.push({
      channels: list,
      event,
      payload,
      excludeSocketId: options?.excludeSocketId,
    });
  }

  assertSent(event: string, predicate?: (record: BroadcastedEventRecord) => boolean): void {
    const ok = this.sent.some((r) => r.event === event && (!predicate || predicate(r)));
    if (!ok) {
      throw new Error(`Expected broadcast event [${event}] to be sent.`);
    }
  }

  assertSentOn(channel: string, event: string, predicate?: (record: BroadcastedEventRecord) => boolean): void {
    const ok = this.sent.some(
      (r) => r.event === event && r.channels.includes(channel) && (!predicate || predicate(r)),
    );
    if (!ok) {
      throw new Error(`Expected broadcast event [${event}] on channel [${channel}].`);
    }
  }

  assertNotSent(event: string): void {
    if (this.sent.some((r) => r.event === event)) {
      throw new Error(`Expected broadcast event [${event}] NOT to be sent.`);
    }
  }

  assertNothingSent(): void {
    if (this.sent.length > 0) {
      throw new Error(`Expected no broadcast events, got ${this.sent.length}.`);
    }
  }
}
