# syntax=docker/dockerfile:1

ARG SS_VERSION=26.12.10
FROM node:26-bookworm-slim AS dependency-base

WORKDIR /app

FROM alpine:3.25 AS tcp-rtt-probe-build

RUN apk add --no-cache build-base linux-headers
COPY server/native/tcp-rtt-probe.c /src/tcp-rtt-probe.c
RUN cc -static -Os -s -Wall -Wextra -Werror -o /tcp-rtt-probe /src/tcp-rtt-probe.c \
  && /tcp-rtt-probe --self-test

FROM alpine:3.25 AS runtime-rootfs

# Build a distroless-style Node 26 rootfs from Alpine's dynamically linked `nodejs-current`
# package rather than shipping the much larger upstream glibc static binary + full ICU bundle.
# Server-side Intl calls use en-US + IANA timezones (covered by icu-data-en + tzdata), and
# better-sqlite3 ships a native musl x64 prebuild. Keeping `--no-scripts` and `ca-certificates-bundle`
# avoids pulling a shell or package manager into the final scratch image.
RUN mkdir -p /rootfs/etc/apk /rootfs/tmp /rootfs/data \
  && chmod 1777 /rootfs/tmp \
  && awk '{ sub(/^#/, ""); print } /\/main$/ { sub(/\/main$/, "/community"); print }' /etc/apk/repositories \
    | awk '!seen[$0]++' > /rootfs/etc/apk/repositories \
  && cp -a /etc/apk/keys /rootfs/etc/apk/keys \
  && apk --root /rootfs --initdb --no-cache --no-scripts add \
    alpine-baselayout-data \
    ca-certificates-bundle \
    tzdata \
    nodejs-current \
  && rm -rf \
    /rootfs/etc/apk \
    /rootfs/lib/apk \
    /rootfs/var/cache \
    /rootfs/usr/share/man \
    /rootfs/usr/share/doc \
    /rootfs/usr/share/zoneinfo/right \
    /rootfs/usr/share/zoneinfo/posix

FROM dependency-base AS production-dependencies

COPY package*.json ./
COPY shared/package.json shared/package.json
COPY server/package.json server/package.json
RUN --mount=type=cache,id=serversentinel-npm,target=/root/.npm \
  npm ci --ignore-scripts --omit=dev --workspace server \
  && test -f node_modules/better-sqlite3/prebuilds/linuxmusl-x64.node \
  && find node_modules/better-sqlite3/prebuilds -type f ! -name linuxmusl-x64.node -delete \
  && rm -rf node_modules/better-sqlite3/build \
    node_modules/better-sqlite3/deps \
    node_modules/better-sqlite3/src \
    node_modules/better-sqlite3/binding.gyp \
    node_modules/better-sqlite3/lib/linux-x64.js \
    node_modules/better-sqlite3/lib/linux-arm64.js \
    node_modules/better-sqlite3/lib/linuxmusl-arm64.js \
    node_modules/better-sqlite3/lib/darwin-x64.js \
    node_modules/better-sqlite3/lib/darwin-arm64.js \
    node_modules/better-sqlite3/lib/win32-x64.js \
    node_modules/better-sqlite3/lib/win32-arm64.js \
    node_modules/node-addon-api \
  && test "$(find node_modules/better-sqlite3/prebuilds -type f | wc -l)" -eq 1

