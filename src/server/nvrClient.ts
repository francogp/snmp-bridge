/**
 * Hikvision NVR ISAPI collector (Digest Auth + XML parser with typo fallbacks).
 */
import { XMLParser } from 'fast-xml-parser';

import { sanitizeSerialNumber } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { Settings } from './config.ts';
import { DigestHttpSession } from './httpClient.ts';

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true
});

export interface NvrDrive {
  id: string;
  status: string;
  capacity_mb: number | null;
  free_mb: number | null;
  property: string | null;
  temp_c?: number | null;
  power_on_days?: number | null;
  power_on_hours?: number | null;
  smart_status?: string | null;
  reallocated_sectors?: number | null;
}

export interface NvrCamera {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly ip: string | null;
  readonly protocol: string | null;
  readonly port: number | null;
  readonly online: boolean;
}

export interface NvrDeviceInfo {
  readonly device_name: string | null;
  readonly model: string | null;
  readonly firmware_version: string | null;
  readonly serial_number?: string | null;
  readonly mac?: string | null;
}

export interface NvrSystemStatus {
  readonly uptime_sec: number | null;
  readonly memory_used_mb: number | null;
  readonly memory_avail_mb: number | null;
  readonly mem_used_pct: number | null;
}

export interface NvrStorage {
  status: string;
  capacity_mb: number | null;
  free_mb: number | null;
  drives: NvrDrive[];
  temp_c?: number;
}

export interface NvrSmartStatus {
  readonly temp_c: number | null;
  readonly power_on_days: number | null;
  readonly power_on_hours: number | null;
  readonly smart_status: string | null;
  readonly reallocated_sectors: number | null;
}

