from __future__ import annotations

import ipaddress
import os
import re
from dataclasses import dataclass

PLACEHOLDER_KEYS = {"", "<generar-token-hex-32-obligatorio>", "change-me", "changeme"}


def _bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int, min_val: int = 1) -> int:
    raw = os.getenv(name)
    val = int(raw.strip()) if raw and raw.strip() else default
    if val < min_val:
        raise ValueError(f"{name} must be >= {min_val}, got {val}")
    return val


def _str(name: str, default: str = "") -> str:
    raw = os.getenv(name)
    return raw.strip() if raw is not None else default


def parse_snmp_port_overrides(raw: str) -> tuple[tuple[str, int], ...]:
    """Parse comma-separated host:port overrides (IPv4, hostname, or [IPv6]:port)."""
    items: dict[str, int] = {}
    for part in (raw or "").split(","):
        tok = part.strip()
        if not tok:
            continue
        if tok.startswith("["):
            m = re.match(r"^\[([^\]]+)\]:(\d+)$", tok)
            if not m:
                raise ValueError(f"Invalid SNMP_PORT_OVERRIDES entry: {tok!r}")
            host, port_s = m.group(1).strip(), m.group(2)
        else:
            if tok.count(":") != 1:
                raise ValueError(f"Invalid SNMP_PORT_OVERRIDES entry: {tok!r}")
            host, port_s = tok.split(":", 1)
            host = host.strip()
        port = int(port_s)
        if not host or not (1 <= port <= 65535):
            raise ValueError(f"Invalid SNMP_PORT_OVERRIDES entry (port 1-65535): {tok!r}")
        items[host.lower()] = port
    return tuple(sorted(items.items()))


def normalize_mac(raw: str | None) -> str | None:
    if not raw:
        return None
    s = raw.strip().strip('"')
    if s.startswith("Hex-STRING:"):
        s = s[len("Hex-STRING:"):].strip()
    hex_chars = re.sub(r"[^0-9A-Fa-f]", "", s)
    if len(hex_chars) != 12:
        return None
    if hex_chars == "000000000000":
        return None
    return ":".join(hex_chars[i : i + 2].upper() for i in range(0, 12, 2))


@dataclass(frozen=True)
class Settings:
    bind_host: str
    port: int
    api_key: str
    lan_cidr: ipaddress.IPv4Network | ipaddress.IPv6Network
    allowed_cidrs: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]
    frame_ancestors: str
    rdns_enabled: bool
    log_level: str

    snmp_metrics_interval: int
    snmp_topo_interval: int
    tplink_poll_interval: int
    topology_ui_refresh: int

    snmp_timeout: int
    snmp_retries: int
    snmp_bulk_max_rep: int
    switch_use_getbulk: bool

    db_path: str
    retention_days: int
    db_cleanup_interval: int

    router_enabled: bool
    router_name: str
    router_host: str
    router_snmp_user: str
    router_snmp_auth_proto: str
    router_snmp_auth_pass: str
    router_snmp_priv_proto: str
    router_snmp_priv_pass: str

    switch_enabled: bool
    switch_name: str
    switch_host: str
    switch_snmp_community: str

    tplink_enabled: bool
    tplink_host: str
    tplink_password: str
    tplink_timeout: int
    tplink_backoff: int
    tplink_stale_ttl: int

    nvr_enabled: bool
    nvr_host: str
    nvr_poll_interval: int
    nvr_timeout: int
    nvr_isapi_user: str
    nvr_isapi_pass: str
    nvr_isapi_verify_tls: bool

    router_rest_enabled: bool
    router_rest_url: str
    router_rest_user: str
    router_rest_pass: str
    router_rest_verify_tls: bool
    router_rest_timeout: int

    win_exporter_enabled: bool
    win_exporter_port: int
    hw_exporter_port: int

    lan_cidrs: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = ()
    site_name: str = "Homelab"
    snmp_discovery_enabled: bool = True
    snmp_discovery_interval: int = 300
    snmp_discovery_concurrency: int = 8
    snmp_discovery_timeout: int = 2
    snmp_poll_concurrency: int = 8
    oui_lookup_enabled: bool = True
    oui_cache_ttl_days: int = 30
    oui_source_url: str = "https://standards-oui.ieee.org/oui/oui.txt"
    oui_fetch_timeout: int = 15
    snmp_default_port: int = 161
    snmp_port_overrides: tuple[tuple[str, int], ...] = ()

    @property
    def effective_lan_cidrs(self) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
        return self.lan_cidrs if self.lan_cidrs else (self.lan_cidr,)

    def snmp_port_for(self, host: str) -> int:
        key = (host or "").strip().strip("[]").lower()
        for h, p in self.snmp_port_overrides:
            if h == key:
                return p
        return self.snmp_default_port

    @property
    def has_v3_creds(self) -> bool:
        return bool(self.router_snmp_user and self.router_snmp_auth_pass and self.router_snmp_priv_pass)

    @property
    def has_v2_creds(self) -> bool:
        return bool(self.switch_snmp_community)


