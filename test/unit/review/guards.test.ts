import { describe, expect, it } from 'vitest';
import { formRefusal, screenOrigin } from '../../../src/review/screen/server.js';

const expected = { origin: 'http://127.0.0.1:54480', token: 'right-token' };
const FORM = 'application/x-www-form-urlencoded';

describe('which requests the screen trusts', () => {
  it('is reached at its loopback address unless told its public one', () => {
    expect(screenOrigin(undefined, 54480).origin).toBe('http://127.0.0.1:54480');
    expect(screenOrigin('https://review.example.gov', 54480).origin).toBe('https://review.example.gov');
    expect(screenOrigin('https://review.example.gov:8443/', 54480).host).toBe('review.example.gov:8443');
    expect(screenOrigin('http://localhost:9000', 54480).origin).toBe('http://localhost:9000');
  });

  it('refuses a public address that is not https, or is more than an origin', () => {
    expect(() => screenOrigin('http://review.example.gov', 54480)).toThrow(/https/);
    expect(() => screenOrigin('ftp://127.0.0.1', 54480)).toThrow(/https/);
    expect(() => screenOrigin('https://review.example.gov/screen', 54480)).toThrow(/origin only/);
    expect(() => screenOrigin('https://review.example.gov/?a=1', 54480)).toThrow(/origin only/);
    expect(() => screenOrigin('https://user:pw@review.example.gov', 54480)).toThrow(/origin only/);
  });

  it('accepts a form from its own page', () => {
    expect(formRefusal({ origin: 'http://127.0.0.1:54480', secFetchSite: 'same-origin', contentType: FORM }, 'right-token', expected)).toBeNull();
    expect(formRefusal({ contentType: `${FORM}; charset=UTF-8` }, 'right-token', expected)).toBeNull();
  });

  it('refuses a form from another site, even with the right token', () => {
    expect(formRefusal({ origin: 'https://evil.example', contentType: FORM }, 'right-token', expected)).toMatch(/another site/);
    expect(formRefusal({ origin: 'http://127.0.0.1:9999', contentType: FORM }, 'right-token', expected)).toMatch(/another site/);
    expect(formRefusal({ origin: 'http://localhost:54480', contentType: FORM }, 'right-token', expected)).toMatch(/another site/);
    expect(formRefusal({ origin: 'https://127.0.0.1:54480', contentType: FORM }, 'right-token', expected)).toMatch(/another site/);
    expect(formRefusal({ origin: 'null', contentType: FORM }, 'right-token', expected)).toMatch(/another site/);
    expect(formRefusal({ secFetchSite: 'cross-site', contentType: FORM }, 'right-token', expected)).toMatch(/another site/);
    expect(formRefusal({ secFetchSite: 'same-site', contentType: FORM }, 'right-token', expected)).toMatch(/another site/);
  });

  it('refuses a missing, wrong or partial token', () => {
    for (const token of [null, '', 'wrong-token', 'right-toke', 'right-token-and-more']) {
      expect(formRefusal({ contentType: FORM }, token, expected)).toMatch(/out of date/);
    }
  });

  it('refuses anything not sent as a form', () => {
    expect(formRefusal({ contentType: 'text/plain' }, 'right-token', expected)).toMatch(/not sent as a form/);
    expect(formRefusal({}, 'right-token', expected)).toMatch(/not sent as a form/);
  });
});
