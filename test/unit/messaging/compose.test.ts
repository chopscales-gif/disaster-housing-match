import { describe, expect, it } from 'vitest';
import { composeVacancyRequest } from '../../../src/messaging/compose.js';

const FACTS = {
  to: 'x', address: '12 Synthetic Lane, Exampleville, TN 38000', link: 'https://owners.example.invalid/answer/abc',
  linkExpiresAt: new Date('2026-11-27T12:00:00Z'), declarationNumber: 'DR-0000',
};

describe('the words of a vacancy request', () => {
  it('asks one question by text, with the link, and nothing else', () => {
    const m = composeVacancyRequest({ ...FACTS, channel: 'text' });
    expect(m).toEqual({
      channel: 'text', to: 'x', subject: null,
      body: 'FEMA housing (DR-0000): is 12 Synthetic Lane, Exampleville, TN 38000 still available to lease? Answer yes or no here: https://owners.example.invalid/answer/abc',
    });
  });

  it('says by email how long the link works and that FEMA never asks for a password or payment', () => {
    const m = composeVacancyRequest({ ...FACTS, channel: 'email' });
    expect(m.subject).toBe('Is 12 Synthetic Lane, Exampleville, TN 38000 still available?');
    expect(m.body).toContain('https://owners.example.invalid/answer/abc');
    expect(m.body).toContain('until 2026-11-27 12:00 UTC');
    expect(m.body).toContain('never ask you for a password or a payment');
  });

  it('names no household and asks for nothing but yes or no', () => {
    for (const channel of ['text', 'email'] as const) {
      const body = composeVacancyRequest({ ...FACTS, channel }).body.toLowerCase();
      expect(body).not.toMatch(/household (of|size)|survivor|case/);
    }
  });
});
