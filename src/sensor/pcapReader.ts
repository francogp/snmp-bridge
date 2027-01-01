/**
 * Pure binary classic-libpcap stream reader (24-byte global header + 16-byte
 * per-packet headers). Handles both little-endian and big-endian magic numbers
 * with strict bounds checks and capped residual buffer.
 */

const PCAP_GLOBAL_HEADER_LEN = 24;
const PCAP_PACKET_HEADER_LEN = 16;
const PCAP_LINKTYPE_OFFSET = 20;
const PCAP_INCL_LEN_OFFSET = 8;
const PCAP_MAGIC_LE = 0xa1b2c3d4;
const PCAP_MAGIC_BE = 0xd4c3b2a1;
const PCAP_MAGIC_NANO_LE = 0xa1b23c4d;
const PCAP_MAGIC_NANO_BE = 0x4d3cb2a1;
const MAX_PACKET_LEN = 65_536;
const MAX_BUFFER_BYTES = 262_144;
const HEX_RADIX = 16;

export interface PcapPacket {
  readonly tsSec: number;
  readonly data: Buffer;
}

export class PcapStreamReader {
  private buf: Buffer = Buffer.alloc(0);
  private headerParsed = false;
  private littleEndian = true;
  public linkType = 1;

  public push(chunk: Buffer): PcapPacket[] {
    if (chunk.length === 0) {
      return [];
    }
    if (this.buf.length + chunk.length > MAX_BUFFER_BYTES) {
      throw new Error('pcap stream residual buffer exceeded cap');
    }
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk]);

    if (!this.headerParsed) {
      if (this.buf.length < PCAP_GLOBAL_HEADER_LEN) {
        return [];
      }
      const magic = this.buf.readUInt32LE(0);
      if (magic === PCAP_MAGIC_LE || magic === PCAP_MAGIC_NANO_LE) {
        this.littleEndian = true;
      } else if (magic === PCAP_MAGIC_BE || magic === PCAP_MAGIC_NANO_BE) {
        this.littleEndian = false;
      } else {
        throw new Error(`Unsupported pcap magic number: 0x${magic.toString(HEX_RADIX)}`);
      }
      this.linkType = this.littleEndian
        ? this.buf.readUInt32LE(PCAP_LINKTYPE_OFFSET)
        : this.buf.readUInt32BE(PCAP_LINKTYPE_OFFSET);
      this.buf = this.buf.subarray(PCAP_GLOBAL_HEADER_LEN);
      this.headerParsed = true;
    }

    const packets: PcapPacket[] = [];
    let offset = 0;
    while (offset + PCAP_PACKET_HEADER_LEN <= this.buf.length) {
      const tsSec = this.littleEndian
        ? this.buf.readUInt32LE(offset)
        : this.buf.readUInt32BE(offset);
      const inclLen = this.littleEndian
        ? this.buf.readUInt32LE(offset + PCAP_INCL_LEN_OFFSET)
        : this.buf.readUInt32BE(offset + PCAP_INCL_LEN_OFFSET);
      if (inclLen > MAX_PACKET_LEN) {
        throw new Error(`Corrupt pcap packet inclLen: ${inclLen}`);
      }
      const pktStart = offset + PCAP_PACKET_HEADER_LEN;
      const pktEnd = pktStart + inclLen;
      if (pktEnd > this.buf.length) {
        break;
      }
      // Copy slice out of rolling buffer to avoid retaining V8 parent slabs
      const data = Buffer.from(this.buf.subarray(pktStart, pktEnd));
      packets.push({ tsSec, data });
      offset = pktEnd;
    }
    this.buf = offset === 0 ? this.buf : Buffer.from(this.buf.subarray(offset));
    return packets;
  }
}
