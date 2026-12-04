import type os from 'node:os';
import { describe, expect, it } from 'vitest';
import { classifyNetworkInterface, discoverNetworkEndpoints } from '../src/network.js';

function ipv4(address: string, internal = false): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  };
}

describe('Virtual LAN & LAN network endpoint discovery', () => {
  it('detects Tailscale, ZeroTier, and WireGuard while filtering VM and RFC 2544 benchmark adapters', () => {
    const mockInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      Loopback: [ipv4('127.0.0.1', true)],
      'vEthernet (WSL)': [ipv4('172.24.16.1')],
      'VMware Network Adapter VMnet8': [ipv4('192.168.182.1')],
      'Benchmark TUN': [ipv4('198.18.0.1')],
      'Ethernet 2': [ipv4('169.254.12.34')],
      'Wi-Fi': [ipv4('192.168.1.25')],
      'ZeroTier One [abc123]': [ipv4('10.147.20.5')],
      wg0: [ipv4('10.66.66.2')],
      Tailscale: [ipv4('100.88.12.34')],
    };

    const endpoints = discoverNetworkEndpoints(3001, mockInterfaces);

    expect(endpoints.map((e) => e.address)).toEqual([
      '100.88.12.34',
      '10.147.20.5',
      '10.66.66.2',
      '192.168.1.25',
    ]);
    expect(endpoints[0]).toMatchObject({
      url: 'http://100.88.12.34:3001',
      kind: 'virtual_lan',
      provider: 'Tailscale',
    });
    expect(endpoints[1]).toMatchObject({
      kind: 'virtual_lan',
      provider: 'ZeroTier',
    });
    expect(endpoints[2]).toMatchObject({
      kind: 'virtual_lan',
      provider: 'WireGuard',
    });
    expect(endpoints[3]).toMatchObject({
      url: 'http://192.168.1.25:3001',
      kind: 'lan',
    });
  });

  it('recognizes CGNAT (100.64.0.0/10) on generic Windows adapter names and filters 198.18.0.0/15', () => {
    expect(classifyNetworkInterface('Unknown Adapter', '100.100.5.6')).toMatchObject({
      kind: 'virtual_lan',
      provider: 'Tailscale / CGNAT',
    });
    expect(classifyNetworkInterface('Test TUN', '198.18.0.1')).toBeNull();
  });

  it('prepends custom PUBLIC_URL ahead of detected adapters', () => {
    const mockInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      'Wi-Fi': [ipv4('192.168.1.10')],
    };
    const endpoints = discoverNetworkEndpoints(3001, mockInterfaces, 'http://10.126.126.99:3001/');
    expect(endpoints[0]).toMatchObject({
      url: 'http://10.126.126.99:3001',
      kind: 'custom',
      provider: 'Custom',
    });
    expect(endpoints[1].url).toBe('http://192.168.1.10:3001');
  });
});
