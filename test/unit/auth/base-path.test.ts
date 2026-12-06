import { describe, expect, it } from 'vitest';
import { clearCookie, cookieNames, setCookie } from '../../../src/auth/cookies.js';
import { checkBasePath, locationUnderBase, pathWithoutBase, underBase } from '../../../src/auth/web.js';
import { demoIdentityProvider } from '../../../src/demo/identity.js';

describe('a screen mounted under a path of its own', () => {
  const base = '/d/abc123defg/staff';

  it('accepts a plain path, and nothing that could break out of it', () => {
    expect(checkBasePath(undefined)).toBe('');
    expect(checkBasePath('')).toBe('');
    expect(checkBasePath(base)).toBe(base);
    for (const bad of ['d/x', '/d/x/', '/d/../x', '/d/x?y', '/d/x y', '//evil.example']) expect(() => checkBasePath(bad), bad).toThrow();
  });

  it('moves every link, form and source on the screen under the path, and leaves other sites and the root mount alone', () => {
    const page = '<a href="/placements">x</a><form action="/households/new"><link rel="stylesheet" href="/style.css"><a href="https://example.org/">y</a><a href="//cdn.example/z">z</a><a href="#main">m</a>';
    expect(underBase(page, base)).toBe(`<a href="${base}/placements">x</a><form action="${base}/households/new"><link rel="stylesheet" href="${base}/style.css"><a href="https://example.org/">y</a><a href="//cdn.example/z">z</a><a href="#main">m</a>`);
    expect(underBase(page, '')).toBe(page);
  });

  it('moves a redirect to the screen under the path, and not one to another site', () => {
    expect(locationUnderBase('/sign-in?notice=idle', base)).toBe(`${base}/sign-in?notice=idle`);
    expect(locationUnderBase('https://provider.example/authorize', base)).toBe('https://provider.example/authorize');
    expect(locationUnderBase('//evil.example/x', base)).toBe('//evil.example/x');
    expect(locationUnderBase('/x', '')).toBe('/x');
  });

  it('takes the path off what arrives, and says when a request is not the screen\'s', () => {
    expect(pathWithoutBase(base, base)).toBe('/');
    expect(pathWithoutBase(`${base}/`, base)).toBe('/');
    expect(pathWithoutBase(`${base}/placements?notice=held`, base)).toBe('/placements?notice=held');
    expect(pathWithoutBase(`${base}?x=1`, base)).toBe('/?x=1');
    expect(pathWithoutBase(`${base}-other/placements`, base)).toBeNull();
    expect(pathWithoutBase('/d/other/staff/', base)).toBeNull();
    expect(pathWithoutBase('/anything', '')).toBe('/anything');
  });

  it('names a mounted screen\'s cookies so a browser accepts them under its path', () => {
    const https = new URL('https://demo.example');
    expect(cookieNames(https, base)).toEqual({ session: '__Secure-dlth_session', attempt: '__Secure-dlth_signin' });
    expect(cookieNames(https)).toEqual({ session: '__Host-dlth_session', attempt: '__Host-dlth_signin' });
    // What every browser does with a __Host- cookie under a path: it drops it. So it is refused here.
    expect(() => setCookie('__Host-dlth_session', 'abc', { secure: true, path: base })).toThrow(/Path=\//);
    expect(() => setCookie('__Secure-dlth_session', 'abc', { secure: false, path: base })).toThrow(/Secure/);
    expect(setCookie(cookieNames(https, base).session, 'abc', { secure: true, path: base })).toContain(`Path=${base}`);
  });

  it('keeps each screen\'s cookies under its own path', () => {
    expect(setCookie('s', 'abc', { secure: true, path: base })).toContain(`Path=${base}`);
    expect(clearCookie('s', { secure: true, path: base })).toContain(`Path=${base}`);
    expect(setCookie('s', 'abc', { secure: false })).toContain('Path=/;');
  });
});

describe('the demo\'s no-password sign-in', () => {
  const people = [{ subject: 'p1', name: 'One', email: 'one@example.invalid', role: 'r' }];
  const provider = demoIdentityProvider(people, 'https://demo.example/sign-in-as');

  it('sends the person to the chooser with the return address and the state, and keeps nothing in memory', async () => {
    const { redirectTo, attempt } = await provider.begin('https://demo.example/d/abc/staff/sign-in/callback', new Date());
    const to = new URL(redirectTo);
    expect(to.origin + to.pathname).toBe('https://demo.example/sign-in-as');
    expect(to.searchParams.get('return')).toBe('https://demo.example/d/abc/staff/sign-in/callback');
    expect(to.searchParams.get('state')).toBe(attempt.state);
    // Another process, with nothing of the first, completes it from the cookie and the address alone.
    const elsewhere = demoIdentityProvider(people, 'https://demo.example/sign-in-as');
    const who = await elsewhere.complete('', new URLSearchParams({ state: attempt.state, person: 'p1' }), attempt);
    expect(who).toMatchObject({ subject: 'p1', name: 'One' });
  });

  it('refuses a return with another state, or a person not on the list', async () => {
    const { attempt } = await provider.begin('https://demo.example/x', new Date());
    await expect(provider.complete('', new URLSearchParams({ state: 'other', person: 'p1' }), attempt)).rejects.toThrow(/did not match/);
    await expect(provider.complete('', new URLSearchParams({ state: attempt.state, person: 'nobody' }), attempt)).rejects.toThrow(/Choose one/);
  });
});
