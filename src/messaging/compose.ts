import type { OutgoingMessage } from './sender.js';

/**
 * The words of a vacancy request. Pure.
 *
 * The wording is ours and is a placeholder: FEMA has not approved it, nor the
 * name it is sent under. It says only what the landlord needs: which unit,
 * the one question, where to answer, and until when. It names no household,
 * asks for nothing but yes or no, and never asks for a password or payment.
 * A text message carries no opt-out line, because nothing yet acts on one
 * (src/messaging/README.md).
 */

export interface RequestFacts {
  channel: 'text' | 'email';
  to: string;
  /** The unit's address as the landlord gave it, on one line. */
  address: string;
  /** The answer page for this delivery. */
  link: string;
  linkExpiresAt: Date;
  /** The disaster's declaration number, so the landlord knows which program asks. */
  declarationNumber: string;
}

function untilText(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function composeVacancyRequest(f: RequestFacts): OutgoingMessage {
  if (f.channel === 'text') {
    return {
      channel: 'text',
      to: f.to,
      subject: null,
      body: `FEMA housing (${f.declarationNumber}): is ${f.address} still available to lease? Answer yes or no here: ${f.link}`,
    };
  }
  return {
    channel: 'email',
    to: f.to,
    subject: `Is ${f.address} still available?`,
    body: [
      `${f.address} is on offer as housing FEMA may lease for households displaced by disaster ${f.declarationNumber}, either because you offered it to FEMA or because it is listed for rent with you as its contact.`,
      '',
      'FEMA offers a unit to a household only when its owner or manager has said recently that it is still available. Please tell us, yes or no:',
      '',
      f.link,
      '',
      `The link works once, until ${untilText(f.linkExpiresAt)}.`,
      '',
      'FEMA will never ask you for a password or a payment in a message like this. If this unit is nothing to do with you, you can ignore this message.',
    ].join('\n'),
  };
}
