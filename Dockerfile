FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js store.js admin.js ./
COPY public ./public
COPY bin ./bin
COPY install ./install

# A fresh named volume copies this ownership, so the non-root user can write.
RUN mkdir -p /data/images && chown node:node /data/images
ENV IMAGE_DIR=/data/images

USER node
EXPOSE 3000
CMD ["node", "server.js"]
