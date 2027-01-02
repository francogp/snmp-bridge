/**
 * Ephemeral bounded LRU/TTL in-memory store for passive sensor telemetry,
 * heartbeats, rogue DHCP evaluation, and real-time ARP/GARP spoof detection.
 */
import type { SecurityAnomalyEvent } from '../shared/securityAnomalies.ts';
import {
  SENSOR_STALE_SEC,
  type PassiveNodeEnrichment,
  type SensorBatchPayload,
  type SensorEvent,
  type SensorHeartbeatInfo,
  type SensorIfaceInfo
} from '../shared/sensor.ts';
import { MS_PER_SECOND } from './pollerUtils.ts';
import { ipv4MatchesRule, type AllowedDhcpRule } from './sensorConfig.ts';

const ARP_WINDOW_SEC = 30;
const GARP_BURST_THRESHOLD = 10;
const ANOMALY_COOLDOWN_SEC = 300;
const MAX_PASSIVE_NAMES_PER_HOST = 8;
const MAX_ARP_HISTORY_KEYS = 4096;
const MAX_COOLDOWN_KEYS = 4096;

interface StoredHost {
  ip: string | null;
  iface: string;
  subnet: string | null;
  sensor_id: string;
  last_seen_ts: number;
  passive_names: string[];
  dhcp_fingerprint: {
    readonly option55: readonly number[];
    readonly option60: string | null;
  } | null;
}

interface StoredHeartbeat {
  last_seen_ts: number;
  ifaces: readonly SensorIfaceInfo[];
  events_accepted_total: number;
}

interface ArpIpObservation {
  mac: string;
  last_ts: number;
  garp_timestamps: number[];
}

export interface SensorStoreOptions {
  readonly maxHosts: number;
  readonly hostTtlSec: number;
  readonly allowedDhcpServers: readonly AllowedDhcpRule[];
}

export interface IngestBatchResult {
  readonly accepted: number;
  readonly anomalies: readonly SecurityAnomalyEvent[];
}

export class SensorStore {
  private readonly maxHosts: number;
  private readonly hostTtlSec: number;
  private allowedDhcpServers: readonly AllowedDhcpRule[];
  private readonly hosts = new Map<string, StoredHost>();
  private readonly heartbeats = new Map<string, StoredHeartbeat>();
  private readonly arpBySubnetIp = new Map<string, ArpIpObservation>();
  private readonly cooldowns = new Map<string, number>();

  public constructor(opts: SensorStoreOptions) {
    this.maxHosts = opts.maxHosts;
    this.hostTtlSec = opts.hostTtlSec;
    this.allowedDhcpServers = opts.allowedDhcpServers;
  }

  public setAllowedDhcpServers(rules: readonly AllowedDhcpRule[]): void {
    this.allowedDhcpServers = rules;
  }

  public ingestBatch(batch: SensorBatchPayload, nowSec: number): IngestBatchResult {
    const prevHb = this.heartbeats.get(batch.sensor_id);
    this.heartbeats.set(batch.sensor_id, {
      last_seen_ts: nowSec,
      ifaces: batch.ifaces,
      events_accepted_total: (prevHb?.events_accepted_total ?? 0) + batch.events.length
    });

    const anomalies: SecurityAnomalyEvent[] = [];
    for (const ev of batch.events) {
      const anomaly = this.processEvent(batch.sensor_id, ev, nowSec);
      if (anomaly !== null) {
        anomalies.push(anomaly);
      }
    }
    return { accepted: batch.events.length, anomalies };
  }

  public getHost(mac: string, nowSec: number): PassiveNodeEnrichment | null {
    const key = mac.toUpperCase();
    const entry = this.hosts.get(key);
    if (!entry) {
      return null;
    }
    if (nowSec - entry.last_seen_ts > this.hostTtlSec) {
      this.hosts.delete(key);
      return null;
    }
    return {
      mac: key,
      ip: entry.ip,
      iface: entry.iface,
      subnet: entry.subnet,
      sensor_id: entry.sensor_id,
      last_seen_ts: entry.last_seen_ts,
      passive_names: [...entry.passive_names],
      dhcp_fingerprint: entry.dhcp_fingerprint
    };
  }

