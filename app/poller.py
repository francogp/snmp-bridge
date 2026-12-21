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
from app.port_classifier import OuiResolver, classify_multi_mac_port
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
MAX_SWEEP_HOSTS = 1024
MAX_STALE_MISSES = 3
NEG_BACKOFF_SCHEDULE = (300.0, 1800.0, 7200.0)


def _neg_backoff_sec(fail_count: int) -> float:
    idx = min(max(0, fail_count - 1), len(NEG_BACKOFF_SCHEDULE) - 1)
    return NEG_BACKOFF_SCHEDULE[idx]


def infer_multi_device_tree(
    routers: list[dict[str, Any]],
    switches: list[dict[str, Any]],
    lldp_by_id: dict[str, list[dict[str, Any]]],
    last_parents: dict[str, tuple[str, str | None, str | None]],
) -> tuple[dict[str, tuple[str, str | None, str | None, str]], dict[str, int]]:
    """Return (parent_map, depth_map) using LLDP priority, FDB min-managed, and rooted BFS.

    parent_map[switch_id] = (parent_id, parent_port_label, child_port_label, evidence)
    depth_map[node_id] = BFS depth from routers (router=0, core switch=1, ...).
    """
    router_ids = {r["id"] for r in routers}
    all_devs: dict[str, dict[str, Any]] = {d["id"]: d for d in [*routers, *switches]}

    # Map chassis MACs and unique sysNames -> canonical device id
    mac_to_id: dict[str, str] = {}
    name_counts: dict[str, int] = {}
    for d in all_devs.values():
        did = d["id"]
        for m in d.get("macs", ()):
            mac_to_id[m] = did
        nm = (d.get("name") or "").strip().lower()
        if nm:
            name_counts[nm] = name_counts.get(nm, 0) + 1
    unique_name_to_id: dict[str, str] = {
        (d.get("name") or "").strip().lower(): d["id"]
        for d in all_devs.values()
        if (d.get("name") or "").strip().lower() and name_counts.get((d.get("name") or "").strip().lower(), 0) == 1
    }

    # Distinguish true WAN root routers from internal L3 switches/routers without WAN uplinks.
    def _has_wan(dev: dict[str, Any]) -> bool:
        if (dev.get("topo") or {}).get("default_wan_if_indices"):
            return True
        for it in (dev.get("metrics") or {}).get("interfaces", []):
            if it.get("status") == "up" and WAN_NAME_RE.search(it.get("name", "")):
                return True
        return False

    wan_routers = [r for r in routers if _has_wan(r)]
    root_router_ids = {r["id"] for r in (wan_routers if wan_routers else routers)}
    router_macs: set[str] = set()
    for r in routers:
        if r["id"] in root_router_ids:
            router_macs.update(r.get("macs", ()))

    # Map each non-root managed device -> candidate direct parents from OTHER devices' downlink ports
    # cand_parents[child_id] = list of (evidence_rank, downlink_dev_count, -speed, parent_id, parent_port, child_port, evidence)
    non_root_devs = [d for d in [*routers, *switches] if d["id"] not in root_router_ids]
    cand_parents: dict[str, list[tuple[int, int, float, str, str | None, str | None, str]]] = {
        d["id"]: [] for d in non_root_devs
    }
    direct_router_cands: dict[str, tuple[str, str | None, str | None]] = {}

    # Priority 1: LLDP — ONLY trust a local port that reports a single direct neighbor.
    # Flooded L2 bridges (e.g. MikroTik RouterOS seeing every switch via MNDP/LLDP on one trunk)
    # report >1 remote device on the same local_port_num and must NOT override FDB downlinks.
    for u_id, nbrs in lldp_by_id.items():
        if u_id not in all_devs:
            continue
        by_lport: dict[int | str, list[tuple[str, dict[str, Any]]]] = {}
        for nb in nbrs:
            v_id = None
            cmac = nb.get("rem_chassis_mac")
            if cmac and cmac in mac_to_id:
                v_id = mac_to_id[cmac]
            if not v_id:
                rname = (nb.get("rem_sys_name") or "").strip().lower()
                if rname in unique_name_to_id:
                    v_id = unique_name_to_id[rname]
            if not v_id or v_id == u_id:
                continue
            lp_key = nb.get("local_port_num") if nb.get("local_port_num") is not None else (nb.get("local_port") or "?")
            by_lport.setdefault(lp_key, []).append((v_id, nb))

        for _lp_key, items in by_lport.items():
            # Unique targets on this single physical LLDP port
            uniq_targets = {v_id for v_id, _ in items}
            if len(uniq_targets) != 1:
                continue  # flooded L2 bridge / multi-hop LLDP — skip
            v_id, nb = items[0]
            if u_id in root_router_ids and v_id in cand_parents:
                cand_parents[v_id].append((0, 0, 0.0, u_id, nb.get("local_port"), nb.get("rem_port_id"), "lldp"))
            elif v_id in root_router_ids and u_id in cand_parents:
                cand_parents[u_id].append((0, 0, 0.0, v_id, nb.get("rem_port_id"), nb.get("local_port"), "lldp"))
            elif v_id in cand_parents:
                cand_parents[v_id].append((2, 1, 0.0, u_id, nb.get("local_port"), nb.get("rem_port_id"), "lldp"))

    # Priority 2: Directed FDB downlink-only edges between switches
    managed_macs = set(mac_to_id.keys())
    switch_downlink_counts: dict[str, int] = {}
    for u_dev in switches:
        u_id = u_dev["id"]
        fdb = (u_dev.get("topo") or {}).get("fdb", [])
        if not fdb:
            continue
        ports_by_if = {p["if_index"]: p for p in (u_dev.get("metrics") or {}).get("ports", [])}
        macs_by_if: dict[int, set[str]] = {}
        for row in fdb:
            if row.get("mac"):
                macs_by_if.setdefault(row["if_index"], set()).add(row["mac"])

        # Track which root router this switch sees on its uplink port
        total_dl_devs = 0
        for ifi, pmacs in macs_by_if.items():
            seen_routers = {mac_to_id[m] for m in pmacs if m in router_macs and m in mac_to_id}
            p = ports_by_if.get(ifi)
            plbl = p.get("display") if p else f"if{ifi}"
            if seen_routers:
                # Uplink port: record closest root router candidate, do NOT emit downward edges
                if u_id not in direct_router_cands:
                    rid = sorted(seen_routers, key=lambda x: all_devs[x].get("ip") or x)[0]
                    direct_router_cands[u_id] = (rid, plbl, None)
                continue
            # Downlink port: zero root-router MACs learned here
            seen_children = {
                mac_to_id[m]
                for m in pmacs
                if m in managed_macs and mac_to_id[m] != u_id and mac_to_id[m] not in root_router_ids
            }
            if not seen_children:
                continue
            total_dl_devs += len(seen_children)
            spd = float(p.get("speed_mbps") or 0.0) if p else 0.0
            dl_count = len(seen_children)
            for v_id in seen_children:
                if v_id in cand_parents:
                    cand_parents[v_id].append((1, dl_count, -spd, u_id, plbl, None, "fdb"))
        switch_downlink_counts[u_id] = total_dl_devs

    # Pick each non-root device's single best direct parent (root LLDP / smallest FDB downlink / non-root LLDP)
    parent_map: dict[str, tuple[str, str | None, str | None, str]] = {}
    for dev in non_root_devs:
        did = dev["id"]
        cands = cand_parents.get(did, [])
        if cands:
            cands.sort(key=lambda c: (c[0], c[1], c[2], -switch_downlink_counts.get(c[3], 0), all_devs[c[3]].get("ip") or c[3]))
            for _ev_rank, _cnt, _neg_spd, pid, pport, cport, ev in cands:
                # Avoid instant 2-cycle (if pid already chose did as parent, skip)
                if pid in parent_map and parent_map[pid][0] == did:
                    continue
                parent_map[did] = (pid, pport, cport, ev)
                break

    # Attach root switch(es) (no switch parent found) to their root router seen on uplink port
    for dev in non_root_devs:
        did = dev["id"]
        if did not in parent_map and did in direct_router_cands:
            rid, r_uplink_lbl, _ = direct_router_cands[did]
            parent_map[did] = (rid, r_uplink_lbl, None, "fdb")

    # Compute exact BFS depths from root routers, breaking any residual cycle
    depth_map: dict[str, int] = {rid: 0 for rid in root_router_ids}
    changed = True
    iters = 0
    while changed and iters < len(all_devs) + 2:
        changed = False
        iters += 1
        for sid, (pid, _pp, _cp, _ev) in list(parent_map.items()):
            if pid in depth_map:
                nd = depth_map[pid] + 1
                if depth_map.get(sid) != nd:
                    depth_map[sid] = nd
                    changed = True

    # Hysteresis: keep last known parent for devices temporarily unreachable in this cycle
    for dev in non_root_devs:
        did = dev["id"]
        if did not in parent_map and did in last_parents:
            lp_parent, lp_pport, lp_cport = last_parents[did]
            if lp_parent in all_devs:
                parent_map[did] = (lp_parent, lp_pport, lp_cport, "cached")
                depth_map[did] = depth_map.get(lp_parent, 1) + 1

    # Fallback depth for truly orphan devices
    for dev in non_root_devs:
        depth_map.setdefault(dev["id"], 1)

    return parent_map, depth_map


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
        self._discovery_lock = asyncio.Lock()
        self._last_force_refresh = 0.0

        # Multi-device auto-discovery state (keyed by canonical chassis id)
        self.discovered_devices: dict[str, dict[str, Any]] = {}
        self._ip_to_dev_id: dict[str, str] = {}
        self._neg_cache: dict[str, tuple[str | None, int, float]] = {}
        self._last_parents: dict[str, tuple[str, str | None, str | None]] = {}
        self._initial_discovery_done: bool = not settings.snmp_discovery_enabled

        # Dynamic IEEE OUI cache (SQLite-backed) and future UI node overrides
        self.oui = OuiResolver(
            db=db,
            source_url=settings.oui_source_url,
            ttl_days=settings.oui_cache_ttl_days,
            fetch_timeout=settings.oui_fetch_timeout,
            enabled=settings.oui_lookup_enabled,
        )
        self.node_overrides: dict[str, dict[str, Any]] = {}

        self.router_metrics: dict[str, Any] = {}
        self.router_online = False
        self.router_collected_at: int | None = None
        self.router_error: str | None = None
        self.router_live_name: str | None = None
        self.switch_live_name: str | None = None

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

    def _is_in_lan_cidrs(self, ip_s: str) -> bool:
        try:
            addr = ipaddress.ip_address(ip_s)
        except ValueError:
            return False
        return any(addr in net for net in self.s.effective_lan_cidrs)

    def _all_managed_ips(self) -> set[str]:
        ips: set[str] = set()
        if self.s.router_host:
            ips.add(self.s.router_host)
        if self.s.switch_host:
            ips.add(self.s.switch_host)
        for d in self.discovered_devices.values():
            ips.update(d.get("ips", ()))
            if d.get("ip"):
                ips.add(d["ip"])
        return ips

    def _register_or_update_device(self, info: dict[str, Any]) -> str:
        ip_s = info["ip"]
        existing_id = self._ip_to_dev_id.get(ip_s)
        did = existing_id or ip_s
        dev = self.discovered_devices.get(did)
        if dev is None:
            dev = {
                "id": did,
                "ip": ip_s,
                "ips": [ip_s],
                "version": info.get("version", "2c"),
                "role": info.get("role", "switch"),
                "l3_forwarder": bool(info.get("l3_forwarder")),
                "l2_bridge": bool(info.get("l2_bridge")),
                "has_default_route": bool(info.get("has_default_route")),
                "is_mikrotik": bool(info.get("is_mikrotik")),
                "name": info.get("sys_name") or ip_s,
                "sys_descr": info.get("sys_descr") or "",
                "online": False,
                "stale_misses": 0,
                "collected_at": None,
                "topo_collected_at": None,
                "error": None,
                "metrics": {},
                "topo": {},
                "lldp": [],
                "macs": set(),
            }
            self.discovered_devices[did] = dev
        else:
            if ip_s not in dev["ips"]:
                dev["ips"].append(ip_s)
            dev["version"] = info.get("version", dev["version"])
            dev["role"] = info.get("role", dev["role"])
            dev["l3_forwarder"] = bool(info.get("l3_forwarder"))
            dev["l2_bridge"] = bool(info.get("l2_bridge"))
            dev["has_default_route"] = bool(info.get("has_default_route"))
            dev["is_mikrotik"] = bool(info.get("is_mikrotik"))
            if info.get("sys_name"):
                dev["name"] = info["sys_name"]
            if info.get("sys_descr"):
                dev["sys_descr"] = info["sys_descr"]
        self._ip_to_dev_id[ip_s] = did
        return did

    def _dedup_device_by_mac(self, did: str, macs: set[str]) -> str:
        """Merge dual-homed device records when they share a chassis/bridge MAC."""
        dev = self.discovered_devices.get(did)
        if not dev or not macs:
            return did
        dev.setdefault("macs", set()).update(macs)
        for other_id, other in list(self.discovered_devices.items()):
            if other_id == did:
                continue
            if other.get("role") != dev.get("role"):
                continue
            if dev["macs"] & other.get("macs", set()):
                # Keep the record whose ip matches a seed, or the lexicographically smaller IP
                primary, dup = (other, dev) if (other["ip"] in (self.s.router_host, self.s.switch_host) or other["id"] < dev["id"]) else (dev, other)
                for ip_s in dup.get("ips", ()):
                    if ip_s not in primary["ips"]:
                        primary["ips"].append(ip_s)
                    self._ip_to_dev_id[ip_s] = primary["id"]
                primary["macs"].update(dup.get("macs", set()))
                if not primary.get("metrics") and dup.get("metrics"):
                    primary["metrics"] = dup["metrics"]
                if not primary.get("topo") and dup.get("topo"):
                    primary["topo"] = dup["topo"]
                self.discovered_devices.pop(dup["id"], None)
                return primary["id"]
        return did

    def _iter_discovered_by_role(self, role: str) -> list[dict[str, Any]]:
        return sorted(
            [d for d in self.discovered_devices.values() if d.get("role") == role],
            key=lambda d: ipaddress.ip_address(d["ip"]) if d.get("ip") else ipaddress.ip_address("0.0.0.0"),
        )

    def _sweep_candidates(self) -> list[str]:
        """Collect Tier-1 (ARP + seeds) and Tier-2 (capped CIDR sweep) IPs."""
        seen: set[str] = set()
        out: list[str] = []

        def _add(ip_s: str) -> None:
            if not ip_s or ip_s in seen or not self._is_in_lan_cidrs(ip_s):
                return
            seen.add(ip_s)
            out.append(ip_s)

        if self.s.router_host:
            _add(self.s.router_host)
        if self.s.switch_host:
            _add(self.s.switch_host)
        for ov_host, _ov_port in self.s.snmp_port_overrides:
            _add(ov_host)

        # Tier 1: ARP entries from primary and discovered routers
        for row in self.router_topo.get("arp", []):
            if row.get("ip"):
                _add(row["ip"])
        for d in self.discovered_devices.values():
            for row in (d.get("topo") or {}).get("arp", []):
                if row.get("ip"):
                    _add(row["ip"])

        # Tier 2: bounded sweep for prefixes >= /23 (max MAX_SWEEP_HOSTS total)
        budget = MAX_SWEEP_HOSTS
        for net in self.s.effective_lan_cidrs:
            if isinstance(net, ipaddress.IPv4Network) and net.prefixlen < 23:
                continue
            if budget <= 0:
                break
            for host in net.hosts():
                if budget <= 0:
                    break
                hs = str(host)
                if hs not in seen:
                    seen.add(hs)
                    out.append(hs)
                    budget -= 1
        return out

    async def _discover_devices_once(self) -> None:
        if not self.s.snmp_discovery_enabled:
            return
        async with self._discovery_lock:
            now_mono = time.monotonic()
            arp_mac_by_ip: dict[str, str] = {}
            for row in self.router_topo.get("arp", []):
                if row.get("ip") and row.get("mac"):
                    arp_mac_by_ip[row["ip"]] = row["mac"]
            for d in self.discovered_devices.values():
                for row in (d.get("topo") or {}).get("arp", []):
                    if row.get("ip") and row.get("mac"):
                        arp_mac_by_ip[row["ip"]] = row["mac"]

            managed_ips = self._all_managed_ips()
            candidates: list[str] = []
            for ip_s in self._sweep_candidates():
                if ip_s in managed_ips and ip_s in self._ip_to_dev_id:
                    continue
                cur_mac = arp_mac_by_ip.get(ip_s)
                neg = self._neg_cache.get(ip_s)
                if neg is not None:
                    last_mac, _fails, retry_at = neg
                    # Invalidate immediately if ARP shows a different MAC (DHCP churn)
                    if cur_mac and last_mac and cur_mac != last_mac:
                        self._neg_cache.pop(ip_s, None)
                    elif now_mono < retry_at:
                        continue
                candidates.append(ip_s)

            if not candidates:
                return

            sem = asyncio.Semaphore(max(1, self.s.snmp_discovery_concurrency))
            discovered_batch: list[str] = []

            async def _probe(ip_s: str) -> None:
                async with sem:
                    info = await self.snmp.probe_device(ip_s)
                if info and info.get("role") in ("router", "switch"):
                    self._neg_cache.pop(ip_s, None)
                    is_new = ip_s not in self._ip_to_dev_id
                    self._register_or_update_device(info)
                    if is_new:
                        discovered_batch.append(ip_s)
                        log.info(
                            "Discovered %s: %s (%s, SNMPv%s)",
                            info["role"],
                            info.get("sys_name") or ip_s,
                            ip_s,
                            info.get("version"),
                        )
                        # Surface newly discovered devices immediately without waiting for the whole sweep
                        self.rebuild_topology()
                else:
                    prev = self._neg_cache.get(ip_s)
                    fails = (prev[1] + 1) if prev else 1
                    self._neg_cache[ip_s] = (arp_mac_by_ip.get(ip_s), fails, time.monotonic() + _neg_backoff_sec(fails))

            await asyncio.gather(*(_probe(ip_s) for ip_s in candidates), return_exceptions=True)
            if discovered_batch:
                await self._collect_metrics_once()
                await self._collect_topo_once()
            if not self._initial_discovery_done:
                self._initial_discovery_done = True
                self.rebuild_topology()

    async def _discovery_loop(self) -> None:
        if not self.s.snmp_discovery_enabled:
            return
        # Short initial delay so seed router/switch finish their first poll immediately
        try:
            await asyncio.wait_for(self._stop.wait(), timeout=2.0)
            return
        except asyncio.TimeoutError:
            pass
        while not self._stop.is_set():
            try:
                await self._discover_devices_once()
            except Exception as e:
                log.warning("SNMP discovery loop error: %s", e)
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.s.snmp_discovery_interval)
            except asyncio.TimeoutError:
                pass

    async def _metadata_loop(self) -> None:
        await self.oui.load_from_db()
        try:
            self.node_overrides = await self.db.get_node_overrides()
        except Exception as e:
            log.warning("Failed to load node_overrides from SQLite: %s", e)
        updated = await self.oui.refresh_if_stale()
        if updated or self.oui.size > 0 or self.node_overrides:
            self.rebuild_topology()
        while not self._stop.is_set():
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=86400.0)
            except asyncio.TimeoutError:
                updated = await self.oui.refresh_if_stale()
                if updated:
                    self.rebuild_topology()

    def start(self) -> None:
        self._tasks = [
            asyncio.create_task(self._metadata_loop(), name="metadata_loop"),
            asyncio.create_task(self._snmp_metrics_loop(), name="snmp_metrics_loop"),
            asyncio.create_task(self._snmp_topo_loop(), name="snmp_topo_loop"),
            asyncio.create_task(self._discovery_loop(), name="snmp_discovery_loop"),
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
                    sw_dev = self.discovered_devices.get(self._ip_to_dev_id.get(self.s.switch_host, ""), {})
                    sw_descr = sw_dev.get("sys_descr", "")
                    if not sw_descr and self.s.switch_host:
                        info = await self.snmp.probe_device(self.s.switch_host)
                        if info:
                            self._register_or_update_device(info)
                            sw_descr = info.get("sys_descr", "")
                    data = await self.snmp.collect_switch_metrics(sys_descr=sw_descr)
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

            # Poll additional auto-discovered routers/switches (bounded)
            extra_devs = [
                d for d in self.discovered_devices.values()
                if d["ip"] not in (self.s.router_host, self.s.switch_host)
            ]
            if extra_devs:
                p_sem = asyncio.Semaphore(max(1, self.s.snmp_poll_concurrency))

                async def _poll_extra_metrics(dev: dict[str, Any]) -> None:
                    ip_s = dev["ip"]
                    did = dev["id"]
                    try:
                        async with p_sem:
                            if dev.get("role") == "router":
                                data = await self.snmp.collect_router_metrics(host=ip_s)
                                up = data.get("uptime_sec")
                                ifaces = []
                                for it in data.get("interfaces", []):
                                    key = (did, it["name"])
                                    rx, tx = _compute_rate(
                                        self._prev_counters.get(key), mono, up, it.get("in_octets"), it.get("out_octets")
                                    )
                                    self._prev_counters[key] = (mono, up, it.get("in_octets"), it.get("out_octets"))
                                    ifaces.append(
                                        {
                                            "if_index": it["if_index"],
                                            "name": it["name"],
                                            "status": it["status"],
                                            "speed_mbps": it["speed_mbps"],
                                            "rx_mbps": rx,
                                            "tx_mbps": tx,
                                        }
                                    )
                                    if it["name"] != "lo" and (it["status"] == "up" or WAN_NAME_RE.search(it["name"])):
                                        db_if_rows.append((ts, did, it["name"], it["status"], it["speed_mbps"], rx, tx))
                                dev["metrics"] = {
                                    "uptime_sec": up,
                                    "cpu_pct": data.get("cpu_pct"),
                                    "mem_used_pct": data.get("mem_used_pct"),
                                    "temp_c": data.get("temp_c"),
                                    "fan_rpm": data.get("fan_rpm"),
                                    "storage": data.get("storage"),
                                    "storage_used_pct": data.get("storage_used_pct"),
                                    "interfaces": ifaces,
                                }
                                dev_key = dev.get("name") or ip_s
                                await self.db.write_device_sample(ts, dev_key, data.get("cpu_pct"), data.get("mem_used_pct"), up)
                            else:
                                data = await self.snmp.collect_switch_metrics(
                                    host=ip_s,
                                    version=dev.get("version", "2c"),
                                    sys_descr=dev.get("sys_descr", ""),
                                )
                                up = data.get("uptime_sec")
                                ports = []
                                for p in data.get("ports", []):
                                    key = (did, p["port"])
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
                                        db_if_rows.append((ts, did, p["port"], p["status"], p["speed_mbps"], rx, tx))
                                dev["metrics"] = {
                                    "uptime_sec": up,
                                    "temp_c": data.get("temp_c"),
                                    "fan_rpm": data.get("fan_rpm"),
                                    "ports": ports,
                                }
                        dev["online"] = True
                        dev["stale_misses"] = 0
                        dev["collected_at"] = ts
                        dev["error"] = None
                    except Exception as e:
                        dev["stale_misses"] = dev.get("stale_misses", 0) + 1
                        if dev["stale_misses"] >= MAX_STALE_MISSES:
                            dev["online"] = False
                        dev["error"] = str(e)
                        log.warning("Device metrics poll failed for %s (%s): %s", dev.get("name"), ip_s, e)

                await asyncio.gather(*(_poll_extra_metrics(d) for d in extra_devs), return_exceptions=True)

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

            # Poll topology & LLDP for additional auto-discovered routers/switches
            extra_topo_devs = [
                d for d in self.discovered_devices.values()
                if d["ip"] not in (self.s.router_host, self.s.switch_host)
            ]
            if extra_topo_devs:
                t_sem = asyncio.Semaphore(max(1, self.s.snmp_poll_concurrency))

                async def _poll_extra_topo(dev: dict[str, Any]) -> None:
                    ip_s = dev["ip"]
                    did = dev["id"]
                    try:
                        async with t_sem:
                            topo_merged: dict[str, Any] = dict(dev.get("topo") or {})
                            macs: set[str] = set()
                            if (dev.get("role") == "router" or dev.get("l3_forwarder")) and dev.get("version") == "3":
                                try:
                                    rtopo = await self.snmp.collect_router_topo(host=ip_s)
                                    topo_merged.update(rtopo)
                                    macs.update(rtopo.get("router_macs", ()))
                                except Exception as re_err:
                                    log.warning("Router topo failed for %s (%s): %s", dev.get("name"), ip_s, re_err)
                            if dev.get("role") == "switch" or dev.get("l2_bridge"):
                                try:
                                    stopo = await self.snmp.collect_switch_topo(host=ip_s, version=dev.get("version", "2c"))
                                    topo_merged["bridge_mac"] = stopo.get("bridge_mac")
                                    topo_merged["fdb"] = stopo.get("fdb", [])
                                    if stopo.get("bridge_mac"):
                                        macs.add(stopo["bridge_mac"])
                                except Exception as se_err:
                                    log.warning("Switch topo failed for %s (%s): %s", dev.get("name"), ip_s, se_err)
                            if "swos" not in (dev.get("sys_descr") or "").lower():
                                try:
                                    dev["lldp"] = await self.snmp.collect_lldp_neighbors(host=ip_s, version=dev.get("version", "2c"))
                                except Exception:
                                    dev["lldp"] = []
                            dev["topo"] = topo_merged
                            dev["topo_collected_at"] = ts
                            self._dedup_device_by_mac(did, macs)
                    except Exception as e:
                        log.warning("Device topology poll failed for %s (%s): %s", dev.get("name"), ip_s, e)

                await asyncio.gather(*(_poll_extra_topo(d) for d in extra_topo_devs), return_exceptions=True)

            # Rebuild immediately so switch-to-switch parent links appear before slow host SNMPv3 probes
            if (self.s.router_host and not self.router_live_name) or (self.s.switch_host and not self.switch_live_name):
                await self._refresh_device_identities()
            self.rebuild_topology()

            # Auto-discover SNMPv3 metrics on LAN hosts across all routers (bounded, fast timeout)
            if self.s.has_v3_creds:
                arp_by_ip: dict[str, str] = {}
                for row in self.router_topo.get("arp", []):
                    if row.get("ip") and row.get("mac") and self._is_in_lan_cidrs(row["ip"]):
                        arp_by_ip[row["ip"]] = row["mac"]
                for d in self.discovered_devices.values():
                    if d.get("role") == "router":
                        for row in (d.get("topo") or {}).get("arp", []):
                            if row.get("ip") and row.get("mac") and self._is_in_lan_cidrs(row["ip"]):
                                arp_by_ip[row["ip"]] = row["mac"]
                for ov_host, _ov_port in self.s.snmp_port_overrides:
                    arp_by_ip.setdefault(ov_host, "")

                router_macs = set(self.router_topo.get("router_macs", []))
                uplink_ifs = {r["if_index"] for r in self.switch_topo.get("fdb", []) if r["mac"] in router_macs}
                managed_ips = self._all_managed_ips()
                probe_list = sorted(ip_s for ip_s in arp_by_ip.keys() if ip_s not in managed_ips)
                if probe_list:
                    h_sem = asyncio.Semaphore(max(1, self.s.snmp_discovery_concurrency))

                    async def _probe_host(ip_s: str) -> None:
                        async with h_sem:
                            stats = await self.snmp.probe_host_snmpv3(ip_s)
                        if stats is not None:
                            self.host_snmp_stats[ip_s] = stats
                            host_mac = arp_by_ip.get(ip_s) or None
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

                    await asyncio.gather(*(_probe_host(ip_s) for ip_s in probe_list), return_exceptions=True)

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

            excluded = self._all_managed_ips()
            if self.s.nvr_host:
                excluded.add(self.s.nvr_host)
            for ap in self.wifi_data.get("nodes", []):
                if ap.get("ip"):
                    excluded.add(ap["ip"])

            candidates: list[str] = []
            for ip_s in sorted(mac_by_ip.keys()):
                if ip_s in excluded:
                    continue
                if not self._is_in_lan_cidrs(ip_s):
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

    async def _refresh_device_identities(self) -> None:
        """Re-probe SNMP sysName/sysDescr for all known managed devices (including seeds)."""
        targets: list[str] = []
        if self.s.router_enabled and self.s.router_host:
            targets.append(self.s.router_host)
        if self.s.switch_enabled and self.s.switch_host:
            targets.append(self.s.switch_host)
        for d in self.discovered_devices.values():
            if d.get("ip") and d["ip"] not in targets:
                targets.append(d["ip"])
        if not targets:
            return
        sem = asyncio.Semaphore(max(1, self.s.snmp_poll_concurrency))

        async def _probe_one(ip_s: str) -> None:
            async with sem:
                info = await self.snmp.probe_device(ip_s)
            if not info:
                return
            sys_name = (info.get("sys_name") or "").strip()
            if ip_s == self.s.router_host and sys_name:
                self.router_live_name = sys_name
            if ip_s == self.s.switch_host and sys_name:
                self.switch_live_name = sys_name
            dev_id = self._ip_to_dev_id.get(ip_s)
            if dev_id and dev_id in self.discovered_devices:
                dev = self.discovered_devices[dev_id]
                if sys_name:
                    dev["name"] = sys_name
                if info.get("sys_descr"):
                    dev["sys_descr"] = info["sys_descr"]
                dev["role"] = info.get("role", dev["role"])
                dev["l3_forwarder"] = bool(info.get("l3_forwarder"))
                dev["l2_bridge"] = bool(info.get("l2_bridge"))
                dev["has_default_route"] = bool(info.get("has_default_route"))
                dev["is_mikrotik"] = bool(info.get("is_mikrotik"))

        await asyncio.gather(*(_probe_one(ip_s) for ip_s in targets), return_exceptions=True)

    async def force_refresh(self) -> dict[str, Any]:
        now = time.monotonic()
        elapsed = now - self._last_force_refresh
        if self._last_force_refresh > 0.0 and elapsed < FORCE_REFRESH_COOLDOWN_SEC:
            remaining = max(1, math.ceil(FORCE_REFRESH_COOLDOWN_SEC - elapsed))
            return {"triggered": False, "cooldown_seconds": remaining}

        self._last_force_refresh = now
        # Clear transient discovery negative cache and reload manual overrides from SQLite
        self._neg_cache.clear()
        try:
            self.node_overrides = await self.db.get_node_overrides()
        except Exception as e:
            log.warning("Failed to reload node_overrides on force refresh: %s", e)

        tasks: list[Any] = []
        if self.s.router_enabled or self.s.switch_enabled or self.discovered_devices:
            # Refresh sysName/sysDescr FIRST so renames always apply even if slow host probes time out
            try:
                await asyncio.wait_for(self._refresh_device_identities(), timeout=8.0)
            except asyncio.TimeoutError:
                log.warning("Identity refresh timed out on force refresh")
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
        extra_routers = self._iter_discovered_by_role("router")
        extra_routers = [d for d in extra_routers if d["ip"] != self.s.router_host]
        extra_switches = self._iter_discovered_by_role("switch")
        extra_switches = [d for d in extra_switches if d["ip"] != self.s.switch_host]
        r_total = (1 if self.s.router_enabled else 0) + len(extra_routers)
        r_online = (1 if self.router_online else 0) + sum(1 for d in extra_routers if d.get("online"))
        s_total = (1 if self.s.switch_enabled else 0) + len(extra_switches)
        s_online = (1 if self.switch_online else 0) + sum(1 for d in extra_switches if d.get("online"))
        return {
            "router": {
                "online": r_online > 0,
                "online_count": r_online,
                "total_count": r_total,
                "collected_at": self.router_collected_at,
                "age_seconds": _age(self.router_collected_at),
                "topo_age_seconds": _age(self.router_topo_collected_at),
                "error": self.router_error,
            },
            "switch": {
                "online": s_online > 0,
                "online_count": s_online,
                "total_count": s_total,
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

    def _build_multi_device_topology(self) -> None:
        """Build multi-router / multi-switch topology using LLDP + FDB rooted BFS."""
        routers: list[dict[str, Any]] = []
        switches: list[dict[str, Any]] = []
        seen_ips: set[str] = set()

        if self.s.router_enabled and self.s.router_host:
            seen_ips.add(self.s.router_host)
            routers.append(
                {
                    "id": f"router:{self.s.router_host}",
                    "ip": self.s.router_host,
                    "name": self.router_live_name or self.s.router_name,
                    "version": "3",
                    "online": self.router_online,
                    "metrics": self.router_metrics,
                    "topo": self.router_topo,
                    "lldp": [],
                    "macs": set(self.router_topo.get("router_macs", [])),
                    "collected_at": self.router_collected_at,
                }
            )
        if self.s.switch_enabled and self.s.switch_host:
            seen_ips.add(self.s.switch_host)
            sw_macs = set()
            if self.switch_topo.get("bridge_mac"):
                sw_macs.add(self.switch_topo["bridge_mac"])
            switches.append(
                {
                    "id": f"switch:{self.s.switch_host}",
                    "ip": self.s.switch_host,
                    "name": self.switch_live_name or self.s.switch_name,
                    "version": "2c",
                    "online": self.switch_online,
                    "metrics": self.switch_metrics,
                    "topo": self.switch_topo,
                    "lldp": [],
                    "macs": sw_macs,
                    "collected_at": self.switch_collected_at,
                }
            )

        for d in sorted(self.discovered_devices.values(), key=lambda x: x["ip"]):
            if d["ip"] in seen_ips:
                continue
            seen_ips.add(d["ip"])
            prefix = "router" if d.get("role") == "router" else "switch"
            item = {
                "id": f"{prefix}:{d['id']}",
                "ip": d["ip"],
                "name": d.get("name") or d["ip"],
                "version": d.get("version", "2c"),
                "sys_descr": d.get("sys_descr", ""),
                "online": bool(d.get("online")),
                "metrics": d.get("metrics") or {},
                "topo": d.get("topo") or {},
                "lldp": d.get("lldp") or [],
                "macs": set(d.get("macs") or set()),
                "collected_at": d.get("collected_at"),
            }
            if prefix == "router":
                routers.append(item)
            else:
                switches.append(item)

        # Union ARP across all routers + local Linux /proc/net/arp (for direct L2 multi-homed hosts)
        # Keep ALL IPs per MAC so multi-homed hosts still match SNMPv3 stats on any IP
        lan_arp_by_mac: dict[str, str] = {}
        all_ips_by_mac: dict[str, list[str]] = {}
        lan_arp_by_ip: dict[str, str] = {}

        def _record_arp(ip_s: str, mac: str) -> None:
            if not (ip_s and mac and self._is_in_lan_cidrs(ip_s)):
                return
            lan_arp_by_mac[mac] = ip_s
            lan_arp_by_ip[ip_s] = mac
            ips_list = all_ips_by_mac.setdefault(mac, [])
            if ip_s not in ips_list:
                ips_list.append(ip_s)

        for r in routers:
            for row in (r["topo"] or {}).get("arp", []):
                _record_arp(row.get("ip", ""), row.get("mac", ""))

        try:
            with open("/proc/net/arp", "r", encoding="utf-8", errors="ignore") as fh:
                for line in fh.read().splitlines()[1:]:
                    parts = line.split()
                    if len(parts) >= 4:
                        ip_s, hw_addr = parts[0].strip(), parts[3].strip().upper()
                        if hw_addr and hw_addr != "00:00:00:00:00:00":
                            _record_arp(ip_s, hw_addr)
        except OSError:
            pass

        def _pick_host_ip_and_stats(mac: str) -> tuple[str | None, dict[str, Any], list[str]]:
            ips = all_ips_by_mac.get(mac, [])
            for candidate_ip in ips:
                if candidate_ip in self.host_snmp_stats:
                    return candidate_ip, self.host_snmp_stats[candidate_ip], ips
            return (lan_arp_by_mac.get(mac), {}, ips)

        # Enrich switch MAC sets from ARP
        for sw in switches:
            if sw["ip"] in lan_arp_by_ip:
                sw["macs"].add(lan_arp_by_ip[sw["ip"]])

        all_router_macs = set().union(*(r["macs"] for r in routers)) if routers else set()
        all_switch_macs = set().union(*(s["macs"] for s in switches)) if switches else set()
        managed_macs = all_router_macs | all_switch_macs

        lldp_by_id = {d["id"]: d.get("lldp", []) for d in [*routers, *switches] if d.get("lldp")}
        parent_map, depth_map = infer_multi_device_tree(routers, switches, lldp_by_id, self._last_parents)
        for sid, (pid, pport, cport, ev) in parent_map.items():
            if ev != "cached":
                self._last_parents[sid] = (pid, pport, cport)

        nodes: list[dict[str, Any]] = []
        links: list[dict[str, Any]] = []
        placed_macs: set[str] = set(managed_macs)
        all_dev_by_id = {d["id"]: d for d in [*routers, *switches]}

        def _parent_port_label(child_id: str) -> str | None:
            if child_id not in parent_map:
                return None
            pid, pport, _cport, _ev = parent_map[child_id]
            parent_dev = all_dev_by_id.get(pid)
            if parent_dev and pport:
                pm = parent_dev.get("metrics") or {}
                for pt in pm.get("ports", []):
                    if (pt.get("port") or "").lower() == pport.lower() or (pt.get("display") or "").lower() == pport.lower():
                        lbl = (pt.get("label") or "").strip()
                        if lbl and lbl.lower() != (pt.get("port") or "").lower():
                            return pt.get("display") or lbl
                for it in pm.get("interfaces", []):
                    if (it.get("name") or "").lower() == pport.lower():
                        return it.get("name")
            return pport

        def _linux_hostname(hstats: dict[str, Any]) -> str | None:
            sd = (hstats.get("sys_descr") or "").strip()
            parts = sd.split()
            if len(parts) >= 2 and parts[0].lower() == "linux":
                return parts[1]
            return None

        def _host_name_fields(
            mac: str,
            hstats: dict[str, Any],
            override: dict[str, Any] | None,
            parent_lbl: str | None = None,
        ) -> dict[str, Any]:
            lease = self.dhcp_by_mac.get(mac) or {}
            out: dict[str, Any] = {}
            real_nm = _linux_hostname(hstats) or lease.get("hostname")
            if real_nm:
                out["real_name"] = str(real_nm)
            if lease.get("comment"):
                out["alias"] = str(lease["comment"])
            if parent_lbl:
                out["parent_label"] = parent_lbl
            if override and override.get("display_name"):
                out["custom_name"] = str(override["display_name"])
            return out

        # Emit routers + WAN nodes
        for r in routers:
            rm = r["metrics"]
            r_ov = self.node_overrides.get(r["id"])
            r_custom = r_ov.get("display_name") if r_ov else None
            r_real = self.router_live_name if r["ip"] == self.s.router_host else r.get("name")
            r_alias = self.s.router_name if r["ip"] == self.s.router_host else None
            r_parent_lbl = _parent_port_label(r["id"])
            rnode: dict[str, Any] = {
                "id": r["id"],
                "name": r_custom or r["name"],
                "real_name": r_real,
                "alias": r_alias,
                "parent_label": r_parent_lbl,
                "custom_name": r_custom,
                "type": "router",
                "ip": r["ip"],
                "mac": None,
                "depth": depth_map.get(r["id"], 0),
                "status": "up" if r["online"] else "down",
                "cpu_pct": rm.get("cpu_pct"),
                "mem_used_pct": rm.get("mem_used_pct"),
                "temp_c": rm.get("temp_c"),
                "fan_rpm": rm.get("fan_rpm"),
                "uptime_sec": rm.get("uptime_sec"),
                "source": f"snmpv{r['version']}",
                "details": {"interfaces": rm.get("interfaces", [])},
            }
            if rm.get("storage"):
                rnode["storage"] = rm["storage"]
                rnode["storage_used_pct"] = rm.get("storage_used_pct")
            nodes.append(rnode)
            if r["id"] in parent_map:
                pid, pport, cport, ev = parent_map[r["id"]]
                links.append(
                    {
                        "source": pid,
                        "target": r["id"],
                        "status": "up" if r["online"] else "down",
                        "label": pport or cport or ev.upper(),
                        "evidence": ev,
                    }
                )

            default_indices = set((r["topo"] or {}).get("default_wan_if_indices", []))
            for it in rm.get("interfaces", []):
                if it.get("status") != "up":
                    continue
                wname = it["name"]
                if it.get("if_index") in default_indices or WAN_NAME_RE.search(wname):
                    wid = f"wan:{r['id']}:{wname}"
                    nodes.append(
                        {
                            "id": wid,
                            "name": wname,
                            "type": "wan",
                            "ip": None,
                            "mac": None,
                            "status": it["status"],
                            "source": f"snmpv{r['version']}",
                        }
                    )
                    links.append(
                        {
                            "source": wid,
                            "target": r["id"],
                            "status": it["status"],
                            "speed_mbps": it.get("speed_mbps"),
                            "rx_mbps": it.get("rx_mbps"),
                            "tx_mbps": it.get("tx_mbps"),
                            "label": wname,
                        }
                    )

        # Emit switches
        sw_by_id = {s["id"]: s for s in switches}
        for s in switches:
            sm = s["metrics"]
            ports = sm.get("ports", [])
            sw_up = sum(1 for p in ports if p.get("status") == "up")
            s_ov = self.node_overrides.get(s["id"])
            s_custom = s_ov.get("display_name") if s_ov else None
            s_real = self.switch_live_name if s["ip"] == self.s.switch_host else s.get("name")
            s_alias = self.s.switch_name if s["ip"] == self.s.switch_host else None
            s_parent_lbl = _parent_port_label(s["id"])
            nodes.append(
                {
                    "id": s["id"],
                    "name": s_custom or s["name"],
                    "real_name": s_real,
                    "alias": s_alias,
                    "parent_label": s_parent_lbl,
                    "custom_name": s_custom,
                    "type": "switch",
                    "ip": s["ip"],
                    "mac": (s["topo"] or {}).get("bridge_mac"),
                    "sys_descr": s.get("sys_descr") or None,
                    "depth": depth_map.get(s["id"], 1),
                    "status": "up" if s["online"] else "down",
                    "uptime_sec": sm.get("uptime_sec"),
                    "temp_c": sm.get("temp_c"),
                    "fan_rpm": sm.get("fan_rpm"),
                    "ports_up": sw_up,
                    "ports_total": len(ports),
                    "source": f"snmpv{s['version']}",
                    "details": {"ports": ports},
                }
            )
            if s["id"] in parent_map:
                pid, pport, cport, ev = parent_map[s["id"]]
                lbl = pport or cport or ev.upper()
                links.append(
                    {
                        "source": pid,
                        "target": s["id"],
                        "status": "up" if s["online"] else "down",
                        "label": lbl,
                        "evidence": ev,
                    }
                )

        # Assign end-hosts only to the deepest non-uplink access port on switches
        # (a port that learns zero other managed router/switch MACs)
        wifi_backhaul_macs = set(self.wifi_data.get("backhaul_macs", []))
        host_mac_seen_on_access: set[str] = set()
        for s in sorted(switches, key=lambda x: -depth_map.get(x["id"], 1)):
            sid = s["id"]
            fdb = (s["topo"] or {}).get("fdb", [])
            ports_by_if = {p["if_index"]: p for p in (s["metrics"] or {}).get("ports", [])}
            fdb_by_if: dict[int, set[str]] = {}
            for row in fdb:
                fdb_by_if.setdefault(row["if_index"], set()).add(row["mac"])

            for ifi in sorted(fdb_by_if.keys()):
                macs_on_port = fdb_by_if[ifi]
                # Skip trunk/uplink ports that learn any other managed device
                if (macs_on_port & managed_macs) - s["macs"]:
                    continue
                leaf_macs = sorted(
                    m for m in macs_on_port
                    if m not in managed_macs and m not in wifi_backhaul_macs and m not in host_mac_seen_on_access
                )
                if not leaf_macs:
                    continue
                p = ports_by_if.get(ifi)
                if p and p.get("status") != "up":
                    continue
                plbl = p["display"] if p else f"if{ifi}"
                if len(leaf_macs) == 1:
                    m = leaf_macs[0]
                    ip_s, hstats, all_ips = _pick_host_ip_and_stats(m)
                    nid = f"host:{m}"
                    raw_temp = hstats.get("temp_c")
                    clean_temp = raw_temp if (raw_temp is not None and raw_temp > 0) else None
                    h_ov = self.node_overrides.get(nid)
                    p_lbl_clean = (
                        p["display"]
                        if (p and p.get("label") and p["label"].lower() != p.get("port", "").lower())
                        else None
                    )
                    base_name = self._best_name(m, ip_s, switch_label=p["label"] if p else None, switch_port=p["port"] if p else None)
                    nodes.append(
                        {
                            "id": nid,
                            "name": (h_ov.get("display_name") if h_ov else None) or base_name,
                            **_host_name_fields(m, hstats, h_ov, parent_lbl=p_lbl_clean),
                            "type": "host",
                            "ip": ip_s,
                            "all_ips": all_ips if len(all_ips) > 1 else None,
                            "mac": m,
                            "vendor": self.oui.lookup(m),
                            "status": "up",
                            "cpu_pct": hstats.get("cpu_pct"),
                            "mem_used_pct": hstats.get("mem_used_pct"),
                            "temp_c": clean_temp,
                            "uptime_sec": hstats.get("uptime_sec"),
                            "source": "fdb+arp+snmpv3" if hstats else ("fdb+arp" if ip_s else "fdb"),
                        }
                    )
                    links.append(
                        {
                            "source": sid,
                            "target": nid,
                            "status": "up",
                            "speed_mbps": p["speed_mbps"] if p else None,
                            "label": plbl,
                        }
                    )
                    host_mac_seen_on_access.add(m)
                    placed_macs.add(m)
                else:
                    hub_id = f"hub:{sid}:if{ifi}"
                    override = self.node_overrides.get(hub_id)
                    cls = classify_multi_mac_port(
                        leaf_macs,
                        oui_resolver=self.oui,
                        override=override,
                        discovery_pending=not self._initial_discovery_done,
                    )
                    default_title = (
                        p["label"]
                        if (p and p.get("label") and p["label"].lower() != p.get("port", "").lower())
                        else plbl
                    )
                    hub_title = (override.get("display_name") if override else None) or default_title
                    nodes.append(
                        {
                            "id": hub_id,
                            "name": hub_title,
                            "parent_label": plbl,
                            "custom_name": override.get("display_name") if override else None,
                            "type": "hub",
                            "managed": cls.kind == "switch",
                            "port_class": cls.kind,
                            "port_class_label": cls.short_label,
                            "unmanaged_label": cls.description,
                            "classification": cls.to_dict(),
                            "mac_count": len(leaf_macs),
                            "ip": None,
                            "mac": None,
                            "status": "up",
                            "source": "fdb",
                        }
                    )
                    links.append(
                        {
                            "source": sid,
                            "target": hub_id,
                            "status": "up",
                            "speed_mbps": p["speed_mbps"] if p else None,
                            "label": plbl,
                        }
                    )
                    for m in leaf_macs:
                        ip_s, hstats, all_ips = _pick_host_ip_and_stats(m)
                        nid = f"host:{m}"
                        raw_temp = hstats.get("temp_c")
                        clean_temp = raw_temp if (raw_temp is not None and raw_temp > 0) else None
                        h_ov = self.node_overrides.get(nid)
                        nodes.append(
                            {
                                "id": nid,
                                "name": (h_ov.get("display_name") if h_ov else None) or self._best_name(m, ip_s),
                                **_host_name_fields(m, hstats, h_ov, parent_lbl=hub_title),
                                "type": "host",
                                "ip": ip_s,
                                "all_ips": all_ips if len(all_ips) > 1 else None,
                                "mac": m,
                                "vendor": self.oui.lookup(m),
                                "status": "up",
                                "cpu_pct": hstats.get("cpu_pct"),
                                "mem_used_pct": hstats.get("mem_used_pct"),
                                "temp_c": clean_temp,
                                "uptime_sec": hstats.get("uptime_sec"),
                                "source": "fdb+arp+snmpv3" if hstats else ("fdb+arp" if ip_s else "fdb"),
                            }
                        )
                        links.append({"source": hub_id, "target": nid, "status": "up", "label": "L2"})
                        host_mac_seen_on_access.add(m)
                        placed_macs.add(m)

        # Fallback ARP-only hosts under primary router (still attach SNMPv3 stats if available)
        if routers:
            primary_r = routers[0]["id"]
            for mac, ip_s in sorted(lan_arp_by_mac.items(), key=lambda x: ipaddress.ip_address(x[1])):
                if mac in placed_macs:
                    continue
                picked_ip, hstats, all_ips = _pick_host_ip_and_stats(mac)
                use_ip = picked_ip or ip_s
                raw_temp = hstats.get("temp_c")
                clean_temp = raw_temp if (raw_temp is not None and raw_temp > 0) else None
                nid = f"arp:{mac}"
                h_ov = self.node_overrides.get(nid)
                nodes.append(
                    {
                        "id": nid,
                        "name": (h_ov.get("display_name") if h_ov else None) or self._best_name(mac, use_ip),
                        **_host_name_fields(mac, hstats, h_ov),
                        "type": "host",
                        "ip": use_ip,
                        "all_ips": all_ips if len(all_ips) > 1 else None,
                        "mac": mac,
                        "vendor": self.oui.lookup(mac),
                        "status": "up" if hstats else "arp",
                        "cpu_pct": hstats.get("cpu_pct"),
                        "mem_used_pct": hstats.get("mem_used_pct"),
                        "temp_c": clean_temp,
                        "uptime_sec": hstats.get("uptime_sec"),
                        "source": "arp+snmpv3" if hstats else "arp_fallback",
                    }
                )
                links.append({"source": primary_r, "target": nid, "status": "up" if hstats else "arp", "label": "SNMPv3" if hstats else "Caché ARP"})
                placed_macs.add(mac)

        timestamps = [
            t
            for t in (
                self.router_collected_at,
                self.switch_collected_at,
                self.wifi_collected_at,
                self.nvr_collected_at,
                *(d.get("collected_at") for d in self.discovered_devices.values()),
            )
            if t is not None
        ]
        collected_at = max(timestamps, default=None)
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

    def rebuild_topology(self) -> None:
        extra_count = sum(
            1 for d in self.discovered_devices.values()
            if d["ip"] not in (self.s.router_host, self.s.switch_host)
        )
        if extra_count > 0:
            self._build_multi_device_topology()
            return

        # 1. Filter ARP to LAN_CIDRS
        lan_arp_by_mac: dict[str, str] = {}
        lan_arp_by_ip: dict[str, str] = {}
        for row in self.router_topo.get("arp", []):
            ip_s = row["ip"]
            mac = row["mac"]
            if self._is_in_lan_cidrs(ip_s):
                lan_arp_by_mac[mac] = ip_s
                lan_arp_by_ip[ip_s] = mac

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
                hub_title = (
                    p["label"]
                    if (p.get("label") and p["label"].lower() != p.get("port", "").lower())
                    else p["display"]
                )
                nodes.append(
                    {
                        "id": hub_id,
                        "name": hub_title,
                        "type": "hub",
                        "managed": False,
                        "unmanaged_label": "Posible switch no administrable (L2 transparente)",
                        "mac_count": len(macs),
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
                            "vendor": self.oui.lookup(m),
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

    def get_routers_payload(self) -> dict[str, Any]:
        routers_out: list[dict[str, Any]] = []
        seen: set[str] = set()
        if self.s.router_enabled and self.s.router_host:
            seen.add(self.s.router_host)
            routers_out.append({"id": f"router:{self.s.router_host}", "name": self.s.router_name, "ip": self.s.router_host, **self.get_router_payload()})
        for d in self._iter_discovered_by_role("router"):
            if d["ip"] in seen:
                continue
            seen.add(d["ip"])
            m = d.get("metrics") or {}
            routers_out.append(
                {
                    "id": f"router:{d['id']}",
                    "name": d.get("name") or d["ip"],
                    "ip": d["ip"],
                    "online": bool(d.get("online")),
                    "collected_at": d.get("collected_at"),
                    "age_seconds": _age(d.get("collected_at")),
                    "uptime_sec": m.get("uptime_sec"),
                    "cpu_pct": m.get("cpu_pct"),
                    "mem_used_pct": m.get("mem_used_pct"),
                    "storage_used_pct": m.get("storage_used_pct"),
                    "storage": m.get("storage", []),
                    "interfaces": m.get("interfaces", []),
                }
            )
        return {"count": len(routers_out), "routers": routers_out}

    def get_switches_payload(self) -> dict[str, Any]:
        switches_out: list[dict[str, Any]] = []
        seen: set[str] = set()
        if self.s.switch_enabled and self.s.switch_host:
            seen.add(self.s.switch_host)
            switches_out.append({"id": f"switch:{self.s.switch_host}", "name": self.s.switch_name, "ip": self.s.switch_host, "version": "2c", **self.get_switch_payload()})
        for d in self._iter_discovered_by_role("switch"):
            if d["ip"] in seen:
                continue
            seen.add(d["ip"])
            m = d.get("metrics") or {}
            switches_out.append(
                {
                    "id": f"switch:{d['id']}",
                    "name": d.get("name") or d["ip"],
                    "ip": d["ip"],
                    "version": d.get("version", "2c"),
                    "online": bool(d.get("online")),
                    "collected_at": d.get("collected_at"),
                    "age_seconds": _age(d.get("collected_at")),
                    "uptime_sec": m.get("uptime_sec"),
                    "ports": m.get("ports", []),
                }
            )
        return {"count": len(switches_out), "switches": switches_out}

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
