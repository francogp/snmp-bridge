from __future__ import annotations

import asyncio
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from typing import Any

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


class TplinkClient:
    def __init__(self, settings: Settings) -> None:
        self.s = settings
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="tplink")

    def shutdown(self) -> None:
        self._executor.shutdown(wait=False, cancel_futures=True)

    async def collect(self) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._executor, self._collect_sync)

    def _collect_sync(self) -> dict[str, Any]:
        from tplinkrouterc6u import TplinkRouterProvider

        client = None
        authorized = False
        try:
            client = TplinkRouterProvider.get_client(self.s.tplink_host, self.s.tplink_password)
            # Best-effort HTTP timeout if supported by the client session
            for attr in ("timeout", "_timeout"):
                if hasattr(client, attr):
                    try:
                        setattr(client, attr, self.s.tplink_timeout)
                    except Exception:
                        pass

            client.authorize()
            authorized = True

            status = client.get_status()
            mesh_nodes_raw = client.get_mesh_nodes() if hasattr(client, "get_mesh_nodes") else []
            mesh_clients_raw = client.get_mesh_clients() if hasattr(client, "get_mesh_clients") else []

            # Build device detail lookup from get_status()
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
                nodes.append(
                    {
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
                )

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
                    if cmac.startswith("02:00:00:00:00:") and not resolved_ip:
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
            known_names = {
                re.sub(r"[^a-z0-9]", "", (c.get("hostname") or "").lower())
                for c in clients_by_mac.values()
                if c.get("hostname") and c.get("ip")
            }
            for mac, detail in status_devices.items():
                if mac in clients_by_mac or mac in backhaul_macs or mac in node_macs:
                    continue
                if mac.startswith("02:00:00:00:00:") and not detail.get("ip"):
                    continue  # TP-Link EasyMesh internal placeholder
                norm_name = re.sub(r"[^a-z0-9]", "", (detail.get("hostname") or "").lower())
                if not detail.get("ip") and norm_name and norm_name in known_names:
                    continue  # Ghost roaming duplicate (e.g., "Pixel 8" wired 0dBm without IP)
                clients_by_mac[mac] = {
                    **detail,
                    "ap_name": controller_name,
                    "is_wired": detail.get("band") == "wired",
                }

            return {
                "controller_name": controller_name,
                "nodes": nodes,
                "backhaul": backhaul,
                "backhaul_macs": sorted(backhaul_macs),
                "node_macs": sorted(node_macs),
                "clients": list(clients_by_mac.values()),
            }
        finally:
            if client is not None and authorized:
                try:
                    client.logout()
                except Exception as e:
                    log.debug("TP-Link logout warning: %s", e)
