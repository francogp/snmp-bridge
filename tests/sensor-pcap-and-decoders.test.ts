import * as fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';

import { decodeEthernetFrame } from '../src/sensor/packetDecoders.ts';
import { PcapStreamReader } from '../src/sensor/pcapReader.ts';

function buildPcapGlobalHeader(littleEndian = true): Buffer {
  const buf = Buffer.alloc(24);
  if (littleEndian) {
    buf.writeUInt32LE(0xa1b2c3d4, 0);
    buf.writeUInt16LE(2, 4);
    buf.writeUInt16LE(4, 6);
    buf.writeUInt32LE(65535, 16);
    buf.writeUInt32LE(1, 20); // DLT_EN10MB
  } else {
    buf.writeUInt32BE(0xa1b2c3d4, 0);
    buf.writeUInt16BE(2, 4);
    buf.writeUInt16BE(4, 6);
    buf.writeUInt32BE(65535, 16);
    buf.writeUInt32BE(1, 20);
  }
  return buf;
}

function buildPcapPacket(frame: Buffer, tsSec = 1_700_000_000, littleEndian = true): Buffer {
  const hdr = Buffer.alloc(16);
  if (littleEndian) {
    hdr.writeUInt32LE(tsSec, 0);
    hdr.writeUInt32LE(0, 4);
    hdr.writeUInt32LE(frame.length, 8);
    hdr.writeUInt32LE(frame.length, 12);
  } else {
    hdr.writeUInt32BE(tsSec, 0);
    hdr.writeUInt32BE(0, 4);
    hdr.writeUInt32BE(frame.length, 8);
    hdr.writeUInt32BE(frame.length, 12);
  }
  return Buffer.concat([hdr, frame]);
}

function buildArpFrame(
  srcMac: readonly number[],
  srcIp: readonly number[],
  dstIp: readonly number[],
  oper = 1,
  vlanId?: number
): Buffer {
  const ethLen = vlanId === undefined ? 14 : 18;
  const buf = Buffer.alloc(ethLen + 28);
  // Broadcast dst
  buf.fill(0xff, 0, 6);
  srcMac.forEach((b, i) => {
    buf[6 + i] = b;
  });
  let off = 12;
  if (vlanId !== undefined) {
    buf.writeUInt16BE(0x8100, off);
    buf.writeUInt16BE(vlanId & 0x0fff, off + 2);
    off += 4;
  }
  buf.writeUInt16BE(0x0806, off);
  off += 2;
  buf.writeUInt16BE(1, off); // HTYPE Ethernet
  buf.writeUInt16BE(0x0800, off + 2); // PTYPE IPv4
  buf[off + 4] = 6;
  buf[off + 5] = 4;
  buf.writeUInt16BE(oper, off + 6);
  srcMac.forEach((b, i) => {
    buf[off + 8 + i] = b;
  });
  srcIp.forEach((b, i) => {
    buf[off + 14 + i] = b;
  });
  dstIp.forEach((b, i) => {
    buf[off + 24 + i] = b;
  });
  return buf;
}

function buildUdpIpv4Frame(
  srcMac: readonly number[],
  srcIp: readonly number[],
  dstIp: readonly number[],
  srcPort: number,
  dstPort: number,
  payload: Buffer
): Buffer {
  const buf = Buffer.alloc(14 + 20 + 8 + payload.length);
  buf.fill(0xff, 0, 6);
  srcMac.forEach((b, i) => {
    buf[6 + i] = b;
  });
  buf.writeUInt16BE(0x0800, 12);
  buf[14] = 0x45;
  buf.writeUInt16BE(20 + 8 + payload.length, 16);
  buf[23] = 17; // UDP
  srcIp.forEach((b, i) => {
    buf[26 + i] = b;
  });
  dstIp.forEach((b, i) => {
    buf[30 + i] = b;
  });
  buf.writeUInt16BE(srcPort, 34);
  buf.writeUInt16BE(dstPort, 36);
  buf.writeUInt16BE(8 + payload.length, 38);
  payload.copy(buf, 42);
  return buf;
}

describe('PcapStreamReader', () => {
  it('parses split LE and BE classic pcap chunks', () => {
    for (const le of [true, false]) {
      const reader = new PcapStreamReader();
      const frame = buildArpFrame(
        [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01],
        [192, 168, 88, 10],
        [192, 168, 88, 10]
      );
      const stream = Buffer.concat([
        buildPcapGlobalHeader(le),
        buildPcapPacket(frame, 1_700_000_123, le)
      ]);
      const part1 = stream.subarray(0, 17);
      const part2 = stream.subarray(17, 35);
      const part3 = stream.subarray(35);
      const out = [...reader.push(part1), ...reader.push(part2), ...reader.push(part3)];
      expect(out).toHaveLength(1);
      expect(out[0]?.tsSec).toBe(1_700_000_123);
      expect(out[0]?.data.equals(frame)).toBe(true);
    }
  });
});