  public listHosts(nowSec: number): readonly PassiveNodeEnrichment[] {
    const out: PassiveNodeEnrichment[] = [];
    for (const [mac, entry] of this.hosts) {
      if (nowSec - entry.last_seen_ts > this.hostTtlSec) {
        this.hosts.delete(mac);
        continue;
      }
      out.push({
        mac,
        ip: entry.ip,
        iface: entry.iface,
        subnet: entry.subnet,
        sensor_id: entry.sensor_id,
        last_seen_ts: entry.last_seen_ts,
        passive_names: [...entry.passive_names],
        dhcp_fingerprint: entry.dhcp_fingerprint
      });
    }
    return out;
  }

  public listHeartbeats(nowSec: number): readonly SensorHeartbeatInfo[] {
    const out: SensorHeartbeatInfo[] = [];
    for (const [sensorId, hb] of this.heartbeats) {
      out.push({
        sensor_id: sensorId,
        last_seen_ts: hb.last_seen_ts,
        ifaces: hb.ifaces,
        events_accepted_total: hb.events_accepted_total,
        stale: nowSec - hb.last_seen_ts > SENSOR_STALE_SEC
      });
    }
    return out;
  }

  private touchHost(
    mac: string,
    sensorId: string,
    iface: string,
    subnet: string | null,
    ip: string | null,
    ts: number
  ): StoredHost {
    const key = mac.toUpperCase();
    const existing = this.hosts.get(key);
    if (existing) {
      this.hosts.delete(key);
      existing.iface = iface;
      if (subnet !== null) existing.subnet = subnet;
      if (ip !== null) existing.ip = ip;
      existing.sensor_id = sensorId;
      existing.last_seen_ts = Math.max(existing.last_seen_ts, ts);
      this.hosts.set(key, existing);
      return existing;
    }
    while (this.hosts.size >= this.maxHosts) {
      const oldestKey = this.hosts.keys().next().value;
      if (oldestKey === undefined) break;
      this.hosts.delete(oldestKey);
    }
    const created: StoredHost = {
      ip,
      iface,
      subnet,
      sensor_id: sensorId,
      last_seen_ts: ts,
      passive_names: [],
      dhcp_fingerprint: null
    };
    this.hosts.set(key, created);
    return created;
  }

  private addPassiveName(host: StoredHost, name: string | null): void {
    if (!name) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    if (!host.passive_names.includes(trimmed)) {
      host.passive_names.push(trimmed);
      if (host.passive_names.length > MAX_PASSIVE_NAMES_PER_HOST) {
        host.passive_names.shift();
      }
    }
  }

  private isCoolingDown(key: string, nowSec: number): boolean {
    const prev = this.cooldowns.get(key);
    if (prev !== undefined && nowSec - prev < ANOMALY_COOLDOWN_SEC) {
      return true;
    }
    if (this.cooldowns.size >= MAX_COOLDOWN_KEYS) {
      const oldest = this.cooldowns.keys().next().value;
      if (oldest !== undefined) this.cooldowns.delete(oldest);
    }
    this.cooldowns.set(key, nowSec);
    return false;
  }

  private processEvent(
    sensorId: string,
    ev: SensorEvent,
    nowSec: number
  ): SecurityAnomalyEvent | null {
    if (ev.kind === 'arp_seen') {
      this.touchHost(ev.mac, sensorId, ev.iface, ev.subnet, ev.ip, ev.ts);
      return this.checkArpAnomaly(sensorId, ev, nowSec);
    }
    if (ev.kind === 'dhcp_fingerprint') {
      const host = this.touchHost(ev.mac, sensorId, ev.iface, ev.subnet, null, ev.ts);
      host.dhcp_fingerprint = { option55: ev.option55, option60: ev.option60 };
      this.addPassiveName(host, ev.hostname);
      return null;
    }
    if (ev.kind === 'discovery_name') {
      const host = this.touchHost(ev.mac, sensorId, ev.iface, ev.subnet, ev.ip, ev.ts);
      this.addPassiveName(host, ev.name);
      return null;
    }
    return this.checkRogueDhcp(sensorId, ev, nowSec);
  }

