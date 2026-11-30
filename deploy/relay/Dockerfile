FROM node:26-alpine AS build
WORKDIR /build
COPY packages/remote-relay/package.json packages/remote-relay/tsconfig.json ./
COPY packages/remote-relay/src ./src
COPY tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/core/src ./packages/core/src
RUN npm install --ignore-scripts --no-audit --no-fund \
  && npx --no-install tsc -p packages/core/tsconfig.json \
  && mkdir -p node_modules/@pico \
  && ln -s ../../packages/core node_modules/@pico/core \
  && npm run build

FROM node:26-alpine
WORKDIR /app
COPY --from=build /build/package.json ./package.json
COPY --from=build /build/dist ./dist
COPY --from=build /build/node_modules/ws ./node_modules/ws
COPY --from=build /build/packages/core/package.json ./node_modules/@pico/core/package.json
COPY --from=build /build/packages/core/dist ./node_modules/@pico/core/dist
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8787
CMD ["node", "dist/cli.js", "serve", "--home", "/data", "--host", "0.0.0.0", "--port", "8787", "--allow-private-bind", "--trust-proxy"]
