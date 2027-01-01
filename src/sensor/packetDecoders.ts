/**
 * Pure RFC binary frame decoders for Ethernet/802.1Q, ARP/GARP, IPv4/UDP,
 * DHCP (Options 12/53/54/55/60/255), mDNS/LLMNR/NetBIOS-NS (via `dns-packet`),
 * and SSDP. Never throws on truncated or malformed buffers.
 */
import dnsPacket from 'dns-packet';

import {
  ipv4MatchesCidr,
  MAX_OPTION55_LEN,
  MAX_SENSOR_STRING_LEN,
  type SensorEvent
} from '../shared/sensor.ts';

const ETH_HEADER_LEN = 14;
const ETH_SRC_MAC_OFFSET = 6;
const ETH_TYPE_OFFSET = 12;
const ETH_VLAN_EXTRA_LEN = 4;
const ETHERTYPE_IPV4 = 0x0800;
const ETHERTYPE_ARP = 0x0806;
const ETHERTYPE_VLAN = 0x8100;
const MAC_BYTE_LEN = 6;
const IPV4_BYTE_LEN = 4;
const IPV4_HEADER_MIN_LEN = 20;
const IPV4_IHL_MASK = 0x0f;
const IPV4_IHL_UNIT_BYTES = 4;
const IPV4_PROTO_OFFSET = 9;
const IPV4_SRC_OFFSET = 12;
const IP_PROTO_UDP = 17;
const UDP_HEADER_LEN = 8;
const HEX_RADIX = 16;
const ASCII_SPACE_CODE = 0x20;
const ASCII_DEL_CODE = 0x7f;

const ARP_PAYLOAD_LEN = 28;
const ARP_HTYPE_ETHERNET = 1;
const ARP_PTYPE_OFFSET = 2;
const ARP_HLEN_OFFSET = 4;
const ARP_PLEN_OFFSET = 5;
const ARP_OPER_OFFSET = 6;
const ARP_OPER_REPLY = 2;
const ARP_SHA_OFFSET = 8;
const ARP_SPA_OFFSET = 14;
const ARP_TPA_OFFSET = 24;

const DHCP_PORT_SERVER = 67;
const DHCP_PORT_CLIENT = 68;
const DHCP_BOOTP_HEADER_LEN = 240;
const DHCP_COOKIE_OFFSET = 236;
const DHCP_MAGIC_COOKIE = 0x63825363;
const DHCP_YIADDR_OFFSET = 16;
const DHCP_CHADDR_OFFSET = 28;
const DHCP_OPT_PAD = 0;
const DHCP_OPT_HOSTNAME = 12;
const DHCP_OPT_MSG_TYPE = 53;
const DHCP_OPT_SERVER_ID = 54;
const DHCP_OPT_PARAM_REQ = 55;
const DHCP_OPT_VENDOR_CLASS = 60;
const DHCP_OPT_END = 255;
const DHCP_MSG_DISCOVER = 1;
const DHCP_MSG_OFFER = 2;
const DHCP_MSG_REQUEST = 3;
const DHCP_MSG_ACK = 5;

const PORT_MDNS = 5353;
const PORT_LLMNR = 5355;
const PORT_NETBIOS_NS = 137;
const PORT_SSDP = 1900;

export interface DecodeFrameContext {
  readonly iface: string;
  readonly subnet: string | null;
  readonly directCidrs: readonly string[];
  readonly tsSec: number;
}

function formatMac(buf: Buffer, offset: number): string {
  const parts: string[] = [];
  for (let i = 0; i < MAC_BYTE_LEN; i += 1) {
    parts.push((buf[offset + i] ?? 0).toString(HEX_RADIX).toUpperCase().padStart(2, '0'));
  }
  return parts.join(':');
}

function formatIpv4(buf: Buffer, offset: number): string {
  return `${String(buf[offset] ?? 0)}.${String(buf[offset + 1] ?? 0)}.${String(buf[offset + 2] ?? 0)}.${String(buf[offset + 3] ?? 0)}`;
}

function isIpInAnyCidr(ip: string, cidrs: readonly string[]): boolean {
  if (cidrs.length === 0) {
    return true;
  }
  return cidrs.some((cidr) => ipv4MatchesCidr(ip, cidr));
}

