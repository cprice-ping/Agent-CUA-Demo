FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY flights-api/package.json ./
RUN npm install --omit=dev
COPY flights-api/server.js ./
COPY flights-api/lib ./lib
USER node
EXPOSE 8080
CMD ["node", "server.js"]
