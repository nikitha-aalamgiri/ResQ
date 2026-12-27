# Build from the repo root, because the server also needs the root data/ folder:
#   docker compose build server

FROM node:22-alpine

ENV NODE_ENV=production

# Keep the same folder layout as the repo. The code finds its data with
# relative paths, so src/ must be in /app/server and data/ must be in /app.
WORKDIR /app/server

# Copy the package files first. Docker can then reuse the installed packages
# when only the source code has changed.
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY server/src ./src
COPY data /app/data

# Run as the normal "node" user that comes with the image, not as root.
USER node

EXPOSE 5000
CMD ["node", "src/index.js"]
