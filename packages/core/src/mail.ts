import {
  defineJob,
  type MailBus,
  type MailableDefinition,
  type MailableMessage,
  type QueueBus,
} from "./async.js";
import type { HttpClient } from "./http-client.js";
import type { Logger } from "./observability.js";

export interface MailSendResult {
  readonly messageId?: string;
}

export interface MailTransport {
  readonly name: string;
  send(message: MailableMessage): Promise<MailSendResult>;
}

export const SendQueuedMailableJob = defineJob<MailableMessage & { readonly mailableName?: string }, any>({
  name: "laravel:send-queued-mailable",
  queue: "mail",
  tries: 3,
  async handle(ctx, payload) {
    const bus = ctx?.mail as { sendMessage?: (message: MailableMessage) => Promise<void> } | undefined;
    if (bus && typeof bus.sendMessage === "function") {
      await bus.sendMessage(payload);
    }
  },
});

/**
 * Production MailBus delegating `send()` directly to a configured `MailTransport`
 * and `queue()` through `QueueBus` (falling back to immediate `send()` if no queue is wired).
 */
export class TransportMailBus implements MailBus {
  constructor(
    private readonly transport: MailTransport,
    private readonly getQueue?: () => QueueBus,
  ) {}

  async sendMessage(message: MailableMessage): Promise<void> {
    await this.transport.send(message);
  }

  async send<TPayload>(mailable: MailableDefinition<TPayload>, payload: TPayload): Promise<void> {
    await this.transport.send(mailable.build(payload));
  }

  async queue<TPayload>(mailable: MailableDefinition<TPayload>, payload: TPayload): Promise<void> {
    const built = mailable.build(payload);
    const queue = this.getQueue?.();
    if (queue) {
      await queue.dispatch(SendQueuedMailableJob, {
        ...built,
        mailableName: mailable.name,
      });
      return;
    }
    await this.transport.send(built);
  }
}

/**
 * Portable Resend API v1 transport (`POST https://api.resend.com/emails`) using `HttpClient`.
 */
export class ResendMailTransport implements MailTransport {
  readonly name = "resend";

  constructor(
    private readonly http: HttpClient,
    private readonly apiKey: string,
    private readonly defaultFrom = "Laravel TS <no-reply@example.com>",
  ) {}

  async send(message: MailableMessage): Promise<MailSendResult> {
    const res = await this.http
      .withToken(this.apiKey)
      .acceptJson()
      .post("https://api.resend.com/emails", {
        from: message.from ?? this.defaultFrom,
        to: [...message.to],
        ...(message.cc ? { cc: [...message.cc] } : {}),
        ...(message.bcc ? { bcc: [...message.bcc] } : {}),
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        subject: message.subject,
        html: message.html,
        ...(message.text ? { text: message.text } : {}),
      });
    res.throw();
    const body = await res.json<{ id?: string }>();
    return { messageId: body.id };
  }
}

/**
 * Portable Postmark email API transport (`POST https://api.postmarkapp.com/email`) using `HttpClient`.
 */
export class PostmarkMailTransport implements MailTransport {
  readonly name = "postmark";

  constructor(
    private readonly http: HttpClient,
    private readonly serverToken: string,
    private readonly defaultFrom = "no-reply@example.com",
  ) {}

  async send(message: MailableMessage): Promise<MailSendResult> {
    const res = await this.http
      .acceptJson()
      .withHeaders({ "X-Postmark-Server-Token": this.serverToken })
      .post("https://api.postmarkapp.com/email", {
        From: message.from ?? this.defaultFrom,
        To: message.to.join(", "),
        ...(message.cc ? { Cc: message.cc.join(", ") } : {}),
        ...(message.bcc ? { Bcc: message.bcc.join(", ") } : {}),
        ...(message.replyTo ? { ReplyTo: message.replyTo } : {}),
        Subject: message.subject,
        HtmlBody: message.html,
        ...(message.text ? { TextBody: message.text } : {}),
      });
    res.throw();
    const body = await res.json<{ MessageID?: string }>();
    return { messageId: body.MessageID };
  }
}

/**
 * Generic HTTP webhook mail relay transport (e.g., AWS SES proxy, Mailgun bridge, custom relay).
 */
export class WebhookMailTransport implements MailTransport {
  readonly name = "webhook";

  constructor(
    private readonly http: HttpClient,
    private readonly endpointUrl: string,
    private readonly bearerToken?: string,
  ) {}

  async send(message: MailableMessage): Promise<MailSendResult> {
    let client = this.http.acceptJson();
    if (this.bearerToken) {
      client = client.withToken(this.bearerToken);
    }
    const res = await client.post(this.endpointUrl, message);
    res.throw();
    const body = await res.json<{ id?: string; messageId?: string }>().catch(() => ({}));
    const typed = body as { id?: string; messageId?: string };
    return { messageId: typed.messageId ?? typed.id };
  }
}

/**
 * Structured logger mail transport for local development & staging verification.
 */
export class LogMailTransport implements MailTransport {
  readonly name = "log";

  constructor(private readonly logger: Logger) {}

  async send(message: MailableMessage): Promise<MailSendResult> {
    this.logger.info("Mail sent", {
      to: message.to,
      subject: message.subject,
      from: message.from,
    });
    return { messageId: `log-${crypto.randomUUID()}` };
  }
}

/**
 * Failover MailTransport trying each configured transport in order until one succeeds.
 */
export class FailoverMailTransport implements MailTransport {
  readonly name = "failover";

  constructor(private readonly transports: readonly MailTransport[]) {
    if (transports.length === 0) {
      throw new Error("FailoverMailTransport requires at least one underlying transport.");
    }
  }

  async send(message: MailableMessage): Promise<MailSendResult> {
    const errors: string[] = [];
    for (const transport of this.transports) {
      try {
        return await transport.send(message);
      } catch (err) {
        errors.push(`${transport.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`All mail transports failed: ${errors.join("; ")}`);
  }
}