# Published packages also carry their own test suites, docs, source maps and type declarations,
# which is about half of the production tree and nothing the server loads. A test or docs folder
# is removed only directly inside a package (beside its package.json), so a runtime module that
# merely happens to be called `test` deeper in a package's code is left alone. Licenses stay.
# `@fastify/static` loads `glob` and its transitive tree (including `lru-cache`) exclusively via
# CommonJS, so their duplicate ESM, browser, and React Native builds are unused at runtime.
RUN find node_modules -type d \( -name test -o -name tests -o -name __tests__ -o -name docs \
      -o -name example -o -name examples -o -name bench -o -name benchmark -o -name benchmarks -o -name .github \) \
      -prune -exec sh -c 'test -f "$1/../package.json" && rm -rf "$1"' sh {} \; \
  && find node_modules -type f \( -name '*.map' -o -name '*.ts' -o -name '*.mts' -o -name '*.cts' \
      -o -name '*.ico' -o -name '*.html' -o -name '*.bnf' -o -name '*.yml' -o -name '*.yaml' -o -name '*.sh' \
      -o -name '.npmignore' -o -name '.editorconfig' -o -name '.eslintrc*' -o -name '.prettierrc*' -o -name 'tsconfig*.json' \
      -o \( -iname '*.md' ! -iname 'licen[cs]e*' \) \) -delete \
  && rm -rf node_modules/lru-cache/dist/commonjs/browser node_modules/lru-cache/dist/commonjs/react-native \
    node_modules/lru-cache/dist/esm \
    node_modules/glob/dist/esm \
    node_modules/minimatch/dist/esm \
    node_modules/minipass/dist/esm \
    node_modules/path-scurry/dist/esm \
    node_modules/@isaacs/nonrecursive-glob-match/dist/esm \
    node_modules/brace-expansion/dist/esm \
    node_modules/balanced-match/dist/esm \
  && node -e "for (const name of Object.keys(require('./server/package.json').dependencies)) if (!name.startsWith('@serversentinel/')) require(name)"

FROM dependency-base AS build

COPY package*.json ./
COPY shared/package.json shared/package.json
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN --mount=type=cache,id=serversentinel-npm,target=/root/.npm npm ci --ignore-scripts

COPY shared shared
COPY server server
COPY web web
COPY scripts scripts
COPY docker docker
COPY docker-compose.yml .env.example README.md CHANGELOG.md ./
RUN npm run build \
  && mkdir -p /app-runtime/shared /app-runtime/server/native /app-runtime/web \
  && cp package.json /app-runtime/package.json \
  && cp shared/package.json /app-runtime/shared/package.json \
  && cp -a shared/dist /app-runtime/shared/dist \
  && find /app-runtime/shared/dist -name '*.d.ts' -delete \
  && cp server/package.json /app-runtime/server/package.json \
  && cp -a server/dist /app-runtime/server/dist \
  && cp -a web/dist /app-runtime/web/dist
COPY --from=tcp-rtt-probe-build /tcp-rtt-probe /app-runtime/server/native/tcp-rtt-probe

FROM scratch AS runtime

COPY --from=runtime-rootfs /rootfs /

WORKDIR /app
ARG SS_BUILD_ID
ARG SS_VERSION
ENV NODE_ENV=production
# Cap V8 young-generation semi-spaces to 4 MiB each (8 MiB total vs 32 MiB default) so both
# panel and node containers keep steady-state heap and RSS low while still letting operators
# override NODE_OPTIONS at runtime.
ENV NODE_OPTIONS=--max-semi-space-size=4
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
ENV SS_MODE=all-in-one
ENV SERVERSENTINEL_BUILD_ID=${SS_BUILD_ID}
ENV SERVERSENTINEL_DATA_DIR=/data
ENV SERVERSENTINEL_SERVERS_DOCKER_VOLUME=serversentinel-minecraft-servers
ENV SERVERSENTINEL_NODE_IMAGE=nl2109/serversentinel:${SS_VERSION}
ENV PORT=8080

COPY --from=production-dependencies /app/node_modules node_modules
COPY --from=build /app-runtime /app

RUN ["/usr/bin/node", "-e", "const fs = require('node:fs'); const zlib = require('node:zlib'); const Database = require('better-sqlite3'); const db = new Database(':memory:'); db.exec('SELECT 1'); db.close(); for (const tz of ['UTC', 'Europe/Vienna', 'America/New_York', 'Asia/Tokyo']) { new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()); } if (typeof fetch !== 'function' || typeof zlib.createZstdCompress !== 'function' || !fs.existsSync(process.env.SSL_CERT_FILE)) process.exit(1)"]

EXPOSE 8080
ENTRYPOINT ["/usr/bin/node"]
CMD ["--optimize-for-size", "server/dist/index.js"]
