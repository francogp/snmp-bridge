import os
import sys
import urllib.request


def main() -> int:
    host = os.getenv("BRIDGE_BIND_HOST", "127.0.0.1").strip() or "127.0.0.1"
    if host in {"0.0.0.0", "::", "[::]"}:
        host = "127.0.0.1"
    port = os.getenv("BRIDGE_PORT", "8010").strip() or "8010"
    url = f"http://{host}:{port}/health"
    try:
        with urllib.request.urlopen(url, timeout=3) as resp:
            if 200 <= resp.status < 300:
                resp.read()
                return 0
            return 1
    except Exception as exc:
        print(f"healthcheck failed for {url}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
