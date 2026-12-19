from __future__ import annotations

import asyncio
import ipaddress
import logging
import re
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from urllib.parse import urlparse

from app.config import Settings, normalize_mac

log = logging.getLogger("snmp_bridge.tplink")


def _enum_band(conn_type: Any) -> str:
    s = str(conn_type or "").upper()
    if "2G" in s:
        return "2.4G"
    if "5G" in s:
        return "5G"
    if "6G" in s:
        return "6G"
    if "WIRED" in s:
        return "wired"
    return "unknown"


def _normalize_status_devices(status: Any) -> dict[str, dict[str, Any]]:
    status_devices: dict[str, dict[str, Any]] = {}
    for d in getattr(status, "devices", []) or []:
        mac = normalize_mac(str(getattr(d, "macaddr", "") or ""))
        if not mac:
            continue
        ip = str(getattr(d, "ipaddr", "") or "")
        tx_raw = getattr(d, "tx_rate", None)
        rx_raw = getattr(d, "rx_rate", None)
        status_devices[mac] = {
            "mac": mac,
            "ip": None if ip in ("", "0.0.0.0") else ip,
            "hostname": str(getattr(d, "hostname", "") or "") or None,
            "band": _enum_band(getattr(d, "type", None)),
            "rssi": getattr(d, "signal", None),
            "tx_rate_mbps": round(tx_raw / 1000.0, 1) if isinstance(tx_raw, (int, float)) else None,
            "rx_rate_mbps": round(rx_raw / 1000.0, 1) if isinstance(rx_raw, (int, float)) else None,
        }
    return status_devices


def _set_client_timeout(client: Any, timeout: int) -> None:
    for attr in ("timeout", "_timeout"):
        if hasattr(client, attr):
            try:
                setattr(client, attr, timeout)
            except Exception:
                pass


def _extract_host_ip(host_or_url: str) -> str | None:
    raw = (host_or_url or "").strip()
    if not raw:
        return None
    if "://" in raw:
        parsed = urlparse(raw)
        return parsed.hostname
    return raw.split("/")[0].split(":")[0]


def _is_placeholder(mac: str, ip: str | None) -> bool:
    return mac.startswith("02:00:00:00:00:") and not ip