function sanitizeText(raw: string): string | null {
  let out = '';
  for (let i = 0; i < raw.length && out.length < MAX_SENSOR_STRING_LEN; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= ASCII_SPACE_CODE && code !== ASCII_DEL_CODE) {
      out += raw[i] ?? '';
    }
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function decodeArp(buf: Buffer, off: number, ctx: DecodeFrameContext): SensorEvent[] {
  if (off + ARP_PAYLOAD_LEN > buf.length) return [];
  const htype = buf.readUInt16BE(off);
  const ptype = buf.readUInt16BE(off + ARP_PTYPE_OFFSET);
  const hlen = buf[off + ARP_HLEN_OFFSET] ?? 0;
  const plen = buf[off + ARP_PLEN_OFFSET] ?? 0;
  if (
    htype !== ARP_HTYPE_ETHERNET ||
    ptype !== ETHERTYPE_IPV4 ||
    hlen !== MAC_BYTE_LEN ||
    plen !== IPV4_BYTE_LEN
  ) {
    return [];
  }
  const oper = buf.readUInt16BE(off + ARP_OPER_OFFSET);
  const sha = formatMac(buf, off + ARP_SHA_OFFSET);
  const spa = formatIpv4(buf, off + ARP_SPA_OFFSET);
  const tpa = formatIpv4(buf, off + ARP_TPA_OFFSET);
  if (spa === '0.0.0.0') return [];
  const isGarp = spa === tpa || (oper === ARP_OPER_REPLY && tpa === '255.255.255.255');
  return [
    {
      kind: 'arp_seen',
      ts: ctx.tsSec,
      iface: ctx.iface,
      subnet: ctx.subnet,
      ip: spa,
      mac: sha,
      is_garp: isGarp
    }
  ];
}

interface ParsedDhcpOptions {
  msgType: number;
  hostname: string | null;
  option60: string | null;
  serverIp: string;
  option55: number[];
}

function parseDhcpOptionValue(
  opts: ParsedDhcpOptions,
  code: number,
  buf: Buffer,
  pos: number,
  len: number
): void {
  if (code === DHCP_OPT_MSG_TYPE && len === 1) {
    opts.msgType = buf[pos] ?? 0;
  } else if (code === DHCP_OPT_SERVER_ID && len === IPV4_BYTE_LEN) {
    opts.serverIp = formatIpv4(buf, pos);
  } else if (code === DHCP_OPT_PARAM_REQ) {
    for (let i = 0; i < len && opts.option55.length < MAX_OPTION55_LEN; i += 1) {
      const b = buf[pos + i];
      if (b !== undefined) opts.option55.push(b);
    }
  } else if (code === DHCP_OPT_HOSTNAME) {
    opts.hostname = sanitizeText(buf.subarray(pos, pos + len).toString('utf8'));
  } else if (code === DHCP_OPT_VENDOR_CLASS) {
    opts.option60 = sanitizeText(buf.subarray(pos, pos + len).toString('utf8'));
  }
}

function parseDhcpOptions(buf: Buffer, startOff: number, srcIp: string): ParsedDhcpOptions {
  const opts: ParsedDhcpOptions = {
    msgType: 0,
    hostname: null,
    option60: null,
    serverIp: srcIp,
    option55: []
  };
  let p = startOff;
  while (p < buf.length) {
    const code = buf[p] ?? DHCP_OPT_END;
    p += 1;
    if (code === DHCP_OPT_PAD) continue;
    if (code === DHCP_OPT_END || p >= buf.length) break;
    const len = buf[p] ?? 0;
    p += 1;
    if (p + len > buf.length) break;
    parseDhcpOptionValue(opts, code, buf, p, len);
    p += len;
  }
  return opts;
}

function decodeDhcp(
  buf: Buffer,
  off: number,
  srcMac: string,
  srcIp: string,
  ctx: DecodeFrameContext
): SensorEvent[] {
  if (off + DHCP_BOOTP_HEADER_LEN > buf.length) return [];
  if (buf.readUInt32BE(off + DHCP_COOKIE_OFFSET) !== DHCP_MAGIC_COOKIE) return [];
  const yiaddr = formatIpv4(buf, off + DHCP_YIADDR_OFFSET);
  const chaddr = formatMac(buf, off + DHCP_CHADDR_OFFSET);
  const opts = parseDhcpOptions(buf, off + DHCP_BOOTP_HEADER_LEN, srcIp);

  if (opts.msgType === DHCP_MSG_DISCOVER || opts.msgType === DHCP_MSG_REQUEST) {
    return [
      {
        kind: 'dhcp_fingerprint',
        ts: ctx.tsSec,
        iface: ctx.iface,
        subnet: ctx.subnet,
        mac: chaddr,
        hostname: opts.hostname,
        option55: opts.option55,
        option60: opts.option60
      }
    ];
  }
  if (opts.msgType === DHCP_MSG_OFFER || opts.msgType === DHCP_MSG_ACK) {
    return [
      {
        kind: 'rogue_dhcp',
        ts: ctx.tsSec,
        iface: ctx.iface,
        subnet: ctx.subnet,
        server_ip: opts.serverIp,
        server_mac: srcMac,
        offered_ip: yiaddr === '0.0.0.0' ? null : yiaddr
      }
    ];
  }
  return [];
}

function decodeDnsDiscovery(
  payload: Buffer,
  proto: 'mdns' | 'llmnr' | 'netbios',
  srcMac: string,
  srcIp: string,
  ctx: DecodeFrameContext
): SensorEvent[] {
  try {
    const decoded = dnsPacket.decode(payload);
    const answers = decoded.answers ?? [];
    for (const ans of answers) {
      const name = sanitizeText(typeof ans.name === 'string' ? ans.name : '');
      if (!name) continue;
      return [
        {
          kind: 'discovery_name',
          ts: ctx.tsSec,
          iface: ctx.iface,
          subnet: ctx.subnet,
          mac: srcMac,
          ip: srcIp,
          proto,
          name,
          service: null
        }
      ];
    }
    return [];
  } catch {
    return [];
  }
}

function decodeSsdp(
  payload: Buffer,
  srcMac: string,
  srcIp: string,
  ctx: DecodeFrameContext
): SensorEvent[] {
  const text = payload.toString('utf8');
  if (
    !text.startsWith('NOTIFY ') &&
    !text.startsWith('M-SEARCH ') &&
    !text.startsWith('HTTP/1.1 200')
  ) {
    return [];
  }
  const serverMatch = /^SERVER:\s*(.+)$/im.exec(text);
  const ntMatch = /^(?:NT|ST):\s*(.+)$/im.exec(text);
  const name = sanitizeText(serverMatch?.[1] ?? '');
  if (!name) return [];
  return [
    {
      kind: 'discovery_name',
      ts: ctx.tsSec,
      iface: ctx.iface,
      subnet: ctx.subnet,
      mac: srcMac,
      ip: srcIp,
      proto: 'ssdp',
      name,
      service: sanitizeText(ntMatch?.[1] ?? '')
    }
  ];
}

export function decodeEthernetFrame(buf: Buffer, ctx: DecodeFrameContext): SensorEvent[] {
  if (buf.length < ETH_HEADER_LEN) return [];
  const srcMac = formatMac(buf, ETH_SRC_MAC_OFFSET);
  let off = ETH_TYPE_OFFSET;
  let etherType = buf.readUInt16BE(off);
  off += 2;
  if (etherType === ETHERTYPE_VLAN) {
    if (off + ETH_VLAN_EXTRA_LEN > buf.length) return [];
    etherType = buf.readUInt16BE(off + 2);
    off += ETH_VLAN_EXTRA_LEN;
  }
  if (etherType === ETHERTYPE_ARP) {
    return decodeArp(buf, off, ctx);
  }
  if (etherType !== ETHERTYPE_IPV4 || off + IPV4_HEADER_MIN_LEN > buf.length) return [];
  const ihl = ((buf[off] ?? 0) & IPV4_IHL_MASK) * IPV4_IHL_UNIT_BYTES;
  if (ihl < IPV4_HEADER_MIN_LEN || off + ihl + UDP_HEADER_LEN > buf.length) return [];
  if ((buf[off + IPV4_PROTO_OFFSET] ?? 0) !== IP_PROTO_UDP) return [];
  const srcIp = formatIpv4(buf, off + IPV4_SRC_OFFSET);
  const udpOff = off + ihl;
  const srcPort = buf.readUInt16BE(udpOff);
  const dstPort = buf.readUInt16BE(udpOff + 2);
  const payloadOff = udpOff + UDP_HEADER_LEN;

  // DHCP uses 0.0.0.0 source before assignment, so handle before routed MAC drop
  if (
    srcPort === DHCP_PORT_SERVER ||
    srcPort === DHCP_PORT_CLIENT ||
    dstPort === DHCP_PORT_SERVER ||
    dstPort === DHCP_PORT_CLIENT
  ) {
    return decodeDhcp(buf, payloadOff, srcMac, srcIp, ctx);
  }
  // stripRoutedGatewayMac: skip non-ARP IPv4 packets routed from outside direct CIDRs
  if (!isIpInAnyCidr(srcIp, ctx.directCidrs)) {
    return [];
  }
  const payload = buf.subarray(payloadOff);
  if (srcPort === PORT_MDNS || dstPort === PORT_MDNS) {
    return decodeDnsDiscovery(payload, 'mdns', srcMac, srcIp, ctx);
  }
  if (srcPort === PORT_LLMNR || dstPort === PORT_LLMNR) {
    return decodeDnsDiscovery(payload, 'llmnr', srcMac, srcIp, ctx);
  }
  if (srcPort === PORT_NETBIOS_NS || dstPort === PORT_NETBIOS_NS) {
    return decodeDnsDiscovery(payload, 'netbios', srcMac, srcIp, ctx);
  }
  if (srcPort === PORT_SSDP || dstPort === PORT_SSDP) {
    return decodeSsdp(payload, srcMac, srcIp, ctx);
  }
  return [];
}
