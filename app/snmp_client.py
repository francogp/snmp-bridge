from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import tempfile
from typing import Any

from app.config import Settings, normalize_mac

log = logging.getLogger("snmp_bridge.snmp")

# Numeric OIDs (Debian net-snmp ships without IANA/IETF MIB files)
OID_SYS_DESCR = ".1.3.6.1.2.1.1.1.0"
OID_SYS_UPTIME = ".1.3.6.1.2.1.1.3.0"
OID_SYS_NAME = ".1.3.6.1.2.1.1.5.0"
OID_IP_FORWARDING = ".1.3.6.1.2.1.4.1.0"
OID_BRIDGE_NUM_PORTS = ".1.3.6.1.2.1.17.1.2.0"
OID_LLDP_LOC_PORT_DESC = ".1.0.8802.1.1.2.1.3.7.1.4"
OID_LLDP_REM_CHASSIS_ID = ".1.0.8802.1.1.2.1.4.1.1.5"
OID_LLDP_REM_PORT_ID = ".1.0.8802.1.1.2.1.4.1.1.7"
OID_LLDP_REM_SYS_NAME = ".1.0.8802.1.1.2.1.4.1.1.9"
OID_QBRIDGE_FDB_PORT = ".1.3.6.1.2.1.17.7.1.2.2.1.2"
OID_HR_PROCESSOR_LOAD = ".1.3.6.1.2.1.25.3.3.1.2"
OID_HR_STORAGE_TYPE = ".1.3.6.1.2.1.25.2.3.1.2"
OID_HR_STORAGE_DESCR = ".1.3.6.1.2.1.25.2.3.1.3"
OID_HR_STORAGE_ALLOC_UNITS = ".1.3.6.1.2.1.25.2.3.1.4"
OID_HR_STORAGE_SIZE = ".1.3.6.1.2.1.25.2.3.1.5"
OID_HR_STORAGE_USED = ".1.3.6.1.2.1.25.2.3.1.6"
OID_HR_STORAGE_RAM = ".1.3.6.1.2.1.25.2.1.2"
OID_HR_STORAGE_FIXED_DISK = ".1.3.6.1.2.1.25.2.1.4"

OID_IF_DESCR = ".1.3.6.1.2.1.2.2.1.2"
OID_IF_PHYS_ADDR = ".1.3.6.1.2.1.2.2.1.6"
OID_IF_OPER_STATUS = ".1.3.6.1.2.1.2.2.1.8"
OID_IF_IN_OCTETS_32 = ".1.3.6.1.2.1.2.2.1.10"
OID_IF_OUT_OCTETS_32 = ".1.3.6.1.2.1.2.2.1.16"
OID_IF_NAME = ".1.3.6.1.2.1.31.1.1.1.1"
OID_IF_HIGH_SPEED = ".1.3.6.1.2.1.31.1.1.1.15"
OID_IF_HC_IN_OCTETS = ".1.3.6.1.2.1.31.1.1.1.6"
OID_IF_HC_OUT_OCTETS = ".1.3.6.1.2.1.31.1.1.1.10"

OID_ARP_PHYS_ADDR = ".1.3.6.1.2.1.4.22.1.2"
OID_ARP_TYPE = ".1.3.6.1.2.1.4.22.1.4"
OID_CIDR_ROUTE_IFINDEX = ".1.3.6.1.2.1.4.24.4.1.5"

OID_BRIDGE_ADDR = ".1.3.6.1.2.1.17.1.1.0"
OID_BASE_PORT_IFINDEX = ".1.3.6.1.2.1.17.1.4.1.2"
OID_FDB_ADDR = ".1.3.6.1.2.1.17.4.3.1.1"
OID_FDB_PORT = ".1.3.6.1.2.1.17.4.3.1.2"
OID_FDB_STATUS = ".1.3.6.1.2.1.17.4.3.1.3"

# Generic hardware sensor OIDs (probed on every SNMP device; absent OIDs return None)
OID_LM_TEMP_VAL = ".1.3.6.1.4.1.2021.16.2.1.3"       # LM-SENSORS-MIB (milli-Celsius)
OID_LM_FAN_VAL = ".1.3.6.1.4.1.2021.16.3.1.3"        # LM-SENSORS-MIB (RPM)
OID_MT_CPU_TEMP = ".1.3.6.1.4.1.14988.1.1.3.11.0"    # MIKROTIK-MIB (tenths of Celsius)
OID_MT_BOARD_TEMP = ".1.3.6.1.4.1.14988.1.1.3.10.0"  # MIKROTIK-MIB (tenths of Celsius)
OID_MT_FAN_RPM = ".1.3.6.1.4.1.14988.1.1.3.17.0"     # MIKROTIK-MIB (RPM)
OID_EXT_HW_TEMP = ".1.3.6.1.4.1.8072.1.3.2.3.1.1.7.104.119.95.116.101.109.112"  # NET-SNMP-EXTEND-MIB "hw_temp" (mC)
OID_EXT_HW_FAN = ".1.3.6.1.4.1.8072.1.3.2.3.1.1.6.104.119.95.102.97.110"        # NET-SNMP-EXTEND-MIB "hw_fan" (RPM)
OID_QNAP_CPU_TEMP = ".1.3.6.1.4.1.24681.1.3.5.0"        # QNAP NAS-MIB CPU temp (C, int)
OID_QNAP_SYS_TEMP = ".1.3.6.1.4.1.24681.1.3.6.0"        # QNAP NAS-MIB System temp (C, int)
OID_QNAP_HD_DESCR = ".1.3.6.1.4.1.24681.1.3.11.1.2"     # QNAP NAS-MIB HDD label
OID_QNAP_HD_TEMP = ".1.3.6.1.4.1.24681.1.3.11.1.3"      # QNAP NAS-MIB HDD temp (C, int)
OID_QNAP_HD_MODEL = ".1.3.6.1.4.1.24681.1.3.11.1.5"     # QNAP NAS-MIB HDD model
OID_QNAP_HD_SMART = ".1.3.6.1.4.1.24681.1.3.11.1.7"     # QNAP NAS-MIB HDD SMART ("GOOD")
OID_QNAP_FAN_RPM = ".1.3.6.1.4.1.24681.1.3.15.1.3"      # QNAP NAS-MIB Fan speed (RPM, int)
OID_QNAP_VOL_DESCR = ".1.3.6.1.4.1.24681.1.3.17.1.2"     # QNAP NAS-MIB Volume name
OID_QNAP_VOL_FS = ".1.3.6.1.4.1.24681.1.3.17.1.3"        # QNAP NAS-MIB Volume FS
OID_QNAP_VOL_TOTAL_KB = ".1.3.6.1.4.1.24681.1.3.17.1.4"  # QNAP NAS-MIB Volume total (KB, Counter64)
OID_QNAP_VOL_FREE_KB = ".1.3.6.1.4.1.24681.1.3.17.1.5"   # QNAP NAS-MIB Volume free (KB, Counter64)
OID_QNAP_VOL_STATUS = ".1.3.6.1.4.1.24681.1.3.17.1.6"    # QNAP NAS-MIB Volume status

