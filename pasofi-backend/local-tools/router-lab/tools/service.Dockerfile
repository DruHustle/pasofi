# The production image of a service, but with the packages that build.sh has fetched already.
FROM node:24.22.1-alpine
LABEL eu.onesa.product="pasofi-router-lab"
WORKDIR /app
COPY package*.json ./
COPY node_modules ./node_modules
COPY dist ./dist
# Only some services have assets; the other file is there so that there is always something to copy.
COPY package.json asset[s] ./assets/
COPY migrate.mjs ./migrate.mjs
COPY migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
