# syntax = docker/dockerfile:1

# Adjust NODE_VERSION as desired
ARG NODE_VERSION=22.17.0
FROM node:${NODE_VERSION}-slim AS base

LABEL fly_launch_runtime="Node.js"

# Node.js app lives here
WORKDIR /app

# Set production environment
ENV NODE_ENV="production"


# Throw-away build stage to reduce size of final image
FROM base AS build

# Install packages needed to build node modules
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential node-gyp pkg-config python-is-python3

# Install node modules (dev packages too — the compiler is one; they're
# removed again after the build below)
COPY package-lock.json package.json ./
RUN npm ci --include=dev

# Copy application code
COPY . .

# Compile the TypeScript once here (≈0.2 s) instead of on every start-up:
# a machine is ready in a few seconds instead of ~20 s. Then drop the dev
# packages so the final image stays small.
RUN npm run build && npm prune --omit=dev


# Final stage for app image
FROM base

# Copy built application
COPY --from=build /app /app

# Start the server by default, this can be overwritten at runtime
EXPOSE 3000
# Run node directly (not via npm) — faster start and clean shutdowns.
CMD [ "node", "--enable-source-maps", "dist/server.mjs" ]
