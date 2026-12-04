# Deploy Habeshan HUB on Railway

Create three services in one Railway environment. Connect each to the same Git revision using `/` as its source root. The worker and API use the same Dockerfiles as the VPS. Railway terminates HTTPS and only the web service gets a public domain. [Railway Dockerfiles](https://docs.railway.com/builds/dockerfiles), [Railway private networking](https://docs.railway.com/networking/private-networking).

| Service name | `RAILWAY_DOCKERFILE_PATH` | Variables and settings |
| --- | --- | --- |
| `web` | `infrastructure/docker/web.Dockerfile` | `WEB_CADDYFILE=railway.Caddyfile`, `PORT=8080`, healthcheck `/readyz`. Generate a domain or attach your own to port 8080. |
| `api` | `infrastructure/docker/api.Dockerfile` | `API_HOST=::`, `API_PORT=3000`, `PORT=3000`, healthcheck `/livez`. Keep private. |
| `stream-go` | `infrastructure/docker/stream.Dockerfile` | `STREAM_LISTEN=[::]:8080`, `PORT=8080`, `RAILWAY_RUN_UID=0`, healthcheck `/healthz`. Attach one volume at `/hub-data` and keep one replica. Keep private. |

Set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20` on the API and stream services and `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0` on `stream-go`. The stream entrypoint prepares the Railway volume and runs Go as UID 10001. Railway stops and removes replaced deployments. The volume contains only the Telegram session and catalogue metadata. [Railway volumes](https://docs.railway.com/volumes), [deployment teardown](https://docs.railway.com/deployments/deployment-teardown).

Configure these service variables in Railway. The hostnames below assume the service names in the table. If Railway assigns different internal names, use the corresponding private domains.

| Variable | Service | Value |
| --- | --- | --- |
| `HUB_API_UPSTREAM` | web | `api.railway.internal:3000` (default) |
| `API_GATEWAY_TOKEN` | web and API | Same random secret in both services, at least 32 characters |
| `STREAM_SERVICE_TOKEN` | API and Go | A different random secret, at least 32 characters |
| `PUBLIC_ORIGIN` | API | Exact public HTTPS origin of `web`, with no trailing slash. `ADMIN_ORIGIN` defaults to the same origin. |
| `STREAM_ORIGIN` | API | `http://stream-go.railway.internal:8080` |
| `PLAYBACK_CHECK_URL` | Go | `http://api.railway.internal:3000/internal/playback/check` |
| `DATA_BASE_URL` | API | Existing PostgreSQL URL with TLS. Use an isolated database for a staging rehearsal if production is already writing to the existing one. |
| `DATA_BASE_DIRECT_URL` | API, optional | Direct connection to the same database for migration |
| `CLERK_PUBLIC_KEY`, `CLERK_SECRET_KEY` | API | Matching production Clerk keys configured for the public domain |
| `EMAIL` | API, optional | First owner bootstrap email, used only for an administrator-empty database |
| `PLAYBACK_PRIVATE_KEY_PEM` | API only | Full multiline private PEM |
| `PLAYBACK_PUBLIC_KEY_PEM` | API and Go | Full matching multiline public PEM in both services |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SOURCE` | Go | Telegram API app credentials and exact accessible source name |

Use the existing RSA pair or `node scripts/playback-keys.mjs` to generate a pair if none exists. Paste PEMs as multiline **runtime variables** in Railway. Keep secrets scoped to the listed services. Configure the optional support contact on the API with `USER_NAME` or `TELEGRAM_SUPPORT_USERNAME`. [Railway variables](https://docs.railway.com/variables).

1. Start the private API and Go services first. Their liveness probes allow them to start while the database and session are being initialized.
2. With the intended existing database selected, run the repository’s controlled `node scripts/db-migrate.mjs` step once in the API container if migration/bootstrap is needed. Follow the backup and maintenance procedure in the [VPS guide](first-production-deployment.md#8-database-backup-migration-and-first-owner).
3. Use the existing discovery CLI on a trusted computer to authenticate the intended Telegram account and source with a dedicated session for this deployment. Upload the resulting private session file to the **Go service’s volume** as `/sessions/telegram.session.json` (volume-relative path). For example, run `railway volume files --volume <volume> upload <local-session-file> /sessions/telegram.session.json` from the linked project. Restart Go so the entrypoint sets ownership and the daemon loads the file. Only one running daemon should use the session. [Railway volume CLI](https://docs.railway.com/cli/volume).
4. Deploy `web` with `/readyz` as its Railway healthcheck. Confirm the public endpoint returns 200 with both `database` and `telegram` ready. Open the catalogue and admin login from the public HTTPS origin. Check VIP denial when signed out, a permitted Range playback and seek, and `/robots.txt` and the admin `X-Robots-Tag`.

Railway’s public edge limits an HTTP response to 15 minutes. Test a long video across that boundary and confirm that playback recovers with another Range request. A successful Docker build alone cannot verify that edge behavior. [Railway public network limits](https://docs.railway.com/networking/public-networking/specs-and-limits).
