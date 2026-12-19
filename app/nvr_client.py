from __future__ import annotations

import asyncio
import warnings
import xml.etree.ElementTree as ET
from typing import Any

import requests
from requests.auth import HTTPDigestAuth
from urllib3.exceptions import InsecureRequestWarning

from app.config import Settings


def _strip_ns(tag: str) -> str:
    return tag.split("}", 1)[1] if "}" in tag else tag


def _find_text(elem: ET.Element, *path: str) -> str | None:
    cur: ET.Element | None = elem
    for name in path:
        if cur is None:
            return None
        nxt = None
        for child in cur:
            if _strip_ns(child.tag) == name:
                nxt = child
                break
        cur = nxt
    if cur is None or cur.text is None:
        return None
    val = cur.text.strip()
    return val if val != "" else None


def _to_int(val: str | None) -> int | None:
    if val is None:
        return None
    try:
        return int(float(val))
    except ValueError:
        return None


def _sort_key(cam_id: str) -> tuple[int, int | str]:
    return (0, int(cam_id)) if cam_id.isdigit() else (1, cam_id)


def parse_device_info(xml_text: str) -> dict[str, Any]:
    root = ET.fromstring(xml_text)
    return {
        "device_name": _find_text(root, "deviceName"),
        "model": _find_text(root, "model"),
        "firmware_version": _find_text(root, "firmwareVersion"),
    }


def parse_system_status(xml_text: str) -> dict[str, Any]:
    root = ET.fromstring(xml_text)
    uptime_sec = _to_int(_find_text(root, "deviceUpTime"))
    mem_used = _to_int(
        _find_text(root, "MemoryList", "Memory", "memoryUsage")
        or _find_text(root, "Memory", "memoryUsage")
    )
    mem_avail = _to_int(
        _find_text(root, "MemoryList", "Memory", "memoryAvailable")
        or _find_text(root, "Memory", "memoryAvailable")
    )
    mem_pct: float | None = None
    if mem_used is not None and mem_avail is not None:
        total = mem_used + mem_avail
        if total > 0:
            mem_pct = round((mem_used / total) * 100.0, 1)
    return {
        "uptime_sec": uptime_sec,
        "memory_used_mb": mem_used,
        "memory_avail_mb": mem_avail,
        "mem_used_pct": mem_pct,
    }


def parse_storage(xml_text: str) -> dict[str, Any]:
    root = ET.fromstring(xml_text)
    drives: list[dict[str, Any]] = []
    for elem in root.iter():
        if _strip_ns(elem.tag) != "hdd":
            continue
        status_raw = (_find_text(elem, "status") or "unknown").strip().lower()
        drives.append(
            {
                "id": _find_text(elem, "id") or "?",
                "status": status_raw,
                "capacity_mb": _to_int(_find_text(elem, "capacity")),
                "free_mb": _to_int(_find_text(elem, "freeSpace")),
                "property": _find_text(elem, "property"),
            }
        )
    if not drives:
        agg_status = "unknown"
    elif all(d["status"] == "ok" for d in drives):
        agg_status = "ok"
    else:
        agg_status = "degraded"
    cap_vals = [d["capacity_mb"] for d in drives if d["capacity_mb"] is not None]
    free_vals = [d["free_mb"] for d in drives if d["free_mb"] is not None]
    return {
        "status": agg_status,
        "capacity_mb": sum(cap_vals) if cap_vals else None,
        "free_mb": sum(free_vals) if free_vals else None,
        "drives": drives,
    }


def parse_channels(channels_xml: str, status_xml: str) -> list[dict[str, Any]]:
    ch_root = ET.fromstring(channels_xml)
    st_root = ET.fromstring(status_xml)

    online_map: dict[str, bool] = {}
    for elem in st_root.iter():
        if _strip_ns(elem.tag) != "InputProxyChannelStatus":
            continue
        cid = _find_text(elem, "id")
        if cid is not None:
            on_txt = (_find_text(elem, "online") or "").strip().lower()
            online_map[cid] = on_txt == "true"

    cameras: list[dict[str, Any]] = []
    for elem in ch_root.iter():
        if _strip_ns(elem.tag) != "InputProxyChannel":
            continue
        cid = _find_text(elem, "id")
        if cid is None:
            continue
        cameras.append(
            {
                "id": cid,
                "label": f"D{cid}",
                "name": _find_text(elem, "name") or f"Camera {cid}",
                "ip": _find_text(elem, "sourceInputPortDescriptor", "ipAddress"),
                "protocol": _find_text(elem, "sourceInputPortDescriptor", "proxyProtocol"),
                "port": _to_int(_find_text(elem, "sourceInputPortDescriptor", "managePortNo")),
                "online": online_map.get(cid, False),
            }
        )

    cameras.sort(key=lambda c: _sort_key(c["id"]))
    return cameras