_SKIP_MOUNT_PREFIXES = (
    "/run",
    "/dev",
    "/proc",
    "/sys",
    "/tmp",
    "/boot/efi",
    "/var/lib/docker/",
    "/var/lib/containerd",
    "/snap/",
)

_PHYS_PORT_RE = re.compile(r"^(gi|fa|te|eth|ether|wlan|sfp\+?|port)\d+|^1/\d+", re.IGNORECASE)
_MODEL_COPPER_SFP_RE = re.compile(r"(\d+)(?:G|P|C)-(\d+)S", re.IGNORECASE)


def _infer_swos_port_layout(sys_descr: str) -> tuple[int, int, bool] | None:
    """Dynamically parse (copper_count, sfp_count, sfp_first) from sysDescr model string."""
    sd = (sys_descr or "").upper()
    m = _MODEL_COPPER_SFP_RE.search(sd)
    if not m:
        return None
    copper, sfp = int(m.group(1)), int(m.group(2))
    # Fiber-core models list more SFP ports than copper ports and enumerate SFP indices first
    sfp_first = sfp > copper
    return copper, sfp, sfp_first


def format_switch_port_name(if_index: int, descr: str, name: str, sys_descr: str = "") -> tuple[str, str, str]:
    """Return (phys_port, label, display) for multi-model switches."""
    raw_label = (descr or name or f"Port{if_index}").strip()
    candidate = (name or descr or "").strip()

    # Preserve native physical port names (Cisco gi24, Aruba 1/15, RouterOS ether1/sfp1)
    if _PHYS_PORT_RE.match(candidate) and candidate.lower() == (name or "").strip().lower():
        phys = candidate
        label = descr.strip() if descr and descr.strip().lower() != phys.lower() else phys
        display = phys if label.lower() == phys.lower() else f"{phys} ({label})"
        return phys, label, display
    if _PHYS_PORT_RE.match(raw_label):
        return raw_label, raw_label, raw_label

    # SwOS exposes custom user label in ifDescr/ifName; infer physical layout dynamically from sysDescr
    layout = _infer_swos_port_layout(sys_descr)
    if layout is not None:
        copper_count, sfp_count, sfp_first = layout
        if sfp_first:
            phys = f"SFP{if_index}" if if_index <= sfp_count else f"Port{if_index - sfp_count}"
        else:
            phys = f"Port{if_index}" if if_index <= copper_count else f"SFP{if_index - copper_count}"
    else:
        phys = f"Port{if_index}"

    display = phys if raw_label.lower() == phys.lower() else f"{phys} ({raw_label})"
    return phys, raw_label, display


def classify_device_capabilities(
    sys_name: str,
    sys_descr: str,
    ip_forwarding: int | None,
    bridge_num_ports: int | None,
    has_default_route: bool = False,
) -> dict[str, Any]:
    """Classify SNMP device using orthogonal capability flags."""
    sd_low = (sys_descr or "").lower()
    l3_forwarder = ip_forwarding == 1
    l2_bridge = bridge_num_ports is not None and bridge_num_ports > 0
    is_mikrotik = any(tok in sd_low for tok in ("mikrotik", "routeros", "swos"))
    is_linux = "linux" in sd_low and not is_mikrotik

    if l3_forwarder and not l2_bridge and is_linux:
        role = "host"
    elif l3_forwarder and (has_default_route or (is_mikrotik and not l2_bridge) or (not is_linux and not l2_bridge)):
        role = "router"
    elif l2_bridge:
        role = "switch"
    else:
        role = "host"

    return {
        "sys_name": (sys_name or "").strip(),
        "sys_descr": (sys_descr or "").strip(),
        "l3_forwarder": l3_forwarder,
        "l2_bridge": l2_bridge,
        "has_default_route": has_default_route,
        "is_mikrotik": is_mikrotik,
        "role": role,
    }


def parse_lldp_rem_rows(
    loc_desc_rows: list[tuple[str, str]],
    rem_chassis_rows: list[tuple[str, str]],
    rem_port_rows: list[tuple[str, str]],
    rem_name_rows: list[tuple[str, str]],
) -> list[dict[str, Any]]:
    """Parse LLDP-MIB remote neighbor rows indexed by (timeMark, localPortNum, remIndex)."""
    loc_map: dict[int, str] = {}
    for k, raw in loc_desc_rows:
        tail = k.rsplit(".", 1)[-1]
        if tail.isdigit():
            loc_map[int(tail)] = _unquote(raw)

    def _idx3(oid: str) -> tuple[str, int] | None:
        parts = oid.rsplit(".", 3)
        if len(parts) < 3:
            return None
        try:
            lport = int(parts[-2])
            key = f"{parts[-3]}.{parts[-2]}.{parts[-1]}"
            return key, lport
        except ValueError:
            return None

    entries: dict[str, dict[str, Any]] = {}
    for k, raw in rem_chassis_rows:
        parsed = _idx3(k)
        if not parsed:
            continue
        key, lport = parsed
        e = entries.setdefault(key, {"local_port_num": lport, "local_port": loc_map.get(lport)})
        e["rem_chassis_mac"] = normalize_mac(raw)

    for k, raw in rem_port_rows:
        parsed = _idx3(k)
        if not parsed:
            continue
        key, lport = parsed
        e = entries.setdefault(key, {"local_port_num": lport, "local_port": loc_map.get(lport)})
        e["rem_port_id"] = _unquote(raw)

    for k, raw in rem_name_rows:
        parsed = _idx3(k)
        if not parsed:
            continue
        key, lport = parsed
        e = entries.setdefault(key, {"local_port_num": lport, "local_port": loc_map.get(lport)})
        e["rem_sys_name"] = _unquote(raw)

    return [
        e for e in entries.values()
        if e.get("rem_chassis_mac") or e.get("rem_sys_name")
    ]


