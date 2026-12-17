FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/data
ENV UPLOAD_STORAGE_DIR=/app/uploads

VOLUME ["/app/data", "/app/uploads"]
EXPOSE 3000

CMD ["npm", "start"]
