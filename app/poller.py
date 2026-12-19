from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import re
import time
from typing import Any

from app.config import Settings
from app.db import MetricsDB
from app.snmp_client import SnmpClient
from app.tplink_client import TplinkClient

log = logging.getLogger("snmp_bridge.poller")

WAN_NAME_RE = re.compile(r"(isp|wan|pppoe)", re.IGNORECASE)


def _compute_rate(
    prev: tuple[float, int | None, int | None, int | None] | None,
    mono_now: float,
    uptime_sec: int | None,
    in_octets: int | None,
    out_octets: int | None,
) -> tuple[float | None, float | None]:
    if prev is None or in_octets is None or out_octets is None:
        return None, None
    prev_mono, prev_up, prev_in, prev_out = prev
    dt = mono_now - prev_mono
    if dt <= 0 or prev_in is None or prev_out is None:
        return None, None
    if uptime_sec is not None and prev_up is not None and uptime_sec < prev_up:
        return None, None  # device rebooted
    din = in_octets - prev_in
    dout = out_octets - prev_out
    if din < 0 or dout < 0:
        return None, None  # counter wrap/reset
    rx = round((din * 8.0) / dt / 1_000_000.0, 2)
    tx = round((dout * 8.0) / dt / 1_000_000.0, 2)
    return rx, tx


def _age(ts: int | None) -> int | None:
    if ts is None:
        return None
    return max(0, int(time.time()) - ts)


