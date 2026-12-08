# Сборка federation-server. Образ strfry не меняем: бинарник strfry
# берём из уже собранного образа relay, чтобы чистить чужие id через
# `strfry delete`. RELAY_IMAGE на test и бою — ugolok-strfry:local.
# ARG стоит до первого FROM. Иначе BuildKit считает его частью стадии
# builder и не подставляет во второй FROM: «base name (${RELAY_IMAGE})
# should not be blank» (выкладка test, run 579).
ARG RELAY_IMAGE=ghcr.io/devugolok/ugolok-relay:1.0.1
FROM golang:1.26-alpine AS builder
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -o /out/federation-server ./cmd/federation-server

FROM ${RELAY_IMAGE}
COPY --from=builder /out/federation-server /usr/local/bin/federation-server
COPY cmd/federation-server/entrypoint.sh /entrypoint-federation.sh
RUN chmod 0755 /usr/local/bin/federation-server /entrypoint-federation.sh
ENTRYPOINT ["/entrypoint-federation.sh"]