def load_settings() -> Settings:
    api_key = _str("BRIDGE_API_KEY")
    if api_key.lower() in PLACEHOLDER_KEYS:
        raise RuntimeError("BRIDGE_API_KEY must be set to a strong non-placeholder value in .env")

    lan_cidr_raw = _str("LAN_CIDR", "192.168.1.0/24")
    lan_cidrs_raw = _str("LAN_CIDRS")
    if lan_cidrs_raw:
        lan_cidrs = tuple(
            ipaddress.ip_network(item.strip(), strict=False)
            for item in lan_cidrs_raw.split(",")
            if item.strip()
        )
        lan_cidr = lan_cidrs[0]
    else:
        lan_cidr = ipaddress.ip_network(lan_cidr_raw, strict=False)
        lan_cidrs = (lan_cidr,)

    default_allowed = ",".join([*(str(n) for n in lan_cidrs), "127.0.0.1/32"])
    raw_cidrs = _str("ALLOWED_CIDRS", default_allowed)
    cidrs = tuple(
        ipaddress.ip_network(item.strip(), strict=False)
        for item in raw_cidrs.split(",")
        if item.strip()
    )

    router_enabled = _bool("ROUTER_ENABLED", True)
    router_snmp_user = _str("ROUTER_SNMP_USER")
    router_snmp_auth_pass = _str("ROUTER_SNMP_AUTH_PASS")
    router_snmp_priv_pass = _str("ROUTER_SNMP_PRIV_PASS")
    if router_enabled and not (router_snmp_user and router_snmp_auth_pass and router_snmp_priv_pass):
        raise RuntimeError("ROUTER_ENABLED=true requires ROUTER_SNMP_USER, ROUTER_SNMP_AUTH_PASS, ROUTER_SNMP_PRIV_PASS")

    switch_enabled = _bool("SWITCH_ENABLED", True)
    switch_snmp_community = _str("SWITCH_SNMP_COMMUNITY")
    if switch_enabled and not switch_snmp_community:
        raise RuntimeError("SWITCH_ENABLED=true requires SWITCH_SNMP_COMMUNITY")

    tplink_enabled = _bool("TPLINK_ENABLED", False)
    tplink_host = _str("TPLINK_HOST")
    tplink_password = _str("TPLINK_PASSWORD")
    if tplink_enabled and not (tplink_host and tplink_password):
        raise RuntimeError("TPLINK_ENABLED=true requires TPLINK_HOST, TPLINK_PASSWORD")

    nvr_enabled = _bool("NVR_ENABLED", False)
    nvr_host = _str("NVR_HOST")
    nvr_isapi_user = _str("NVR_ISAPI_USER")
    nvr_isapi_pass = _str("NVR_ISAPI_PASS")
    if nvr_enabled and not (nvr_host and nvr_isapi_user and nvr_isapi_pass):
        raise RuntimeError("NVR_ENABLED=true requires NVR_HOST, NVR_ISAPI_USER, NVR_ISAPI_PASS")

    router_rest_enabled = _bool("ROUTER_REST_ENABLED", False)
    router_rest_url = _str("ROUTER_REST_URL", "https://192.168.1.1").rstrip("/")
    router_rest_user = _str("ROUTER_REST_USER")
    router_rest_pass = _str("ROUTER_REST_PASS")
    if router_rest_enabled and not (router_rest_url and router_rest_user and router_rest_pass):
        raise RuntimeError("ROUTER_REST_ENABLED=true requires ROUTER_REST_URL, ROUTER_REST_USER, ROUTER_REST_PASS")

    return Settings(
        bind_host=_str("BRIDGE_BIND_HOST", "127.0.0.1"),
        port=_int("BRIDGE_PORT", 8010, min_val=1),
        api_key=api_key,
        lan_cidr=lan_cidr,
        allowed_cidrs=cidrs,
        frame_ancestors=_str("FRAME_ANCESTORS", "http://127.0.0.1:8080"),
        rdns_enabled=_bool("RDNS_ENABLED", False),
        log_level=_str("LOG_LEVEL", "INFO").upper(),
        snmp_metrics_interval=_int("SNMP_METRICS_INTERVAL_SECONDS", 30, min_val=5),
        snmp_topo_interval=_int("SNMP_TOPO_INTERVAL_SECONDS", 180, min_val=30),
        tplink_poll_interval=_int("TPLINK_POLL_INTERVAL_SECONDS", 60, min_val=15),
        topology_ui_refresh=_int("TOPOLOGY_UI_REFRESH_SECONDS", 30, min_val=5),
        snmp_timeout=_int("SNMP_TIMEOUT_SECONDS", 5, min_val=1),
        snmp_retries=_int("SNMP_RETRIES", 1, min_val=0),
        snmp_bulk_max_rep=_int("SNMP_BULK_MAX_REPETITIONS", 15, min_val=1),
        switch_use_getbulk=_bool("SWITCH_USE_GETBULK", True),
        db_path=_str("DB_PATH", "/app/data/metrics.db"),
        retention_days=_int("RETENTION_DAYS", 7, min_val=1),
        db_cleanup_interval=_int("DB_CLEANUP_INTERVAL_SECONDS", 3600, min_val=60),
        router_enabled=router_enabled,
        router_name=_str("ROUTER_NAME", "Router"),
        router_host=_str("ROUTER_HOST", ""),
        router_snmp_user=router_snmp_user,
        router_snmp_auth_proto=_str("ROUTER_SNMP_AUTH_PROTO", "SHA"),
        router_snmp_auth_pass=router_snmp_auth_pass,
        router_snmp_priv_proto=_str("ROUTER_SNMP_PRIV_PROTO", "AES"),
        router_snmp_priv_pass=router_snmp_priv_pass,
        switch_enabled=switch_enabled,
        switch_name=_str("SWITCH_NAME", "Switch"),
        switch_host=_str("SWITCH_HOST", ""),
        switch_snmp_community=switch_snmp_community,
        tplink_enabled=tplink_enabled,
        tplink_host=tplink_host,
        tplink_password=tplink_password,
        tplink_timeout=_int("TPLINK_TIMEOUT_SECONDS", 10, min_val=2),
        tplink_backoff=_int("TPLINK_BACKOFF_SECONDS", 120, min_val=10),
        tplink_stale_ttl=_int("TPLINK_STALE_TTL_SECONDS", 300, min_val=30),
        nvr_enabled=nvr_enabled,
        nvr_host=nvr_host,
        nvr_poll_interval=_int("NVR_POLL_INTERVAL_SECONDS", 300, min_val=30),
        nvr_timeout=_int("NVR_TIMEOUT_SECONDS", 5, min_val=1),
        nvr_isapi_user=nvr_isapi_user,
        nvr_isapi_pass=nvr_isapi_pass,
        nvr_isapi_verify_tls=_bool("NVR_ISAPI_VERIFY_TLS", False),
        router_rest_enabled=router_rest_enabled,
        router_rest_url=router_rest_url,
        router_rest_user=router_rest_user,
        router_rest_pass=router_rest_pass,
        router_rest_verify_tls=_bool("ROUTER_REST_VERIFY_TLS", False),
        router_rest_timeout=_int("ROUTER_REST_TIMEOUT_SECONDS", 5, min_val=1),
        win_exporter_enabled=_bool("WIN_EXPORTER_ENABLED", True),
        win_exporter_port=_int("WIN_EXPORTER_PORT", 9182, min_val=1),
        hw_exporter_port=_int("HW_EXPORTER_PORT", 9888, min_val=1),
        lan_cidrs=lan_cidrs,
        site_name=_str("SITE_NAME", "Homelab") or "Homelab",
        snmp_discovery_enabled=_bool("SNMP_DISCOVERY_ENABLED", True),
        snmp_discovery_interval=_int("SNMP_DISCOVERY_INTERVAL_SECONDS", 300, min_val=60),
        snmp_discovery_concurrency=_int("SNMP_DISCOVERY_CONCURRENCY", 8, min_val=1),
        snmp_discovery_timeout=_int("SNMP_DISCOVERY_TIMEOUT_SECONDS", 2, min_val=1),
        snmp_poll_concurrency=_int("SNMP_POLL_CONCURRENCY", 8, min_val=1),
        oui_lookup_enabled=_bool("OUI_LOOKUP_ENABLED", True),
        oui_cache_ttl_days=_int("OUI_CACHE_TTL_DAYS", 30, min_val=1),
        oui_source_url=_str("OUI_SOURCE_URL", "https://standards-oui.ieee.org/oui/oui.txt") or "https://standards-oui.ieee.org/oui/oui.txt",
        oui_fetch_timeout=_int("OUI_FETCH_TIMEOUT_SECONDS", 15, min_val=3),
        snmp_default_port=_int("SNMP_DEFAULT_PORT", 161, min_val=1),
        snmp_port_overrides=parse_snmp_port_overrides(_str("SNMP_PORT_OVERRIDES", "")),
    )
