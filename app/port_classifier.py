from __future__ import annotations

import asyncio
import logging
import re
import time
import urllib.request
from dataclasses import dataclass, field
from typing import Any

log = logging.getLogger("snmp_bridge.port_classifier")

# IEEE OUI text format: "005056     (base 16)\t\tVMware, Inc."
_OUI_BASE16_RE = re.compile(r"^([0-9A-Fa-f]{6})\s+\(base 16\)\s+(.+)$")

# Semantic patterns matched against the dynamically fetched IEEE organization name
# (no static OUI prefix tables).
_VIRT_VENDOR_RE = re.compile(
    r"\b(vmware|qemu|kvm|proxmox|xen(?:source)?|citrix|parallels|virtualbox|innotek|pcs systemtechnik|virtual|hyper-v|docker)\b",
    re.IGNORECASE,
)

# Standard IEEE 802.1AB LLDP system capability bits
_LLDP_CAP_BRIDGE = 2
_LLDP_CAP_WLAN_AP = 3
_LLDP_CAP_ROUTER = 4
_LLDP_CAP_STATION_ONLY = 7

# Display metadata per inferred or overridden port kind
PORT_KIND_META: dict[str, tuple[str, str]] = {
    "pending": ("Escaneando…", "Descubrimiento en curso; clasificación provisional hasta terminar el barrido inicial"),
    "virtual_host": ("Hipervisor / VMs", "Posible hipervisor o host con máquinas virtuales"),
    "multi_nic": ("Multi-interfaz", "Equipo multi-interfaz o bridge sin SNMP"),
    "hub": ("No admin", "Posible switch no administrable (L2 transparente)"),
    "switch": ("Switch", "Switch (clasificación manual)"),
    "server": ("Servidor", "Servidor físico (clasificación manual)"),
    "ap": ("AP", "Punto de acceso (clasificación manual)"),
}


def _clean_mac_hex(mac: str | None) -> str | None:
    if not mac:
        return None
    h = re.sub(r"[^0-9A-Fa-f]", "", mac).upper()
    return h if len(h) == 12 else None


def is_laa_mac(mac: str | None) -> bool:
    """Return True if the IEEE 802 U/L (locally administered) bit is set."""
    h = _clean_mac_hex(mac)
    if not h:
        return False
    return (int(h[:2], 16) & 0x02) != 0


def parse_ieee_oui_text(text: str) -> dict[str, str]:
    """Parse official IEEE standards-oui.ieee.org oui.txt into {HEX6: vendor}."""
    out: dict[str, str] = {}
    for line in text.splitlines():
        m = _OUI_BASE16_RE.match(line.strip())
        if not m:
            continue
        prefix = m.group(1).upper()
        vendor = " ".join(m.group(2).split())
        if vendor:
            out[prefix] = vendor
    return out


class OuiResolver:
    """Dynamic IEEE OUI lookup backed by SQLite cache + fallback."""

    def __init__(
        self,
        db: Any | None = None,
        source_url: str = "https://standards-oui.ieee.org/oui/oui.txt",
        ttl_days: int = 30,
        fetch_timeout: int = 15,
        enabled: bool = True,
    ) -> None:
        self._db = db
        self.source_url = source_url
        self.ttl_sec = max(1, ttl_days) * 86400
        self.fetch_timeout = max(3, fetch_timeout)
        self.enabled = enabled
        self._table: dict[str, str] = {}
        self.updated_at: int | None = None
        self._refresh_lock = asyncio.Lock()

    def set_table(self, entries: dict[str, str], updated_at: int | None = None) -> None:
        self._table = {k.upper(): v for k, v in entries.items()}
        self.updated_at = updated_at

    def lookup(self, mac: str | None) -> str | None:
        h = _clean_mac_hex(mac)
        if not h:
            return None
        return self._table.get(h[:6])

    @property
    def size(self) -> int:
        return len(self._table)

    async def load_from_db(self) -> None:
        if not self._db:
            return
        try:
            entries, updated_at = await self._db.get_oui_cache()
            if entries:
                self._table = entries
                self.updated_at = updated_at
                log.info("Loaded %d OUI entries from SQLite cache", len(entries))
        except Exception as e:
            log.warning("Failed to load OUI cache from SQLite: %s", e)

    async def refresh_if_stale(self) -> bool:
        if not self.enabled:
            return False
        async with self._refresh_lock:
            now = int(time.time())
            if self._table and self.updated_at and (now - self.updated_at) < self.ttl_sec:
                return False
            try:
                text = await asyncio.to_thread(self._download_oui_text)
                parsed = parse_ieee_oui_text(text)
                if len(parsed) < 1000:
                    raise ValueError(f"Unexpectedly small OUI table ({len(parsed)} entries)")
                self._table = parsed
                self.updated_at = now
                if self._db:
                    await self._db.replace_oui_cache(parsed, now)
                log.info("Updated IEEE OUI cache in SQLite (%d entries)", len(parsed))
                return True
            except Exception as e:
                if self._table:
                    log.warning("IEEE OUI refresh failed (%s); keeping cached table (%d entries)", e, len(self._table))
                else:
                    log.warning("IEEE OUI refresh failed (%s); proceeding without OUI vendor names", e)
                return False

    def _download_oui_text(self) -> str:
        req = urllib.request.Request(
            self.source_url,
            headers={"User-Agent": "snmp-bridge/1.0 (OUI cache)"},
        )
        with urllib.request.urlopen(req, timeout=self.fetch_timeout) as resp:
            return resp.read().decode("utf-8", errors="ignore")


