import uvicorn

from app.config import load_settings


def main() -> None:
    s = load_settings()
    uvicorn.run(
        "app.main:app",
        host=s.bind_host,
        port=s.port,
        log_level=s.log_level.lower(),
        proxy_headers=False,
    )


if __name__ == "__main__":
    main()
