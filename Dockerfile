FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends snmp \
    && rm -rf /var/lib/apt/lists/*

ENV MIBS="" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app/ ./app/
RUN mkdir -p /app/data && chown -R 1000:1000 /app

EXPOSE 8010

CMD ["sh", "-c", "exec uvicorn app.main:app --host ${BRIDGE_BIND_HOST:-192.168.88.210} --port ${BRIDGE_PORT:-8010}"]
