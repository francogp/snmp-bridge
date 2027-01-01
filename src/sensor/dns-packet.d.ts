declare module 'dns-packet' {
  export interface DnsAnswer {
    readonly name?: string;
    readonly type?: string;
    readonly data?: unknown;
  }

  export interface DecodedDnsPacket {
    readonly answers?: readonly DnsAnswer[];
  }

  export function decode(buf: Buffer, offset?: number): DecodedDnsPacket;

  const dnsPacket: {
    readonly decode: typeof decode;
  };
  export default dnsPacket;
}
