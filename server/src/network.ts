import os from 'node:os';
import type { NetworkEndpoint, NetworkEndpointKind } from '@gto/shared';

const IGNORED_VM_INTERFACE_RE =
  /(vethernet|wsl|hyper-v|docker|vmnet|vmware|virtualbox|vboxnet|podman|loopback|npcap|^br-[0-9a-f]+)/i;

const VIRTUAL_LAN_PROVIDERS: Array<{ pattern: RegExp; provider: string; priority: number }> = [
  { pattern: /tailscale/i, provider: 'Tailscale', priority: 10 },
  { pattern: /(zerotier|^zt[0-9a-z]*)/i, provider: 'ZeroTier', priority: 12 },
  { pattern: /(wireguard|^wg\d*$)/i, provider: 'WireGuard', priority: 14 },
  { pattern: /(netbird|nebula|radmin|hamachi)/i, provider: 'Virtual LAN', priority: 16 },
  { pattern: /(wintun|^utun\d*$|^tun\d*$|^tap\d*$|vpn)/i, provider: 'Virtual LAN', priority: 25 },
];

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0], parts[1], parts[2], parts[3]];
}

function isLinkLocal(octets: [number, number, number, number]): boolean {
  return octets[0] === 169 && octets[1] === 254;
}

/** RFC 2544 benchmark / local proxy fake-IP range (198.18.0.0/15). */
function isBenchmarkOrProxyFakeIp(octets: [number, number, number, number]): boolean {
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

/** Carrier-grade NAT range 100.64.0.0/10 (used by Tailscale / Headscale / CGNAT). */
function isCgnatRange(octets: [number, number, number, number]): boolean {
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isPrivateLanRange(octets: [number, number, number, number]): boolean {
  if (octets[0] === 192 && octets[1] === 168) return true;
  if (octets[0] === 10) return true;
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  return false;
}

export interface ClassifiedEndpoint {
  kind: NetworkEndpointKind;
  provider?: string;
  priority: number;
}

export function classifyNetworkInterface(
  interfaceName: string,
  address: string,
): ClassifiedEndpoint | null {
  const octets = parseIpv4Octets(address);
  if (!octets) return null;
  if (octets[0] === 127 || octets[0] === 0) return null;
  if (isLinkLocal(octets) || isBenchmarkOrProxyFakeIp(octets)) return null;

  for (const rule of VIRTUAL_LAN_PROVIDERS) {
    if (rule.pattern.test(interfaceName)) {
      return { kind: 'virtual_lan', provider: rule.provider, priority: rule.priority };
    }
  }

  // Tailscale / CGNAT IPv4 range (100.64.0.0/10) even when adapter name is generic on Windows
  if (isCgnatRange(octets)) {
    return { kind: 'virtual_lan', provider: 'Tailscale / CGNAT', priority: 15 };
  }

  // Filter out local VM/container virtual switches that friends cannot reach
  if (IGNORED_VM_INTERFACE_RE.test(interfaceName)) {
    return null;
  }

  if (isPrivateLanRange(octets)) {
    const lanPriority = octets[0] === 192 && octets[1] === 168 ? 50 : octets[0] === 10 ? 55 : 60;
    return { kind: 'lan', priority: lanPriority };
  }

  return { kind: 'lan', priority: 70 };
}

export function discoverNetworkEndpoints(
  port: number,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
  publicUrl?: string,
): NetworkEndpoint[] {
  const results: Array<NetworkEndpoint & { _priority: number }> = [];
  const seenAddresses = new Set<string>();

  const trimmedPublic = (publicUrl || '').trim().replace(/\/+$/, '');
  if (trimmedPublic) {
    let host = trimmedPublic;
    try {
      host = new URL(trimmedPublic).host;
    } catch {
      // keep raw string
    }
    results.push({
      url: trimmedPublic,
      address: host,
      interfaceName: 'PUBLIC_URL',
      kind: 'custom',
      provider: 'Custom',
      _priority: 0,
    });
  }

  for (const [interfaceName, nets] of Object.entries(interfaces)) {
    if (!nets) continue;
    for (const net of nets) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (seenAddresses.has(net.address)) continue;

      const classified = classifyNetworkInterface(interfaceName, net.address);
      if (!classified) continue;

      seenAddresses.add(net.address);
      results.push({
        url: `http://${net.address}:${port}`,
        address: net.address,
        interfaceName,
        kind: classified.kind,
        provider: classified.provider,
        _priority: classified.priority,
      });
    }
  }

  results.sort((a, b) => a._priority - b._priority || a.address.localeCompare(b.address));
  return results.map(({ _priority: _ignored, ...ep }) => ep);
}

export function getLanAddresses(): string[] {
  return discoverNetworkEndpoints(0).map((ep) => ep.address);
}

export function buildLanUrls(port: number, publicUrl?: string): string[] {
  return discoverNetworkEndpoints(port, os.networkInterfaces(), publicUrl).map((ep) => ep.url);
}
