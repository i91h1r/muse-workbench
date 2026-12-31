import yaml from 'js-yaml';

export interface SlotAllocation {
  slotId: string;
  accountId: string | null;
  port: number;
  groupName: string;
  targetProxyName: string;
}

export interface MihomoRuntimeConfigInput {
  controllerPort: number;
  controllerSecret: string;
  proxies: Record<string, unknown>[];
  slots: SlotAllocation[];
}

export function generateMihomoRuntimeYaml(input: MihomoRuntimeConfigInput): string {
  const proxyNames = input.proxies
    .map((p) => (typeof p.name === 'string' ? p.name : ''))
    .filter((name) => name.length > 0);

  const proxyGroups = input.slots.map((slot) => ({
    name: slot.groupName,
    type: 'select',
    proxies: ['REJECT', ...proxyNames],
  }));

  const listeners = input.slots.map((slot) => ({
    name: slot.slotId,
    type: 'mixed',
    listen: '127.0.0.1',
    port: slot.port,
    proxy: slot.groupName,
  }));

  const config = {
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'warning',
    ipv6: false,
    'tcp-concurrent': true,
    'unified-delay': true,
    'external-controller': `127.0.0.1:${input.controllerPort}`,
    secret: input.controllerSecret,
    proxies: input.proxies,
    'proxy-groups': proxyGroups,
    listeners,
    rules: ['MATCH,REJECT'],
  };

  return yaml.dump(config, {
    lineWidth: -1,
    noRefs: true,
    quotingType: '"',
  });
}
