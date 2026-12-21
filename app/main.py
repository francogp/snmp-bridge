from __future__ import annotations

import html
import hmac
import ipaddress
import logging
import os
from contextlib import asynccontextmanager
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel

from app.config import load_settings
from app.db import MetricsDB
from app.poller import BridgeState
from app.snmp_client import SnmpClient
from app.tplink_client import TplinkClient

settings = load_settings()
logging.basicConfig(
    level=getattr(logging, settings.log_level, logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)

db = MetricsDB(settings.db_path, settings.retention_days)
snmp_client = SnmpClient(settings)
tplink_client = TplinkClient(settings)
state = BridgeState(settings, db, snmp_client, tplink_client)

STATIC_HTML_PATH = os.path.join(os.path.dirname(__file__), "static", "topology.html")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if settings.nvr_enabled and not settings.nvr_isapi_verify_tls:
        logging.getLogger("snmp_bridge").warning("NVR_ISAPI_VERIFY_TLS=false (self-signed cert accepted)")
    if settings.router_rest_enabled and not settings.router_rest_verify_tls:
        logging.getLogger("snmp_bridge").warning("ROUTER_REST_VERIFY_TLS=false (self-signed cert accepted)")
    db.open()
    snmp_client.setup()
    state.start()
    try:
        yield
    finally:
        await state.stop()
        tplink_client.shutdown()
        snmp_client.cleanup()
        db.close()


app = FastAPI(title="Homelab SNMP + EasyMesh Bridge", lifespan=lifespan)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    if request.url.path.startswith("/topology"):
        resp.headers["Content-Security-Policy"] = f"frame-ancestors 'self' {settings.frame_ancestors}"
    return resp


def require_api_key(x_api_key: str | None = Header(default=None, alias="X-API-Key")) -> None:
    if not x_api_key or not hmac.compare_digest(x_api_key, settings.api_key):
        raise HTTPException(status_code=401, detail="Invalid or missing X-API-Key")


def require_lan_cidr(request: Request) -> None:
    client_host = request.client.host if request.client else ""
    try:
        ip = ipaddress.ip_address(client_host)
    except ValueError:
        raise HTTPException(status_code=403, detail="Forbidden")
    if not any(ip in net for net in settings.allowed_cidrs):
        raise HTTPException(status_code=403, detail="Forbidden")


@app.get("/health")
async def health() -> dict[str, Any]:
    return state.get_health()


@app.get("/api/router", dependencies=[Depends(require_api_key)])
async def api_router() -> dict[str, Any]:
    return state.get_router_payload()


@app.get("/api/switch", dependencies=[Depends(require_api_key)])
async def api_switch() -> dict[str, Any]:
    return state.get_switch_payload()


@app.get("/api/routers", dependencies=[Depends(require_api_key)])
async def api_routers() -> dict[str, Any]:
    return state.get_routers_payload()


@app.get("/api/switches", dependencies=[Depends(require_api_key)])
async def api_switches() -> dict[str, Any]:
    return state.get_switches_payload()


@app.get("/api/wifi", dependencies=[Depends(require_api_key)])
async def api_wifi() -> dict[str, Any]:
    return state.get_wifi_payload()


@app.get("/api/nvr", dependencies=[Depends(require_api_key)])
async def api_nvr() -> dict[str, Any]:
    return state.get_nvr_payload()


@app.get("/api/topology", dependencies=[Depends(require_api_key)])
async def api_topology() -> dict[str, Any]:
    return state.get_topology_payload()


def _format_history_payload(hist: dict[str, Any]) -> dict[str, Any]:
    labels = state.get_switch_port_labels()
    raw_ports = hist.get("switch_ports", {})
    if labels:
        hist["switch_ports"] = {labels[k]: v for k, v in raw_ports.items() if k in labels}
    else:
        hist["switch_ports"] = raw_ports
    hist["switch_name"] = state.switch_live_name or state.s.switch_name
    return hist


@app.get("/api/history", dependencies=[Depends(require_api_key)])
async def api_history(hours: int = Query(default=24, ge=1, le=settings.retention_days * 24)) -> dict[str, Any]:
    hist = await db.get_history(hours, state.detected_wan_ifaces())
    return _format_history_payload(hist)


@app.get("/topology", response_class=HTMLResponse, dependencies=[Depends(require_lan_cidr)])
async def topology_page() -> HTMLResponse:
    with open(STATIC_HTML_PATH, "r", encoding="utf-8") as f:
        page_html = f.read()
    page_html = page_html.replace("__UI_REFRESH_SECONDS__", str(settings.topology_ui_refresh))
    page_html = page_html.replace("__SITE_NAME__", html.escape(settings.site_name, quote=True))
    return HTMLResponse(content=page_html)


@app.get("/topology/data", dependencies=[Depends(require_lan_cidr)])
async def topology_data(request: Request) -> Response:
    inm = request.headers.get("if-none-match")
    if inm and inm == state.topology_etag:
        return Response(status_code=304, headers={"ETag": state.topology_etag})
    return JSONResponse(content=state.get_topology_payload(), headers={"ETag": state.topology_etag})


@app.post("/topology/refresh", dependencies=[Depends(require_lan_cidr)])
async def topology_refresh() -> JSONResponse:
    result = await state.force_refresh()
    payload = {**result, "topology": state.get_topology_payload()}
    return JSONResponse(content=payload, headers={"ETag": state.topology_etag})


class TopologyPrefsPayload(BaseModel):
    expand_all_hosts: bool = False


@app.get("/topology/prefs", dependencies=[Depends(require_lan_cidr)])
async def get_topology_prefs() -> dict[str, Any]:
    raw = await db.get_meta("ui_expand_all_hosts", "0")
    return {"expand_all_hosts": str(raw).strip().lower() in {"1", "true", "yes"}}


@app.put("/topology/prefs", dependencies=[Depends(require_lan_cidr)])
async def set_topology_prefs(payload: TopologyPrefsPayload) -> dict[str, Any]:
    await db.set_meta("ui_expand_all_hosts", "1" if payload.expand_all_hosts else "0")
    return {"expand_all_hosts": bool(payload.expand_all_hosts)}


@app.get("/topology/history", dependencies=[Depends(require_lan_cidr)])
async def topology_history(hours: int = Query(default=24, ge=1, le=settings.retention_days * 24)) -> dict[str, Any]:
    hist = await db.get_history(hours, state.detected_wan_ifaces())
    return _format_history_payload(hist)