def _parse_size_kb(raw: str | None) -> float | None:
    if not raw:
        return None
    s = _unquote(raw).strip()
    if "No Such" in s or "noSuch" in s:
        return None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|B)?", s, re.IGNORECASE)
    if not m:
        return None
    val = float(m.group(1))
    unit = (m.group(2) or "KB").upper()
    mult = {"B": 1.0 / 1024.0, "KB": 1.0, "MB": 1024.0, "GB": 1024.0**2, "TB": 1024.0**3}[unit]
    return val * mult


def _parse_hr_storage(
    st_type: list[tuple[str, str]],
    st_descr: list[tuple[str, str]],
    st_units: list[tuple[str, str]],
    st_size: list[tuple[str, str]],
    st_used: list[tuple[str, str]],
    *,
    linux_mem: bool = False,
) -> tuple[float | None, list[dict[str, Any]], float | None]:
    descr_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in st_descr}
    unit_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in st_units}
    size_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in st_size}
    used_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in st_used}

    # RAM extraction
    mem_used_pct: float | None = None
    if linux_mem:
        phys_size = phys_used = avail_val = None
        buf_cache = 0
        for k, v in st_type:
            idx = k.rsplit(".", 1)[-1]
            dl = descr_m.get(idx, "").lower()
            sz, us = size_m.get(idx), used_m.get(idx)
            if dl == "physical memory" and sz and sz > 0:
                phys_size, phys_used = sz, us
            elif dl == "available memory":
                avail_val = sz if (sz and sz > 0) else us
            elif dl in ("memory buffers", "cached memory") and us is not None and us >= 0:
                buf_cache += us
            elif phys_size is None and v.strip() == OID_HR_STORAGE_RAM and sz and sz > 0:
                phys_size, phys_used = sz, us
        if phys_size and phys_size > 0:
            if avail_val is not None and avail_val >= 0:
                mem_used_pct = round((max(0, phys_size - avail_val) / phys_size) * 100.0, 1)
            elif phys_used is not None and phys_used >= 0:
                mem_used_pct = round((max(0, phys_used - buf_cache) / phys_size) * 100.0, 1)
    else:
        for k, v in st_type:
            if v.strip() == OID_HR_STORAGE_RAM:
                idx = k.rsplit(".", 1)[-1]
                sz, us = size_m.get(idx), used_m.get(idx)
                if sz and sz > 0 and us is not None and us >= 0:
                    mem_used_pct = round((us / sz) * 100.0, 1)
                break

    # Fixed disk extraction (RFC 2790 int32 overflow-safe)
    storage: list[dict[str, Any]] = []
    seen_devs: set[tuple[int, int]] = set()
    for k, v in st_type:
        idx = k.rsplit(".", 1)[-1]
        descr = descr_m.get(idx, "").strip()
        dl = descr.lower()
        is_fixed = v.strip() == OID_HR_STORAGE_FIXED_DISK or dl == "system disk"
        if not is_fixed or not descr:
            continue
        if any(dl == p.rstrip("/") or dl.startswith(p) for p in _SKIP_MOUNT_PREFIXES):
            continue
        units = unit_m.get(idx)
        sz = size_m.get(idx)
        us = used_m.get(idx)
        if units is None or units <= 0 or sz is None or sz <= 0 or us is None or us < 0:
            continue
        total_b = sz * units
        used_b = min(total_b, us * units)
        sig = (total_b, used_b)
        if descr != "/" and sig in seen_devs:
            continue
        seen_devs.add(sig)
        free_b = max(0, total_b - used_b)
        used_pct = round((used_b / total_b) * 100.0, 1)
        storage.append(
            {
                "name": descr,
                "total_gb": round(total_b / (1024.0**3), 2),
                "free_gb": round(free_b / (1024.0**3), 2),
                "used_pct": used_pct,
            }
        )

    storage_used_pct = max((d["used_pct"] for d in storage), default=None)
    return mem_used_pct, storage, storage_used_pct


def _unquote(val: str) -> str:
    s = val.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        return s[1:-1].strip()
    return s


def _parse_int(val: str | None) -> int | None:
    if not val:
        return None
    s = _unquote(val)
    if "No Such" in s or "noSuch" in s:
        return None
    m = re.search(r"-?\d+", s)
    return int(m.group(0)) if m else None


def _parse_timeticks_sec(val: str | None) -> int | None:
    if not val:
        return None
    s = _unquote(val)
    # With -Ot net-snmp outputs integer hundredths of seconds
    if re.fullmatch(r"\d+", s):
        return int(s) // 100
    m = re.fullmatch(r"(\d+):(\d+):(\d+):(\d+)\.\d+", s)
    if m:
        d, h, mi, sec = (int(x) for x in m.groups())
        return d * 86400 + h * 3600 + mi * 60 + sec
    return _parse_int(s)


_SNMP_SENTINELS = (
    "no such object",
    "no such instance",
    "no more variables left",
    "end of mib",
)


def _split_kv(lines: str) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    for raw in lines.splitlines():
        line = raw.strip()
        if not line or not line.startswith("."):
            continue
        parts = line.split(None, 1)
        val = parts[1].strip() if len(parts) == 2 else ""
        vl = val.lower()
        if any(s in vl for s in _SNMP_SENTINELS):
            continue
        out.append((parts[0], val))
    return out


