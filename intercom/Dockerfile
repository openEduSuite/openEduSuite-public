# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2024-2025 Univention GmbH
# SPDX-FileCopyrightText: 2026 openEDU Team
#
# openEDU fork — standard Node.js base image (no Univention UCS dependency).
#
# 2026-11-29 hardening pass (same policy as collab-dashboard, see docs):
#   * node:20-alpine reached upstream EOL in 2026-04 -> node:22-alpine
#     (all 112 jest tests verified green on Node 22 before the bump)
#   * `apk upgrade` after install: ship the distro's current OpenSSL/libssl/
#     busybox, don't wait for the next base-image rebuild (libxml2 lesson of
#     2026-11-28: unfixed findings are cheap to clear at build time)
#   * `--frozen-lockfile`: CI must never silently drift from yarn.lock
#   * the jest suite runs INSIDE the image build (test stage) — the shipped
#     image is built from a verified tree; final cannot complete if tests fail
#     (buildkit only sequences stages through COPY --from dependencies)

FROM node:22-alpine AS base

RUN apk upgrade --no-cache && \
    rm -rf /var/cache/apk/*

WORKDIR /app

###############################################################################
FROM base AS deps

COPY package.json yarn.lock /app/
RUN yarnpkg install --frozen-lockfile

###############################################################################
FROM deps AS test

COPY . /app/
RUN NODE_ENV=test yarnpkg jest --config jest.config.js --ci --forceExit && \
    echo "jest ok" > /test-ok

###############################################################################
FROM base AS prod

COPY package.json yarn.lock /app/
RUN yarnpkg install --frozen-lockfile --production

###############################################################################
FROM base AS dev

COPY package.json yarn.lock /app/
RUN yarnpkg install --frozen-lockfile
COPY . /app/

EXPOSE 8008

ENV NODE_ENV=development
CMD ["node", "app.js"]

###############################################################################
FROM base AS final

# node_modules from the production install (no dev deps, no lockfile drift)
COPY --from=prod /app/node_modules /app/node_modules
COPY . /app/
# Build-time gate: this COPY fails the build unless the test stage succeeded.
COPY --from=test /test-ok /app/.test-ok

RUN apk del curl 2>/dev/null || true && \
    rm -rf /var/cache/apk/* /tmp/*

EXPOSE 8008

RUN adduser -D app
USER app

HEALTHCHECK --interval=60s --timeout=10s --start-period=10s \
    CMD wget --no-verbose --tries=1 --spider http://localhost:8008/health || exit 1

CMD ["node", "app.js"]
