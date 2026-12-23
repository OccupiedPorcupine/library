# syntax=docker/dockerfile:1
# Optional converter sidecar (#15): Calibre's ebook-convert behind a tiny HTTP wrapper (server.py).
# It only ever gets the bytes of the book it converts; give it no volumes and no internet (see
# docker-compose.yml, profile "converter", and docs/conversion.md).
FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends calibre python3 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home --home-dir /tmp converter
COPY server.py /app/server.py
USER 10001
ENV PORT=8080 \
    HOME=/tmp \
    QT_QPA_PLATFORM=offscreen \
    PYTHONUNBUFFERED=1
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4)"
CMD ["python3", "/app/server.py"]
