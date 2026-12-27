FROM node:24.21.0-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
COPY db ./db
ENV HOST=0.0.0.0 PORT=3000 ENABLE_EVAL_ACTORS=false
EXPOSE 3000
USER node
CMD ["node", "src/server.ts"]
