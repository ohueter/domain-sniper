FROM oven/bun:1.3.3-slim

# whois needs /etc/services from netbase
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates dnsutils netbase whois \
  && rm -rf /var/lib/apt/lists/* \
  && echo '\.co$ whois.registry.co' > /etc/whois.conf # Debian still has the old server

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src

# The "domsniper" command, and the data folder, which must belong to the user the app runs as
RUN printf '#!/bin/sh\nexec bun /app/src/index.tsx "$@"\n' > /usr/local/bin/domsniper \
  && chmod +x /usr/local/bin/domsniper \
  && mkdir /home/bun/.domain-sniper \
  && chown bun:bun /home/bun/.domain-sniper

USER bun
VOLUME /home/bun/.domain-sniper
CMD ["domsniper", "snipe", "run"]