describe('decodeEthernetFrame', () => {
  const ctx = {
    iface: 'enp1s0',
    subnet: '192.168.88.0/24',
    directCidrs: ['192.168.88.0/24'],
    tsSec: 1_700_000_000
  };

  it('decodes plain and 802.1Q VLAN ARP/GARP frames', () => {
    const garp = buildArpFrame(
      [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01],
      [192, 168, 88, 50],
      [192, 168, 88, 50],
      1,
      100
    );
    const events = decodeEthernetFrame(garp, ctx);
    expect(events).toEqual([
      {
        kind: 'arp_seen',
        ts: 1_700_000_000,
        iface: 'enp1s0',
        subnet: '192.168.88.0/24',
        ip: '192.168.88.50',
        mac: 'AA:BB:CC:DD:EE:01',
        is_garp: true
      }
    ]);
  });

  it('decodes DHCP Discover (Option 55/60/12) and Offer (rogue_dhcp)', () => {
    const bootp = Buffer.alloc(240 + 30);
    bootp[0] = 1; // BOOTREQUEST
    [0x11, 0x22, 0x33, 0x44, 0x55, 0x66].forEach((b, i) => {
      bootp[28 + i] = b;
    });
    // magic cookie
    bootp[236] = 0x63;
    bootp[237] = 0x82;
    bootp[238] = 0x53;
    bootp[239] = 0x63;
    // opt 53 = 1 (Discover), opt 55 = [1,3,6], opt 12 = "my-pc", opt 60 = "MSFT", opt 255
    const opts = Buffer.from([
      53,
      1,
      1,
      55,
      3,
      1,
      3,
      6,
      12,
      5,
      ...Buffer.from('my-pc'),
      60,
      4,
      ...Buffer.from('MSFT'),
      255
    ]);
    opts.copy(bootp, 240);
    const frame = buildUdpIpv4Frame(
      [0x11, 0x22, 0x33, 0x44, 0x55, 0x66],
      [0, 0, 0, 0],
      [255, 255, 255, 255],
      68,
      67,
      bootp
    );
    const evs = decodeEthernetFrame(frame, ctx);
    expect(evs).toHaveLength(1);
    expect(evs[0]?.kind).toBe('dhcp_fingerprint');
    if (evs[0]?.kind === 'dhcp_fingerprint') {
      expect(evs[0].option55).toEqual([1, 3, 6]);
      expect(evs[0].option60).toBe('MSFT');
      expect(evs[0].hostname).toBe('my-pc');
    }

    // Offer from rogue DHCP server
    const offer = Buffer.alloc(240 + 16);
    offer[0] = 2; // BOOTREPLY
    [192, 168, 88, 99].forEach((b, i) => {
      offer[16 + i] = b; // yiaddr
    });
    offer[236] = 0x63;
    offer[237] = 0x82;
    offer[238] = 0x53;
    offer[239] = 0x63;
    Buffer.from([53, 1, 2, 54, 4, 192, 168, 88, 250, 255]).copy(offer, 240);
    const offerFrame = buildUdpIpv4Frame(
      [0xde, 0xad, 0xbe, 0xef, 0x00, 0x01],
      [192, 168, 88, 250],
      [255, 255, 255, 255],
      67,
      68,
      offer
    );
    const offerEvents = decodeEthernetFrame(offerFrame, ctx);
    expect(offerEvents).toHaveLength(1);
    expect(offerEvents[0]?.kind).toBe('rogue_dhcp');
  });

  it('skips routed non-ARP packets outside direct CIDRs (stripRoutedGatewayMac)', () => {
    const ssdpPayload = Buffer.from(
      'NOTIFY * HTTP/1.1\r\nSERVER: Linux/5.15 UPnP/1.1 MyRouter/1.0\r\n\r\n'
    );
    const routed = buildUdpIpv4Frame(
      [0x00, 0x11, 0x22, 0x33, 0x44, 0x55],
      [10, 0, 0, 5],
      [239, 255, 255, 250],
      1900,
      1900,
      ssdpPayload
    );
    expect(decodeEthernetFrame(routed, ctx)).toEqual([]);

    const local = buildUdpIpv4Frame(
      [0x00, 0x11, 0x22, 0x33, 0x44, 0x55],
      [192, 168, 88, 12],
      [239, 255, 255, 250],
      1900,
      1900,
      ssdpPayload
    );
    const localEvents = decodeEthernetFrame(local, ctx);
    expect(localEvents).toHaveLength(1);
    expect(localEvents[0]?.kind).toBe('discovery_name');
  });

  it('never crashes on arbitrary random byte buffers (fast-check fuzz)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 600 }), (bytes) => {
        const res = decodeEthernetFrame(Buffer.from(bytes), ctx);
        expect(Array.isArray(res)).toBe(true);
      }),
      { numRuns: 200 }
    );
  });
});
