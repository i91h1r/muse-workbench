import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { generateMihomoRuntimeYaml } from '../../src/main/proxy/mihomoConfig';

describe('mihomoConfig', () => {
  it('generates fail-closed multi-slot listeners with REJECT first and preserves special node names', () => {
    const raw = generateMihomoRuntimeYaml({
      controllerPort: 24100,
      controllerSecret: 'rand-secret-123',
      proxies: [
        { name: '美国洛杉矶08 | 三网推荐', type: 'vless', server: 'la.example.com', port: 443, uuid: 'u1' },
        { name: '日本东京02-0.1倍 | 电信联通', type: 'vless', server: 'jp.example.com', port: 443, uuid: 'u2' },
      ],
      slots: [
        { slotId: 'slot-01', accountId: 'acc-1', port: 24101, groupName: 'slot-01', targetProxyName: '美国洛杉矶08 | 三网推荐' },
        { slotId: 'slot-02', accountId: null, port: 24102, groupName: 'slot-02', targetProxyName: 'REJECT' },
      ],
    });

    const parsed = yaml.load(raw) as Record<string, any>;
    expect(parsed['allow-lan']).toBe(false);
    expect(parsed['external-controller']).toBe('127.0.0.1:24100');
    expect(parsed.secret).toBe('rand-secret-123');
    expect(parsed.rules).toEqual(['MATCH,REJECT']);

    expect(parsed.listeners).toHaveLength(2);
    expect(parsed.listeners[0]).toMatchObject({
      name: 'slot-01',
      type: 'mixed',
      listen: '127.0.0.1',
      port: 24101,
      proxy: 'slot-01',
    });

    expect(parsed['proxy-groups'][0]).toMatchObject({
      name: 'slot-01',
      type: 'select',
    });
    expect(parsed['proxy-groups'][0].proxies[0]).toBe('REJECT');
    expect(parsed['proxy-groups'][0].proxies).toContain('美国洛杉矶08 | 三网推荐');
    expect(parsed['proxy-groups'][0].proxies).toContain('日本东京02-0.1倍 | 电信联通');
  });
});
