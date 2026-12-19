from __future__ import annotations

import asyncio
import warnings
from typing import Any

import requests
from requests.auth import HTTPBasicAuth
from urllib3.exceptions import InsecureRequestWarning

from app.config import Settings, normalize_mac


def parse_dhcp_leases(raw_leases: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Map normalized MAC -> { ip, hostname, comment, status }.

    Prioritizes 'bound' leases over other non-conflicting entries, ignores
    'conflict'/'busy' leases, and preserves static leases with non-empty comments.
    """
    result: dict[str, dict[str, Any]] = {}
    for row in raw_leases:
        if not isinstance(row, dict):
            continue
        status = str(row.get("status") or "").strip().lower()
        if status in ("conflict", "busy"):
            continue
        mac = normalize_mac(row.get("mac-address"))
        if not mac:
            continue
        comment = str(row.get("comment") or "").strip() or None
        hostname = str(row.get("host-name") or "").strip() or None
        ip = str(row.get("address") or "").strip() or None

        existing = result.get(mac)
        if existing is None:
            if status == "bound" or comment:
                result[mac] = {"ip": ip, "hostname": hostname, "comment": comment, "status": status}
        elif status == "bound" and existing.get("status") != "bound":
            result[mac] = {
                "ip": ip or existing.get("ip"),
                "hostname": hostname or existing.get("hostname"),
                "comment": comment or existing.get("comment"),
                "status": status,
            }
        elif status == "bound" and existing.get("status") == "bound":
            if comment and not existing.get("comment"):
                existing["comment"] = comment
            if hostname and not existing.get("hostname"):
                existing["hostname"] = hostname
    return result


def _collect_dhcp_sync(settings: Settings) -> dict[str, dict[str, Any]]:
    url = f"{settings.router_rest_url}/rest/ip/dhcp-server/lease"
    params = {".proplist": "address,mac-address,host-name,comment,status"}
    verify = settings.router_rest_verify_tls
    timeout = (3, settings.router_rest_timeout)
    with warnings.catch_warnings():
        if not verify:
            warnings.simplefilter("ignore", InsecureRequestWarning)
        resp = requests.get(
            url,
            params=params,
            auth=HTTPBasicAuth(settings.router_rest_user, settings.router_rest_pass),
            verify=verify,
            timeout=timeout,
        )
    resp.raise_for_status()
    data = resp.json()
    return parse_dhcp_leases(data if isinstance(data, list) else [])


async def collect_dhcp_leases(settings: Settings) -> dict[str, dict[str, Any]]:
    return await asyncio.to_thread(_collect_dhcp_sync, settings)
