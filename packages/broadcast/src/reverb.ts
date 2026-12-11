import { defineInput, hmacSign, hmacVerify, randomHex } from "@tamarak/laravel-ts-core";
import { json, type RequestContext } from "@tamarak/laravel-ts-http";
import type { ChannelRegistry, PresenceMemberInfo } from "./channels.js";

const BroadcastAuthInput = defineInput({
  authorize: "authenticated",
  schema: {
    "~standard": {
      version: 1 as const,
      vendor: "@tamarak/laravel-ts",
      types: undefined as unknown as {
        readonly input: { channel_name: string; socket_id: string };
        readonly output: { channel_name: string; socket_id: string };
      },
      validate(value: unknown) {
        const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
        const issues: Array<{ message: string; path: string[] }> = [];
        if (typeof obj.channel_name !== "string" || !obj.channel_name) {
          issues.push({ message: "The channel_name field is required.", path: ["channel_name"] });
        }
        if (typeof obj.socket_id !== "string" || !obj.socket_id) {
          issues.push({ message: "The socket_id field is required.", path: ["socket_id"] });
        }
        if (issues.length > 0) return { issues };
        return {
          value: {
            channel_name: obj.channel_name as string,
            socket_id: obj.socket_id as string,
          },
        };
      },
    },
  },
});

export interface ReverbSocket {
  readonly id: string;
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

export interface PusherWireMessage {
  readonly event: string;
  readonly channel?: string;
  readonly data?: unknown;
}

export async function signPusherAuth(
  appKey: string,
  socketId: string,
  channelName: string,
  channelData?: string,
  publicKey = "reverb-key",
): Promise<string> {
  const stringToSign = channelData
    ? `${socketId}:${channelName}:${channelData}`
    : `${socketId}:${channelName}`;
  const sig = await hmacSign(appKey, stringToSign, "pusher-reverb");
  return `${publicKey}:${sig}`;
}

export async function verifyPusherAuth(
  appKey: string,
  auth: string,
  socketId: string,
  channelName: string,
  channelData?: string,
): Promise<boolean> {
  const colonIdx = auth.indexOf(":");
  if (colonIdx <= 0) return false;
  const sig = auth.slice(colonIdx + 1);
  const stringToSign = channelData
    ? `${socketId}:${channelName}:${channelData}`
    : `${socketId}:${channelName}`;
  return hmacVerify(appKey, stringToSign, sig, "pusher-reverb");
}

interface SocketSession {
  readonly socket: ReverbSocket;
  readonly subscriptions: Set<string>;
}

/**
 * Transport-agnostic Pusher / Laravel Reverb WebSocket protocol hub.
 * Works identically on Bun WebSockets, Cloudflare Durable Objects, and unit tests.
 */
export class ReverbHub {
  private readonly sockets = new Map<string, SocketSession>();
  private readonly channelsMap = new Map<string, Set<string>>();
  private readonly presenceMembers = new Map<string, Map<string, PresenceMemberInfo>>();

  constructor(
    private readonly appKey: string,
    private readonly registry?: ChannelRegistry<any>,
    private readonly publicKey = "reverb-key",
  ) {}

  connect(socket?: Partial<ReverbSocket> & Pick<ReverbSocket, "send">): ReverbSocket {
    const id = socket?.id ?? `${Math.floor(Math.random() * 900_000) + 100_000}.${randomHex(4)}`;
    const wrapped: ReverbSocket = {
      id,
      send: (data) => socket?.send(data),
      close: socket?.close,
    };
    this.sockets.set(id, { socket: wrapped, subscriptions: new Set() });
    wrapped.send(
      JSON.stringify({
        event: "pusher:connection_established",
        data: JSON.stringify({ socket_id: id, activity_timeout: 30 }),
      }),
    );
    return wrapped;
  }

  disconnect(socketId: string): void {
    const session = this.sockets.get(socketId);
    if (!session) return;
    for (const channelName of [...session.subscriptions]) {
      this.unsubscribeSocket(socketId, channelName);
    }
    this.sockets.delete(socketId);
  }

