FROM node:25-alpine
WORKDIR /app
COPY server.mjs index.html catalog.json analytics.js platform-profile.json ./
COPY vendor vendor
# Build catalog.db into the image so containers start without the import.
RUN node server.mjs --build-db
USER node
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK CMD wget -qO /dev/null http://127.0.0.1:3000/api/facets || exit 1
CMD ["node", "server.mjs"]
