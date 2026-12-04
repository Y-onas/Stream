FROM golang:1.27.4-alpine3.23 AS build
WORKDIR /src
COPY services/stream-go/go.mod services/stream-go/go.sum ./
RUN go mod download
COPY services/stream-go/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /stream-service ./cmd/stream-service && CGO_ENABLED=0 go build -trimpath -o /stream-discover ./cmd/stream-discover
FROM alpine:3.23
RUN apk add --no-cache ca-certificates su-exec && addgroup -g 10001 app && adduser -D -u 10001 -G app app && mkdir /state /sessions && chown app:app /state /sessions
COPY --from=build /stream-service /stream-discover /usr/local/bin/
COPY --chmod=755 infrastructure/docker/stream-entrypoint.sh /usr/local/bin/stream-entrypoint
USER app
WORKDIR /app
ENV STREAM_LISTEN=0.0.0.0:8080 TELEGRAM_SESSION_PATH=/sessions/telegram.session.json CATALOGUE_PATH=/state/catalogue.json
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/stream-entrypoint"]
