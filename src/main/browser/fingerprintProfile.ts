import { createHash, randomBytes } from 'node:crypto';
import type {
  AccountFingerprintProfile,
  ResolvedGeoFingerprint,
  ScreenProfile,
  SyntheticMediaDevice,
} from '../../shared/types';
import { sanitizeChromeUserAgent } from './uaAndPolicy';

const ALLOWED_SESSION_PERMISSIONS = new Set([
  'fullscreen',
  'pointerLock',
  'clipboard-sanitized-write',
]);

export function isAllowedSessionPermission(permission: string): boolean {
  return ALLOWED_SESSION_PERMISSIONS.has(permission);
}

export function buildCoherentMacChromeUa(
  baseRawUa: string,
  macOsVersion: string,
): {
  userAgent: string;
  chromeFullVersion: string;
  chromeMajor: string;
  platformVersion: string;
} {
  const sanitized = sanitizeChromeUserAgent(baseRawUa);
  const match = sanitized.match(/Chrome\/([\d.]+)/);
  const chromeFullVersion = match?.[1] || '134.0.6998.88';
  const chromeMajor = chromeFullVersion.split('.')[0] || '134';
  // Chrome 108+ freezes desktop macOS UA token to Intel Mac OS X 10_15_7; real OS version lives in Sec-CH-UA-Platform-Version
  const userAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeFullVersion} Safari/537.36`;
  return { userAgent, chromeFullVersion, chromeMajor, platformVersion: macOsVersion };
}

const APPLE_SILICON_RENDERERS = [
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)',
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)',
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)',
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)',
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)',
  'ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Unspecified Version)',
];

const MAC_SCREEN_PRESETS: ScreenProfile[] = [
  { width: 1440, height: 900, availWidth: 1440, availHeight: 875, colorDepth: 24, deviceScaleFactor: 2 },
  { width: 1512, height: 982, availWidth: 1512, availHeight: 949, colorDepth: 24, deviceScaleFactor: 2 },
  { width: 1680, height: 1050, availWidth: 1680, availHeight: 1025, colorDepth: 24, deviceScaleFactor: 2 },
  { width: 1728, height: 1117, availWidth: 1728, availHeight: 1084, colorDepth: 24, deviceScaleFactor: 2 },
  { width: 1920, height: 1080, availWidth: 1920, availHeight: 1055, colorDepth: 24, deviceScaleFactor: 2 },
  { width: 2560, height: 1440, availWidth: 2560, availHeight: 1415, colorDepth: 24, deviceScaleFactor: 2 },
];

const CORE_COUNTS = [8, 10, 12, 14, 16];
// Real Chromium clamps navigator.deviceMemory to max 8 GB per spec
const MEMORY_TIERS = [4, 8, 8, 8];
const MACOS_VERSIONS = ['14.6.1', '14.7.2', '15.1.1', '15.2.0', '15.3.1'];

interface CountryGeoDefaults {
  timezone: string;
  locale: string;
  languages: string[];
}

const COUNTRY_GEO_MAP: Record<string, CountryGeoDefaults> = {
  US: { timezone: 'America/Los_Angeles', locale: 'en-US', languages: ['en-US', 'en'] },
  CA: { timezone: 'America/Toronto', locale: 'en-CA', languages: ['en-CA', 'en-US', 'en'] },
  GB: { timezone: 'Europe/London', locale: 'en-GB', languages: ['en-GB', 'en'] },
  UK: { timezone: 'Europe/London', locale: 'en-GB', languages: ['en-GB', 'en'] },
  JP: { timezone: 'Asia/Tokyo', locale: 'ja-JP', languages: ['ja-JP', 'ja', 'en-US', 'en'] },
  SG: { timezone: 'Asia/Singapore', locale: 'en-SG', languages: ['en-SG', 'en-US', 'en'] },
  HK: { timezone: 'Asia/Hong_Kong', locale: 'zh-HK', languages: ['zh-HK', 'zh-TW', 'en-US', 'en'] },
  TW: { timezone: 'Asia/Taipei', locale: 'zh-TW', languages: ['zh-TW', 'zh', 'en-US', 'en'] },
  KR: { timezone: 'Asia/Seoul', locale: 'ko-KR', languages: ['ko-KR', 'ko', 'en-US', 'en'] },
  DE: { timezone: 'Europe/Berlin', locale: 'de-DE', languages: ['de-DE', 'de', 'en-US', 'en'] },
  FR: { timezone: 'Europe/Paris', locale: 'fr-FR', languages: ['fr-FR', 'fr', 'en-US', 'en'] },
  NL: { timezone: 'Europe/Amsterdam', locale: 'nl-NL', languages: ['nl-NL', 'nl', 'en-US', 'en'] },
  AU: { timezone: 'Australia/Sydney', locale: 'en-AU', languages: ['en-AU', 'en'] },
  IN: { timezone: 'Asia/Kolkata', locale: 'en-IN', languages: ['en-IN', 'en'] },
};

const LOCALE_LANGUAGES_MAP: Record<string, string[]> = {
  'en-US': ['en-US', 'en'],
  'en-GB': ['en-GB', 'en'],
  'en-SG': ['en-SG', 'en-US', 'en'],
  'en-CA': ['en-CA', 'en-US', 'en'],
  'en-AU': ['en-AU', 'en'],
  'ja-JP': ['ja-JP', 'ja', 'en-US', 'en'],
  'ko-KR': ['ko-KR', 'ko', 'en-US', 'en'],
  'zh-HK': ['zh-HK', 'zh-TW', 'en-US', 'en'],
  'zh-TW': ['zh-TW', 'zh', 'en-US', 'en'],
  'zh-CN': ['zh-CN', 'zh', 'en-US', 'en'],
  'de-DE': ['de-DE', 'de', 'en-US', 'en'],
  'fr-FR': ['fr-FR', 'fr', 'en-US', 'en'],
};

function createSeededRng(seedHex: string): () => number {
  const hash = createHash('sha256').update(seedHex).digest();
  let state = hash.readUInt32LE(0) || 0x9e3779b9;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deriveHexId(seed: string, salt: string): string {
  return createHash('sha256').update(`${seed}:${salt}`).digest('hex');
}

export function generateAccountFingerprint(seed?: string): AccountFingerprintProfile {
  const finalSeed = seed && seed.trim().length >= 8 ? seed.trim() : randomBytes(16).toString('hex');
  const rng = createSeededRng(finalSeed);

  const pick = <T>(arr: T[]): T => arr[Math.floor(rng() * arr.length) % arr.length]!;
  const screen = { ...pick(MAC_SCREEN_PRESETS) };
  const groupAudio = deriveHexId(finalSeed, 'group-audio');
  const groupVideo = deriveHexId(finalSeed, 'group-video');

  const mediaDevices: SyntheticMediaDevice[] = [
    { deviceId: 'default', groupId: groupAudio, kind: 'audioinput', label: '' },
    { deviceId: deriveHexId(finalSeed, 'mic-1'), groupId: groupAudio, kind: 'audioinput', label: '' },
    { deviceId: deriveHexId(finalSeed, 'cam-1'), groupId: groupVideo, kind: 'videoinput', label: '' },
    { deviceId: 'default', groupId: groupAudio, kind: 'audiooutput', label: '' },
    { deviceId: deriveHexId(finalSeed, 'spk-1'), groupId: groupAudio, kind: 'audiooutput', label: '' },
  ];

  return {
    seed: finalSeed,
    timezoneMode: 'auto',
    manualTimezone: null,
    localeMode: 'auto',
    manualLocale: null,
    hardwareConcurrency: pick(CORE_COUNTS),
    deviceMemory: pick(MEMORY_TIERS),
    screen,
    webglVendor: 'Google Inc. (Apple)',
    webglRenderer: pick(APPLE_SILICON_RENDERERS),
    macOsVersion: pick(MACOS_VERSIONS),
    mediaDevices,
    canvasNoise: true,
    webglNoise: true,
    audioNoise: true,
    clientRectsNoise: true,
  };
}

export function formatAcceptLanguage(languages: string[]): string {
  return languages
    .map((lang, idx) => {
      if (idx === 0) return lang;
      const q = Math.max(0.5, 1 - idx * 0.1).toFixed(1);
      return `${lang};q=${q}`;
    })
    .join(',');
}

export function inferCountryFromNodeName(nodeName: string | null): string | undefined {
  if (!nodeName) return undefined;
  const s = nodeName.toUpperCase();
  if (s.includes('🇺🇸') || s.includes('美国') || s.includes('洛杉矶') || s.includes('圣何塞') || /\bUS\b/.test(s)) return 'US';
  if (s.includes('🇯🇵') || s.includes('日本') || s.includes('东京') || s.includes('大阪') || /\bJP\b/.test(s)) return 'JP';
  if (s.includes('🇸🇬') || s.includes('新加坡') || s.includes('狮城') || /\bSG\b/.test(s)) return 'SG';
  if (s.includes('🇭🇰') || s.includes('香港') || /\bHK\b/.test(s)) return 'HK';
  if (s.includes('🇹🇼') || s.includes('台湾') || s.includes('台北') || /\bTW\b/.test(s)) return 'TW';
  if (s.includes('🇬🇧') || s.includes('英国') || s.includes('伦敦') || /\bUK\b|\bGB\b/.test(s)) return 'GB';
  if (s.includes('🇰🇷') || s.includes('韩国') || s.includes('首尔') || /\bKR\b/.test(s)) return 'KR';
  if (s.includes('🇩🇪') || s.includes('德国') || s.includes('法兰克福') || /\bDE\b/.test(s)) return 'DE';
  if (s.includes('🇫🇷') || s.includes('法国') || s.includes('巴黎') || /\bFR\b/.test(s)) return 'FR';
  if (s.includes('🇳🇱') || s.includes('荷兰') || s.includes('阿姆斯特丹') || /\bNL\b/.test(s)) return 'NL';
  if (s.includes('🇮🇳') || s.includes('印度') || s.includes('孟买') || /\bIN\b/.test(s)) return 'IN';
  if (s.includes('🇨🇦') || s.includes('加拿大') || /\bCA\b/.test(s)) return 'CA';
  if (s.includes('🇦🇺') || s.includes('澳大利亚') || s.includes('澳洲') || /\bAU\b/.test(s)) return 'AU';
  return undefined;
}

export function resolveEffectiveLocaleAndTimezone(
  profile: AccountFingerprintProfile,
  geoHint?: { country?: string | null; timezone?: string | null; nodeName?: string | null },
): ResolvedGeoFingerprint {
  const countryCode = (
    geoHint?.country ||
    inferCountryFromNodeName(geoHint?.nodeName ?? null) ||
    'US'
  ).toUpperCase();
  const countryDefaults = COUNTRY_GEO_MAP[countryCode] ?? COUNTRY_GEO_MAP.US;

  const timezoneId =
    profile.timezoneMode === 'manual' && profile.manualTimezone
      ? profile.manualTimezone
      : geoHint?.timezone?.trim() || countryDefaults.timezone;

  const locale =
    profile.localeMode === 'manual' && profile.manualLocale
      ? profile.manualLocale
      : countryDefaults.locale;

  const languages = LOCALE_LANGUAGES_MAP[locale] ?? [locale, locale.split('-')[0] || 'en'];
  const acceptLanguage = formatAcceptLanguage(languages);

  return {
    timezoneId,
    locale,
    languages,
    acceptLanguage,
  };
}

export function buildFingerprintInjectionScript(
  profile: AccountFingerprintProfile,
  resolved: { locale: string; languages: string[] },
): string {
  const seedHash = createHash('sha256').update(profile.seed).digest();
  const seedInt = seedHash.readUInt32LE(0) || 1337;
  const cfg = JSON.stringify({
    seedInt,
    locale: resolved.locale,
    languages: resolved.languages,
    deviceMemory: profile.deviceMemory,
    hardwareConcurrency: profile.hardwareConcurrency,
    screen: profile.screen,
    webglVendor: profile.webglVendor,
    webglRenderer: profile.webglRenderer,
    mediaDevices: profile.mediaDevices,
    canvasNoise: profile.canvasNoise,
    webglNoise: profile.webglNoise,
    audioNoise: profile.audioNoise,
    clientRectsNoise: profile.clientRectsNoise,
  });

  return `(function(){
    'use strict';

    var CFG = ${cfg};

    // Preserve native Function.prototype.toString for every patched method/getter
    // and ensure every patched callable is non-constructible with proper .name (no global window markers)
    var nativeToString = Function.prototype.toString;
    var nativeNameMap = new WeakMap();
    function maskNative(fn, name) {
      if (typeof fn === 'function') {
        nativeNameMap.set(fn, 'function ' + (name || fn.name || '') + '() { [native code] }');
      }
      return fn;
    }
    function makeNativeMethod(name, impl) {
      var fn = ({ [name]() { return impl.apply(this, arguments); } })[name];
      return maskNative(fn, name);
    }
    var patchedToString = ({ toString() {
      if (nativeNameMap.has(this)) return nativeNameMap.get(this);
      return nativeToString.call(this);
    } }).toString;
    nativeNameMap.set(patchedToString, 'function toString() { [native code] }');
    try {
      Object.defineProperty(Function.prototype, 'toString', {
        value: patchedToString,
        writable: true,
        configurable: true,
        enumerable: false
      });
    } catch (_) {}

    function defineGetter(target, prop, getterImpl) {
      if (!target) return;
      try {
        var getterName = 'get ' + prop;
        var getter = ({ [getterName]() { return getterImpl.call(this); } })[getterName];
        maskNative(getter, getterName);
        Object.defineProperty(target, prop, {
          get: getter,
          enumerable: true,
          configurable: true
        });
      } catch (_) {}
    }

    // Deterministic Mulberry32 PRNG derived from persistent account seed
    function makePrng(salt) {
      var s = (CFG.seedInt ^ (salt | 0)) >>> 0;
      return function() {
        s = (s + 0x6D2B79F5) | 0;
        var t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    // 1. Navigator properties (coherent macOS Apple Silicon + locale)
    var navProto = (typeof Navigator !== 'undefined' && Navigator.prototype) ? Navigator.prototype : navigator;
    var frozenLangs = Object.freeze(CFG.languages.slice());
    defineGetter(navProto, 'language', function() { return CFG.locale; });
    defineGetter(navProto, 'languages', function() { return frozenLangs; });
    defineGetter(navProto, 'deviceMemory', function() { return CFG.deviceMemory; });
    defineGetter(navProto, 'hardwareConcurrency', function() { return CFG.hardwareConcurrency; });
    defineGetter(navProto, 'platform', function() { return 'MacIntel'; });
    defineGetter(navProto, 'maxTouchPoints', function() { return 0; });
    defineGetter(navProto, 'webdriver', function() { return false; });

    // 2. Screen, DPR & matchMedia resolution alignment
    var scrProto = (typeof Screen !== 'undefined' && Screen.prototype) ? Screen.prototype : screen;
    defineGetter(scrProto, 'width', function() { return CFG.screen.width; });
    defineGetter(scrProto, 'height', function() { return CFG.screen.height; });
    defineGetter(scrProto, 'availWidth', function() { return CFG.screen.availWidth; });
    defineGetter(scrProto, 'availHeight', function() { return CFG.screen.availHeight; });
    defineGetter(scrProto, 'colorDepth', function() { return CFG.screen.colorDepth; });
    defineGetter(scrProto, 'pixelDepth', function() { return CFG.screen.colorDepth; });
    defineGetter(window, 'devicePixelRatio', function() { return CFG.screen.deviceScaleFactor; });

    if (typeof window.matchMedia === 'function') {
      var origMatchMedia = window.matchMedia;
      var wrappedMatchMedia = makeNativeMethod('matchMedia', function(query) {
        var mql = origMatchMedia.call(this, query);
        if (typeof query === 'string') {
          var q = query.trim().toLowerCase();
          var dpr = CFG.screen.deviceScaleFactor;
          var resMatch = q.match(/\\(\\s*(min-|max-)?(?:resolution|-webkit-device-pixel-ratio)\\s*:\\s*([\\d.]+)(dppx|x)?\\s*\\)/);
          if (resMatch) {
            var prefix = resMatch[1] || '';
            var target = parseFloat(resMatch[2]);
            if (Number.isFinite(target)) {
              var expected = prefix === 'min-' ? dpr >= target : prefix === 'max-' ? dpr <= target : Math.abs(dpr - target) < 0.01;
              if (mql && mql.matches !== expected) {
                try {
                  return Object.create(mql, {
                    matches: { value: expected, enumerable: true, configurable: true },
                    media: { value: mql.media || query, enumerable: true, configurable: true }
                  });
                } catch (_) {
                  return { media: query, matches: expected };
                }
              }
            }
          }
        }
        return mql;
      });
      try {
        Object.defineProperty(window, 'matchMedia', {
          value: wrappedMatchMedia, writable: true, configurable: true
        });
      } catch (_) {}
    }

    // 3. Deterministic Canvas 2D & WebGL canvas export noise (sparse +-1 LSB on non-zero pixels, zero visual impact)
    function perturbPixels(data, width, height) {
      if (!data || !data.length || width <= 0 || height <= 0) return;
      if (width * height > 600000) return;
      var rng = makePrng((width * 73856093) ^ (height * 19349663));
      var pixelCount = Math.floor(data.length / 4);
      var step = Math.max(1, Math.floor(pixelCount / 32));
      for (var p = 0; p < pixelCount; p += step) {
        var idx = p * 4;
        if (data[idx + 3] === 0) continue;
        var channel = Math.floor(rng() * 3);
        var delta = rng() > 0.5 ? 1 : -1;
        var next = data[idx + channel] + delta;
        if (next >= 0 && next <= 255) {
          data[idx + channel] = next;
        }
      }
    }

    if (CFG.canvasNoise) {
      var origGetImageData = (typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype)
        ? CanvasRenderingContext2D.prototype.getImageData
        : null;

      if (typeof origGetImageData === 'function') {
        var wrappedGetImageData = makeNativeMethod('getImageData', function(sx, sy, sw, sh, settings) {
          var img = origGetImageData.apply(this, arguments);
          try {
            if (img && img.data) perturbPixels(img.data, img.width, img.height);
          } catch (_) {}
          return img;
        });
        try {
          Object.defineProperty(CanvasRenderingContext2D.prototype, 'getImageData', {
            value: wrappedGetImageData, writable: true, configurable: true
          });
        } catch (_) {}
      }

      if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype) {
        var origToDataURL = HTMLCanvasElement.prototype.toDataURL;
        var origToBlob = HTMLCanvasElement.prototype.toBlob;

        function cloneWithNoise(canvas) {
          try {
            if (!canvas || canvas.width <= 0 || canvas.height <= 0 || canvas.width * canvas.height > 600000) {
              return null;
            }
            if (typeof document === 'undefined' || typeof origGetImageData !== 'function') return null;
            var clone = document.createElement('canvas');
            clone.width = canvas.width;
            clone.height = canvas.height;
            var cloneCtx = clone.getContext('2d');
            if (!cloneCtx) return null;
            var ctx2d = canvas.getContext && canvas.getContext('2d');
            if (ctx2d) {
              var img = origGetImageData.call(ctx2d, 0, 0, canvas.width, canvas.height);
              perturbPixels(img.data, img.width, img.height);
              cloneCtx.putImageData(img, 0, 0);
              return clone;
            }
            // WebGL canvas fallback: copy framebuffer via drawImage then perturb
            cloneCtx.drawImage(canvas, 0, 0);
            var glImg = origGetImageData.call(cloneCtx, 0, 0, canvas.width, canvas.height);
            perturbPixels(glImg.data, glImg.width, glImg.height);
            cloneCtx.putImageData(glImg, 0, 0);
            return clone;
          } catch (_) {
            return null;
          }
        }

        if (typeof origToDataURL === 'function') {
          var wrappedToDataURL = makeNativeMethod('toDataURL', function() {
            var noisy = cloneWithNoise(this);
            return origToDataURL.apply(noisy || this, arguments);
          });
          try {
            Object.defineProperty(HTMLCanvasElement.prototype, 'toDataURL', {
              value: wrappedToDataURL, writable: true, configurable: true
            });
          } catch (_) {}
        }

        if (typeof origToBlob === 'function') {
          var wrappedToBlob = makeNativeMethod('toBlob', function() {
            var noisy = cloneWithNoise(this);
            return origToBlob.apply(noisy || this, arguments);
          });
          try {
            Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
              value: wrappedToBlob, writable: true, configurable: true
            });
          } catch (_) {}
        }
      }
    }

    // 4. WebGL 1 & WebGL 2 coherent Apple Metal GPU identity + sparse readPixels noise
    if (CFG.webglNoise) {
      var patchWebGL = function(Ctor) {
        if (!Ctor || !Ctor.prototype) return;
        var origGetParam = Ctor.prototype.getParameter;
        if (typeof origGetParam === 'function') {
          var wrappedGetParam = makeNativeMethod('getParameter', function(param) {
            if (param === 37445) return CFG.webglVendor;
            if (param === 37446) return CFG.webglRenderer;
            return origGetParam.apply(this, arguments);
          });
          try {
            Object.defineProperty(Ctor.prototype, 'getParameter', {
              value: wrappedGetParam, writable: true, configurable: true
            });
          } catch (_) {}
        }
        var origReadPixels = Ctor.prototype.readPixels;
        if (typeof origReadPixels === 'function') {
          var wrappedReadPixels = makeNativeMethod('readPixels', function(x, y, w, h, format, type, pixels) {
            var ret = origReadPixels.apply(this, arguments);
            try {
              if (pixels && pixels.length && w * h <= 262144 && (pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray)) {
                var rng = makePrng((w * 31337) ^ (h * 9973));
                var step = Math.max(4, Math.floor(pixels.length / 24));
                for (var i = 0; i < pixels.length - 4; i += step) {
                  if (pixels[i + 3] === 0) continue;
                  var d = rng() > 0.5 ? 1 : -1;
                  var v = pixels[i] + d;
                  if (v >= 0 && v <= 255) pixels[i] = v;
                }
              }
            } catch (_) {}
            return ret;
          });
          try {
            Object.defineProperty(Ctor.prototype, 'readPixels', {
              value: wrappedReadPixels, writable: true, configurable: true
            });
          } catch (_) {}
        }
      };
      if (typeof WebGLRenderingContext !== 'undefined') patchWebGL(WebGLRenderingContext);
      if (typeof WebGL2RenderingContext !== 'undefined') patchWebGL(WebGL2RenderingContext);
    }

    // 5. AudioContext deterministic micro-perturbation (aligned across getChannelData & copyFromChannel)
    if (CFG.audioNoise && typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype) {
      var origGetChannelData = AudioBuffer.prototype.getChannelData;
      var origCopyFromChannel = AudioBuffer.prototype.copyFromChannel;
      var touchedArrays = new WeakSet();
      function perturbAudioChannel(data, channel) {
        if (data && data.length && !touchedArrays.has(data)) {
          touchedArrays.add(data);
          var rng = makePrng((data.length * 104729) ^ ((channel | 0) * 7919));
          var step = Math.max(1, Math.floor(data.length / 64));
          for (var i = 0; i < data.length; i += step) {
            data[i] = data[i] + (rng() - 0.5) * 1e-6;
          }
        }
        return data;
      }
      if (typeof origGetChannelData === 'function') {
        var wrappedGetChannelData = makeNativeMethod('getChannelData', function(channel) {
          var data = origGetChannelData.apply(this, arguments);
          try {
            perturbAudioChannel(data, channel);
          } catch (_) {}
          return data;
        });
        try {
          Object.defineProperty(AudioBuffer.prototype, 'getChannelData', {
            value: wrappedGetChannelData, writable: true, configurable: true
          });
        } catch (_) {}

        if (typeof origCopyFromChannel === 'function') {
          var wrappedCopyFromChannel = makeNativeMethod('copyFromChannel', function(dest, channel, startInChannel) {
            try {
              var src = origGetChannelData.call(this, channel);
              perturbAudioChannel(src, channel);
              var start = startInChannel || 0;
              if (dest && src && typeof dest.set === 'function') {
                var slice = src.subarray(start, start + dest.length);
                dest.set(slice);
                return;
              }
            } catch (_) {}
            return origCopyFromChannel.apply(this, arguments);
          });
          try {
            Object.defineProperty(AudioBuffer.prototype, 'copyFromChannel', {
              value: wrappedCopyFromChannel, writable: true, configurable: true
            });
          } catch (_) {}
        }
      }
    }

    // 6. ClientRects sub-pixel deterministic micro-jitter (aligned across getBoundingClientRect & getClientRects)
    if (CFG.clientRectsNoise) {
      var rectRng = makePrng(0x51a7f3);
      var rectEpsilon = (rectRng() - 0.5) * 1e-4;
      function jitterRect(r) {
        if (!r || (r.width === 0 && r.height === 0)) return r;
        try {
          if (typeof DOMRect !== 'undefined') {
            return new DOMRect(r.x + rectEpsilon, r.y + rectEpsilon, r.width + rectEpsilon, r.height);
          }
        } catch (_) {}
        return r;
      }
      var patchRect = function(Proto) {
        if (!Proto) return;
        if (typeof Proto.getBoundingClientRect === 'function') {
          var origRect = Proto.getBoundingClientRect;
          var wrappedRect = makeNativeMethod('getBoundingClientRect', function() {
            return jitterRect(origRect.apply(this, arguments));
          });
          try {
            Object.defineProperty(Proto, 'getBoundingClientRect', {
              value: wrappedRect, writable: true, configurable: true
            });
          } catch (_) {}
        }
        if (typeof Proto.getClientRects === 'function') {
          var origRects = Proto.getClientRects;
          var wrappedRects = makeNativeMethod('getClientRects', function() {
            var list = origRects.apply(this, arguments);
            if (!list || !list.length) return list;
            try {
              var arr = [];
              for (var i = 0; i < list.length; i++) {
                arr.push(jitterRect(list[i]));
              }
              Object.defineProperty(arr, 'item', {
                value: makeNativeMethod('item', function(idx) { return arr[idx] || null; }),
                enumerable: false,
                configurable: true
              });
              return arr;
            } catch (_) {}
            return list;
          });
          try {
            Object.defineProperty(Proto, 'getClientRects', {
              value: wrappedRects, writable: true, configurable: true
            });
          } catch (_) {}
        }
      };
      if (typeof Element !== 'undefined') patchRect(Element.prototype);
      if (typeof Range !== 'undefined') patchRect(Range.prototype);
    }

    // 7. Synthetic MediaDevices list (prevents leaking shared host Mac camera/mic IDs, native-masked toJSON)
    if (navigator && navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
      var syntheticDevices = CFG.mediaDevices.map(function(d) {
        var toJson = makeNativeMethod('toJSON', function() {
          return { deviceId: d.deviceId, groupId: d.groupId, kind: d.kind, label: d.label };
        });
        return Object.freeze({
          deviceId: d.deviceId,
          groupId: d.groupId,
          kind: d.kind,
          label: d.label,
          toJSON: toJson
        });
      });
      var wrappedEnum = makeNativeMethod('enumerateDevices', function() {
        return Promise.resolve(syntheticDevices.slice());
      });
      try {
        Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
          value: wrappedEnum, writable: true, configurable: true
        });
      } catch (_) {}
    }
  })();`;
}