def _cluster_macs(macs: list[str]) -> tuple[int, int, int]:
    """Return (clustered_mac_count, prefix40_groups, max_group_size).

    Two MACs are clustered if they share the same first 5 bytes (/40 prefix)
    or share the same first 3 bytes (OUI) with last-byte delta <= 16.
    """
    cleaned = [h for h in (_clean_mac_hex(m) for m in macs) if h]
    if len(cleaned) < 2:
        return (0, 0, len(cleaned))

    by_prefix40: dict[str, list[str]] = {}
    for h in cleaned:
        by_prefix40.setdefault(h[:10], []).append(h)

    clustered: set[str] = set()
    p40_groups = 0
    max_group = 1
    for grp in by_prefix40.values():
        if len(grp) >= 2:
            p40_groups += 1
            max_group = max(max_group, len(grp))
            clustered.update(grp)

    # Also check same OUI (24-bit) with close sequential trailing values (delta <= 16)
    by_oui: dict[str, list[tuple[int, str]]] = {}
    for h in cleaned:
        by_oui.setdefault(h[:6], []).append((int(h[6:], 16), h))

    for items in by_oui.values():
        if len(items) < 2:
            continue
        items.sort()
        run_len = 1
        for i in range(1, len(items)):
            if items[i][0] - items[i - 1][0] <= 16:
                clustered.add(items[i - 1][1])
                clustered.add(items[i][1])
                run_len += 1
                max_group = max(max_group, run_len)
            else:
                run_len = 1

    return (len(clustered), p40_groups, max_group)


@dataclass
class PortClassification:
    kind: str
    short_label: str
    description: str
    confidence: str
    evidence: list[str] = field(default_factory=list)
    vendors: dict[str, int] = field(default_factory=dict)
    laa_count: int = 0
    cluster_count: int = 0
    overridden: bool = False
    notes: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "short_label": self.short_label,
            "description": self.description,
            "confidence": self.confidence,
            "evidence": self.evidence,
            "vendors": self.vendors,
            "laa_count": self.laa_count,
            "cluster_count": self.cluster_count,
            "overridden": self.overridden,
            "notes": self.notes,
        }


def _collect_vendor_stats(macs: list[str], oui_resolver: OuiResolver | None) -> tuple[dict[str, int], dict[str, int]]:
    vendors: dict[str, int] = {}
    virt_vendors: dict[str, int] = {}
    if not oui_resolver:
        return vendors, virt_vendors
    for m in macs:
        v = oui_resolver.lookup(m)
        if not v:
            continue
        vendors[v] = vendors.get(v, 0) + 1
        if _VIRT_VENDOR_RE.search(v):
            virt_vendors[v] = virt_vendors.get(v, 0) + 1
    return vendors, virt_vendors


