FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3 ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --omit=optional
COPY . .
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod +x /usr/local/bin/yt-dlp
ENV PORT=10000 FFMPEG_PATH=/usr/bin/ffmpeg TRUST_PROXY=1 MAX_JOBS=1 MAX_FILESIZE=200M
EXPOSE 10000
CMD ["node", "server.js"]
