import { describe, expect, it } from 'vitest';
import { normalizeAddressInput } from '../../src/shared/urlNavigation';

describe('normalizeAddressInput', () => {
  it('accepts full http/https URLs and prepends https:// for bare domains', () => {
    expect(normalizeAddressInput('https://muse.ai/?foo=1')).toEqual({
      ok: true,
      url: 'https://muse.ai/?foo=1',
    });
    expect(normalizeAddressInput('chatgpt.com')).toEqual({
      ok: true,
      url: 'https://chatgpt.com/',
    });
    expect(normalizeAddressInput('whoer.net/zh')).toEqual({
      ok: true,
      url: 'https://whoer.net/zh',
    });
    expect(normalizeAddressInput('localhost:3000/test')).toEqual({
      ok: true,
      url: 'http://localhost:3000/test',
    });
  });

  it('turns plain keywords or multi-word phrases into Google searches', () => {
    expect(normalizeAddressInput('muse ai tutorial')).toEqual({
      ok: true,
      url: 'https://www.google.com/search?q=muse%20ai%20tutorial',
    });
    expect(normalizeAddressInput('fingerprint')).toEqual({
      ok: true,
      url: 'https://www.google.com/search?q=fingerprint',
    });
  });

  it('rejects empty inputs and dangerous non-http(s) schemes', () => {
    expect(normalizeAddressInput('   ').ok).toBe(false);
    expect(normalizeAddressInput('file:///etc/passwd').ok).toBe(false);
    expect(normalizeAddressInput('javascript:alert(1)').ok).toBe(false);
    expect(normalizeAddressInput('data:text/html,<h1>x</h1>').ok).toBe(false);
    expect(normalizeAddressInput('chrome://settings').ok).toBe(false);
  });
});
