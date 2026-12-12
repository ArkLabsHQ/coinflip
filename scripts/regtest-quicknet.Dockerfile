# syntax=docker/dockerfile:1
FROM golang:1.27.4-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS build
WORKDIR /src
RUN apk add --no-cache git \
    && git init \
    && git fetch --depth=1 https://github.com/arkade-os/arkd.git e271ff2713c4bc40ba304d49e328a35949ce3ee3 \
    && git checkout --detach FETCH_HEAD

RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go mod edit -require=github.com/arkade-os/emulator/pkg/arkade@v0.2.2 \
    && CGO_ENABLED=0 go build -mod=mod -ldflags="-X main.Version=v0.9.27-quicknet" -o /bin/ ./cmd/arkd ./cmd/arkd-signer

FROM ghcr.io/arkade-os/arkd:v0.9.27@sha256:34ffd4d7e12bb870b2f71cf79af9769b4999e8afe2197e9d00d251210aa93a13 AS arkd
COPY --from=build /bin/arkd /app/arkd

FROM ghcr.io/arkade-os/arkd-signer:v0.9.27@sha256:d6d1e008a0f51ed510b8924fb6175e93c83d1c0c96d9943f4656e7eb95aac185 AS signer
COPY --from=build /bin/arkd-signer /app/arkd-signer
