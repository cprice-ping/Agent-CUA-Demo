FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY flights-mcp/package.json ./
RUN npm install --omit=dev
COPY flights-mcp/src ./src
USER node
EXPOSE 8180
CMD ["node", "src/server.js"]