export interface NvrPayload extends NvrDeviceInfo, NvrSystemStatus {
  readonly hdd: NvrStorage;
  readonly cameras: NvrCamera[];
  readonly cameras_online: number;
  readonly cameras_total: number;
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asArray(val: unknown): unknown[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function textAt(root: unknown, ...path: string[]): string | null {
  let cur: unknown = root;
  for (const key of path) {
    const obj = asObj(cur);
    if (!obj) return null;
    cur = obj[key];
    if (Array.isArray(cur)) cur = cur[0];
  }
  if (typeof cur !== 'string' && typeof cur !== 'number' && typeof cur !== 'boolean') return null;
  const s = String(cur).trim();
  return s === '' ? null : s;
}

function toInt(val: string | null): number | null {
  if (val === null) return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function collectByKey(node: unknown, targetKey: string, out: Record<string, unknown>[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectByKey(item, targetKey, out);
    return;
  }
  const obj = asObj(node);
  if (!obj) return;
  for (const [k, v] of Object.entries(obj)) {
    if (k === targetKey) {
      for (const entry of asArray(v)) {
        const entryObj = asObj(entry);
        if (entryObj) out.push(entryObj);
      }
    } else {
      collectByKey(v, targetKey, out);
    }
  }
}

function parseXmlDoc(xmlText: string): unknown {
  return xmlParser.parse(xmlText);
}

export function parseDeviceInfo(xmlText: string): NvrDeviceInfo {
  const doc = parseXmlDoc(xmlText);
  const rawSerial = textAt(doc, 'DeviceInfo', 'serialNumber') ?? textAt(doc, 'serialNumber');
  const rawMac = textAt(doc, 'DeviceInfo', 'macAddress') ?? textAt(doc, 'macAddress');
  return {
    device_name: textAt(doc, 'DeviceInfo', 'deviceName') ?? textAt(doc, 'deviceName'),
    model: textAt(doc, 'DeviceInfo', 'model') ?? textAt(doc, 'model'),
    firmware_version:
      textAt(doc, 'DeviceInfo', 'firmwareVersion') ?? textAt(doc, 'firmwareVersion'),
    serial_number: sanitizeSerialNumber(rawSerial),
    mac: normalizeMac(rawMac)
  };
}

export function parseSystemStatus(xmlText: string): NvrSystemStatus {
  const doc = parseXmlDoc(xmlText);
  const root = asObj(asObj(doc)?.DeviceStatus) ?? doc;
  const uptimeSec = toInt(textAt(root, 'deviceUpTime'));
  const memUsed = toInt(
    textAt(root, 'MemoryList', 'Memory', 'memoryUsage') ?? textAt(root, 'Memory', 'memoryUsage')
  );
  const memAvail = toInt(
    textAt(root, 'MemoryList', 'Memory', 'memoryAvailable') ??
      textAt(root, 'Memory', 'memoryAvailable')
  );
  let memPct: number | null = null;
  if (memUsed !== null && memAvail !== null) {
    const total = memUsed + memAvail;
    if (total > 0) {
      memPct = Math.round((memUsed / total) * 1000) / 10;
    }
  }
  return {
    uptime_sec: uptimeSec,
    memory_used_mb: memUsed,
    memory_avail_mb: memAvail,
    mem_used_pct: memPct
  };
}

export function parseStorage(xmlText: string): NvrStorage {
  const doc = parseXmlDoc(xmlText);
  const hddNodes: Record<string, unknown>[] = [];
  collectByKey(doc, 'hdd', hddNodes);
  const drives: NvrDrive[] = hddNodes.map((elem) => ({
    id: textAt(elem, 'id') ?? '?',
    status: (textAt(elem, 'status') ?? 'unknown').trim().toLowerCase(),
    capacity_mb: toInt(textAt(elem, 'capacity')),
    free_mb: toInt(textAt(elem, 'freeSpace')),
    property: textAt(elem, 'property')
  }));
  let aggStatus = 'unknown';
  if (drives.length > 0) {
    aggStatus = drives.every((d) => d.status === 'ok') ? 'ok' : 'degraded';
  }
  const caps = drives.map((d) => d.capacity_mb).filter((v): v is number => v !== null);
  const frees = drives.map((d) => d.free_mb).filter((v): v is number => v !== null);
  return {
    status: aggStatus,
    capacity_mb: caps.length ? caps.reduce((a, b) => a + b, 0) : null,
    free_mb: frees.length ? frees.reduce((a, b) => a + b, 0) : null,
    drives
  };
}

export function parseChannels(channelsXml: string, statusXml: string): NvrCamera[] {
  const chDoc = parseXmlDoc(channelsXml);
  const stDoc = parseXmlDoc(statusXml);

  const onlineMap = new Map<string, boolean>();
  const statusNodes: Record<string, unknown>[] = [];
  collectByKey(stDoc, 'InputProxyChannelStatus', statusNodes);
  for (const elem of statusNodes) {
    const cid = textAt(elem, 'id');
    if (cid !== null) {
      const onTxt = (textAt(elem, 'online') ?? '').trim().toLowerCase();
      onlineMap.set(cid, onTxt === 'true');
    }
  }

  const cameras: NvrCamera[] = [];
  const channelNodes: Record<string, unknown>[] = [];
  collectByKey(chDoc, 'InputProxyChannel', channelNodes);
  for (const elem of channelNodes) {
    const cid = textAt(elem, 'id');
    if (cid === null) continue;
    cameras.push({
      id: cid,
      label: `D${cid}`,
      name: textAt(elem, 'name') ?? `Camera ${cid}`,
      ip: textAt(elem, 'sourceInputPortDescriptor', 'ipAddress'),
      protocol: textAt(elem, 'sourceInputPortDescriptor', 'proxyProtocol'),
      port: toInt(textAt(elem, 'sourceInputPortDescriptor', 'managePortNo')),
      online: onlineMap.get(cid) ?? false
    });
  }

  cameras.sort((a, b) => {
    const aNum = /^\d+$/.test(a.id);
    const bNum = /^\d+$/.test(b.id);
    if (aNum && bNum) return Number.parseInt(a.id, 10) - Number.parseInt(b.id, 10);
    if (aNum) return -1;
    if (bNum) return 1;
    return a.id.localeCompare(b.id);
  });
  return cameras;
}

export function parseSmartStatus(xmlText: string): NvrSmartStatus {
  const doc = parseXmlDoc(xmlText);
  const root = asObj(asObj(doc)?.SMARTTestStatus) ?? doc;
  const tempC = toInt(textAt(root, 'temprature') ?? textAt(root, 'temperature'));
  const powerOnDays = toInt(textAt(root, 'powerOnDay'));
  const selfEval =
    (textAt(root, 'selfEvaluaingStatus') ?? textAt(root, 'selfEvaluatingStatus') ?? '')
      .trim()
      .toLowerCase() || null;
  const allEval =
    (textAt(root, 'allEvaluaingStatus') ?? textAt(root, 'allEvaluatingStatus') ?? '')
      .trim()
      .toLowerCase() || null;

  let powerOnHours: number | null = null;
  let reallocatedSectors: number | null = null;
  const testResults: Record<string, unknown>[] = [];
  collectByKey(root, 'TestResult', testResults);
  for (const elem of testResults) {
    const attrId = textAt(elem, 'attributeID');
    const rawVal = toInt(textAt(elem, 'rawValue'));
    if (attrId === '5' && rawVal !== null) {
      reallocatedSectors = rawVal;
    } else if (attrId === '9' && rawVal !== null) {
      powerOnHours = rawVal;
    }
  }

  return {
    temp_c: tempC,
    power_on_days: powerOnDays,
    power_on_hours: powerOnHours,
    smart_status: selfEval ?? allEval,
    reallocated_sectors: reallocatedSectors
  };
}

export async function collectNvr(settings: Settings): Promise<NvrPayload> {
  const host = settings.nvrHost.trim().replace(/\/+$/, '');
  const base = host.startsWith('http://') || host.startsWith('https://') ? host : `https://${host}`;
  const session = new DigestHttpSession(
    settings.nvrIsapiUser,
    settings.nvrIsapiPass,
    settings.nvrIsapiVerifyTls,
    settings.nvrTimeout * 1000
  );
  const isapiUrl = (endpoint: string): string => new URL(endpoint, base).toString();
  try {
    const infoXml = await session.getText(isapiUrl('/ISAPI/System/deviceInfo'));
    const statusXml = await session.getText(isapiUrl('/ISAPI/System/status'));
    const storageXml = await session.getText(isapiUrl('/ISAPI/ContentMgmt/Storage'));
    const channelsXml = await session.getText(isapiUrl('/ISAPI/ContentMgmt/InputProxy/channels'));
    const chStatusXml = await session.getText(
      isapiUrl('/ISAPI/ContentMgmt/InputProxy/channels/status')
    );

    const info = parseDeviceInfo(infoXml);
    const st = parseSystemStatus(statusXml);
    const hdd = parseStorage(storageXml);
    const cameras = parseChannels(channelsXml, chStatusXml);

    const temps: number[] = [];
    for (const drive of hdd.drives) {
      const did = String(drive.id);
      if (!/^\d+$/.test(did)) continue;
      try {
        const smartXml = await session.getText(
          isapiUrl(`/ISAPI/ContentMgmt/Storage/hdd/${did}/SMARTTest/status`)
        );
        const smart = parseSmartStatus(smartXml);
        Object.assign(drive, smart);
        if (smart.temp_c !== null) {
          temps.push(smart.temp_c);
        }
      } catch {
        // SMARTTest endpoint is optional per drive / firmware
      }
    }
    if (temps.length > 0) {
      hdd.temp_c = Math.max(...temps);
    }

    const onlineCount = cameras.filter((c) => c.online).length;
    return {
      ...info,
      ...st,
      hdd,
      cameras,
      cameras_online: onlineCount,
      cameras_total: cameras.length
    };
  } finally {
    await session.close();
  }
}
