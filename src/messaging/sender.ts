import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * Whatever carries a message to a landlord. One implementation exists: the
 * stand-in outbox, which writes each message to a file on this machine and
 * sends nothing. A real email or text service inside the federal boundary is
 * not chosen and not built (src/messaging/README.md).
 */

export interface OutgoingMessage {
  channel: 'text' | 'email';
  /** An email address, or a phone number as digits with its country code. */
  to: string;
  /** Email only. */
  subject: string | null;
  body: string;
}

export type SendResult = { ok: true; providerRef: string } | { ok: false; reason: string };

export interface MessageSender {
  /** Recorded with every attempt. */
  readonly name: string;
  send(message: OutgoingMessage): Promise<SendResult>;
}

/**
 * The stand-in: appends each message as one JSON line to outbox.jsonl in a
 * directory on this machine. Nothing leaves the machine. Meant for
 * development, tests and demonstrations with made-up landlords only.
 */
export function outboxSender(directory: string, options: { failFor?: (message: OutgoingMessage) => string | null } = {}): MessageSender {
  const file = path.join(directory, 'outbox.jsonl');
  return {
    name: 'stand-in outbox',
    async send(message) {
      const refusal = options.failFor?.(message) ?? null;
      if (refusal) return { ok: false, reason: refusal };
      await mkdir(directory, { recursive: true });
      const providerRef = `outbox-${randomUUID()}`;
      await appendFile(file, `${JSON.stringify({ providerRef, at: new Date().toISOString(), ...message })}\n`, { encoding: 'utf8', mode: 0o600 });
      return { ok: true, providerRef };
    },
  };
}
