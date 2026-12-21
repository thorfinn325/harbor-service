# Harbor: JP/KR/US/TW residential exits in one container.
# No secrets baked in: UUID + feed token are generated at every start
# and printed to the deploy logs (SUBSCRIPTION_URL line).
FROM node:22-alpine

ARG CORE_URL=https://github.com/MetaCubeX/mihomo/releases/download/v1.19.33/mihomo-linux-amd64-v1.19.33.gz
ARG CORE_SHA256=132f6f3edf9a65e62f04853aed3358472e0b2b7666daa8419edfa2ddf5bb6323
ARG EDGE_URL=https://github.com/caddyserver/caddy/releases/download/v2.10.2/caddy_2.10.2_linux_amd64.tar.gz
ARG EDGE_SHA256=5c218bc34c9197369263da7e9317a83acdbd80ef45d94dca5eff76e727c67cdd

RUN apk add --no-cache ca-certificates curl \
 && mkdir -p /opt/harbor/bin /app \
 && curl -fsSL "$CORE_URL" -o /tmp/core.gz \
 && echo "$CORE_SHA256  /tmp/core.gz" | sha256sum -c - \
 && gzip -dc /tmp/core.gz > /opt/harbor/bin/core \
 && curl -fsSL "$EDGE_URL" -o /tmp/edge.tar.gz \
 && echo "$EDGE_SHA256  /tmp/edge.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/edge.tar.gz -C /tmp caddy \
 && mv /tmp/caddy /opt/harbor/bin/edge \
 && chmod +x /opt/harbor/bin/core /opt/harbor/bin/edge \
 && rm -f /tmp/core.gz /tmp/edge.tar.gz \
 && apk del curl

WORKDIR /app
COPY app.js /app/app.js

ENV BIN_DIR=/opt/harbor/bin \
    WORKDIR=/tmp/harbor \
    COUNTRIES=JP,KR,US,TW \
    NODE_OPTIONS=--max-old-space-size=96

# Railway injects $PORT; app.js listens on it via Caddy.
CMD ["node", "/app/app.js"]