class SnmpClient:
    def __init__(self, settings: Settings) -> None:
        self.s = settings
        self._v3_dir: str | None = None
        self._v2_dir: str | None = None
        self._switch_bulk_ok = settings.switch_use_getbulk
        self._poll_sem: asyncio.Semaphore | None = None
        self._disc_sem: asyncio.Semaphore | None = None
        self._sensor_none_hosts: set[str] = set()
        self._host_version_cache: dict[str, str] = {}

    def _get_poll_sem(self) -> asyncio.Semaphore:
        if self._poll_sem is None:
            self._poll_sem = asyncio.Semaphore(max(1, self.s.snmp_poll_concurrency))
        return self._poll_sem

    def _get_disc_sem(self) -> asyncio.Semaphore:
        if self._disc_sem is None:
            self._disc_sem = asyncio.Semaphore(max(1, self.s.snmp_discovery_concurrency))
        return self._disc_sem

    def setup(self) -> None:
        if self.s.has_v3_creds:
            self._v3_dir = tempfile.mkdtemp(prefix="snmpv3_", dir="/tmp")
            os.chmod(self._v3_dir, 0o700)
            conf_path = os.path.join(self._v3_dir, "snmp.conf")
            fd = os.open(conf_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(
                    f"defVersion 3\n"
                    f"defSecurityLevel authPriv\n"
                    f"defSecurityName {self.s.router_snmp_user}\n"
                    f"defAuthType {self.s.router_snmp_auth_proto}\n"
                    f"defAuthPassphrase {self.s.router_snmp_auth_pass}\n"
                    f"defPrivType {self.s.router_snmp_priv_proto}\n"
                    f"defPrivPassphrase {self.s.router_snmp_priv_pass}\n"
                )
        if self.s.has_v2_creds:
            self._v2_dir = tempfile.mkdtemp(prefix="snmpv2_", dir="/tmp")
            os.chmod(self._v2_dir, 0o700)
            conf_path = os.path.join(self._v2_dir, "snmp.conf")
            fd = os.open(conf_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(
                    f"defVersion 2c\n"
                    f"defCommunity {self.s.switch_snmp_community}\n"
                )

    def cleanup(self) -> None:
        for d in (self._v3_dir, self._v2_dir):
            if d and os.path.exists(d):
                shutil.rmtree(d, ignore_errors=True)
        self._v3_dir = None
        self._v2_dir = None

    async def _run(
        self,
        args: list[str],
        conf_dir: str,
        timeout: int | None = None,
        retries: int | None = None,
        sem: asyncio.Semaphore | None = None,
    ) -> str:
        t = self.s.snmp_timeout if timeout is None else timeout
        r = self.s.snmp_retries if retries is None else retries
        if timeout is not None or retries is not None:
            outer_timeout = max(t + 2, t * (r + 1) + 2)
        else:
            outer_timeout = max(15, t * (r + 1) * 2)
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "MIBS": "", "SNMPCONFPATH": conf_dir}

        async def _exec() -> str:
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
            try:
                stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=outer_timeout)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                raise RuntimeError(f"SNMP command timed out after {outer_timeout}s")

            if proc.returncode != 0:
                err = stderr.decode("utf-8", errors="replace").strip()
                # Avoid ever echoing secrets in logs/errors
                err = err[:200] if err else f"exit {proc.returncode}"
                raise RuntimeError(f"SNMP error: {err}")
            return stdout.decode("utf-8", errors="replace")

        use_sem = sem if sem is not None else self._get_poll_sem()
        async with use_sem:
            return await _exec()

    def _target_spec(self, host: str) -> str:
        port = self.s.snmp_port_for(host)
        if port == 161:
            return host
        if ":" in host and not host.startswith("["):
            return f"[{host}]:{port}"
        return f"{host}:{port}"

    async def _get(
        self,
        version: str,
        conf_dir: str,
        host: str,
        oid: str,
        extra: list[str] | None = None,
        timeout: int | None = None,
        retries: int | None = None,
        sem: asyncio.Semaphore | None = None,
    ) -> str:
        t = self.s.snmp_timeout if timeout is None else timeout
        r = self.s.snmp_retries if retries is None else retries
        cmd = ["snmpget", "-v", version, "-t", str(t), "-r", str(r), "-On", "-Oq"]
        if extra:
            cmd.extend(extra)
        cmd.extend([self._target_spec(host), oid])
        out = await self._run(cmd, conf_dir, timeout=timeout, retries=retries, sem=sem)
        pairs = _split_kv(out)
        return pairs[0][1] if pairs else ""

    async def _get_multi(
        self,
        version: str,
        conf_dir: str,
        host: str,
        oids: list[str],
        extra: list[str] | None = None,
        timeout: int | None = None,
        retries: int | None = None,
        sem: asyncio.Semaphore | None = None,
    ) -> dict[str, str]:
        t = self.s.snmp_timeout if timeout is None else timeout
        r = self.s.snmp_retries if retries is None else retries
        cmd = ["snmpget", "-v", version, "-t", str(t), "-r", str(r), "-On", "-Oq"]
        if extra:
            cmd.extend(extra)
        cmd.append(self._target_spec(host))
        cmd.extend(oids)
        out = await self._run(cmd, conf_dir, timeout=timeout, retries=retries, sem=sem)
        return {k: v for k, v in _split_kv(out)}

    async def _walk(
        self,
        version: str,
        conf_dir: str,
        host: str,
        oid: str,
        use_bulk: bool = True,
        extra: list[str] | None = None,
        timeout: int | None = None,
        retries: int | None = None,
        sem: asyncio.Semaphore | None = None,
    ) -> list[tuple[str, str]]:
        t = self.s.snmp_timeout if timeout is None else timeout
        r = self.s.snmp_retries if retries is None else retries
        base = ["-v", version, "-t", str(t), "-r", str(r), "-On", "-Oq"]
        if extra:
            base.extend(extra)
        if use_bulk:
            cmd = ["snmpbulkwalk", f"-Cr{self.s.snmp_bulk_max_rep}", *base, self._target_spec(host), oid]
            try:
                out = await self._run(cmd, conf_dir, timeout=timeout, retries=retries, sem=sem)
                return _split_kv(out)
            except Exception as e:
                if version == "2c" and self._switch_bulk_ok:
                    log.warning("SwOS GetBulk failed for %s (%s); falling back to snmpwalk", oid, e)
                else:
                    raise
        cmd = ["snmpwalk", *base, self._target_spec(host), oid]
        out = await self._run(cmd, conf_dir, timeout=timeout, retries=retries, sem=sem)
        return _split_kv(out)

    async def _probe_sensors(self, version: str, conf_dir: str, host: str) -> dict[str, Any]:
        """Probe standard SNMP temperature, fan, and disk SMART OIDs generically on any device."""
        if host in self._sensor_none_hosts:
            return {"temp_c": None, "fan_rpm": None, "hdd_temp_c": None, "hdd": None}
        temps: list[float] = []
        fans: list[int] = []

        async def _safe_get_int(oid: str) -> int | None:
            try:
                return _parse_int(await self._get(version, conf_dir, host, oid))
            except Exception:
                return None

        async def _safe_walk_ints(oid: str) -> list[int]:
            try:
                rows = await self._walk(version, conf_dir, host, oid, use_bulk=False)
                return [v for _, raw in rows if (v := _parse_int(raw)) is not None]
            except Exception:
                return []

        async def _safe_walk_rows(oid: str) -> list[tuple[str, str]]:
            try:
                return await self._walk(version, conf_dir, host, oid, use_bulk=False)
            except Exception:
                return []

        (
            mt_cpu,
            mt_board,
            mt_fan,
            lm_temps,
            lm_fans,
            ext_temp,
            ext_fan,
            q_cpu,
            q_sys,
            q_fans,
            q_hd_descr,
            q_hd_temp,
            q_hd_model,
            q_hd_smart,
        ) = await asyncio.gather(
            _safe_get_int(OID_MT_CPU_TEMP),
            _safe_get_int(OID_MT_BOARD_TEMP),
            _safe_get_int(OID_MT_FAN_RPM),
            _safe_walk_ints(OID_LM_TEMP_VAL),
            _safe_walk_ints(OID_LM_FAN_VAL),
            _safe_get_int(OID_EXT_HW_TEMP),
            _safe_get_int(OID_EXT_HW_FAN),
            _safe_get_int(OID_QNAP_CPU_TEMP),
            _safe_get_int(OID_QNAP_SYS_TEMP),
            _safe_walk_ints(OID_QNAP_FAN_RPM),
            _safe_walk_rows(OID_QNAP_HD_DESCR),
            _safe_walk_rows(OID_QNAP_HD_TEMP),
            _safe_walk_rows(OID_QNAP_HD_MODEL),
            _safe_walk_rows(OID_QNAP_HD_SMART),
        )

        for raw_t in (mt_cpu, mt_board):
            if raw_t is not None and 0 < raw_t < 1500:
                temps.append(round(raw_t / 10.0, 1))
        for raw_t in lm_temps:
            if 0 < raw_t < 150000:
                temps.append(round(raw_t / 1000.0, 1))
        if ext_temp is not None and 0 < ext_temp < 150000:
            temps.append(round(ext_temp / 1000.0, 1))
        for raw_t in (q_cpu, q_sys):
            if raw_t is not None and 0 < raw_t < 150:
                temps.append(float(raw_t))

        if mt_fan is not None and mt_fan > 0:
            fans.append(mt_fan)
        if ext_fan is not None and ext_fan > 0:
            fans.append(ext_fan)
        for f in lm_fans:
            if f > 0:
                fans.append(f)
        for f in q_fans:
            if f > 0:
                fans.append(f)

        hdd_temps: list[int] = []
        disks: list[dict[str, Any]] = []
        descr_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in q_hd_descr}
        temp_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in q_hd_temp}
        model_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in q_hd_model}
        smart_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in q_hd_smart}
        disk_ids = sorted(set(descr_m) | set(temp_m) | set(smart_m), key=lambda x: int(x) if x.isdigit() else 999)
        for idx in disk_ids:
            dt = temp_m.get(idx)
            if dt is not None and 0 < dt < 100:
                hdd_temps.append(dt)
            else:
                dt = None
            raw_sm = (smart_m.get(idx) or "").strip()
            sm_ok = raw_sm.lower() in ("good", "ok", "functional", "")
            sm_norm = "ok" if raw_sm.lower() == "good" else (raw_sm.lower() or None)
            disks.append(
                {
                    "id": descr_m.get(idx) or f"HDD{idx}",
                    "model": model_m.get(idx) or None,
                    "status": "ok" if sm_ok else "error",
                    "temp_c": dt,
                    "smart_status": sm_norm,
                }
            )

        hdd_temp_c = max(hdd_temps) if hdd_temps else None
        hdd: dict[str, Any] | None = None
        if disks:
            all_ok = all(d["status"] == "ok" for d in disks)
            hdd = {
                "status": "ok" if all_ok else "error",
                "temp_c": hdd_temp_c,
                "disks": disks,
            }

        valid_temps = [t for t in temps if t > 0]
        result = {
            "temp_c": max(valid_temps) if valid_temps else None,
            "fan_rpm": max(fans) if fans else None,
            "hdd_temp_c": hdd_temp_c,
            "hdd": hdd,
        }
        if result["temp_c"] is None and result["fan_rpm"] is None and result["hdd"] is None:
            self._sensor_none_hosts.add(host)
        return result

    async def probe_device(self, host: str) -> dict[str, Any] | None:
        """Probe a candidate IP using a single multi-OID GET (v3 preferred, v2c fallback)."""
        probe_oids = [OID_SYS_NAME, OID_SYS_DESCR, OID_IP_FORWARDING, OID_BRIDGE_NUM_PORTS]
        cached_ver = self._host_version_cache.get(host)
        candidates: list[tuple[str, str]] = []
        if cached_ver == "3" and self._v3_dir:
            candidates.append(("3", self._v3_dir))
        elif cached_ver == "2c" and self._v2_dir:
            candidates.append(("2c", self._v2_dir))
        if self._v3_dir and ("3", self._v3_dir) not in candidates:
            candidates.append(("3", self._v3_dir))
        if self._v2_dir and ("2c", self._v2_dir) not in candidates:
            candidates.append(("2c", self._v2_dir))

        async def _try_ver(ver: str, cdir: str) -> tuple[str, str, dict[str, str]] | None:
            try:
                res = await self._get_multi(
                    ver,
                    cdir,
                    host,
                    probe_oids,
                    timeout=self.s.snmp_discovery_timeout,
                    retries=0,
                    sem=self._get_disc_sem(),
                )
                if res:
                    return ver, cdir, res
            except Exception:
                pass
            return None

        kv: dict[str, str] | None = None
        hit_ver: str | None = None
        hit_dir: str | None = None
        if cached_ver and len(candidates) > 1:
            # Fast-path cached version first; fallback only if it fails
            first = await _try_ver(candidates[0][0], candidates[0][1])
            if first:
                hit_ver, hit_dir, kv = first
            else:
                results = await asyncio.gather(*(_try_ver(v, d) for v, d in candidates[1:]))
                hit = next((r for r in results if r is not None), None)
                if hit:
                    hit_ver, hit_dir, kv = hit
        else:
            # Probe v3 and v2c concurrently; prefer v3 if both respond
            results = await asyncio.gather(*(_try_ver(v, d) for v, d in candidates))
            hits = [r for r in results if r is not None]
            if hits:
                hits.sort(key=lambda r: 0 if r[0] == "3" else 1)
                hit_ver, hit_dir, kv = hits[0]

        if not kv or not hit_ver or not hit_dir:
            return None

        self._host_version_cache[host] = hit_ver
        sys_name = _unquote(kv.get(OID_SYS_NAME, ""))
        sys_descr = _unquote(kv.get(OID_SYS_DESCR, ""))
        ip_fwd = _parse_int(kv.get(OID_IP_FORWARDING))
        bridge_ports = _parse_int(kv.get(OID_BRIDGE_NUM_PORTS))

        has_default_route = False
        if ip_fwd == 1:
            try:
                rrows = await self._walk(
                    hit_ver,
                    hit_dir,
                    host,
                    OID_CIDR_ROUTE_IFINDEX,
                    use_bulk=False,
                    timeout=self.s.snmp_discovery_timeout,
                    retries=0,
                    sem=self._get_disc_sem(),
                )
                has_default_route = any(
                    k[len(OID_CIDR_ROUTE_IFINDEX) + 1 :].startswith("0.0.0.0.0.0.0.0.")
                    for k, _ in rrows
                )
            except Exception:
                has_default_route = False

        caps = classify_device_capabilities(sys_name, sys_descr, ip_fwd, bridge_ports, has_default_route)
        return {"ip": host, "version": hit_ver, **caps}

    async def collect_router_metrics(self, host: str | None = None) -> dict[str, Any]:
        assert self._v3_dir is not None
        h = host or self.s.router_host
        d = self._v3_dir

        uptime_raw, cpu_rows, st_type, st_descr, st_units, st_size, st_used = await asyncio.gather(
            self._get("3", d, h, OID_SYS_UPTIME, extra=["-Ot"]),
            self._walk("3", d, h, OID_HR_PROCESSOR_LOAD),
            self._walk("3", d, h, OID_HR_STORAGE_TYPE),
            self._walk("3", d, h, OID_HR_STORAGE_DESCR),
            self._walk("3", d, h, OID_HR_STORAGE_ALLOC_UNITS),
            self._walk("3", d, h, OID_HR_STORAGE_SIZE),
            self._walk("3", d, h, OID_HR_STORAGE_USED),
        )
        uptime_sec = _parse_timeticks_sec(uptime_raw)

        cpu_vals = [v for _, raw in cpu_rows if (v := _parse_int(raw)) is not None]
        cpu_pct = round(sum(cpu_vals) / len(cpu_vals), 1) if cpu_vals else None

        mem_used_pct, storage, storage_used_pct = _parse_hr_storage(
            st_type, st_descr, st_units, st_size, st_used, linux_mem=False
        )

        names, statuses, speeds, in_hc, out_hc = await asyncio.gather(
            self._walk("3", d, h, OID_IF_NAME),
            self._walk("3", d, h, OID_IF_OPER_STATUS),
            self._walk("3", d, h, OID_IF_HIGH_SPEED),
            self._walk("3", d, h, OID_IF_HC_IN_OCTETS),
            self._walk("3", d, h, OID_IF_HC_OUT_OCTETS),
        )
        if not in_hc or not out_hc:
            in_hc, out_hc = await asyncio.gather(
                self._walk("3", d, h, OID_IF_IN_OCTETS_32),
                self._walk("3", d, h, OID_IF_OUT_OCTETS_32),
            )

        status_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in statuses}
        speed_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in speeds}
        in_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in in_hc}
        out_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in out_hc}

        interfaces: list[dict[str, Any]] = []
        for k, raw_name in names:
            idx = k.rsplit(".", 1)[-1]
            name = _unquote(raw_name)
            st = "up" if status_m.get(idx) == 1 else "down"
            interfaces.append(
                {
                    "if_index": int(idx),
                    "name": name,
                    "status": st,
                    "speed_mbps": float(speed_m.get(idx) or 0),
                    "in_octets": in_m.get(idx),
                    "out_octets": out_m.get(idx),
                }
            )

        sensors = await self._probe_sensors("3", d, h)
        out: dict[str, Any] = {
            "uptime_sec": uptime_sec,
            "cpu_pct": cpu_pct,
            "mem_used_pct": mem_used_pct,
            "temp_c": sensors["temp_c"],
            "fan_rpm": sensors["fan_rpm"],
            "interfaces": interfaces,
        }
        if storage:
            out["storage"] = storage
            out["storage_used_pct"] = storage_used_pct
        return out

    async def collect_router_topo(self, host: str | None = None) -> dict[str, Any]:
        assert self._v3_dir is not None
        h = host or self.s.router_host
        d = self._v3_dir

        mac_rows, arp_mac_rows, arp_type_rows, route_rows = await asyncio.gather(
            self._walk("3", d, h, OID_IF_PHYS_ADDR, extra=["-Ox"]),
            self._walk("3", d, h, OID_ARP_PHYS_ADDR, extra=["-Ox"]),
            self._walk("3", d, h, OID_ARP_TYPE),
            self._walk("3", d, h, OID_CIDR_ROUTE_IFINDEX),
        )

        router_macs: set[str] = set()
        for _, raw in mac_rows:
            m = normalize_mac(raw)
            if m:
                router_macs.add(m)

        arp_types: dict[str, int | None] = {}
        for k, raw in arp_type_rows:
            suffix = k[len(OID_ARP_TYPE) + 1 :]
            arp_types[suffix] = _parse_int(raw)

        arp_entries: list[dict[str, Any]] = []
        for k, raw in arp_mac_rows:
            suffix = k[len(OID_ARP_PHYS_ADDR) + 1 :]
            if arp_types.get(suffix) == 2:
                continue  # invalid(2)
            parts = suffix.split(".")
            if len(parts) != 5:
                continue
            if_index = int(parts[0])
            ip = ".".join(parts[1:])
            mac = normalize_mac(raw)
            if mac:
                arp_entries.append({"if_index": if_index, "ip": ip, "mac": mac})

        default_wan_if_indices: set[int] = set()
        for k, raw in route_rows:
            suffix = k[len(OID_CIDR_ROUTE_IFINDEX) + 1 :]
            # ipCidrRouteDest.ipCidrRouteMask...
            if suffix.startswith("0.0.0.0.0.0.0.0."):
                idx = _parse_int(raw)
                if idx is not None and idx > 0:
                    default_wan_if_indices.add(idx)

        return {
            "router_macs": sorted(router_macs),
            "arp": arp_entries,
            "default_wan_if_indices": sorted(default_wan_if_indices),
        }

    async def collect_switch_metrics(
        self,
        host: str | None = None,
        version: str = "2c",
        sys_descr: str = "",
    ) -> dict[str, Any]:
        d = self._v3_dir if version == "3" else self._v2_dir
        assert d is not None
        h = host or self.s.switch_host
        bulk = self._switch_bulk_ok if version == "2c" else True

        uptime_raw, descrs, names, statuses, speeds, in_hc, out_hc = await asyncio.gather(
            self._get(version, d, h, OID_SYS_UPTIME, extra=["-Ot"]),
            self._walk(version, d, h, OID_IF_DESCR, use_bulk=bulk),
            self._walk(version, d, h, OID_IF_NAME, use_bulk=bulk),
            self._walk(version, d, h, OID_IF_OPER_STATUS, use_bulk=bulk),
            self._walk(version, d, h, OID_IF_HIGH_SPEED, use_bulk=bulk),
            self._walk(version, d, h, OID_IF_HC_IN_OCTETS, use_bulk=bulk),
            self._walk(version, d, h, OID_IF_HC_OUT_OCTETS, use_bulk=bulk),
        )
        if not in_hc or not out_hc:
            in_hc, out_hc = await asyncio.gather(
                self._walk(version, d, h, OID_IF_IN_OCTETS_32, use_bulk=bulk),
                self._walk(version, d, h, OID_IF_OUT_OCTETS_32, use_bulk=bulk),
            )

        name_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in names}
        descr_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in descrs}
        status_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in statuses}
        speed_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in speeds}
        in_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in in_hc}
        out_m = {k.rsplit(".", 1)[-1]: _parse_int(v) for k, v in out_hc}

        indices = sorted({int(k.rsplit(".", 1)[-1]) for k, _ in statuses})
        ports: list[dict[str, Any]] = []
        for i in indices:
            idx = str(i)
            phys, label, display = format_switch_port_name(i, descr_m.get(idx, ""), name_m.get(idx, ""), sys_descr)
            ports.append(
                {
                    "if_index": i,
                    "port": phys,
                    "label": label,
                    "display": display,
                    "status": "up" if status_m.get(idx) == 1 else "down",
                    "speed_mbps": float(speed_m.get(idx) or 0),
                    "in_octets": in_m.get(idx),
                    "out_octets": out_m.get(idx),
                }
            )

        sensors = await self._probe_sensors(version, d, h)
        return {
            "uptime_sec": _parse_timeticks_sec(uptime_raw),
            "temp_c": sensors["temp_c"],
            "fan_rpm": sensors["fan_rpm"],
            "ports": ports,
        }

    async def collect_switch_topo(self, host: str | None = None, version: str = "2c") -> dict[str, Any]:
        d = self._v3_dir if version == "3" else self._v2_dir
        assert d is not None
        h = host or self.s.switch_host
        bulk = self._switch_bulk_ok if version == "2c" else True

        bridge_mac: str | None = None
        try:
            raw_ba = await self._get(version, d, h, OID_BRIDGE_ADDR, extra=["-Ox"])
            bridge_mac = normalize_mac(raw_ba)
        except Exception:
            bridge_mac = None

        base_ports, fdb_addrs, fdb_ports, fdb_status = await asyncio.gather(
            self._walk(version, d, h, OID_BASE_PORT_IFINDEX, use_bulk=bulk),
            self._walk(version, d, h, OID_FDB_ADDR, use_bulk=bulk, extra=["-Ox"]),
            self._walk(version, d, h, OID_FDB_PORT, use_bulk=bulk),
            self._walk(version, d, h, OID_FDB_STATUS, use_bulk=bulk),
        )

        port_to_ifindex: dict[int, int] = {}
        for k, raw in base_ports:
            bp = int(k.rsplit(".", 1)[-1])
            ifi = _parse_int(raw)
            if ifi is not None:
                port_to_ifindex[bp] = ifi

        status_m: dict[str, int | None] = {}
        for k, raw in fdb_status:
            suffix = k[len(OID_FDB_STATUS) + 1 :]
            status_m[suffix] = _parse_int(raw)

        port_m: dict[str, int | None] = {}
        for k, raw in fdb_ports:
            suffix = k[len(OID_FDB_PORT) + 1 :]
            port_m[suffix] = _parse_int(raw)

        fdb_entries: list[dict[str, Any]] = []
        for k, raw in fdb_addrs:
            suffix = k[len(OID_FDB_ADDR) + 1 :]
            st = status_m.get(suffix)
            if st in (2, 4):  # invalid(2), self(4)
                continue
            bp = port_m.get(suffix)
            if bp is None or bp <= 0:
                continue
            mac = normalize_mac(raw)
            if not mac:
                continue
            if_index = port_to_ifindex.get(bp, bp)
            fdb_entries.append({"mac": mac, "bridge_port": bp, "if_index": if_index, "status": st})

        # Fallback: Q-BRIDGE-MIB when VLAN-unaware BRIDGE-MIB returns empty
        if not fdb_entries:
            try:
                q_rows = await self._walk(version, d, h, OID_QBRIDGE_FDB_PORT, use_bulk=bulk)
                for k, raw in q_rows:
                    suffix = k[len(OID_QBRIDGE_FDB_PORT) + 1 :]
                    parts = suffix.split(".")
                    if len(parts) < 7:
                        continue
                    mac_hex = ":".join(f"{int(x):02X}" for x in parts[-6:])
                    bp = _parse_int(raw)
                    if bp is None or bp <= 0:
                        continue
                    if_index = port_to_ifindex.get(bp, bp)
                    fdb_entries.append({"mac": mac_hex, "bridge_port": bp, "if_index": if_index, "status": 3})
            except Exception:
                pass

        return {
            "bridge_mac": bridge_mac,
            "fdb": fdb_entries,
        }

    async def collect_lldp_neighbors(self, host: str | None = None, version: str = "2c") -> list[dict[str, Any]]:
        d = self._v3_dir if version == "3" else self._v2_dir
        if not d:
            return []
        h = host or self.s.switch_host

        async def _safe_walk(oid: str, extra: list[str] | None = None) -> list[tuple[str, str]]:
            try:
                return await self._walk(version, d, h, oid, use_bulk=False, extra=extra)
            except Exception:
                return []

        loc_desc, rem_chassis, rem_port, rem_name = await asyncio.gather(
            _safe_walk(OID_LLDP_LOC_PORT_DESC),
            _safe_walk(OID_LLDP_REM_CHASSIS_ID, extra=["-Ox"]),
            _safe_walk(OID_LLDP_REM_PORT_ID),
            _safe_walk(OID_LLDP_REM_SYS_NAME),
        )
        return parse_lldp_rem_rows(loc_desc, rem_chassis, rem_port, rem_name)

    async def probe_host_snmpv3(self, host: str) -> dict[str, Any] | None:
        if not self._v3_dir:
            return None
        d = self._v3_dir
        try:
            sys_descr = _unquote(
                await self._get(
                    "3",
                    d,
                    host,
                    OID_SYS_DESCR,
                    timeout=self.s.snmp_discovery_timeout,
                    retries=0,
                    sem=self._get_disc_sem(),
                )
            )
        except Exception:
            return None
        uptime_sec: int | None = None
        cpu_pct: float | None = None
        mem_used_pct: float | None = None
        try:
            uptime_raw = await self._get("3", d, host, OID_SYS_UPTIME, extra=["-Ot"])
            uptime_sec = _parse_timeticks_sec(uptime_raw)
        except Exception:
            pass
        try:
            cpu_rows = await self._walk("3", d, host, OID_HR_PROCESSOR_LOAD)
            cpu_vals = [v for _, raw in cpu_rows if (v := _parse_int(raw)) is not None]
            if cpu_vals:
                cpu_pct = round(sum(cpu_vals) / len(cpu_vals), 1)
        except Exception:
            pass
        storage: list[dict[str, Any]] = []
        storage_used_pct: float | None = None
        try:
            st_type, st_descr, st_units, st_size, st_used = await asyncio.gather(
                self._walk("3", d, host, OID_HR_STORAGE_TYPE),
                self._walk("3", d, host, OID_HR_STORAGE_DESCR),
                self._walk("3", d, host, OID_HR_STORAGE_ALLOC_UNITS),
                self._walk("3", d, host, OID_HR_STORAGE_SIZE),
                self._walk("3", d, host, OID_HR_STORAGE_USED),
            )
            mem_used_pct, storage, storage_used_pct = _parse_hr_storage(
                st_type, st_descr, st_units, st_size, st_used, linux_mem=True
            )
        except Exception:
            pass
        sensors = await self._probe_sensors("3", d, host)
        # Only probe QNAP volume MIB on hosts that look like QNAP (avoids wasted walks on MikroTik/SwOS/Linux)
        if sensors.get("hdd") is not None or "ts-" in (sys_descr or "").lower() or "qnap" in (sys_descr or "").lower():
            q_vols = await self._probe_qnap_volumes(d, host)
            if q_vols:
                storage = q_vols
                storage_used_pct = max((v["used_pct"] for v in q_vols), default=None)
        out: dict[str, Any] = {
            "sys_descr": sys_descr or None,
            "uptime_sec": uptime_sec,
            "cpu_pct": cpu_pct,
            "mem_used_pct": mem_used_pct,
            "temp_c": sensors["temp_c"],
            "fan_rpm": sensors["fan_rpm"],
        }
        if sensors.get("hdd_temp_c") is not None:
            out["hdd_temp_c"] = sensors["hdd_temp_c"]
        if sensors.get("hdd") is not None:
            out["hdd"] = sensors["hdd"]
        if storage:
            out["storage"] = storage
            out["storage_used_pct"] = storage_used_pct
        return out

    async def _probe_qnap_volumes(self, conf_dir: str, host: str) -> list[dict[str, Any]]:
        async def _safe_rows(oid: str) -> list[tuple[str, str]]:
            try:
                return await self._walk("3", conf_dir, host, oid, use_bulk=False)
            except Exception:
                return []

        descr_r, fs_r, total_r, free_r, status_r = await asyncio.gather(
            _safe_rows(OID_QNAP_VOL_DESCR),
            _safe_rows(OID_QNAP_VOL_FS),
            _safe_rows(OID_QNAP_VOL_TOTAL_KB),
            _safe_rows(OID_QNAP_VOL_FREE_KB),
            _safe_rows(OID_QNAP_VOL_STATUS),
        )
        descr_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in descr_r}
        fs_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in fs_r}
        total_m = {k.rsplit(".", 1)[-1]: _parse_size_kb(v) for k, v in total_r}
        free_m = {k.rsplit(".", 1)[-1]: _parse_size_kb(v) for k, v in free_r}
        status_m = {k.rsplit(".", 1)[-1]: _unquote(v) for k, v in status_r}
        out: list[dict[str, Any]] = []
        for idx in sorted(set(descr_m) & set(total_m), key=lambda x: int(x) if x.isdigit() else 999):
            tot_kb = total_m.get(idx)
            free_kb = free_m.get(idx)
            if tot_kb is None or tot_kb <= 0 or free_kb is None or free_kb < 0:
                continue
            free_kb = min(tot_kb, free_kb)
            used_pct = round(((tot_kb - free_kb) / tot_kb) * 100.0, 1)
            raw_name = (descr_m.get(idx) or "").strip()
            if raw_name.startswith("[") and raw_name.endswith("]"):
                raw_name = raw_name[1:-1].strip()
            item: dict[str, Any] = {
                "name": raw_name or f"Volume {idx}",
                "total_gb": round(tot_kb / (1024.0**2), 2),
                "free_gb": round(free_kb / (1024.0**2), 2),
                "used_pct": used_pct,
            }
            if fs_m.get(idx):
                item["fs"] = fs_m[idx]
            if status_m.get(idx):
                item["status"] = status_m[idx]
            out.append(item)
        return out
