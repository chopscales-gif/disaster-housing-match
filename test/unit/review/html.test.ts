import { describe, expect, it } from 'vitest';
import { escapeHtml, html } from '../../../src/review/screen/html.js';

describe('building page text', () => {
  it('escapes every character that could start markup or leave an attribute', () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;');
  });

  it('escapes inserted values but not the template itself', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    expect(html`<td>${hostile}</td>`.value).toBe('<td>&lt;img src=x onerror=alert(1)&gt;</td>');
  });

  it('keeps markup that was itself built by html, including in lists', () => {
    const rows = ['a', '<b>'].map((v) => html`<li>${v}</li>`);
    expect(html`<ul>${rows}</ul>`.value).toBe('<ul><li>a</li><li>&lt;b&gt;</li></ul>');
  });

  it('shows nothing for null, undefined and false, and shows zero', () => {
    expect(html`[${null}${undefined}${false}${0}]`.value).toBe('[0]');
  });

  it('escapes a value inside an attribute', () => {
    expect(html`<input value="${'" autofocus onfocus="x'}">`.value).toBe('<input value="&quot; autofocus onfocus=&quot;x">');
  });
});
