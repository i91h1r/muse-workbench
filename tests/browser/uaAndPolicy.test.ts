import { describe, expect, it } from 'vitest';
import { sanitizeChromeUserAgent, shouldAllowInSessionPopup } from '../../src/main/browser/uaAndPolicy';

describe('uaAndPolicy', () => {
  it('strips Electron and app tokens while preserving Chrome version', () => {
    const raw =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) muse-workbench/0.1.0 Chrome/134.0.6998.88 Electron/35.0.0 Safari/537.36';
    const cleaned = sanitizeChromeUserAgent(raw);
    expect(cleaned).not.toContain('Electron');
    expect(cleaned).not.toContain('muse-workbench');
    expect(cleaned).toContain('Chrome/134.0.6998.88');
    expect(cleaned).toContain('Safari/537.36');
  });

  it('keeps muse.ai and OAuth login domains inside the isolated session', () => {
    expect(shouldAllowInSessionPopup('https://muse.ai/create')).toBe(true);
    expect(shouldAllowInSessionPopup('https://platform.muse.ai/login')).toBe(true);
    expect(shouldAllowInSessionPopup('https://www.facebook.com/v18.0/dialog/oauth')).toBe(true);
    expect(shouldAllowInSessionPopup('https://www.instagram.com/accounts/login')).toBe(true);
    expect(shouldAllowInSessionPopup('https://accounts.google.com/o/oauth2/v2/auth')).toBe(true);
    expect(shouldAllowInSessionPopup('about:blank')).toBe(true);
    expect(shouldAllowInSessionPopup('javascript:alert(1)')).toBe(false);
    expect(shouldAllowInSessionPopup('file:///etc/passwd')).toBe(false);
  });
});
