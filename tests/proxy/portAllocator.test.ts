import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { allocateFreeLoopbackPorts } from '../../src/main/proxy/portAllocator';

describe('portAllocator', () => {
  it('allocates distinct free loopback ports >= 24100 and skips occupied ports', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const blockedPort = (blocker.address() as net.AddressInfo).port;

    try {
      const ports = await allocateFreeLoopbackPorts(5, blockedPort);
      expect(ports).toHaveLength(5);
      expect(new Set(ports).size).toBe(5);
      expect(ports).not.toContain(blockedPort);

      const defaultPorts = await allocateFreeLoopbackPorts(3);
      expect(defaultPorts.every((p) => p >= 24100)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