def _merge_client_record(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    """Merge satellite/status detail into an existing client entry without losing valid data."""
    if existing.get("ip") and not incoming.get("ip"):
        return existing

    merged = dict(existing)
    for key in ("ip", "hostname", "tx_rate_mbps", "rx_rate_mbps"):
        if incoming.get(key) is not None:
            merged[key] = incoming[key]

    in_band = incoming.get("band")
    if in_band and in_band != "unknown":
        merged["band"] = in_band
    elif not merged.get("band"):
        merged["band"] = in_band or "unknown"

    in_rssi = incoming.get("rssi")
    if in_rssi is not None and (merged.get("rssi") is None or in_rssi != 0):
        merged["rssi"] = in_rssi

    # If the incoming entry is from a satellite with a real wireless RSSI/band, trust its AP attribution
    if incoming.get("ap_name") and (
        not existing.get("ap_name")
        or (in_rssi is not None and existing.get("rssi") is None)
        or (not existing.get("ip") and incoming.get("ip"))
    ):
        merged["ap_name"] = incoming["ap_name"]

    if "is_wired" in incoming and merged.get("band") == "wired":
        merged["is_wired"] = True
    elif merged.get("band") in ("2.4G", "5G", "6G"):
        merged["is_wired"] = False

    return merged


def _filter_ghost_duplicates(clients_by_mac: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    known_names = {
        re.sub(r"[^a-z0-9]", "", (c.get("hostname") or "").lower())
        for c in clients_by_mac.values()
        if c.get("hostname") and c.get("ip")
    }
    # Active client MAC signatures (first_byte & ~0x02, bytes 2..5) to drop Wi-Fi 7 MLO / virtual LAA ghosts without IP
    known_laa_tails = set()
    for mac, c in clients_by_mac.items():
        if not c.get("ip"):
            continue
        parts = mac.split(":")
        if len(parts) == 6:
            try:
                base_b0 = int(parts[0], 16) & ~0x02
                known_laa_tails.add((base_b0, ":".join(parts[1:5])))
            except ValueError:
                pass
    filtered: dict[str, dict[str, Any]] = {}
    for mac, entry in clients_by_mac.items():
        if _is_placeholder(mac, entry.get("ip")):
            continue
        if not entry.get("ip"):
            norm_name = re.sub(r"[^a-z0-9]", "", (entry.get("hostname") or "").lower())
            if norm_name and norm_name in known_names:
                continue
            parts = mac.split(":")
            if len(parts) == 6:
                try:
                    b0 = int(parts[0], 16)
                    if (b0 & 0x02) and ((b0 & ~0x02, ":".join(parts[1:5])) in known_laa_tails):
                        continue
                except ValueError:
                    pass
        filtered[mac] = entry
    return filtered


def _normalize_pct(raw: Any) -> float | None:
    if not isinstance(raw, (int, float)) or isinstance(raw, bool):
        return None
    val = float(raw)
    if val < 0:
        return None
    if val <= 1.0:
        val *= 100.0
    if val > 100.0:
        return None
    return round(val, 1)


def _apply_ap_details(node: dict[str, Any], details: dict[str, Any]) -> None:
    for key in ("cpu_pct", "mem_used_pct", "hardware_version", "firmware_version", "ports", "mlo"):
        if details.get(key) is not None:
            node[key] = details[key]


class TplinkClient:
    def __init__(self, settings: Settings) -> None:
        self.s = settings
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="tplink")
        self._satellite_backoff: dict[str, float] = {}
        self._fw_cache: dict[str, dict[str, str | None]] = {}

    def shutdown(self) -> None:
        self._executor.shutdown(wait=False, cancel_futures=True)

    async def collect(self, force: bool = False) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._executor, self._collect_sync, force)

    def _extract_ap_details(self, client: Any, status: Any, cache_key: str) -> dict[str, Any]:
        out: dict[str, Any] = {
            "cpu_pct": _normalize_pct(getattr(status, "cpu_usage", None)),
            "mem_used_pct": _normalize_pct(getattr(status, "mem_usage", None)),
        }
        mlo_2g = getattr(status, "wifi_mlo_2g_enable", None)
        mlo_5g = getattr(status, "wifi_mlo_5g_enable", None)
        if mlo_2g is not None or mlo_5g is not None:
            out["mlo"] = {"mlo_2g": bool(mlo_2g), "mlo_5g": bool(mlo_5g)}

        fw = self._fw_cache.get(cache_key)
        if fw is None and hasattr(client, "get_firmware"):
            try:
                fw_obj = client.get_firmware()
                fw = {
                    "hardware_version": str(getattr(fw_obj, "hardware_version", "") or "") or None,
                    "firmware_version": str(getattr(fw_obj, "firmware_version", "") or "") or None,
                }
                self._fw_cache[cache_key] = fw
            except Exception as e:
                log.debug("TP-Link get_firmware skipped (%s): %s", cache_key, e)
        if fw:
            out.update(fw)

        if hasattr(client, "get_port_status"):
            try:
                ports_raw = client.get_port_status() or []
                ports: list[dict[str, Any]] = []
                for p in ports_raw:
                    port_num = getattr(p, "port", None)
                    if port_num is None:
                        continue
                    link_up = bool(getattr(p, "link_up", False))
                    spd = getattr(p, "negotiated_speed", None)
                    duplex = getattr(p, "negotiated_duplex", None)
                    ports.append(
                        {
                            "port": f"Port{port_num}",
                            "status": "up" if link_up else "down",
                            "speed_mbps": int(spd) if isinstance(spd, (int, float)) else None,
                            "duplex": str(duplex) if duplex else None,
                        }
                    )
                if ports:
                    out["ports"] = ports
            except Exception as e:
                log.debug("TP-Link get_port_status skipped (%s): %s", cache_key, e)
        return out

    def _fetch_node_status_devices(self, url: str, timeout: int, cache_key: str | None = None) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
        from tplinkrouterc6u import TplinkRouterProvider

        client = None
        authorized = False
        try:
            client = TplinkRouterProvider.get_client(url, self.s.tplink_password)
            _set_client_timeout(client, timeout)
            client.authorize()
            authorized = True
            status = client.get_status()
            ap_details = self._extract_ap_details(client, status, cache_key or url)
            return _normalize_status_devices(status), ap_details
        finally:
            if client is not None and authorized:
                try:
                    client.logout()
                except Exception as e:
                    log.debug("TP-Link logout warning (%s): %s", url, e)

    def _collect_sync(self, force: bool = False) -> dict[str, Any]:
        from tplinkrouterc6u import TplinkRouterProvider

        if force:
            self._satellite_backoff.clear()

        controller_ip = _extract_host_ip(self.s.tplink_host)
        client = None
        authorized = False
        try:
            client = TplinkRouterProvider.get_client(self.s.tplink_host, self.s.tplink_password)
            _set_client_timeout(client, self.s.tplink_timeout)
            client.authorize()
            authorized = True

            status = client.get_status()
            mesh_nodes_raw = client.get_mesh_nodes() if hasattr(client, "get_mesh_nodes") else []
            mesh_clients_raw = client.get_mesh_clients() if hasattr(client, "get_mesh_clients") else []
            status_devices = _normalize_status_devices(status)
            ctrl_details = self._extract_ap_details(client, status, controller_ip or self.s.tplink_host)

            # Build mesh nodes
            nodes: list[dict[str, Any]] = []
            controller_name = "Archer BE400"
            node_macs: set[str] = set()
            for n in mesh_nodes_raw or []:
                mac = normalize_mac(str(getattr(n, "macaddr", "") or getattr(n, "_macaddr", "") or ""))
                if mac:
                    node_macs.add(mac)
                ip = str(getattr(n, "ipaddr", "") or getattr(n, "_ipaddr", "") or "")
                role = str(getattr(n, "role", "") or "")
                name = str(getattr(n, "name", "") or getattr(n, "model", "") or "AP")
                if role == "main_router":
                    controller_name = name
                node_entry: dict[str, Any] = {
                    "name": name,
                    "model": str(getattr(n, "model", "") or name),
                    "role": role,
                    "ip": None if ip in ("", "0.0.0.0") else ip,
                    "mac": mac,
                    "location": str(getattr(n, "location", "") or "") or None,
                    "connect_type": getattr(n, "connect_type", None),
                    "client_num": getattr(n, "client_num", None),
                    "signal_level": getattr(n, "signal_level", None),
                }
                if role == "main_router" or (controller_ip and ip == controller_ip):
                    _apply_ap_details(node_entry, ctrl_details)
                nodes.append(node_entry)

            # Extract backhaul MACs & link speeds, assign clients to exact AP node
            backhaul_macs: set[str] = set()
            backhaul: dict[str, dict[str, Any]] = {}
            clients_by_mac: dict[str, dict[str, Any]] = {}

            for mc in mesh_clients_raw or []:
                ap_name = str(getattr(mc, "name", "") or controller_name)
                ap_mac = normalize_mac(str(getattr(mc, "macaddr", "") or getattr(mc, "_macaddr", "") or ""))
                if ap_mac:
                    node_macs.add(ap_mac)

                for attr in ("_macaddr_24g", "macaddr_24g", "_macaddr_5g", "macaddr_5g", "_macaddr_6g", "macaddr_6g"):
                    bm = normalize_mac(str(getattr(mc, attr, None) or ""))
                    if bm:
                        backhaul_macs.add(bm)

                ls_24 = getattr(mc, "link_speed_24g", None)
                sig_24 = getattr(mc, "signal_strength_24g", None)
                if ls_24 is not None or sig_24 is not None:
                    backhaul["g24"] = {
                        "mbps": round(ls_24 / 1000.0, 1) if isinstance(ls_24, (int, float)) else None,
                        "rssi": sig_24,
                        "level": getattr(mc, "signal_level_24g", None),
                    }
                ls_5 = getattr(mc, "link_speed_5g", None)
                sig_5 = getattr(mc, "signal_strength_5g", None)
                if ls_5 is not None or sig_5 is not None:
                    backhaul["g5"] = {
                        "mbps": round(ls_5 / 1000.0, 1) if isinstance(ls_5, (int, float)) else None,
                        "rssi": sig_5,
                        "level": getattr(mc, "signal_level_5g", None),
                    }

                for c in getattr(mc, "clients", []) or []:
                    cmac = normalize_mac(str(getattr(c, "macaddr", "") or getattr(c, "_macaddr", "") or ""))
                    if not cmac or cmac in backhaul_macs or cmac in node_macs:
                        continue
                    ip = str(getattr(c, "ipaddr", "") or getattr(c, "_ipaddr", "") or "")
                    detail = status_devices.get(cmac, {})
                    resolved_ip = detail.get("ip") or (None if ip in ("", "0.0.0.0") else ip)
                    if _is_placeholder(cmac, resolved_ip):
                        continue  # TP-Link EasyMesh internal placeholder
                    clients_by_mac[cmac] = {
                        "mac": cmac,
                        "ip": resolved_ip,
                        "hostname": detail.get("hostname") or getattr(c, "hostname", None),
                        "ap_name": ap_name,
                        "band": detail.get("band") or ("wired" if getattr(c, "is_wired", False) else "unknown"),
                        "rssi": detail.get("rssi") if detail.get("rssi") is not None else getattr(c, "signal", None),
                        "tx_rate_mbps": detail.get("tx_rate_mbps"),
                        "rx_rate_mbps": detail.get("rx_rate_mbps"),
                        "is_wired": bool(getattr(c, "is_wired", False)),
                    }

            # Any get_status().devices entry missing from get_mesh_clients() attaches to controller
            for mac, detail in status_devices.items():
                if mac in clients_by_mac or mac in backhaul_macs or mac in node_macs:
                    continue
                if _is_placeholder(mac, detail.get("ip")):
                    continue
                clients_by_mac[mac] = {
                    **detail,
                    "ap_name": controller_name,
                    "is_wired": detail.get("band") == "wired",
                }
        finally:
            if client is not None and authorized:
                try:
                    client.logout()
                except Exception as e:
                    log.debug("TP-Link logout warning: %s", e)

        # Query discovered EasyMesh satellites directly (controllers like BE400 can omit satellite clients)
        now = time.monotonic()
        sat_timeout = min(self.s.tplink_timeout, 5)
        for node in nodes:
            if node.get("role") == "main_router":
                continue
            sat_ip_str = node.get("ip")
            if not sat_ip_str or sat_ip_str == controller_ip:
                continue
            try:
                sat_ip = ipaddress.ip_address(sat_ip_str)
            except ValueError:
                continue
            if self.s.lan_cidr and sat_ip not in self.s.lan_cidr:
                log.warning("Skipping EasyMesh satellite outside LAN_CIDR: %s", sat_ip_str)
                continue
            if now < self._satellite_backoff.get(sat_ip_str, 0.0):
                continue

            sat_url = f"http://{sat_ip_str}"
            sat_key = node.get("mac") or sat_ip_str
            try:
                res = self._fetch_node_status_devices(sat_url, sat_timeout, cache_key=sat_key)
                if isinstance(res, tuple):
                    sat_devices, sat_details = res
                else:
                    sat_devices, sat_details = res, {}
                _apply_ap_details(node, sat_details)
                self._satellite_backoff.pop(sat_ip_str, None)
            except Exception as e:
                self._satellite_backoff[sat_ip_str] = now + max(self.s.tplink_backoff, 120)
                log.warning(
                    "EasyMesh satellite %s (%s) poll failed; backing off: %s",
                    node.get("name"),
                    sat_ip_str,
                    e,
                )
                continue

            sat_name = node.get("name") or sat_ip_str
            for mac, detail in sat_devices.items():
                if mac in backhaul_macs or mac in node_macs:
                    continue
                if _is_placeholder(mac, detail.get("ip")):
                    continue
                incoming = {
                    **detail,
                    "ap_name": sat_name,
                    "is_wired": detail.get("band") == "wired",
                }
                if mac in clients_by_mac:
                    clients_by_mac[mac] = _merge_client_record(clients_by_mac[mac], incoming)
                else:
                    clients_by_mac[mac] = incoming

        clients_by_mac = _filter_ghost_duplicates(clients_by_mac)

        return {
            "controller_name": controller_name,
            "nodes": nodes,
            "backhaul": backhaul,
            "backhaul_macs": sorted(backhaul_macs),
            "node_macs": sorted(node_macs),
            "clients": list(clients_by_mac.values()),
        }
