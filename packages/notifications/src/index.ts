import {
  defineMailable,
  randomHex,
  type Clock,
  type HttpClient,
  type MailBus,
  type MailableMessage,
  type Notifiable,
  type NotificationBus,
  type NotificationChannel,
  type NotificationDefinition,
  type NotificationStore,
  type SlackChannelDriver,
  type SlackMessage,
  type SmsChannelDriver,
  type SmsMessage,
} from "@tamarak/laravel-ts-core";

export function defineNotification<TPayload, TNotifiable extends Notifiable = Notifiable>(config: {
  name: string;
  via: (notifiable: TNotifiable, payload: TPayload) => readonly NotificationChannel[];
  toMail?: (notifiable: TNotifiable, payload: TPayload) => MailableMessage;
  toDatabase?: (notifiable: TNotifiable, payload: TPayload) => Record<string, unknown>;
  toSlack?: (notifiable: TNotifiable, payload: TPayload) => SlackMessage;
  toSms?: (notifiable: TNotifiable, payload: TPayload) => SmsMessage;
}): NotificationDefinition<TPayload, TNotifiable> {
  return {
    kind: "notification",
    name: config.name,
    via: config.via,
    toMail: config.toMail,
    toDatabase: config.toDatabase,
    toSlack: config.toSlack,
    toSms: config.toSms,
  };
}

export class WebhookSlackDriver implements SlackChannelDriver {
  constructor(
    private readonly http: HttpClient,
    private readonly defaultWebhookUrl?: string,
  ) {}

  async send(webhookUrl: string | undefined, message: SlackMessage): Promise<void> {
    const target = webhookUrl ?? this.defaultWebhookUrl;
    if (!target) {
      throw new Error("No Slack webhook URL configured for notifiable or WebhookSlackDriver.");
    }
    const res = await this.http.redactUrl().acceptJson().post(target, message);
    res.throw();
  }
}

export class WebhookSmsDriver implements SmsChannelDriver {
  constructor(
    private readonly http: HttpClient,
    private readonly endpointUrl: string,
    private readonly bearerToken?: string,
  ) {}

  async send(to: string, message: SmsMessage): Promise<void> {
    let client = this.http.acceptJson();
    if (this.bearerToken) {
      client = client.withToken(this.bearerToken);
    }
    const res = await client.post(this.endpointUrl, { ...message, to });
    res.throw();
  }
}

export class RuntimeNotificationBus implements NotificationBus {
  constructor(
    private readonly mail: MailBus,
    private readonly store: NotificationStore | null,
    private readonly clock: Clock,
    private readonly drivers: {
      readonly slack?: SlackChannelDriver;
      readonly sms?: SmsChannelDriver;
    } = {},
  ) {}

  async send<TPayload, TNotifiable extends Notifiable = Notifiable>(
    notifiableOrList: TNotifiable | readonly TNotifiable[],
    notification: NotificationDefinition<TPayload, TNotifiable>,
    payload: TPayload,
  ): Promise<void> {
    const targets = Array.isArray(notifiableOrList)
      ? (notifiableOrList as readonly TNotifiable[])
      : [notifiableOrList as TNotifiable];

    for (const notifiable of targets) {
      const channels = notification.via(notifiable, payload);
      for (const channel of channels) {
        if (channel === "mail" && notification.toMail) {
          const message = notification.toMail(notifiable, payload);
          const customRoute = notifiable.routeNotificationFor?.("mail");
          const resolvedMessage =
            message.to.length > 0
              ? message
              : {
                  ...message,
                  to: typeof customRoute === "string"
                    ? [customRoute]
                    : notifiable.email
                      ? [notifiable.email]
                      : [],
                };
          const ephemeralMailable = defineMailable<void>({
            name: `notification:${notification.name}`,
            build: () => resolvedMessage,
          });
          await this.mail.send(ephemeralMailable, undefined);
        } else if (channel === "database" && notification.toDatabase && this.store) {
          const data = notification.toDatabase(notifiable, payload);
          await this.store.store({
            id: randomHex(16),
            notifiableType: notifiable.type ?? "user",
            notifiableId: String(notifiable.id ?? "unknown"),
            type: notification.name,
            data,
            readAt: null,
            createdAt: this.clock.now().getTime(),
          });
        } else if (channel === "slack" && notification.toSlack && this.drivers.slack) {
          const slackMsg = notification.toSlack(notifiable, payload);
          const customRoute = notifiable.routeNotificationFor?.("slack");
          const webhookUrl = typeof customRoute === "string" ? customRoute : undefined;
          await this.drivers.slack.send(webhookUrl, slackMsg);
        } else if (channel === "sms" && notification.toSms && this.drivers.sms) {
          const smsMsg = notification.toSms(notifiable, payload);
          const customRoute = notifiable.routeNotificationFor?.("sms");
          const to =
            smsMsg.to ??
            (typeof customRoute === "string" ? customRoute : notifiable.phone ?? "");
          if (!to) {
            throw new Error(`No SMS recipient configured for notification [${notification.name}].`);
          }
          await this.drivers.sms.send(to, smsMsg);
        }
      }
    }
  }
}

