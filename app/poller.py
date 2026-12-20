from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import math
import re
import time
from typing import Any

from app.config import Settings
from app.db import MetricsDB
from app.dhcp_client import collect_dhcp_leases
from app.nvr_client import collect_nvr
from app.snmp_client import SnmpClient
from app.tplink_client import TplinkClient
from app.win_exporter_client import (
    WIN_BACKOFF_SEC,
    compute_cpu_delta_pct,
    parse_hardware_exporter_metrics,
    parse_windows_exporter_metrics,
    probe_windows_endpoint,
)

log = logging.getLogger("snmp_bridge.poller")

WAN_NAME_RE = re.compile(r"(isp|wan|pppoe)", re.IGNORECASE)
FORCE_REFRESH_COOLDOWN_SEC = 10.0
FORCE_REFRESH_TIMEOUT_SEC = 25.0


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
        self._metrics_lock = asyncio.Lock()
        self._topo_lock = asyncio.Lock()
        self._wifi_lock = asyncio.Lock()
        self._nvr_lock = asyncio.Lock()
        self._last_force_refresh = 0.0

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
        self.host_win_stats: dict[str, dict[str, Any]] = {}
        self._win_cpu_prev: dict[str, tuple[float, float]] = {}
        self._win_backoff: dict[tuple[str, int], float] = {}
        self._win_lock = asyncio.Lock()
        self.dhcp_by_mac: dict[str, dict[str, Any]] = {}

        self.nvr_data: dict[str, Any] = {}
        self.nvr_online = False
        self.nvr_stale = False
        self.nvr_collected_at: int | None = None
        self.nvr_error: str | None = None

        self.topology: dict[str, Any] = {"collected_at": None, "nodes": [], "links": []}
        self.topology_etag: str = '"init"'

    def start(self) -> None:
        self._tasks = [
            asyncio.create_task(self._snmp_metrics_loop(), name="snmp_metrics_loop"),
            asyncio.create_task(self._snmp_topo_loop(), name="snmp_topo_loop"),
            asyncio.create_task(self._wifi_loop(), name="wifi_loop"),
            asyncio.create_task(self._nvr_loop(), name="nvr_loop"),
            asyncio.create_task(self._win_loop(), name="win_loop"),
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

    async def _collect_metrics_once(self) -> None:
        async with self._metrics_lock:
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
                        "temp_c": data.get("temp_c"),
                        "fan_rpm": data.get("fan_rpm"),
                        "storage": data.get("storage"),
                        "storage_used_pct": data.get("storage_used_pct"),
                        "interfaces": interfaces,
                    }
                    self.router_online = True
                    self.router_collected_at = ts
                    self.router_error = None
                    await self.db.write_router_sample(ts, data.get("cpu_pct"), data.get("mem_used_pct"), up)
                    await self.db.write_device_sample(ts, self.s.router_name, data.get("cpu_pct"), data.get("mem_used_pct"), up)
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
                    self.switch_metrics = {
                        "uptime_sec": up,
                        "temp_c": data.get("temp_c"),
                        "fan_rpm": data.get("fan_rpm"),
                        "ports": ports,
                    }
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

    async def _snmp_metrics_loop(self) -> None:
        while not self._stop.is_set():
            await self._collect_metrics_once()
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.snmp_metrics_interval)
            except asyncio.TimeoutError:
                pass

    async def _collect_topo_once(self) -> None:
        async with self._topo_lock:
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

            # Auto-discover DHCP hostnames/comments via RouterOS v7 REST API (optional)
            if self.s.router_rest_enabled:
                try:
                    self.dhcp_by_mac = await collect_dhcp_leases(self.s)
                except Exception as e:
                    log.warning("RouterOS REST DHCP leases poll failed: %s", e)

            # Auto-discover SNMPv3 metrics on wired LAN hosts (e.g., minisforum)
            if self.s.router_enabled:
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
                        host_mac = next((m for m, i in arp_by_mac.items() if i == ip_s), None)
                        sw_label = None
                        sw_port = None
                        if host_mac:
                            sw_ports_by_if = {p["if_index"]: p for p in self.switch_metrics.get("ports", [])}
                            fdb_row = next((r for r in self.switch_topo.get("fdb", []) if r["mac"] == host_mac and r["if_index"] not in uplink_ifs), None)
                            if fdb_row and fdb_row["if_index"] in sw_ports_by_if:
                                sp = sw_ports_by_if[fdb_row["if_index"]]
                                sw_label = sp.get("label")
                                sw_port = sp.get("port")
                        dev_key = self._best_name(host_mac, ip_s, switch_label=sw_label, switch_port=sw_port)
                        try:
                            await self.db.write_device_sample(
                                ts, dev_key, stats.get("cpu_pct"), stats.get("mem_used_pct"), stats.get("uptime_sec")
                            )
                        except Exception as e:
                            log.warning("SQLite device sample write failed for %s: %s", ip_s, e)
                    else:
                        self.host_snmp_stats.pop(ip_s, None)

            self.rebuild_topology()

    async def _snmp_topo_loop(self) -> None:
        while not self._stop.is_set():
            await self._collect_topo_once()
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.snmp_topo_interval)
            except asyncio.TimeoutError:
                pass

    async def _collect_wifi_once(self, force: bool = False) -> None:
        if not self.s.tplink_enabled:
            self.wifi_online = False
            self.wifi_stale = False
            self.wifi_error = "disabled"
            return

        async with self._wifi_lock:
            now_mono = time.monotonic()
            ts = int(time.time())
            if force:
                self._wifi_backoff_until = 0.0
            if now_mono >= self._wifi_backoff_until:
                try:
                    self.wifi_data = await self.tplink.collect(force=force)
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

    async def _wifi_loop(self) -> None:
        if not self.s.tplink_enabled:
            self.wifi_online = False
            self.wifi_stale = False
            self.wifi_error = "disabled"
            return

        while not self._stop.is_set():
            await self._collect_wifi_once(force=False)
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.tplink_poll_interval)
            except asyncio.TimeoutError:
                pass

    async def _collect_nvr_once(self) -> None:
        if not self.s.nvr_enabled:
            self.nvr_online = False
            self.nvr_stale = False
            self.nvr_error = "disabled"
            return

        async with self._nvr_lock:
            ts = int(time.time())
            try:
                data = await collect_nvr(self.s)
                cameras = data.get("cameras", [])
                cam_hist = await self.db.update_and_get_camera_history(ts, cameras) if cameras else {}
                dropped: list[str] = []
                for c in cameras:
                    h = cam_hist.get(str(c["id"]), {})
                    ever_on = bool(h.get("ever_online", False))
                    is_dropped = ever_on and not c.get("online", False)
                    c["ever_online"] = ever_on
                    c["last_online_ts"] = h.get("last_online_ts")
                    c["dropped"] = is_dropped
                    if is_dropped:
                        dropped.append(c["label"])
                data["cameras_dropped"] = dropped
                data["cameras_dropped_count"] = len(dropped)
                self.nvr_data = data
                self.nvr_online = True
                self.nvr_stale = False
                self.nvr_collected_at = ts
                self.nvr_error = None
                try:
                    await self.db.write_device_sample(
                        ts,
                        data.get("device_name") or f"NVR ({self.s.nvr_host})",
                        None,
                        data.get("mem_used_pct"),
                        data.get("uptime_sec"),
                    )
                except Exception as e:
                    log.warning("SQLite NVR sample write failed: %s", e)
            except Exception as e:
                self.nvr_error = str(e)
                if self.nvr_data:
                    self.nvr_online = False
                    self.nvr_stale = True
                    log.warning("NVR ISAPI poll failed (%s); preserving last-known-good snapshot", e)
                else:
                    self.nvr_online = False
                    self.nvr_stale = False
                    log.warning("NVR ISAPI poll failed: %s", e)

            self.rebuild_topology()

    async def _nvr_loop(self) -> None:
        if not self.s.nvr_enabled:
            self.nvr_online = False
            self.nvr_stale = False
            self.nvr_error = "disabled"
            return

        while not self._stop.is_set():
            await self._collect_nvr_once()
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.nvr_poll_interval)
            except asyncio.TimeoutError:
                pass

    async def _collect_win_once(self) -> None:
        if not self.s.win_exporter_enabled:
            return
        async with self._win_lock:
            now_mono = time.monotonic()
            now_ts = time.time()
            # Prune expired backoff entries
            self._win_backoff = {k: v for k, v in self._win_backoff.items() if v > now_mono}

            arp_ip_by_mac = {r["mac"]: r["ip"] for r in self.router_topo.get("arp", []) if r.get("mac") and r.get("ip")}
            mac_by_ip: dict[str, str] = {ip: mac for mac, ip in arp_ip_by_mac.items()}
            for c in self.wifi_data.get("clients", []):
                if c.get("ip") and c.get("mac"):
                    mac_by_ip[c["ip"]] = c["mac"]
            for r in self.switch_topo.get("fdb", []):
                ip = arp_ip_by_mac.get(r.get("mac", ""))
                if ip and r.get("mac"):
                    mac_by_ip[ip] = r["mac"]

            excluded = {self.s.router_host, self.s.switch_host, self.s.nvr_host}
            for ap in self.wifi_data.get("nodes", []):
                if ap.get("ip"):
                    excluded.add(ap["ip"])

            candidates: list[str] = []
            for ip_s in sorted(mac_by_ip.keys()):
                if ip_s in excluded:
                    continue
                try:
                    if ipaddress.ip_address(ip_s) not in self.s.lan_cidr:
                        continue
                except ValueError:
                    continue
                candidates.append(ip_s)

            sem = asyncio.Semaphore(5)

            async def _probe_ip(ip_s: str) -> None:
                win_port = self.s.win_exporter_port
                hw_port = self.s.hw_exporter_port
                prev_entry = self.host_win_stats.get(ip_s)
                cur_mac = mac_by_ip.get(ip_s)
                if prev_entry and prev_entry.get("mac") and cur_mac and prev_entry["mac"] != cur_mac:
                    self.host_win_stats.pop(ip_s, None)
                    self._win_cpu_prev.pop(ip_s, None)
                    prev_entry = None

                was_win_bo = now_mono < self._win_backoff.get((ip_s, win_port), 0.0)
                was_hw_bo = now_mono < self._win_backoff.get((ip_s, hw_port), 0.0)

                async def _try_port(port: int) -> str | None:
                    if now_mono < self._win_backoff.get((ip_s, port), 0.0):
                        return None
                    async with sem:
                        txt = await probe_windows_endpoint(ip_s, port)
                    if txt is None:
                        self._win_backoff[(ip_s, port)] = now_mono + WIN_BACKOFF_SEC
                    else:
                        self._win_backoff.pop((ip_s, port), None)
                    return txt

                win_txt, hw_txt = await asyncio.gather(_try_port(win_port), _try_port(hw_port))
                if win_txt is None and hw_txt is None:
                    # Clear cached stats if the active endpoint was actually tried in this poll and failed.
                    # Check backoff state from BEFORE _try_port() ran (since a fresh failure sets backoff above).
                    if not was_win_bo:
                        self.host_win_stats.pop(ip_s, None)
                        self._win_cpu_prev.pop(ip_s, None)
                    elif not was_hw_bo and not (prev_entry and prev_entry.get("has_win")):
                        self.host_win_stats.pop(ip_s, None)
                        self._win_cpu_prev.pop(ip_s, None)
                    return

                merged: dict[str, Any] = dict(prev_entry or {})
                merged["mac"] = cur_mac
                if win_txt is not None:
                    we = parse_windows_exporter_metrics(win_txt, now_ts=now_ts)
                    cpu_pct = compute_cpu_delta_pct(
                        self._win_cpu_prev.get(ip_s), we.get("idle_sec"), we.get("total_sec")
                    )
                    if we.get("idle_sec") is not None and we.get("total_sec") is not None:
                        self._win_cpu_prev[ip_s] = (we["idle_sec"], we["total_sec"])
                    merged["has_win"] = True
                    if cpu_pct is not None:
                        merged["cpu_pct"] = cpu_pct
                    if we.get("mem_used_pct") is not None:
                        merged["mem_used_pct"] = we["mem_used_pct"]
                    if we.get("uptime_sec") is not None:
                        merged["uptime_sec"] = we["uptime_sec"]
                    if we.get("sys_descr") is not None:
                        merged["sys_descr"] = we["sys_descr"]
                    if we.get("storage") is not None:
                        merged["storage"] = we["storage"]
                        merged["storage_used_pct"] = we["storage_used_pct"]
                    else:
                        merged.pop("storage", None)
                        merged.pop("storage_used_pct", None)
                    if we.get("temp_c") is not None and hw_txt is None:
                        merged["temp_c"] = we["temp_c"]
                    hw_inline = parse_hardware_exporter_metrics(win_txt)
                    if hw_inline.get("temp_c") is not None and hw_txt is None:
                        merged["temp_c"] = hw_inline["temp_c"]
                    if hw_inline.get("hdd_temp_c") is not None and hw_txt is None:
                        merged["hdd_temp_c"] = hw_inline["hdd_temp_c"]
                    if hw_inline.get("fan_rpm") is not None and hw_txt is None:
                        merged["fan_rpm"] = hw_inline["fan_rpm"]
                if hw_txt is not None:
                    hw = parse_hardware_exporter_metrics(hw_txt)
                    merged["has_lhm"] = True
                    if hw.get("temp_c") is not None:
                        merged["temp_c"] = hw["temp_c"]
                    if hw.get("hdd_temp_c") is not None:
                        merged["hdd_temp_c"] = hw["hdd_temp_c"]
                    if hw.get("fan_rpm") is not None:
                        merged["fan_rpm"] = hw["fan_rpm"]

                self.host_win_stats[ip_s] = merged

            if candidates:
                await asyncio.gather(*(_probe_ip(ip_s) for ip_s in candidates), return_exceptions=True)

            # Evict stale entries for IPs no longer seen on LAN
            active_set = set(candidates)
            for stale_ip in list(self.host_win_stats.keys()):
                if stale_ip not in active_set:
                    self.host_win_stats.pop(stale_ip, None)
                    self._win_cpu_prev.pop(stale_ip, None)

            self.rebuild_topology()

    async def _win_loop(self) -> None:
        if not self.s.win_exporter_enabled:
            return
        while not self._stop.is_set():
            await self._collect_win_once()
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=60)
            except asyncio.TimeoutError:
                pass

    async def force_refresh(self) -> dict[str, Any]:
        now = time.monotonic()
        elapsed = now - self._last_force_refresh
        if self._last_force_refresh > 0.0 and elapsed < FORCE_REFRESH_COOLDOWN_SEC:
            remaining = max(1, math.ceil(FORCE_REFRESH_COOLDOWN_SEC - elapsed))
            return {"triggered": False, "cooldown_seconds": remaining}

        self._last_force_refresh = now
        tasks: list[Any] = []
        if self.s.router_enabled or self.s.switch_enabled:
            tasks.append(self._collect_metrics_once())
            tasks.append(self._collect_topo_once())
        if self.s.tplink_enabled:
            tasks.append(self._collect_wifi_once(force=True))
        if self.s.nvr_enabled:
            tasks.append(self._collect_nvr_once())

        if tasks:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*tasks, return_exceptions=True),
                    timeout=FORCE_REFRESH_TIMEOUT_SEC,
                )
            except asyncio.TimeoutError:
                log.warning("Force refresh timed out after %.1fs", FORCE_REFRESH_TIMEOUT_SEC)

        self.rebuild_topology()
        return {"triggered": True, "cooldown_seconds": 0}

    def _best_name(
        self,
        mac: str | None,
        ip: str | None,
        tplink_host: str | None = None,
        switch_label: str | None = None,
        switch_port: str | None = None,
    ) -> str:
        if mac and mac in self.dhcp_by_mac:
            lease = self.dhcp_by_mac[mac]
            if lease.get("comment"):
                return str(lease["comment"])
            if lease.get("hostname"):
                return str(lease["hostname"])
        if tplink_host:
            return tplink_host
        if switch_label and (not switch_port or switch_label.lower() != switch_port.lower()):
            return switch_label
        return ip or mac or "unknown"

    def _collectors_summary(self) -> dict[str, Any]:
        wifi_status = "disabled" if not self.s.tplink_enabled else ("online" if self.wifi_online else ("stale" if self.wifi_stale else "offline"))
        nvr_status = "disabled" if not self.s.nvr_enabled else ("online" if self.nvr_online else ("stale" if self.nvr_stale else "offline"))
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
            "nvr": {
                "status": nvr_status,
                "online": self.nvr_online,
                "stale": self.nvr_stale,
                "collected_at": self.nvr_collected_at,
                "age_seconds": _age(self.nvr_collected_at),
                "error": self.nvr_error,
            },
        }

    def rebuild_topology(self) -> None:
        # 1. Filter ARP to LAN_CIDR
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
        router_node: dict[str, Any] = {
            "id": router_node_id,
            "name": self.s.router_name,
            "type": "router",
            "ip": self.s.router_host,
            "mac": None,
            "status": "up" if self.router_online else "down",
            "cpu_pct": self.router_metrics.get("cpu_pct"),
            "mem_used_pct": self.router_metrics.get("mem_used_pct"),
            "temp_c": self.router_metrics.get("temp_c"),
            "fan_rpm": self.router_metrics.get("fan_rpm"),
            "uptime_sec": self.router_metrics.get("uptime_sec"),
            "source": "snmpv3",
            "details": {"interfaces": self.router_metrics.get("interfaces", [])},
        }
        if self.router_metrics.get("storage"):
            router_node["storage"] = self.router_metrics["storage"]
            router_node["storage_used_pct"] = self.router_metrics.get("storage_used_pct")
        nodes.append(router_node)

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
                "temp_c": self.switch_metrics.get("temp_c"),
                "fan_rpm": self.switch_metrics.get("fan_rpm"),
                "ports_up": sw_up,
                "ports_total": sw_total,
                "source": "snmpv2c",
                "details": {"ports": [
                    {**p, "is_uplink": p["if_index"] in uplink_if_indices}
                    for p in sw_ports
                ]},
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
                label = self._best_name(m, ip_s, switch_label=p["label"], switch_port=p["port"])
                hstats = self.host_snmp_stats.get(ip_s or "", {})
                host_node = {
                    "id": nid,
                    "name": label,
                    "type": "host",
                    "ip": ip_s,
                    "mac": m,
                    "status": "up",
                    "cpu_pct": hstats.get("cpu_pct"),
                    "mem_used_pct": hstats.get("mem_used_pct"),
                    "temp_c": hstats.get("temp_c"),
                    "fan_rpm": hstats.get("fan_rpm"),
                    "uptime_sec": hstats.get("uptime_sec"),
                    "sys_descr": hstats.get("sys_descr"),
                    "source": "fdb+arp+snmpv3" if hstats else ("fdb+arp" if ip_s else "fdb"),
                }
                if hstats.get("hdd_temp_c") is not None:
                    host_node["hdd_temp_c"] = hstats["hdd_temp_c"]
                if hstats.get("hdd") is not None:
                    host_node["hdd"] = hstats["hdd"]
                if hstats.get("storage"):
                    host_node["storage"] = hstats["storage"]
                    host_node["storage_used_pct"] = hstats.get("storage_used_pct")
                nodes.append(host_node)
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
                            "name": self._best_name(m, ip_s),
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
            ap_node: dict[str, Any] = {
                "id": ap_id,
                "name": mn["name"],
                "type": "ap",
                "ip": mn.get("ip"),
                "mac": mn.get("mac"),
                "model": mn.get("model"),
                "firmware_version": mn.get("firmware_version"),
                "status": "up" if self.wifi_online else ("stale" if self.wifi_stale else "down"),
                "location": mn.get("location"),
                "cpu_pct": mn.get("cpu_pct"),
                "mem_used_pct": mn.get("mem_used_pct"),
                "source": "easymesh" if self.wifi_online else "easymesh_stale",
            }
            ap_details: dict[str, Any] = {}
            if mn.get("ports"):
                ap_details["ports"] = mn["ports"]
            if mn.get("mlo") is not None:
                ap_details["mlo"] = mn["mlo"]
            if mn.get("hardware_version"):
                ap_details["hardware_version"] = mn["hardware_version"]
            if ap_details:
                ap_node["details"] = ap_details
            nodes.append(ap_node)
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
            cip = c.get("ip") or lan_arp_by_mac.get(cmac)
            nodes.append(
                {
                    "id": nid,
                    "name": self._best_name(cmac, cip, tplink_host=c.get("hostname")),
                    "type": "wifi_client",
                    "ip": cip,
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

        # 5. Remaining ARP hosts on LAN (fallback / not confirmed by AP or Switch FDB)
        fallback_parent = router_node_id
        for mac, ip_s in sorted(lan_arp_by_mac.items(), key=lambda x: ipaddress.ip_address(x[1])):
            if mac in placed_macs or mac in wifi_backhaul_macs or mac in wifi_node_macs or mac in wifi_mac_set:
                continue
            nid = f"arp:{mac}"
            nodes.append(
                {
                    "id": nid,
                    "name": self._best_name(mac, ip_s),
                    "type": "host",
                    "ip": ip_s,
                    "mac": mac,
                    "status": "arp",
                    "source": "arp_fallback",
                }
            )
            links.append({"source": fallback_parent, "target": nid, "status": "arp", "label": "Caché ARP"})
            placed_macs.add(mac)

        # 6. Enrich NVR node (or synthesize offline node) + camera children
        if self.s.nvr_enabled and self.s.nvr_host:
            nvr_node = next((n for n in nodes if n.get("ip") == self.s.nvr_host), None)
            if nvr_node is None:
                nvr_node = {
                    "id": f"nvr:{self.s.nvr_host}",
                    "name": self.nvr_data.get("device_name") or f"NVR ({self.s.nvr_host})",
                    "type": "nvr",
                    "ip": self.s.nvr_host,
                    "mac": None,
                    "status": "down",
                    "source": "isapi",
                }
                nodes.append(nvr_node)
                links.append({"source": switch_node_id, "target": nvr_node["id"], "status": "down", "label": "NVR"})
            else:
                nvr_node["type"] = "nvr"
                if self.nvr_data.get("device_name"):
                    nvr_node["name"] = self.nvr_data["device_name"]
                base_src = nvr_node.get("source") or "fdb+arp"
                nvr_node["source"] = f"{base_src}+isapi" if "isapi" not in base_src else base_src

            if self.nvr_data:
                hdd = self.nvr_data.get("hdd") or {"status": "unknown", "drives": []}
                cams = self.nvr_data.get("cameras", [])
                dropped = self.nvr_data.get("cameras_dropped", [])
                nvr_node["status"] = "up" if self.nvr_online else ("stale" if self.nvr_stale else "down")
                nvr_node["model"] = self.nvr_data.get("model")
                nvr_node["firmware_version"] = self.nvr_data.get("firmware_version")
                nvr_node["uptime_sec"] = self.nvr_data.get("uptime_sec")
                nvr_node["memory_used_mb"] = self.nvr_data.get("memory_used_mb")
                nvr_node["memory_avail_mb"] = self.nvr_data.get("memory_avail_mb")
                nvr_node["mem_used_pct"] = self.nvr_data.get("mem_used_pct")
                nvr_node["hdd"] = hdd
                if hdd.get("temp_c") is not None:
                    nvr_node["hdd_temp_c"] = hdd.get("temp_c")
                nvr_node["cameras_online"] = self.nvr_data.get("cameras_online", 0)
                nvr_node["cameras_total"] = self.nvr_data.get("cameras_total", len(cams))
                nvr_node["cameras_dropped"] = dropped
                nvr_node["cameras_dropped_count"] = len(dropped)
                nvr_node["details"] = {"cameras": cams, "drives": hdd.get("drives", [])}

                for cam in cams:
                    cid = f"cam:{cam['id']}"
                    ever_on = bool(cam.get("ever_online", False))
                    is_dropped = bool(cam.get("dropped", False))
                    nodes.append(
                        {
                            "id": cid,
                            "name": f"{cam['label']} {cam['name']}",
                            "type": "camera",
                            "ip": cam.get("ip"),
                            "mac": None,
                            "status": "up" if cam.get("online") else "down",
                            "ever_online": ever_on,
                            "dropped": is_dropped,
                            "protocol": cam.get("protocol"),
                            "port": cam.get("port"),
                            "source": "isapi",
                        }
                    )
                    links.append(
                        {
                            "source": nvr_node["id"],
                            "target": cid,
                            "status": "up" if cam.get("online") else ("stale" if is_dropped else "down"),
                            "label": cam["label"],
                        }
                    )
            else:
                nvr_node["status"] = "down"

        # 7. Generic post-pass: enrich any LAN node exposing windows_exporter / HardwareExporterWindows
        if self.host_win_stats:
            promoted_ids: set[str] = set()
            for n in nodes:
                ip_s = n.get("ip")
                if not ip_s or ip_s not in self.host_win_stats:
                    continue
                ws = self.host_win_stats[ip_s]
                if ws.get("mac") and n.get("mac") and ws["mac"] != n["mac"]:
                    continue
                for field in ("cpu_pct", "mem_used_pct", "uptime_sec", "sys_descr", "temp_c", "hdd_temp_c", "fan_rpm", "storage", "storage_used_pct"):
                    if not n.get(field) and ws.get(field) is not None:
                        n[field] = ws[field]
                src = str(n.get("source") or "")
                if ws.get("has_win") and "win_exp" not in src:
                    src = f"{src}+win_exp" if src else "win_exp"
                if ws.get("has_lhm") and "lhm" not in src:
                    src = f"{src}+lhm" if src else "lhm"
                n["source"] = src
                if n.get("status") == "arp":
                    n["status"] = "up"
                    promoted_ids.add(n["id"])
            if promoted_ids:
                for l in links:
                    if l.get("target") in promoted_ids and l.get("status") == "arp":
                        l["status"] = "up"

        collected_at = max(
            [
                t
                for t in (self.router_collected_at, self.switch_collected_at, self.wifi_collected_at, self.nvr_collected_at)
                if t is not None
            ],
            default=None,
        )
        collectors_meta = {
            k: {mk: mv for mk, mv in v.items() if mk != "age_seconds" and not mk.endswith("_age_seconds")}
            for k, v in self._collectors_summary().items()
        }
        etag_payload = json.dumps(
            {"collected_at": collected_at, "collectors": collectors_meta, "nodes": nodes, "links": links},
            sort_keys=True,
        )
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
            "storage_used_pct": self.router_metrics.get("storage_used_pct"),
            "storage": self.router_metrics.get("storage", []),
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

    def get_switch_port_labels(self) -> dict[str, str]:
        return {
            p["port"]: p.get("display") or p["port"]
            for p in self.switch_metrics.get("ports", [])
        }

    def get_nvr_payload(self) -> dict[str, Any]:
        status = "disabled" if not self.s.nvr_enabled else ("online" if self.nvr_online else ("stale" if self.nvr_stale else "offline"))
        hdd = self.nvr_data.get("hdd") or {"status": "unknown", "capacity_mb": None, "free_mb": None, "drives": []}
        dropped = self.nvr_data.get("cameras_dropped", [])
        return {
            "status": status,
            "online": self.nvr_online,
            "stale": self.nvr_stale,
            "collected_at": self.nvr_collected_at,
            "age_seconds": _age(self.nvr_collected_at),
            "device_name": self.nvr_data.get("device_name"),
            "model": self.nvr_data.get("model"),
            "firmware_version": self.nvr_data.get("firmware_version"),
            "uptime_sec": self.nvr_data.get("uptime_sec"),
            "memory_used_mb": self.nvr_data.get("memory_used_mb"),
            "memory_avail_mb": self.nvr_data.get("memory_avail_mb"),
            "mem_used_pct": self.nvr_data.get("mem_used_pct"),
            "hdd": hdd,
            "cameras_online": self.nvr_data.get("cameras_online", 0),
            "cameras_total": self.nvr_data.get("cameras_total", 0),
            "cameras_dropped_count": len(dropped),
            "cameras_dropped": dropped,
            "cameras": self.nvr_data.get("cameras", []),
            "error": self.nvr_error,
        }

    def get_topology_payload(self) -> dict[str, Any]:
        return {
            "collected_at": self.topology["collected_at"],
            "collectors": self._collectors_summary(),
            "nodes": self.topology["nodes"],
            "links": self.topology["links"],
        }
