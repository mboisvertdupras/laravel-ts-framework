import { describe, expect, test } from "bun:test";
import {
  FakeBroadcast,
  ReverbHub,
  RuntimeBroadcastBus,
  defineChannels,
  signPusherAuth,
  verifyPusherAuth,
} from "../src";

describe("Broadcast: Channels, Reverb Protocol & FakeBroadcast", () => {
  test("ChannelRegistry authorizes public, private, and presence channels with parameter matching", async () => {
    const channels = defineChannels<{ id: number; name: string }>((ch) => {
      ch.public("announcements");
      ch.private("orders.{orderId}", (user, params) => user.id === 1 && params.orderId === "42");
      ch.presence("rooms.{roomId}", (user) => ({
        allowed: true,
        id: user.id,
        info: { name: user.name },
      }));
    });

    expect((await channels.authorize("announcements", null)).allowed).toBe(true);
    expect((await channels.authorize("private-orders.42", null)).allowed).toBe(false);
    expect((await channels.authorize("private-orders.42", { id: 2, name: "Bob" })).allowed).toBe(false);
    expect((await channels.authorize("private-orders.42", { id: 1, name: "Ada" })).allowed).toBe(true);

    const presence = await channels.authorize("presence-rooms.lobby", { id: 7, name: "Grace" });
    expect(presence.allowed).toBe(true);
    expect(presence.visibility).toBe("presence");
    expect(presence.member).toEqual({ id: 7, info: { name: "Grace" } });
  });

  test("ReverbHub handles connection handshake, ping/pong, HMAC subscription auth, presence add/remove, and toOthers", async () => {
    const appKey = "reverb-secret-app-key-minimum-32bytes";
    const channels = defineChannels((ch) => {
      ch.public("news");
      ch.private("orders.{id}", () => true);
      ch.presence("chat.{room}", () => true);
    });
    const hub = new ReverbHub(appKey, channels);

    const sentA: Array<Record<string, unknown>> = [];
    const sentB: Array<Record<string, unknown>> = [];

    const sockA = hub.connect({ send: (d) => sentA.push(JSON.parse(d)) });
    const sockB = hub.connect({ send: (d) => sentB.push(JSON.parse(d)) });

    expect(sentA[0]!.event).toBe("pusher:connection_established");

    // Ping/pong
    await hub.handleMessage(sockA.id, JSON.stringify({ event: "pusher:ping" }));
    expect(sentA[1]!.event).toBe("pusher:pong");

    // Reject unauthenticated private channel subscribe
    await hub.handleMessage(
      sockA.id,
      JSON.stringify({ event: "pusher:subscribe", data: { channel: "private-orders.1" } }),
    );
    expect(sentA[2]!.event).toBe("pusher:subscription_error");

    // Accept valid HMAC auth for private channel
    const privAuth = await signPusherAuth(appKey, sockA.id, "private-orders.1");
    expect(await verifyPusherAuth(appKey, privAuth, sockA.id, "private-orders.1")).toBe(true);
    await hub.handleMessage(
      sockA.id,
      JSON.stringify({
        event: "pusher:subscribe",
        data: { channel: "private-orders.1", auth: privAuth },
      }),
    );
    expect(sentA[3]!.event).toBe("pusher_internal:subscription_succeeded");
    expect(hub.subscriberCount("private-orders.1")).toBe(1);

    // Presence subscribe for A & B tracks members & emits member_added / member_removed
    const cdA = JSON.stringify({ user_id: 1, user_info: { name: "Ada" } });
    const presAuthA = await signPusherAuth(appKey, sockA.id, "presence-chat.1", cdA);
    await hub.handleMessage(
      sockA.id,
      JSON.stringify({
        event: "pusher:subscribe",
        data: { channel: "presence-chat.1", auth: presAuthA, channel_data: cdA },
      }),
    );

    const cdB = JSON.stringify({ user_id: 2, user_info: { name: "Bob" } });
    const presAuthB = await signPusherAuth(appKey, sockB.id, "presence-chat.1", cdB);
    await hub.handleMessage(
      sockB.id,
      JSON.stringify({
        event: "pusher:subscribe",
        data: { channel: "presence-chat.1", auth: presAuthB, channel_data: cdB },
      }),
    );

    expect(hub.members("presence-chat.1")).toHaveLength(2);
    expect(sentA.some((m) => m.event === "pusher_internal:member_added")).toBe(true);

    // RuntimeBroadcastBus with excludeSocketId (toOthers)
    const bus = new RuntimeBroadcastBus(hub);
    const beforeCountA = sentA.length;
    const beforeCountB = sentB.length;
    await bus.broadcast("presence-chat.1", "MessagePosted", { text: "hi" }, { excludeSocketId: sockA.id });
    expect(sentA.length).toBe(beforeCountA);
    expect(sentB.length).toBe(beforeCountB + 1);

    // Disconnect removes presence member and notifies peer
    hub.disconnect(sockB.id);
    expect(hub.members("presence-chat.1")).toHaveLength(1);
    expect(sentA.some((m) => m.event === "pusher_internal:member_removed")).toBe(true);
  });

  test("FakeBroadcast captures broadcasted events and asserts expectations", async () => {
    const fake = new FakeBroadcast();
    fake.assertNothingSent();
    await fake.broadcast(["posts.1", "dashboard"], "PostPublished", { id: 1 });
    fake.assertSent("PostPublished");
    fake.assertSentOn("posts.1", "PostPublished", (r) => (r.payload as { id: number }).id === 1);
    fake.assertNotSent("OrderCancelled");
  });
});
