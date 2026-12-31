# Build from the repo root, because the up-to-date lockfile is there:
#   docker compose build client

# ---- Stage 1: build the website with Node ----
FROM node:22-alpine AS build
WORKDIR /app

# npm workspaces need the root files and both package.json files,
# but only the client's packages are installed.
COPY package.json package-lock.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
RUN npm ci --workspace client --no-audit --no-fund

COPY client ./client

# Vite writes these values into the website's files at build time.
# They are visible to every visitor, so never pass a secret key here.
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ARG VITE_API_URL=/api
# Shows the demo buttons. Leave it false for a site that real people use.
ARG VITE_ENABLE_DEMO_AUTH=false
RUN npm run build --workspace client
# The list of places the pages may load things from, made from the same values
RUN node client/scripts/security-headers.js > security-headers.conf

# ---- Stage 2: serve the finished files with Nginx ----
# Node, node_modules and the source code are left behind in stage 1.
FROM nginx:stable-alpine
COPY client/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /app/client/dist /usr/share/nginx/html
EXPOSE 80
