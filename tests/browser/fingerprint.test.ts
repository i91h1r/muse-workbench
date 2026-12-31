import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  buildCoherentMacChromeUa,
  buildFingerprintInjectionScript,
  generateAccountFingerprint,
  inferCountryFromNodeName,
  isAllowedSessionPermission,
  resolveEffectiveLocaleAndTimezone,
} from '../../src/main/browser/fingerprintProfile';

describe('FingerprintProfile & Injection Engine', () => {
  it('generates deterministic, coherent macOS Apple Silicon profiles from a seed and distinct profiles across different seeds', () => {
    const p1a = generateAccountFingerprint('aaaa1111bbbb2222cccc3333dddd4444');
    const p1b = generateAccountFingerprint('aaaa1111bbbb2222cccc3333dddd4444');
    const p2 = generateAccountFingerprint('ffff9999eeee8888dddd7777cccc6666');

    expect(p1a).toEqual(p1b);
    expect(p1a.seed).not.toBe(p2.seed);

    // Coherent macOS Apple Silicon constraints (deviceMemory capped at real Chrome max 8)
    expect([4, 8]).toContain(p1a.deviceMemory);
    expect([8, 10, 12, 14, 16]).toContain(p1a.hardwareConcurrency);
    expect(p1a.webglVendor).toBe('Google Inc. (Apple)');
    expect(p1a.webglRenderer).toContain('ANGLE (Apple, ANGLE Metal Renderer: Apple M');
    expect(p1a.screen.deviceScaleFactor).toBe(2);
    expect(p1a.mediaDevices.length).toBeGreaterThanOrEqual(2);
    expect(p1a.mediaDevices[0]!.groupId).not.toBe(p2.mediaDevices[0]!.groupId);
    expect(p1a.mediaDevices[1]!.deviceId).not.toBe(p2.mediaDevices[1]!.deviceId);
  });

  it('auto-resolves timezone and locale from exit IP geo hints and respects manual overrides', () => {
    const autoProfile = generateAccountFingerprint('1234567890abcdef1234567890abcdef');
    const usResolved = resolveEffectiveLocaleAndTimezone(autoProfile, {
      country: 'US',
      timezone: 'America/Los_Angeles',
    });
    expect(usResolved.timezoneId).toBe('America/Los_Angeles');
    expect(usResolved.locale).toBe('en-US');
    expect(usResolved.languages).toEqual(['en-US', 'en']);
    expect(usResolved.acceptLanguage).toContain('en-US');

    const jpResolved = resolveEffectiveLocaleAndTimezone(autoProfile, {
      country: 'JP',
      timezone: 'Asia/Tokyo',
    });
    expect(jpResolved.timezoneId).toBe('Asia/Tokyo');
    expect(jpResolved.locale).toBe('ja-JP');
    expect(jpResolved.languages[0]).toBe('ja-JP');

    const manualProfile = {
      ...autoProfile,
      timezoneMode: 'manual' as const,
      manualTimezone: 'Europe/London',
      localeMode: 'manual' as const,
      manualLocale: 'en-GB',
    };
    const manualResolved = resolveEffectiveLocaleAndTimezone(manualProfile, {
      country: 'JP',
      timezone: 'Asia/Tokyo',
    });
    expect(manualResolved.timezoneId).toBe('Europe/London');
    expect(manualResolved.locale).toBe('en-GB');
  });

  it('injects deterministic canvas/webgl/audio/screen/mediaDevices overrides while preserving native Function.prototype.toString', () => {
    const p1 = generateAccountFingerprint('11111111111111111111111111111111');
    const p2 = generateAccountFingerprint('22222222222222222222222222222222');

    function runInSandbox(profile: ReturnType<typeof generateAccountFingerprint>) {
      const resolved = resolveEffectiveLocaleAndTimezone(profile, {
        country: 'US',
        timezone: 'America/Los_Angeles',
      });
      const script = buildFingerprintInjectionScript(profile, resolved);

      function Navigator() {}
      const navigator = Object.create(Navigator.prototype);
      navigator.mediaDevices = {
        enumerateDevices: async () => [{ deviceId: 'host-real-cam', kind: 'videoinput', label: 'FaceTime', groupId: 'host-g' }],
      };

      function Screen() {}
      const screen = Object.create(Screen.prototype);

      function CanvasRenderingContext2D() {}
      CanvasRenderingContext2D.prototype.getImageData = function getImageData() {
        return {
          width: 16,
          height: 16,
          data: new Uint8ClampedArray(16 * 16 * 4).fill(128),
        };
      };

      function HTMLCanvasElement() {}
      HTMLCanvasElement.prototype.toDataURL = function toDataURL() {
        return 'data:image/png;base64,orig';
      };

      function WebGLRenderingContext() {}
      WebGLRenderingContext.prototype.getParameter = function getParameter(param: number) {
        return param === 37445 ? 'RealVendor' : param === 37446 ? 'RealRenderer' : 0;
      };

      function AudioBuffer() {}
      AudioBuffer.prototype.getChannelData = function getChannelData() {
        return new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
      };

      const sandbox: Record<string, any> = {
        window: {},
        Navigator,
        navigator,
        Screen,
        screen,
        CanvasRenderingContext2D,
        HTMLCanvasElement,
        WebGLRenderingContext,
        AudioBuffer,
        devicePixelRatio: 1,
      };
      sandbox.window = sandbox;

      vm.runInNewContext(script, sandbox);

      const ctx = Object.create(CanvasRenderingContext2D.prototype);
      const img1 = ctx.getImageData(0, 0, 16, 16);
      const img2 = ctx.getImageData(0, 0, 16, 16);

      const gl = Object.create(WebGLRenderingContext.prototype);
      const buf = Object.create(AudioBuffer.prototype);
      const ch1 = Array.from(buf.getChannelData(0) as Float32Array);
      const ch2 = Array.from(buf.getChannelData(0) as Float32Array);
      const getParamToString = vm.runInNewContext(
        'Function.prototype.toString.call(WebGLRenderingContext.prototype.getParameter)',
        sandbox,
      );
      const getImgToString = vm.runInNewContext(
        'Function.prototype.toString.call(CanvasRenderingContext2D.prototype.getImageData)',
        sandbox,
      );

      return {
        language: sandbox.navigator.language,
        languages: sandbox.navigator.languages,
        deviceMemory: sandbox.navigator.deviceMemory,
        screenWidth: sandbox.screen.width,
        webglVendor: gl.getParameter(37445),
        webglRenderer: gl.getParameter(37446),
        canvasBytes1: Array.from(img1.data as Uint8ClampedArray),
        canvasBytes2: Array.from(img2.data as Uint8ClampedArray),
        audio1: ch1,
        audio2: ch2,
        getParamToString,
        getImgToString,
        devicesPromise: sandbox.navigator.mediaDevices.enumerateDevices(),
      };
    }

    const r1 = runInSandbox(p1);
    const r2 = runInSandbox(p2);

    expect(r1.language).toBe('en-US');
    expect(r1.languages).toEqual(['en-US', 'en']);
    expect(r1.deviceMemory).toBe(p1.deviceMemory);
    expect(r1.screenWidth).toBe(p1.screen.width);
    expect(r1.webglVendor).toBe('Google Inc. (Apple)');
    expect(r1.webglRenderer).toBe(p1.webglRenderer);
    // Deterministic within same account, distinct across accounts
    expect(r1.canvasBytes1).toEqual(r1.canvasBytes2);
    expect(r1.canvasBytes1).not.toEqual(r2.canvasBytes1);
    expect(r1.audio1).toEqual(r1.audio2);
    expect(r1.audio1).not.toEqual(r2.audio1);
    // Preserves [native code] toString masking
    expect(r1.getParamToString).toBe('function getParameter() { [native code] }');
    expect(r1.getImgToString).toBe('function getImageData() { [native code] }');
    return r1.devicesPromise.then((devs: Array<{ deviceId: string }>) => {
      expect(devs.some((d) => d.deviceId === 'host-real-cam')).toBe(false);
    });
  });

  it('hardens stealth invariants: no window marker, non-constructible methods, proper getter names, frozen Chrome UA, copyFromChannel/getClientRects/matchMedia alignment, and least-privilege permissions', async () => {
    const p1 = generateAccountFingerprint('aaaa1111222233334444555566667777');
    const resolved = resolveEffectiveLocaleAndTimezone(p1, {
      country: 'US',
      timezone: 'America/Los_Angeles',
    });

    // Frozen Chrome 108+ macOS UA token (10_15_7) while platformVersion retains profile.macOsVersion
    const uaInfo = buildCoherentMacChromeUa(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) MuseWorkbench/0.1.0 Chrome/134.0.6998.88 Electron/35.7.5 Safari/537.36',
      '15.2.0',
    );
    expect(uaInfo.userAgent).toContain('Intel Mac OS X 10_15_7');
    expect(uaInfo.userAgent).not.toContain('15_2_0');
    expect(uaInfo.userAgent).not.toContain('Electron');

    // Extended country inference
    expect(inferCountryFromNodeName('🇫🇷 法国巴黎01')).toBe('FR');
    expect(inferCountryFromNodeName('🇳🇱 荷兰阿姆斯特丹02')).toBe('NL');
    expect(inferCountryFromNodeName('🇮🇳 印度孟买01')).toBe('IN');

    // Least-privilege session permission allowlist (default deny)
    expect(isAllowedSessionPermission('geolocation')).toBe(false);
    expect(isAllowedSessionPermission('media')).toBe(false);
    expect(isAllowedSessionPermission('clipboard-read')).toBe(false);
    expect(isAllowedSessionPermission('usb')).toBe(false);
    expect(isAllowedSessionPermission('hid')).toBe(false);
    expect(isAllowedSessionPermission('openExternal')).toBe(false);
    expect(isAllowedSessionPermission('display-capture')).toBe(false);
    expect(isAllowedSessionPermission('unknown-perm')).toBe(false);
    expect(isAllowedSessionPermission('fullscreen')).toBe(true);
    expect(isAllowedSessionPermission('pointerLock')).toBe(true);
    expect(isAllowedSessionPermission('clipboard-sanitized-write')).toBe(true);

    // Sandbox verification of injection stealth invariants
    const script = buildFingerprintInjectionScript(p1, resolved);

    function Navigator() {}
    const navigator = Object.create(Navigator.prototype);
    navigator.mediaDevices = {
      enumerateDevices: async () => [],
    };
    function Screen() {}
    const screen = Object.create(Screen.prototype);
    function WebGLRenderingContext() {}
    WebGLRenderingContext.prototype.getParameter = function getParameter() {
      return 'Real';
    };
    function AudioBuffer() {}
    const sharedSamples = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
    AudioBuffer.prototype.getChannelData = function getChannelData() {
      return sharedSamples;
    };
    AudioBuffer.prototype.copyFromChannel = function copyFromChannel(dest: Float32Array, _ch: number, start = 0) {
      dest.set(sharedSamples.subarray(start, start + dest.length));
    };
    class DOMRect {
      constructor(public x: number, public y: number, public width: number, public height: number) {}
    }
    function Element() {}
    Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return new DOMRect(10, 20, 100, 40);
    };
    Element.prototype.getClientRects = function getClientRects() {
      return [new DOMRect(10, 20, 100, 40)];
    };

    const sandbox: Record<string, any> = {
      window: {},
      Navigator,
      navigator,
      Screen,
      screen,
      WebGLRenderingContext,
      AudioBuffer,
      DOMRect,
      Element,
      matchMedia: (q: string) => ({ media: q, matches: false }),
      devicePixelRatio: 1,
    };
    sandbox.window = sandbox;
    vm.runInNewContext(script, sandbox);

    // 1) No global __MUSE_FP_APPLIED__ marker on window
    expect('__MUSE_FP_APPLIED__' in sandbox).toBe(false);

    // 2) Patched methods are non-constructible and getters have proper 'get <prop>' names
    const hwDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency');
    expect(hwDesc?.get?.name).toBe('get hardwareConcurrency');
    expect(() =>
      vm.runInNewContext('new WebGLRenderingContext.prototype.getParameter()', sandbox),
    ).toThrow(/is not a constructor/);

    // 3) copyFromChannel aligns with getChannelData
    const audioBuf = Object.create(AudioBuffer.prototype);
    const copied = new Float32Array(8);
    audioBuf.copyFromChannel(copied, 0, 0);
    const direct = audioBuf.getChannelData(0) as Float32Array;
    expect(Array.from(copied)).toEqual(Array.from(direct));

    // 4) getClientRects aligns with getBoundingClientRect
    const el = Object.create(Element.prototype);
    const bounding = el.getBoundingClientRect();
    const rects = el.getClientRects();
    expect(rects[0].x).toBe(bounding.x);
    expect(rects[0].y).toBe(bounding.y);

    // 5) matchMedia resolution query aligns with spoofed DPR
    expect(sandbox.matchMedia(`(resolution: ${p1.screen.deviceScaleFactor}dppx)`).matches).toBe(true);

    // 6) mediaDevices toJSON is masked as [native code]
    const devs = await sandbox.navigator.mediaDevices.enumerateDevices();
    expect(devs.length).toBeGreaterThan(0);
    sandbox.dev = devs[0];
    const toJsonStr = vm.runInNewContext('Function.prototype.toString.call(dev.toJSON)', sandbox);
    expect(toJsonStr).toBe('function toJSON() { [native code] }');
  });
});