def classify_multi_mac_port(
    macs: list[str],
    oui_resolver: OuiResolver | None = None,
    lldp_cap_bits: set[int] | None = None,
    override: dict[str, Any] | None = None,
    discovery_pending: bool = False,
) -> PortClassification:
    """Classify a multi-MAC switch access port without hardcoded devices or OUIs."""
    n = len(macs)
    laa_count = sum(1 for m in macs if is_laa_mac(m))
    cluster_count, p40_groups, max_group = _cluster_macs(macs)
    vendors, virt_vendors = _collect_vendor_stats(macs, oui_resolver)
    virt_mac_count = sum(virt_vendors.values())
    distinct_ouis = {h[:6] for h in (_clean_mac_hex(m) for m in macs) if h}

    # 1. Manual override always wins (future UI annotations)
    if override and override.get("node_kind"):
        kind = str(override["node_kind"]).strip().lower()
        short_lbl, desc = PORT_KIND_META.get(kind, (kind, f"Clasificación manual: {kind}"))
        evidence = ["Override manual configurado"]
        if virt_mac_count:
            evidence.append(f"{virt_mac_count} MAC(s) con OUI de virtualización")
        return PortClassification(
            kind=kind,
            short_label=short_lbl,
            description=desc,
            confidence="manual",
            evidence=evidence,
            vendors=vendors,
            laa_count=laa_count,
            cluster_count=cluster_count,
            overridden=True,
            notes=override.get("notes"),
        )

    # 1b. While the initial network discovery sweep is still running, avoid false positives
    # on unpolled switch uplinks that temporarily look like large multi-MAC access ports.
    if discovery_pending:
        short_lbl, desc = PORT_KIND_META["pending"]
        return PortClassification(
            kind="pending",
            short_label=short_lbl,
            description=desc,
            confidence="low",
            evidence=["Barrido inicial de switches/routers aún en curso"],
            vendors=vendors,
            laa_count=laa_count,
            cluster_count=cluster_count,
        )

    evidence: list[str] = []

    # 2. Strongest automatic signal: LLDP capability bitmask
    if lldp_cap_bits:
        if _LLDP_CAP_STATION_ONLY in lldp_cap_bits and _LLDP_CAP_BRIDGE not in lldp_cap_bits:
            evidence.append("LLDP anuncia stationOnly (host/servidor, no bridge)")
            kind = "virtual_host"
            conf = "high"
            short_lbl, desc = PORT_KIND_META[kind]
            return PortClassification(kind, short_lbl, desc, conf, evidence, vendors, laa_count, cluster_count)
        if _LLDP_CAP_BRIDGE in lldp_cap_bits or _LLDP_CAP_ROUTER in lldp_cap_bits:
            evidence.append("LLDP anuncia bridge/router")
        elif _LLDP_CAP_WLAN_AP in lldp_cap_bits:
            evidence.append("LLDP anuncia wlanAccessPoint")

    # 3. Dynamic IEEE OUI virtualization vendor detection
    if virt_mac_count > 0:
        v_list = ", ".join(f"{k}: {v}" for k, v in sorted(virt_vendors.items(), key=lambda x: -x[1]))
        evidence.append(f"{virt_mac_count} MAC(s) de virtualización ({v_list})")

    # 4. IEEE 802 U/L (LAA) bit detection
    if laa_count > 0:
        evidence.append(f"{laa_count} MAC(s) administradas localmente (bit LAA/U-L=1)")

    # 5. Prefix / sequential proximity clustering
    if cluster_count >= 2:
        if p40_groups:
            evidence.append(f"{cluster_count} MAC(s) comparten prefijo /40 o secuencia cercana")
        else:
            evidence.append(f"{cluster_count} MAC(s) con secuencia cercana en el mismo OUI")

    # Decision rules
    virt_ratio = virt_mac_count / n if n else 0.0
    laa_ratio = laa_count / n if n else 0.0
    cluster_ratio = cluster_count / n if n else 0.0

    # A) Virtualization host / VMs (require meaningful density on large ports to avoid
    # false positives on large segments/uplinks with incidental VMs)
    is_virt_by_oui = (virt_mac_count >= 2 and (n < 20 or virt_ratio >= 0.15)) or (virt_mac_count == 1 and n <= 8)
    is_virt_by_laa = laa_count >= 2 and (n < 20 or laa_ratio >= 0.25)
    is_virt_by_cluster = max_group >= 3 and cluster_ratio >= 0.5 and n <= 24
    if is_virt_by_oui or is_virt_by_laa or is_virt_by_cluster:
        short_lbl, desc = PORT_KIND_META["virtual_host"]
        if virt_mac_count >= 2 or (virt_mac_count >= 1 and cluster_count >= 2) or laa_count >= 2:
            conf = "high"
        else:
            conf = "medium"
        return PortClassification("virtual_host", short_lbl, desc, conf, evidence, vendors, laa_count, cluster_count)

    # B) Single physical multi-interface device / unpolled bridge
    if n <= 4 and len(distinct_ouis) == 1 and cluster_count == n:
        short_lbl, desc = PORT_KIND_META["multi_nic"]
        if vendors:
            vname = next(iter(vendors.keys()))
            evidence.append(f"Todas las MACs pertenecen al mismo fabricante ({vname})")
        else:
            evidence.append("Todas las MACs comparten el mismo OUI")
        return PortClassification("multi_nic", short_lbl, desc, "high", evidence, vendors, laa_count, cluster_count)

    # C) Fallback: possible unmanaged L2 switch (diverse physical OUIs)
    if n >= 20:
        evidence.append(f"Segmento grande ({n} MACs) sin densidad suficiente de virtualización")
    elif distinct_ouis:
        evidence.append(f"{len(distinct_ouis)} OUIs distintos sin señal de virtualización dominante")
    short_lbl, desc = PORT_KIND_META["hub"]
    conf = "medium" if (len(distinct_ouis) >= 2 and n < 20) else "low"
    return PortClassification("hub", short_lbl, desc, conf, evidence, vendors, laa_count, cluster_count)