  private checkRogueDhcp(
    sensorId: string,
    ev: Extract<SensorEvent, { kind: 'rogue_dhcp' }>,
    nowSec: number
  ): SecurityAnomalyEvent | null {
    const matchingRules = this.allowedDhcpServers.filter(
      (r) =>
        (ev.subnet !== null && r.cidr === ev.subnet) ||
        ipv4MatchesRule(ev.server_ip, r) ||
        (ev.offered_ip !== null && ipv4MatchesRule(ev.offered_ip, r))
    );
    // Suppress alerts when no allowlist rule covers this subnet (avoid false positives)
    if (matchingRules.length === 0) {
      return null;
    }
    const allowed = matchingRules.some((r) => r.serverIps.has(ev.server_ip));
    if (allowed) {
      return null;
    }
    const cooldownKey = `rogue:${ev.subnet ?? 'unknown'}:${ev.server_ip}:${ev.server_mac}`;
    if (this.isCoolingDown(cooldownKey, nowSec)) {
      return null;
    }
    return {
      kind: 'rogue_dhcp',
      severity: 'crit',
      node_id: `sensor:${ev.subnet ?? ev.iface}`,
      node_name: `Rogue DHCP (${ev.server_ip})`,
      ip: ev.server_ip,
      mac: ev.server_mac,
      detail: JSON.stringify({
        sensor_id: sensorId,
        iface: ev.iface,
        subnet: ev.subnet,
        server_ip: ev.server_ip,
        server_mac: ev.server_mac,
        offered_ip: ev.offered_ip
      }),
      ts: nowSec * MS_PER_SECOND
    };
  }

  private checkArpAnomaly(
    sensorId: string,
    ev: Extract<SensorEvent, { kind: 'arp_seen' }>,
    nowSec: number
  ): SecurityAnomalyEvent | null {
    const obsKey = `${ev.subnet ?? ev.iface}:${ev.ip}`;
    const existing = this.arpBySubnetIp.get(obsKey);
    if (!existing) {
      if (this.arpBySubnetIp.size >= MAX_ARP_HISTORY_KEYS) {
        const oldest = this.arpBySubnetIp.keys().next().value;
        if (oldest !== undefined) this.arpBySubnetIp.delete(oldest);
      }
      this.arpBySubnetIp.set(obsKey, {
        mac: ev.mac,
        last_ts: ev.ts,
        garp_timestamps: ev.is_garp ? [ev.ts] : []
      });
      return null;
    }

    const recentConflict = existing.mac !== ev.mac && ev.ts - existing.last_ts <= ARP_WINDOW_SEC;
    const cutoff = ev.ts - ARP_WINDOW_SEC;
    existing.garp_timestamps = existing.garp_timestamps.filter((t) => t >= cutoff);
    if (ev.is_garp) {
      existing.garp_timestamps.push(ev.ts);
    }
    const garpBurst = existing.garp_timestamps.length >= GARP_BURST_THRESHOLD;

    existing.mac = ev.mac;
    existing.last_ts = ev.ts;

    if (!recentConflict && !garpBurst) {
      return null;
    }
    const cooldownKey = `arp:${ev.subnet ?? ev.iface}:${ev.ip}:${ev.mac}`;
    if (this.isCoolingDown(cooldownKey, nowSec)) {
      return null;
    }
    return {
      kind: 'sensor_arp_spoof',
      severity: 'crit',
      node_id: ev.mac,
      node_name: ev.ip,
      ip: ev.ip,
      mac: ev.mac,
      detail: JSON.stringify({
        sensor_id: sensorId,
        iface: ev.iface,
        subnet: ev.subnet,
        ip: ev.ip,
        mac: ev.mac,
        reason: recentConflict ? 'ip_mac_conflict' : 'garp_burst'
      }),
      ts: nowSec * MS_PER_SECOND
    };
  }
}