export interface SentNotificationRecord<TPayload = unknown, TNotifiable extends Notifiable = Notifiable> {
  readonly notifiable: TNotifiable;
  readonly notification: NotificationDefinition<TPayload, TNotifiable>;
  readonly payload: TPayload;
  readonly channels: readonly NotificationChannel[];
}

/**
 * In-memory test fake for multi-channel notifications (`mail`, `database`, `slack`, `sms`).
 */
export class FakeNotifications implements NotificationBus {
  readonly sent: SentNotificationRecord<any, any>[] = [];

  async send<TPayload, TNotifiable extends Notifiable = Notifiable>(
    notifiableOrList: TNotifiable | readonly TNotifiable[],
    notification: NotificationDefinition<TPayload, TNotifiable>,
    payload: TPayload,
  ): Promise<void> {
    const targets = Array.isArray(notifiableOrList)
      ? (notifiableOrList as readonly TNotifiable[])
      : [notifiableOrList as TNotifiable];

    for (const notifiable of targets) {
      const channels = notification.via(notifiable, payload);
      this.sent.push({ notifiable, notification, payload, channels });
    }
  }

  assertSentTo<TPayload, TNotifiable extends Notifiable = Notifiable>(
    notifiable: TNotifiable,
    notification: NotificationDefinition<TPayload, TNotifiable> | string,
    predicate?: (record: SentNotificationRecord<TPayload, TNotifiable>) => boolean,
  ): void {
    const name = typeof notification === "string" ? notification : notification.name;
    const match = this.sent.some(
      (record) =>
        record.notification.name === name &&
        matchesNotifiable(record.notifiable, notifiable) &&
        (!predicate || predicate(record as SentNotificationRecord<TPayload, TNotifiable>)),
    );
    if (!match) {
      throw new Error(`Expected notification [${name}] to be sent to target notifiable.`);
    }
  }

  assertNotSentTo<TNotifiable extends Notifiable = Notifiable>(
    notifiable: TNotifiable,
    notification: NotificationDefinition<any, TNotifiable> | string,
  ): void {
    const name = typeof notification === "string" ? notification : notification.name;
    const match = this.sent.some(
      (record) =>
        record.notification.name === name &&
        matchesNotifiable(record.notifiable, notifiable),
    );
    if (match) {
      throw new Error(`Expected notification [${name}] NOT to be sent to target notifiable.`);
    }
  }

  assertCount(expected: number): void {
    if (this.sent.length !== expected) {
      throw new Error(`Expected ${expected} notification(s) sent, got ${this.sent.length}.`);
    }
  }

  assertNothingSent(): void {
    this.assertCount(0);
  }
}

function matchesNotifiable(a: Notifiable, b: Notifiable): boolean {
  if (a === b) return true;
  if (a.id !== undefined && b.id !== undefined && String(a.id) === String(b.id)) {
    return (a.type ?? "user") === (b.type ?? "user");
  }
  if (a.email && b.email && a.email === b.email) return true;
  if (a.phone && b.phone && a.phone === b.phone) return true;
  return false;
}
