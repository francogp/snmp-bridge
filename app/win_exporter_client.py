from __future__ import annotations

import asyncio
import re
import time
from typing import Any

import requests

WIN_TIMEOUT = (1.5, 3.0)
WIN_BACKOFF_SEC = 300.0
MAX_RESPONSE_BYTES = 1_048_576

_LINE_RE = re.compile(r'^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)')
_LABEL_RE = re.compile(r'([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"')


def _parse_labels(raw: str | None) -> dict[str, str]:
    if not raw:
        return {}
    return {m.group(1): m.group(2) for m in _LABEL_RE.finditer(raw)}


def _valid_temp(val: float) -> bool:
    return 1.0 <= val <= 115.0


def fetch_metrics_text(url: str) -> str:
    with requests.Session() as session:
        session.trust_env = False
        with session.get(
            url,
            timeout=WIN_TIMEOUT,
            allow_redirects=False,
            stream=True,
            headers={"Accept-Encoding": "gzip"},
        ) as resp:
            if resp.status_code != 200:
                raise RuntimeError(f"HTTP {resp.status_code}")
            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_content(chunk_size=16384):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_RESPONSE_BYTES:
                    raise RuntimeError("Response exceeds MAX_RESPONSE_BYTES")
                chunks.append(chunk)
            return b"".join(chunks).decode("utf-8", errors="replace")


async def probe_windows_endpoint(ip: str, port: int) -> str | None:
    url = f"http://{ip}:{port}/metrics"
    try:
        return await asyncio.to_thread(fetch_metrics_text, url)
    except Exception:
        return None


def parse_windows_exporter_metrics(text: str, now_ts: float | None = None) -> dict[str, Any]:
    idle_sec = 0.0
    total_sec = 0.0
    has_cpu = False
    mem_total: float | None = None
    mem_avail: float | None = None
    boot_ts: float | None = None
    sys_descr: str | None = None
    tz_hp_temps: list[float] = []
    tz_k_temps: list[float] = []
    disk_size: dict[str, float] = {}
    disk_free: dict[str, float] = {}

    for raw in text.splitlines():
        if not raw or raw.startswith("#"):
            continue
        m = _LINE_RE.match(raw)
        if not m:
            continue
        name, label_raw, val_s = m.group(1), m.group(2), m.group(3)
        try:
            val = float(val_s)
        except ValueError:
            continue

        if name in ("windows_cpu_time_seconds_total", "windows_cpu_time_total"):
            labels = _parse_labels(label_raw)
            has_cpu = True
            total_sec += val
            if labels.get("mode") == "idle":
                idle_sec += val
        elif name == "windows_memory_physical_total_bytes":
            mem_total = val
        elif name == "windows_memory_available_bytes":
            mem_avail = val
        elif name in ("windows_system_boot_time_timestamp", "windows_system_boot_time_timestamp_seconds"):
            boot_ts = val
        elif name == "windows_os_info":
            labels = _parse_labels(label_raw)
            prod = labels.get("product")
            ver = labels.get("version")
            if prod and ver:
                sys_descr = f"{prod} ({ver})"
            elif prod:
                sys_descr = prod
        elif name == "windows_thermalzone_high_precision_temperature":
            c = (val / 10.0) - 273.15
            if _valid_temp(c):
                tz_hp_temps.append(round(c, 1))
        elif name == "windows_thermalzone_temperature_kelvin":
            c = val - 273.15
            if _valid_temp(c):
                tz_k_temps.append(round(c, 1))
        elif name in ("windows_logical_disk_size_bytes", "windows_logical_disk_free_bytes"):
            labels = _parse_labels(label_raw)
            vol = (labels.get("volume") or "").strip().upper()
            if re.fullmatch(r"[A-Z]:", vol) and val >= 0:
                if name == "windows_logical_disk_size_bytes":
                    disk_size[vol] = val
                else:
                    disk_free[vol] = val

    mem_used_pct: float | None = None
    if mem_total and mem_total > 0 and mem_avail is not None:
        used = max(0.0, mem_total - mem_avail)
        mem_used_pct = round((used / mem_total) * 100.0, 1)

    uptime_sec: int | None = None
    ref_ts = now_ts if now_ts is not None else time.time()
    if boot_ts is not None and 0 < boot_ts <= ref_ts:
        uptime_sec = int(ref_ts - boot_ts)

    temp_c: float | None = None
    if tz_hp_temps:
        temp_c = max(tz_hp_temps)
    elif tz_k_temps:
        temp_c = max(tz_k_temps)

    storage: list[dict[str, Any]] = []
    for vol in sorted(disk_size):
        tot = disk_size[vol]
        free = disk_free.get(vol)
        if tot <= 0 or free is None:
            continue
        free = min(tot, max(0.0, free))
        used_pct = round(((tot - free) / tot) * 100.0, 1)
        storage.append(
            {
                "name": vol,
                "total_gb": round(tot / (1024.0**3), 2),
                "free_gb": round(free / (1024.0**3), 2),
                "used_pct": used_pct,
            }
        )
    storage_used_pct = max((d["used_pct"] for d in storage), default=None)

    return {
        "idle_sec": idle_sec if has_cpu else None,
        "total_sec": total_sec if has_cpu else None,
        "mem_used_pct": mem_used_pct,
        "uptime_sec": uptime_sec,
        "sys_descr": sys_descr,
        "temp_c": temp_c,
        "storage": storage or None,
        "storage_used_pct": storage_used_pct,
    }