class BridgeState:
    def __init__(self, settings: Settings, db: MetricsDB, snmp: SnmpClient, tplink: TplinkClient) -> None:
        self.s = settings
        self.db = db
        self.snmp = snmp
        self.tplink = tplink

        self._prev_counters: dict[tuple[str, str], tuple[float, int | None, int | None, int | None]] = {}
        self._last_cleanup = 0.0
        self._tasks: list[asyncio.Task[Any]] = []
        self._stop = asyncio.Event()

        self.router_metrics: dict[str, Any] = {}
        self.router_online = False
        self.router_collected_at: int | None = None
        self.router_error: str | None = None

        self.router_topo: dict[str, Any] = {"router_macs": [], "arp": [], "default_wan_if_indices": []}
        self.router_topo_collected_at: int | None = None

        self.switch_metrics: dict[str, Any] = {}
        self.switch_online = False
        self.switch_collected_at: int | None = None
        self.switch_error: str | None = None

        self.switch_topo: dict[str, Any] = {"bridge_mac": None, "fdb": []}
        self.switch_topo_collected_at: int | None = None

        self.wifi_data: dict[str, Any] = {}
        self.wifi_online = False
        self.wifi_stale = False
        self.wifi_collected_at: int | None = None
        self.wifi_error: str | None = None
        self._wifi_backoff_until = 0.0

        self.host_snmp_stats: dict[str, dict[str, Any]] = {}
        self.topology: dict[str, Any] = {"collected_at": None, "nodes": [], "links": []}
        self.topology_etag: str = '"init"'

    def start(self) -> None:
        self._tasks = [
            asyncio.create_task(self._snmp_metrics_loop(), name="snmp_metrics_loop"),
            asyncio.create_task(self._snmp_topo_loop(), name="snmp_topo_loop"),
            asyncio.create_task(self._wifi_loop(), name="wifi_loop"),
        ]

    async def stop(self) -> None:
        self._stop.set()
        for t in self._tasks:
            t.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)

    def detected_wan_ifaces(self) -> list[str]:
        ifaces = self.router_metrics.get("interfaces", [])
        default_indices = set(self.router_topo.get("default_wan_if_indices", []))
        wans: list[str] = []
        for it in ifaces:
            name = it["name"]
            if it.get("status") != "up":
                continue
            if it.get("if_index") in default_indices or WAN_NAME_RE.search(name):
                if name not in wans:
                    wans.append(name)
        return sorted(wans)

    async def _snmp_metrics_loop(self) -> None:
        while not self._stop.is_set():
            ts = int(time.time())
            mono = time.monotonic()
            db_if_rows: list[tuple[int, str, str, str, float | None, float | None, float | None]] = []

            if self.s.router_enabled:
                try:
                    data = await self.snmp.collect_router_metrics()
                    up = data.get("uptime_sec")
                    interfaces = []
                    for it in data.get("interfaces", []):
                        key = ("router", it["name"])
                        rx, tx = _compute_rate(
                            self._prev_counters.get(key), mono, up, it.get("in_octets"), it.get("out_octets")
                        )
                        self._prev_counters[key] = (mono, up, it.get("in_octets"), it.get("out_octets"))
                        entry = {
                            "if_index": it["if_index"],
                            "name": it["name"],
                            "status": it["status"],
                            "speed_mbps": it["speed_mbps"],
                            "rx_mbps": rx,
                            "tx_mbps": tx,
                        }
                        interfaces.append(entry)
                        if it["name"] != "lo" and (it["status"] == "up" or WAN_NAME_RE.search(it["name"])):
                            db_if_rows.append((ts, "router", it["name"], it["status"], it["speed_mbps"], rx, tx))
                    self.router_metrics = {
                        "uptime_sec": up,
                        "cpu_pct": data.get("cpu_pct"),
                        "mem_used_pct": data.get("mem_used_pct"),
                        "interfaces": interfaces,
                    }
                    self.router_online = True
                    self.router_collected_at = ts
                    self.router_error = None
                    await self.db.write_router_sample(ts, data.get("cpu_pct"), data.get("mem_used_pct"), up)
                except Exception as e:
                    self.router_online = False
                    self.router_error = str(e)
                    log.warning("Router metrics poll failed: %s", e)

            if self.s.switch_enabled:
                try:
                    data = await self.snmp.collect_switch_metrics()
                    up = data.get("uptime_sec")
                    ports = []
                    for p in data.get("ports", []):
                        key = ("switch", p["port"])
                        rx, tx = _compute_rate(
                            self._prev_counters.get(key), mono, up, p.get("in_octets"), p.get("out_octets")
                        )
                        self._prev_counters[key] = (mono, up, p.get("in_octets"), p.get("out_octets"))
                        ports.append(
                            {
                                "if_index": p["if_index"],
                                "port": p["port"],
                                "label": p["label"],
                                "display": p["display"],
                                "status": p["status"],
                                "speed_mbps": p["speed_mbps"],
                                "rx_mbps": rx,
                                "tx_mbps": tx,
                            }
                        )
                        if p["status"] == "up":
                            db_if_rows.append((ts, "switch", p["port"], p["status"], p["speed_mbps"], rx, tx))
                    self.switch_metrics = {"uptime_sec": up, "ports": ports}
                    self.switch_online = True
                    self.switch_collected_at = ts
                    self.switch_error = None
                except Exception as e:
                    self.switch_online = False
                    self.switch_error = str(e)
                    log.warning("Switch metrics poll failed: %s", e)

            if db_if_rows:
                try:
                    await self.db.write_interface_samples(db_if_rows)
                except Exception as e:
                    log.warning("SQLite interface write failed: %s", e)

            if mono - self._last_cleanup >= self.s.db_cleanup_interval:
                self._last_cleanup = mono
                try:
                    deleted = await self.db.cleanup_old()
                    if deleted:
                        log.info("SQLite retention cleanup removed %d old rows", deleted)
                except Exception as e:
                    log.warning("SQLite cleanup failed: %s", e)

            self.rebuild_topology()
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.snmp_metrics_interval)
            except asyncio.TimeoutError:
                pass

    async def _snmp_topo_loop(self) -> None:
        while not self._stop.is_set():
            ts = int(time.time())
            if self.s.router_enabled:
                try:
                    self.router_topo = await self.snmp.collect_router_topo()
                    self.router_topo_collected_at = ts
                except Exception as e:
                    log.warning("Router topology poll failed: %s", e)

            if self.s.switch_enabled:
                try:
                    self.switch_topo = await self.snmp.collect_switch_topo()
                    self.switch_topo_collected_at = ts
                except Exception as e:
                    log.warning("Switch topology poll failed: %s", e)

            # Auto-discover SNMPv3 metrics on wired LAN hosts (e.g., minisforum)
            if self.s.router_enabled:
                lan_ips = sorted(
                    {
                        r["ip"]
                        for r in self.router_topo.get("arp", [])
                        if r["ip"] not in (self.s.router_host, self.s.switch_host)
                    }
                )
                # Probe only non-router wired switch hosts first (fast, minimal traffic)
                arp_by_mac = {r["mac"]: r["ip"] for r in self.router_topo.get("arp", [])}
                router_macs = set(self.router_topo.get("router_macs", []))
                uplink_ifs = {r["if_index"] for r in self.switch_topo.get("fdb", []) if r["mac"] in router_macs}
                candidate_ips = sorted(
                    {
                        arp_by_mac[r["mac"]]
                        for r in self.switch_topo.get("fdb", [])
                        if r["if_index"] not in uplink_ifs and r["mac"] in arp_by_mac
                    }
                )
                for ip_s in candidate_ips:
                    if ip_s in (self.s.router_host, self.s.switch_host):
                        continue
                    stats = await self.snmp.probe_host_snmpv3(ip_s)
                    if stats is not None:
                        self.host_snmp_stats[ip_s] = stats
                    else:
                        self.host_snmp_stats.pop(ip_s, None)

            self.rebuild_topology()
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.snmp_topo_interval)
            except asyncio.TimeoutError:
                pass

    async def _wifi_loop(self) -> None:
        if not self.s.tplink_enabled:
            self.wifi_online = False
            self.wifi_stale = False
            self.wifi_error = "disabled"
            return

        while not self._stop.is_set():
            now_mono = time.monotonic()
            ts = int(time.time())
            if now_mono >= self._wifi_backoff_until:
                try:
                    self.wifi_data = await self.tplink.collect()
                    self.wifi_online = True
                    self.wifi_stale = False
                    self.wifi_collected_at = ts
                    self.wifi_error = None
                except Exception as e:
                    self.wifi_error = str(e)
                    self._wifi_backoff_until = now_mono + self.s.tplink_backoff
                    if self.wifi_collected_at and (ts - self.wifi_collected_at) <= self.s.tplink_stale_ttl:
                        self.wifi_online = False
                        self.wifi_stale = True
                        log.warning("TP-Link poll failed (%s); keeping stale snapshot (TTL %ss)", e, self.s.tplink_stale_ttl)
                    else:
                        self.wifi_online = False
                        self.wifi_stale = False
                        self.wifi_data = {}
                        log.warning("TP-Link poll failed (%s); expired TTL, falling back to ARP", e)
                self.rebuild_topology()

            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.tplink_poll_interval)
            except asyncio.TimeoutError:
                pass

    def _collectors_summary(self) -> dict[str, Any]:
        wifi_status = "disabled" if not self.s.tplink_enabled else ("online" if self.wifi_online else ("stale" if self.wifi_stale else "offline"))
        return {
            "router": {
                "online": self.router_online,
                "collected_at": self.router_collected_at,
                "age_seconds": _age(self.router_collected_at),
                "topo_age_seconds": _age(self.router_topo_collected_at),
                "error": self.router_error,
            },
            "switch": {
                "online": self.switch_online,
                "collected_at": self.switch_collected_at,
                "age_seconds": _age(self.switch_collected_at),
                "topo_age_seconds": _age(self.switch_topo_collected_at),
                "error": self.switch_error,
            },
            "wifi": {
                "status": wifi_status,
                "online": self.wifi_online,
                "stale": self.wifi_stale,
                "collected_at": self.wifi_collected_at,
                "age_seconds": _age(self.wifi_collected_at),
                "error": self.wifi_error,
            },
        }

    def rebuild_topology(self) -> None:
        # 1. Filter ARP to 192.168.88.0/24
        lan_arp_by_mac: dict[str, str] = {}
        lan_arp_by_ip: dict[str, str] = {}
        for row in self.router_topo.get("arp", []):
            ip_s = row["ip"]
            mac = row["mac"]
            try:
                if ipaddress.ip_address(ip_s) in self.s.lan_cidr:
                    lan_arp_by_mac[mac] = ip_s
                    lan_arp_by_ip[ip_s] = mac
            except ValueError:
                continue

        # 2. Identify router & switch MAC sets dynamically
        router_macs = set(self.router_topo.get("router_macs", []))
        switch_macs: set[str] = set()
        if self.switch_topo.get("bridge_mac"):
            switch_macs.add(self.switch_topo["bridge_mac"])
        if self.s.switch_host in lan_arp_by_ip:
            switch_macs.add(lan_arp_by_ip[self.s.switch_host])

        # Detect uplink port(s): any FDB port learning any router MAC
        uplink_if_indices: set[int] = set()
        fdb_by_if: dict[int, list[str]] = {}
        for row in self.switch_topo.get("fdb", []):
            mac = row["mac"]
            ifi = row["if_index"]
            if mac in router_macs:
                uplink_if_indices.add(ifi)
            fdb_by_if.setdefault(ifi, []).append(mac)

        nodes: list[dict[str, Any]] = []
        links: list[dict[str, Any]] = []
        placed_macs: set[str] = set()

        # Router node
        router_node_id = "router"
        nodes.append(
            {
                "id": router_node_id,
                "name": self.s.router_name,
                "type": "router",
                "ip": self.s.router_host,
                "mac": None,
                "status": "up" if self.router_online else "down",
                "cpu_pct": self.router_metrics.get("cpu_pct"),
                "mem_used_pct": self.router_metrics.get("mem_used_pct"),
                "uptime_sec": self.router_metrics.get("uptime_sec"),
                "source": "snmpv3",
            }
        )

        # WAN nodes (auto-discovered)
        router_if_map = {it["name"]: it for it in self.router_metrics.get("interfaces", [])}
        for wname in self.detected_wan_ifaces():
            wit = router_if_map[wname]
            wid = f"wan:{wname}"
            nodes.append(
                {
                    "id": wid,
                    "name": wname,
                    "type": "wan",
                    "ip": None,
                    "mac": None,
                    "status": wit["status"],
                    "source": "snmpv3",
                }
            )
            links.append(
                {
                    "source": wid,
                    "target": router_node_id,
                    "status": wit["status"],
                    "speed_mbps": wit.get("speed_mbps"),
                    "rx_mbps": wit.get("rx_mbps"),
                    "tx_mbps": wit.get("tx_mbps"),
                    "label": wname,
                }
            )

        # Switch node
        switch_node_id = "switch"
        sw_ports = self.switch_metrics.get("ports", [])
        sw_up = sum(1 for p in sw_ports if p.get("status") == "up")
        sw_total = len(sw_ports)
        nodes.append(
            {
                "id": switch_node_id,
                "name": self.s.switch_name,
                "type": "switch",
                "ip": self.s.switch_host,
                "mac": self.switch_topo.get("bridge_mac"),
                "status": "up" if self.switch_online else "down",
                "uptime_sec": self.switch_metrics.get("uptime_sec"),
                "ports_up": sw_up,
                "ports_total": sw_total,
                "source": "snmpv2c",
            }
        )
        placed_macs.update(router_macs)
        placed_macs.update(switch_macs)

        # Link router -> switch via detected uplink port
        switch_ports_by_if = {p["if_index"]: p for p in self.switch_metrics.get("ports", [])}
        uplink_port = next((switch_ports_by_if[i] for i in sorted(uplink_if_indices) if i in switch_ports_by_if), None)
        links.append(
            {
                "source": router_node_id,
                "target": switch_node_id,
                "status": uplink_port["status"] if uplink_port else ("up" if self.switch_online else "down"),
                "speed_mbps": uplink_port["speed_mbps"] if uplink_port else None,
                "rx_mbps": uplink_port["rx_mbps"] if uplink_port else None,
                "tx_mbps": uplink_port["tx_mbps"] if uplink_port else None,
                "label": uplink_port["display"] if uplink_port else "Uplink",
            }
        )

        # 3. Wired devices on non-uplink switch ports (1 edge per physical port)
        wifi_clients = self.wifi_data.get("clients", []) if (self.wifi_online or self.wifi_stale) else []
        wifi_mac_set = {c["mac"] for c in wifi_clients}
        wifi_backhaul_macs = set(self.wifi_data.get("backhaul_macs", []))
        wifi_node_macs = set(self.wifi_data.get("node_macs", []))

        for ifi in sorted(switch_ports_by_if.keys()):
            if ifi in uplink_if_indices:
                continue
            p = switch_ports_by_if[ifi]
            if p["status"] != "up":
                continue
            macs = [
                m
                for m in sorted(set(fdb_by_if.get(ifi, [])))
                if m not in router_macs and m not in switch_macs and m not in wifi_backhaul_macs
            ]
            if not macs:
                continue

            if len(macs) == 1:
                m = macs[0]
                ip_s = lan_arp_by_mac.get(m)
                nid = f"host:{m}"
                label = p["label"] if p["label"].lower() != p["port"].lower() else (ip_s or m)
                hstats = self.host_snmp_stats.get(ip_s or "", {})
                nodes.append(
                    {
                        "id": nid,
                        "name": label,
                        "type": "host",
                        "ip": ip_s,
                        "mac": m,
                        "status": "up",
                        "cpu_pct": hstats.get("cpu_pct"),
                        "mem_used_pct": hstats.get("mem_used_pct"),
                        "uptime_sec": hstats.get("uptime_sec"),
                        "sys_descr": hstats.get("sys_descr"),
                        "source": "fdb+arp+snmpv3" if hstats else ("fdb+arp" if ip_s else "fdb"),
                    }
                )
                links.append(
                    {
                        "source": switch_node_id,
                        "target": nid,
                        "status": "up",
                        "speed_mbps": p["speed_mbps"],
                        "rx_mbps": p["rx_mbps"],
                        "tx_mbps": p["tx_mbps"],
                        "label": p["display"],
                    }
                )
                placed_macs.add(m)
            else:
                hub_id = f"hub:if{ifi}"
                nodes.append(
                    {
                        "id": hub_id,
                        "name": f"Switch/Hub ({p['port']})",
                        "type": "hub",
                        "ip": None,
                        "mac": None,
                        "status": "up",
                        "source": "fdb",
                    }
                )
                links.append(
                    {
                        "source": switch_node_id,
                        "target": hub_id,
                        "status": "up",
                        "speed_mbps": p["speed_mbps"],
                        "rx_mbps": p["rx_mbps"],
                        "tx_mbps": p["tx_mbps"],
                        "label": p["display"],
                    }
                )
                for m in macs:
                    ip_s = lan_arp_by_mac.get(m)
                    nid = f"host:{m}"
                    nodes.append(
                        {
                            "id": nid,
                            "name": ip_s or m,
                            "type": "host",
                            "ip": ip_s,
                            "mac": m,
                            "status": "up",
                            "source": "fdb+arp" if ip_s else "fdb",
                        }
                    )
                    links.append({"source": hub_id, "target": nid, "status": "up", "label": "L2"})
                    placed_macs.add(m)

        # 4. Wi-Fi EasyMesh APs & clients
        controller_node_id: str | None = None
        ap_id_by_name: dict[str, str] = {}
        mesh_nodes = self.wifi_data.get("nodes", []) if (self.wifi_online or self.wifi_stale) else []
        backhaul = self.wifi_data.get("backhaul", {}) if (self.wifi_online or self.wifi_stale) else {}

        for mn in mesh_nodes:
            ap_id = f"ap:{mn['mac'] or mn['name']}"
            ap_id_by_name[mn["name"]] = ap_id
            if mn.get("mac"):
                placed_macs.add(mn["mac"])
            nodes.append(
                {
                    "id": ap_id,
                    "name": mn["name"],
                    "type": "ap",
                    "ip": mn.get("ip"),
                    "mac": mn.get("mac"),
                    "status": "up" if self.wifi_online else ("stale" if self.wifi_stale else "down"),
                    "location": mn.get("location"),
                    "source": "easymesh" if self.wifi_online else "easymesh_stale",
                }
            )
            if mn.get("role") == "main_router" or controller_node_id is None:
                controller_node_id = ap_id

        if controller_node_id:
            links.append(
                {
                    "source": router_node_id,
                    "target": controller_node_id,
                    "status": "up",
                    "label": "LAN AP",
                }
            )
            for mn in mesh_nodes:
                aid = ap_id_by_name[mn["name"]]
                if aid == controller_node_id:
                    continue
                bh_parts = []
                if "g5" in backhaul and backhaul["g5"].get("mbps"):
                    bh_parts.append(f"5G {backhaul['g5']['mbps']:.0f}M {backhaul['g5'].get('rssi')}dBm")
                if "g24" in backhaul and backhaul["g24"].get("mbps"):
                    bh_parts.append(f"2.4G {backhaul['g24']['mbps']:.0f}M {backhaul['g24'].get('rssi')}dBm")
                links.append(
                    {
                        "source": controller_node_id,
                        "target": aid,
                        "status": "up" if self.wifi_online else "stale",
                        "label": " / ".join(bh_parts) if bh_parts else "EasyMesh",
                        "band": "backhaul",
                        "backhaul": backhaul,
                    }
                )

        client_src = "easymesh" if self.wifi_online else "easymesh_stale"
        for c in wifi_clients:
            cmac = c["mac"]
            if cmac in placed_macs or cmac in wifi_backhaul_macs or cmac in wifi_node_macs:
                continue
            target_ap = ap_id_by_name.get(c.get("ap_name", ""), controller_node_id or router_node_id)
            nid = f"wifi:{cmac}"
            nodes.append(
                {
                    "id": nid,
                    "name": c.get("hostname") or c.get("ip") or cmac,
                    "type": "wifi_client",
                    "ip": c.get("ip") or lan_arp_by_mac.get(cmac),
                    "mac": cmac,
                    "status": "up",
                    "band": c.get("band"),
                    "rssi": c.get("rssi"),
                    "tx_rate_mbps": c.get("tx_rate_mbps"),
                    "rx_rate_mbps": c.get("rx_rate_mbps"),
                    "source": client_src,
                }
            )
            lbl = f"{c.get('band') or ''}"
            if c.get("rssi") is not None:
                lbl = f"{lbl} {c['rssi']}dBm".strip()
            links.append(
                {
                    "source": target_ap,
                    "target": nid,
                    "status": "up",
                    "band": c.get("band"),
                    "rssi": c.get("rssi"),
                    "label": lbl,
                }
            )
            placed_macs.add(cmac)

        # 5. Remaining ARP hosts on LAN (fallback / wired clients behind APs)
        fallback_parent = controller_node_id or router_node_id
        for mac, ip_s in sorted(lan_arp_by_mac.items(), key=lambda x: ipaddress.ip_address(x[1])):
            if mac in placed_macs or mac in wifi_backhaul_macs or mac in wifi_node_macs or mac in wifi_mac_set:
                continue
            nid = f"arp:{mac}"
            nodes.append(
                {
                    "id": nid,
                    "name": ip_s,
                    "type": "host",
                    "ip": ip_s,
                    "mac": mac,
                    "status": "up",
                    "source": "arp_fallback",
                }
            )
            links.append({"source": fallback_parent, "target": nid, "status": "up", "label": "LAN/ARP"})
            placed_macs.add(mac)

        collected_at = max(
            [t for t in (self.router_collected_at, self.switch_collected_at, self.wifi_collected_at) if t is not None],
            default=None,
        )
        etag_payload = json.dumps({"collected_at": collected_at, "nodes": nodes, "links": links}, sort_keys=True)
        self.topology_etag = f'"{hashlib.sha256(etag_payload.encode("utf-8")).hexdigest()[:16]}"'
        self.topology = {"collected_at": collected_at, "nodes": nodes, "links": links}

    def get_health(self) -> dict[str, Any]:
        db_ok = self.db.ping()
        return {
            "status": "ok" if db_ok else "degraded",
            "db_ok": db_ok,
            "collectors": self._collectors_summary(),
        }

    def get_router_payload(self) -> dict[str, Any]:
        return {
            "online": self.router_online,
            "collected_at": self.router_collected_at,
            "age_seconds": _age(self.router_collected_at),
            "uptime_sec": self.router_metrics.get("uptime_sec"),
            "cpu_pct": self.router_metrics.get("cpu_pct"),
            "mem_used_pct": self.router_metrics.get("mem_used_pct"),
            "interfaces": self.router_metrics.get("interfaces", []),
        }

    def get_switch_payload(self) -> dict[str, Any]:
        uplink_ifs = set()
        router_macs = set(self.router_topo.get("router_macs", []))
        for row in self.switch_topo.get("fdb", []):
            if row["mac"] in router_macs:
                uplink_ifs.add(row["if_index"])

        lan_arp_by_mac = {r["mac"]: r["ip"] for r in self.router_topo.get("arp", [])}
        fdb_by_if: dict[int, list[str]] = {}
        for row in self.switch_topo.get("fdb", []):
            fdb_by_if.setdefault(row["if_index"], []).append(row["mac"])

        ports_out = []
        for p in self.switch_metrics.get("ports", []):
            is_up = p["if_index"] in uplink_ifs
            devs = []
            if not is_up:
                for m in sorted(set(fdb_by_if.get(p["if_index"], []))):
                    devs.append({"mac": m, "ip": lan_arp_by_mac.get(m)})
            ports_out.append({**p, "is_uplink": is_up, "devices": devs})

        return {
            "online": self.switch_online,
            "collected_at": self.switch_collected_at,
            "age_seconds": _age(self.switch_collected_at),
            "uptime_sec": self.switch_metrics.get("uptime_sec"),
            "ports": ports_out,
        }

    def get_wifi_payload(self) -> dict[str, Any]:
        status = "disabled" if not self.s.tplink_enabled else ("online" if self.wifi_online else ("stale" if self.wifi_stale else "offline"))
        return {
            "status": status,
            "stale": self.wifi_stale,
            "collected_at": self.wifi_collected_at,
            "age_seconds": _age(self.wifi_collected_at),
            "nodes": self.wifi_data.get("nodes", []),
            "backhaul": self.wifi_data.get("backhaul", {}),
            "clients": self.wifi_data.get("clients", []),
            "error": self.wifi_error,
        }

    def get_topology_payload(self) -> dict[str, Any]:
        return {
            "collected_at": self.topology["collected_at"],
            "collectors": self._collectors_summary(),
            "nodes": self.topology["nodes"],
            "links": self.topology["links"],
        }
