FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/admin/package.json apps/admin/package.json
COPY services/api/package.json services/api/package.json
RUN npm ci
COPY apps/web apps/web
COPY apps/admin apps/admin
RUN ADMIN_BASE=/hub-console/ npm run build
FROM caddy:2-alpine
ARG WEB_CADDYFILE=static.Caddyfile
COPY --from=build /src/apps/web/dist /srv/web
COPY --from=build /src/apps/admin/dist /srv/admin
COPY infrastructure/docker/${WEB_CADDYFILE} /etc/caddy/Caddyfile