def compute_cpu_delta_pct(
    prev: tuple[float, float] | None,
    idle_sec: float | None,
    total_sec: float | None,
) -> float | None:
    if prev is None or idle_sec is None or total_sec is None:
        return None
    prev_idle, prev_total = prev
    d_idle = idle_sec - prev_idle
    d_total = total_sec - prev_total
    if d_total <= 0 or d_idle < 0:
        return None
    pct = (1.0 - (d_idle / d_total)) * 100.0
    return round(max(0.0, min(100.0, pct)), 1)


def parse_hardware_exporter_metrics(text: str) -> dict[str, Any]:
    cpu_pkg_temps: list[float] = []
    cpu_core_temps: list[float] = []
    other_temps: list[float] = []
    hdd_temps: list[float] = []
    fan_rpms: list[int] = []

    for raw in text.splitlines():
        if not raw or raw.startswith("#"):
            continue
        m = _LINE_RE.match(raw)
        if not m:
            continue
        name, _label_raw, val_s = m.group(1), m.group(2), m.group(3)
        nl = name.lower()
        try:
            val = float(val_s)
        except ValueError:
            continue

        if "temp" in nl:
            if any(skip in nl for skip in ("tjmax", "warning_temp", "critical_temp", "temp_time")):
                continue
            if not _valid_temp(val):
                continue
            if "cpu_package" in nl:
                cpu_pkg_temps.append(val)
            elif "core_max" in nl or "cpu_core" in nl:
                cpu_core_temps.append(val)
            elif "smart_temperature" in nl or "storage_temperature_composite" in nl:
                hdd_temps.append(val)
            elif "gpu_core" in nl:
                other_temps.append(val)
        elif ("fan" in nl and "control" not in nl) or nl.endswith("_rpm"):
            if 0 < val <= 20000:
                fan_rpms.append(int(round(val)))

    temp_c: float | None = None
    if cpu_pkg_temps:
        temp_c = round(max(cpu_pkg_temps), 1)
    elif cpu_core_temps:
        temp_c = round(max(cpu_core_temps), 1)
    elif other_temps:
        temp_c = round(max(other_temps), 1)

    return {
        "temp_c": temp_c,
        "hdd_temp_c": round(max(hdd_temps), 1) if hdd_temps else None,
        "fan_rpm": max(fan_rpms) if fan_rpms else None,
    }