  async handleMessage(socketId: string, rawMessage: string): Promise<void> {
    const session = this.sockets.get(socketId);
    if (!session) return;

    let msg: PusherWireMessage;
    try {
      msg = JSON.parse(rawMessage) as PusherWireMessage;
    } catch {
      return;
    }

    if (msg.event === "pusher:ping") {
      session.socket.send(JSON.stringify({ event: "pusher:pong", data: {} }));
      return;
    }

    if (msg.event === "pusher:subscribe") {
      const payload = (typeof msg.data === "string" ? JSON.parse(msg.data) : msg.data) as {
        channel?: string;
        auth?: string;
        channel_data?: string;
      };
      const channelName = payload?.channel;
      if (!channelName) return;

      const visibility = this.registry?.detectVisibility(channelName) ??
        (channelName.startsWith("presence-")
          ? "presence"
          : channelName.startsWith("private-")
            ? "private"
            : "public");

      if (visibility !== "public") {
        if (!payload.auth) {
          this.sendSubscriptionError(session.socket, channelName, "Auth signature required.");
          return;
        }
        const ok = await verifyPusherAuth(
          this.appKey,
          payload.auth,
          socketId,
          channelName,
          payload.channel_data,
        );
        if (!ok) {
          this.sendSubscriptionError(session.socket, channelName, "Invalid auth signature.");
          return;
        }
      }

      session.subscriptions.add(channelName);
      let subscribers = this.channelsMap.get(channelName);
      if (!subscribers) {
        subscribers = new Set();
        this.channelsMap.set(channelName, subscribers);
      }
      subscribers.add(socketId);

      if (visibility === "presence") {
        let parsedMember: PresenceMemberInfo = { id: socketId };
        if (payload.channel_data) {
          try {
            const cd = JSON.parse(payload.channel_data) as { user_id?: string | number; user_info?: Record<string, unknown> };
            parsedMember = { id: cd.user_id ?? socketId, info: cd.user_info ?? {} };
          } catch {
            // keep fallback
          }
        }
        let members = this.presenceMembers.get(channelName);
        if (!members) {
          members = new Map();
          this.presenceMembers.set(channelName, members);
        }
        members.set(socketId, parsedMember);

        const hash: Record<string, unknown> = {};
        const ids: string[] = [];
        for (const member of members.values()) {
          const mid = String(member.id);
          ids.push(mid);
          hash[mid] = member.info ?? {};
        }

        session.socket.send(
          JSON.stringify({
            event: "pusher_internal:subscription_succeeded",
            channel: channelName,
            data: JSON.stringify({
              presence: {
                ids,
                hash,
                count: ids.length,
              },
            }),
          }),
        );

        await this.broadcast(
          channelName,
          "pusher_internal:member_added",
          { user_id: parsedMember.id, user_info: parsedMember.info ?? {} },
          { excludeSocketId: socketId },
        );
        return;
      }

      session.socket.send(
        JSON.stringify({
          event: "pusher_internal:subscription_succeeded",
          channel: channelName,
          data: "{}",
        }),
      );
      return;
    }

    if (msg.event === "pusher:unsubscribe") {
      const payload = (typeof msg.data === "string" ? JSON.parse(msg.data) : msg.data) as { channel?: string };
      if (payload?.channel) {
        this.unsubscribeSocket(socketId, payload.channel);
      }
      return;
    }

    if (msg.event.startsWith("client-") && msg.channel && session.subscriptions.has(msg.channel)) {
      await this.broadcast(msg.channel, msg.event, msg.data, { excludeSocketId: socketId });
    }
  }

  async broadcast(
    channels: string | readonly string[],
    event: string,
    payload: unknown,
    options: { readonly excludeSocketId?: string } = {},
  ): Promise<void> {
    const channelList = typeof channels === "string" ? [channels] : [...channels];
    const encodedData = typeof payload === "string" ? payload : JSON.stringify(payload);

    for (const channelName of channelList) {
      const subscribers = this.channelsMap.get(channelName);
      if (!subscribers) continue;
      const frame = JSON.stringify({
        event,
        channel: channelName,
        data: encodedData,
      });
      for (const socketId of subscribers) {
        if (options.excludeSocketId && socketId === options.excludeSocketId) continue;
        this.sockets.get(socketId)?.socket.send(frame);
      }
    }
  }

  members(channelName: string): PresenceMemberInfo[] {
    const members = this.presenceMembers.get(channelName);
    return members ? [...members.values()] : [];
  }

  subscriberCount(channelName: string): number {
    return this.channelsMap.get(channelName)?.size ?? 0;
  }

  private unsubscribeSocket(socketId: string, channelName: string): void {
    this.sockets.get(socketId)?.subscriptions.delete(channelName);
    const subscribers = this.channelsMap.get(channelName);
    if (subscribers) {
      subscribers.delete(socketId);
      if (subscribers.size === 0) {
        this.channelsMap.delete(channelName);
      }
    }

    const members = this.presenceMembers.get(channelName);
    if (members) {
      const removed = members.get(socketId);
      members.delete(socketId);
      if (members.size === 0) {
        this.presenceMembers.delete(channelName);
      }
      if (removed) {
        void this.broadcast(channelName, "pusher_internal:member_removed", { user_id: removed.id });
      }
    }
  }

  private sendSubscriptionError(socket: ReverbSocket, channel: string, error: string): void {
    socket.send(
      JSON.stringify({
        event: "pusher:subscription_error",
        channel,
        data: JSON.stringify({ type: "AuthError", error, status: 403 }),
      }),
    );
  }
}

/**
 * Portable `/broadcasting/auth` HTTP handler returning signed Pusher/Reverb credentials
 * for private and presence channels authorized via `ChannelRegistry`.
 */
export function broadcastingAuthHandler<TCtx extends RequestContext<any, any, any, any> = RequestContext>(
  registry: ChannelRegistry<any>,
  publicKey = "reverb-key",
) {
  return async (ctx: TCtx) => {
    const input = await ctx.validate(BroadcastAuthInput);
    const channelName = input.channel_name;
    const socketId = input.socket_id;

    const decision = await registry.authorize(channelName, ctx.auth.user());
    if (!decision.allowed) {
      return json({ message: "Unauthorized channel subscription." }, 403);
    }

    if (decision.visibility === "presence") {
      const channelData = JSON.stringify({
        user_id: decision.member?.id ?? "anonymous",
        user_info: decision.member?.info ?? {},
      });
      const auth = await signPusherAuth(ctx.appKey, socketId, channelName, channelData, publicKey);
      return json({ auth, channel_data: channelData });
    }

    const auth = await signPusherAuth(ctx.appKey, socketId, channelName, undefined, publicKey);
    return json({ auth });
  };
}
