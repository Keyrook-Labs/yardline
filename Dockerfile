# syntax=docker/dockerfile:1

FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    YARDLINE_DB_PATH=/data/yardline.sqlite
WORKDIR /app

# Test tools stay out of the runtime image.
COPY requirements.txt ./
RUN grep -vi '^pytest' requirements.txt > /tmp/runtime.txt \
    && pip install -r /tmp/runtime.txt \
    && rm /tmp/runtime.txt

RUN groupadd --system --gid 10001 yardline \
    && useradd --system --uid 10001 --gid yardline --no-create-home yardline \
    && install -d -o yardline -g yardline -m 0700 /data

COPY server/ ./server/
COPY --from=web /web/dist ./web/dist

# Platform volumes (Fly, for example) mount owned by root. The entrypoint starts
# as root only to hand /data to uid 10001, then drops privileges before running
# the command. With `docker run --user`, it runs the command directly.
ENTRYPOINT ["/bin/sh", "-c", "if [ \"$(id -u)\" = 0 ]; then chown -R 10001:10001 /data && exec setpriv --reuid=10001 --regid=10001 --clear-groups \"$@\"; fi; exec \"$@\"", "entrypoint"]

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.getenv('PORT', '8080') + '/api/health', timeout=4)"]

# One worker: live call state is held in process memory.
CMD ["/bin/sh", "-c", "exec uvicorn server.app:app --host 0.0.0.0 --port \"${PORT:-8080}\" --workers 1 --proxy-headers --forwarded-allow-ips='*'"]
