import { describe, expect, it } from 'vitest';
import {
  manualProxyToMihomoObject,
  mergeMultiProxySources,
  mergeProxySources,
  parseClashYamlProxies,
  parseManualProxyString,
} from '../../src/main/proxy/proxyParser';

describe('proxyParser', () => {
  it('preserves CJK, pipes, spaces, and decimal multipliers in node names', () => {
    const yaml = `
proxies:
  - name: "美国洛杉矶08 | 三网推荐"
    type: vless
    server: la08.example.com
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
  - name: "日本东京02-0.1倍 | 电信联通"
    type: vless
    server: jp02.example.com
    port: 443
    uuid: 22222222-2222-2222-2222-222222222222
`;
    const res = parseClashYamlProxies(yaml);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.summaries.map((n) => n.name)).toEqual([
        '美国洛杉矶08 | 三网推荐',
        '日本东京02-0.1倍 | 电信联通',
      ]);
      expect(res.proxies).toHaveLength(2);
    }
  });

  it('returns structured error on malformed YAML or missing proxies list', () => {
    expect(parseClashYamlProxies('proxies: [unclosed').ok).toBe(false);
    expect(parseClashYamlProxies('mode: rule\n').ok).toBe(false);
    expect(parseClashYamlProxies('proxies: []\n').ok).toBe(false);
  });

  it('parses common manual proxy formats including @ in passwords', () => {
    expect(parseManualProxyString('socks5://alice:p@ss@1.2.3.4:1080')).toEqual({
      protocol: 'socks5',
      host: '1.2.3.4',
      port: 1080,
      username: 'alice',
      password: 'p@ss',
    });
    expect(parseManualProxyString('5.6.7.8:8080:bob:secret', 'http')).toEqual({
      protocol: 'http',
      host: '5.6.7.8',
      port: 8080,
      username: 'bob',
      password: 'secret',
    });
    expect(parseManualProxyString('127.0.0.1:7890')).toEqual({
      protocol: 'http',
      host: '127.0.0.1',
      port: 7890,
    });
    expect(parseManualProxyString('not-a-proxy')).toBeNull();
  });

  it('converts manual proxy input to a valid mihomo proxy entry', () => {
    const obj = manualProxyToMihomoObject('m1', '住宅US-1', {
      protocol: 'socks5',
      host: '1.2.3.4',
      port: 1080,
      username: 'alice',
      password: 'pw',
    });
    expect(obj).toMatchObject({
      name: '[手动] 住宅US-1',
      type: 'socks5',
      server: '1.2.3.4',
      port: 1080,
      username: 'alice',
      password: 'pw',
      udp: true,
    });
  });

  it('rejects reserved Clash proxy names and direct/reject proxy types, deduplicates cross-source collisions, and handles bare % in passwords', () => {
    const yaml = `
proxies:
  - name: DIRECT
    type: socks5
    server: 1.1.1.1
    port: 1080
  - name: reject
    type: socks5
    server: 1.1.1.2
    port: 1080
  - name: COMPATIBLE
    type: socks5
    server: 1.1.1.3
    port: 1080
  - name: SneakyDirect
    type: direct
    server: 1.1.1.4
    port: 80
  - name: SafeNode
    type: vless
    server: safe.example.com
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
`;
    const parsed = parseClashYamlProxies(yaml);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.summaries.map((s) => s.name)).toEqual(['SafeNode']);
    }

    // Bare % in password must not throw URIError
    expect(parseManualProxyString('http://alice:100%real@1.2.3.4:8080')).toEqual({
      protocol: 'http',
      host: '1.2.3.4',
      port: 8080,
      username: 'alice',
      password: '100%real',
    });

    // Deduplicate colliding names across YAML and manual proxies
    const merged = mergeProxySources(
      [
        { name: '[手动] dup', type: 'vless', server: 'a.example', port: 443 },
        { name: 'US-01', type: 'vless', server: 'b.example', port: 443 },
      ],
      [
        { name: '[手动] dup', type: 'vless', server: 'a.example', port: 443, source: 'yaml', delayMs: null },
        { name: 'US-01', type: 'vless', server: 'b.example', port: 443, source: 'yaml', delayMs: null },
      ],
      [
        {
          id: 'm1',
          name: 'dup',
          protocol: 'socks5',
          host: '9.9.9.9',
          port: 1080,
        },
        {
          id: 'm2',
          name: 'dup',
          protocol: 'http',
          host: '8.8.8.8',
          port: 8080,
        },
      ],
    );
    const names = merged.proxies.map((p) => String(p.name));
    expect(new Set(names).size).toBe(names.length);
    expect(merged.proxies).toHaveLength(4);
  });

  it('merges multiple subscription sources, tags sourceId/sourceName, and disambiguates duplicate node names without renaming the first source', () => {
    const p1 = parseClashYamlProxies(`
proxies:
  - name: "US-01"
    type: vless
    server: a1.example
    port: 443
  - name: "JP-01"
    type: vless
    server: a2.example
    port: 443
`);
    const p2 = parseClashYamlProxies(`
proxies:
  - name: "US-01"
    type: vless
    server: b1.example
    port: 443
  - name: "SG-01"
    type: vless
    server: b2.example
    port: 443
`);
    expect(p1.ok && p2.ok).toBe(true);
    if (!p1.ok || !p2.ok) return;

    const merged = mergeMultiProxySources(
      [
        { sourceId: 's1', sourceName: '订阅A', proxies: p1.proxies, summaries: p1.summaries },
        { sourceId: 's2', sourceName: '订阅B', proxies: p2.proxies, summaries: p2.summaries },
      ],
      [],
    );

    expect(merged.summaries.map((s) => s.name)).toEqual([
      'US-01',
      'JP-01',
      'US-01 [订阅B]',
      'SG-01',
    ]);
    expect(merged.proxies.map((p) => p.name)).toEqual([
      'US-01',
      'JP-01',
      'US-01 [订阅B]',
      'SG-01',
    ]);
    expect(merged.summaries[0]).toMatchObject({ sourceId: 's1', sourceName: '订阅A' });
    expect(merged.summaries[2]).toMatchObject({ sourceId: 's2', sourceName: '订阅B' });
  });
});
