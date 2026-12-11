import { describe, expect, test } from "bun:test";
import { FakeClock, FakeHttp, FakeMail, type NotificationStore, type StoredNotificationRecord } from "@tamarak/laravel-ts-core";
import {
  FakeNotifications,
  RuntimeNotificationBus,
  WebhookSlackDriver,
  WebhookSmsDriver,
  defineNotification,
} from "../src";

class MemoryNotificationStore implements NotificationStore {
  readonly records: StoredNotificationRecord[] = [];

  async store(record: StoredNotificationRecord): Promise<void> {
    this.records.push(record);
  }

  async forNotifiable(notifiableType: string, notifiableId: string): Promise<StoredNotificationRecord[]> {
    return this.records.filter(
      (r) => r.notifiableType === notifiableType && r.notifiableId === notifiableId,
    );
  }

  async markAsRead(id: string, readAtMs: number): Promise<void> {
    const idx = this.records.findIndex((r) => r.id === id);
    if (idx >= 0) {
      this.records[idx] = { ...this.records[idx]!, readAt: readAtMs };
    }
  }
}

describe("Notifications: Multi-Channel Mail & Database + FakeNotifications", () => {
  test("dispatches across mail and database channels and supports FakeNotifications assertions", async () => {
    const clock = new FakeClock();
    const mail = new FakeMail();
    const store = new MemoryNotificationStore();
    const bus = new RuntimeNotificationBus(mail, store, clock);

    const WelcomeNotification = defineNotification<{ plan: string }>({
      name: "WelcomeNotification",
      via: () => ["mail", "database"],
      toMail(user, payload) {
        return {
          to: user.email ? [user.email] : [],
          subject: `Welcome to ${payload.plan}`,
          html: `<p>Plan: ${payload.plan}</p>`,
        };
      },
      toDatabase(_user, payload) {
        return { message: `Subscribed to ${payload.plan}` };
      },
    });

    const user = { id: 42, email: "ada@example.com", type: "user" };
    await bus.send(user, WelcomeNotification, { plan: "Pro" });

    expect(mail.messages).toHaveLength(1);
    expect(mail.messages[0]!.message.to).toEqual(["ada@example.com"]);
    expect(mail.messages[0]!.message.subject).toBe("Welcome to Pro");

    const stored = await store.forNotifiable("user", "42");
    expect(stored).toHaveLength(1);
    expect(stored[0]!.type).toBe("WelcomeNotification");
    expect(stored[0]!.data).toEqual({ message: "Subscribed to Pro" });

    // FakeNotifications
    const fake = new FakeNotifications();
    fake.assertNothingSent();
    await fake.send(user, WelcomeNotification, { plan: "Enterprise" });
    fake.assertCount(1);
    fake.assertSentTo(user, WelcomeNotification, (rec) => rec.payload.plan === "Enterprise");
    fake.assertNotSentTo({ id: 99, email: "other@example.com" }, WelcomeNotification);
  });

  test("dispatches across Slack webhook and SMS channels via FakeHttp", async () => {
    const clock = new FakeClock();
    const mail = new FakeMail();
    const fakeHttp = new FakeHttp(clock);
    fakeHttp.stub("https://hooks.slack.com/*", { status: 200, body: { ok: true } });
    fakeHttp.stub("https://sms.example.test/*", { status: 202, body: { sid: "SM123" } });

    const client = fakeHttp.asClient();
    const bus = new RuntimeNotificationBus(mail, null, clock, {
      slack: new WebhookSlackDriver(client),
      sms: new WebhookSmsDriver(client, "https://sms.example.test/messages", "sms-token"),
    });

    const IncidentAlert = defineNotification<{ severity: string }>({
      name: "IncidentAlert",
      via: () => ["slack", "sms"],
      toSlack: (_u, p) => ({ channel: "#alerts", text: `Incident severity: ${p.severity}` }),
      toSms: (_u, p) => ({ text: `ALERT [${p.severity}]` }),
    });

    await bus.send(
      {
        id: 1,
        phone: "+15550100",
        routeNotificationFor: (ch) =>
          ch === "slack" ? "https://hooks.slack.com/services/T/B/X" : undefined,
      },
      IncidentAlert,
      { severity: "SEV-1" },
    );

    fakeHttp.assertSentCount(2);
    fakeHttp.assertSent(
      (r) =>
        r.url === "https://hooks.slack.com/services/T/B/X" &&
        r.json<{ text: string }>()?.text === "Incident severity: SEV-1",
    );
    fakeHttp.assertSent(
      (r) =>
        r.url === "https://sms.example.test/messages" &&
        r.headers.authorization === "Bearer sms-token" &&
        r.json<{ to: string; text: string }>()?.to === "+15550100",
    );

    // Failed Slack webhook request redacts secret webhook path in error message
    fakeHttp.stub("https://hooks.slack.com/*", { status: 404, body: "channel_not_found" });
    await expect(
      bus.send(
        {
          id: 2,
          routeNotificationFor: () => "https://hooks.slack.com/services/T111/B222/SECRET_SLACK_PATH",
        },
        IncidentAlert,
        { severity: "SEV-2" },
      ),
    ).rejects.toThrow("https://hooks.slack.com/[redacted]");
  });
});
