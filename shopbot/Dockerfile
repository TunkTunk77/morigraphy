# ShopBot trong Docker (Synology). Không cần cài thư viện npm.
FROM node:22-alpine
ENV NODE_ENV=production HOST=0.0.0.0 SHOP_DATA_DIR=/data NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app
COPY package.json server.js bot.js shop.js banks.js ./
COPY public ./public
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/session" > /dev/null || exit 1
# Thư mục data chép tay lên có thể thuộc user khác: chỉnh quyền rồi mới chạy bot bằng user thường
CMD ["sh", "-c", "chown -R node:node /data && exec su node -s /bin/sh -c 'exec node server.js'"]