def parse_smart_status(xml_text: str) -> dict[str, Any]:
    root = ET.fromstring(xml_text)
    temp_c = _to_int(_find_text(root, "temprature") or _find_text(root, "temperature"))
    power_on_days = _to_int(_find_text(root, "powerOnDay"))
    self_eval = (_find_text(root, "selfEvaluaingStatus") or _find_text(root, "selfEvaluatingStatus") or "").strip().lower() or None
    all_eval = (_find_text(root, "allEvaluaingStatus") or _find_text(root, "allEvaluatingStatus") or "").strip().lower() or None

    power_on_hours: int | None = None
    reallocated_sectors: int | None = None
    for elem in root.iter():
        if _strip_ns(elem.tag) != "TestResult":
            continue
        attr_id = _find_text(elem, "attributeID")
        raw_val = _to_int(_find_text(elem, "rawValue"))
        if attr_id == "5" and raw_val is not None:
            reallocated_sectors = raw_val
        elif attr_id == "9" and raw_val is not None:
            power_on_hours = raw_val

    return {
        "temp_c": temp_c,
        "power_on_days": power_on_days,
        "power_on_hours": power_on_hours,
        "smart_status": self_eval or all_eval,
        "reallocated_sectors": reallocated_sectors,
    }


def _collect_nvr_sync(settings: Settings) -> dict[str, Any]:
    host = settings.nvr_host.strip().rstrip("/")
    base = host if host.startswith(("http://", "https://")) else f"https://{host}"
    timeout = (3, settings.nvr_timeout)
    verify = settings.nvr_isapi_verify_tls

    def _get_xml(session: requests.Session, path: str) -> str:
        with warnings.catch_warnings():
            if not verify:
                warnings.simplefilter("ignore", InsecureRequestWarning)
            resp = session.get(f"{base}{path}", timeout=timeout, verify=verify)
        resp.raise_for_status()
        return resp.text

    with requests.Session() as session:
        session.auth = HTTPDigestAuth(settings.nvr_isapi_user, settings.nvr_isapi_pass)
        # Abort immediately on first ConnectTimeout / ConnectionError
        info_xml = _get_xml(session, "/ISAPI/System/deviceInfo")
        status_xml = _get_xml(session, "/ISAPI/System/status")
        storage_xml = _get_xml(session, "/ISAPI/ContentMgmt/Storage")
        channels_xml = _get_xml(session, "/ISAPI/ContentMgmt/InputProxy/channels")
        ch_status_xml = _get_xml(session, "/ISAPI/ContentMgmt/InputProxy/channels/status")

        info = parse_device_info(info_xml)
        st = parse_system_status(status_xml)
        hdd = parse_storage(storage_xml)
        cameras = parse_channels(channels_xml, ch_status_xml)

        temps: list[int] = []
        for drive in hdd.get("drives", []):
            did = str(drive.get("id") or "")
            if not did.isdigit():
                continue
            try:
                smart_xml = _get_xml(session, f"/ISAPI/ContentMgmt/Storage/hdd/{did}/SMARTTest/status")
                smart = parse_smart_status(smart_xml)
                drive.update(smart)
                if smart.get("temp_c") is not None:
                    temps.append(int(smart["temp_c"]))
            except Exception:
                pass
        if temps:
            hdd["temp_c"] = max(temps)
    online_count = sum(1 for c in cameras if c["online"])
    return {
        **info,
        **st,
        "hdd": hdd,
        "cameras": cameras,
        "cameras_online": online_count,
        "cameras_total": len(cameras),
    }


async def collect_nvr(settings: Settings) -> dict[str, Any]:
    return await asyncio.to_thread(_collect_nvr_sync, settings)
