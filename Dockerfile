FROM node:22-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY package.json package-lock.json ./
COPY apps ./apps
COPY packages ./packages
COPY server ./server
COPY scripts ./scripts
COPY tsconfig.json README.md .env.example ./

RUN npm ci

ENV NODE_ENV=staging
EXPOSE 8787 5173

CMD ["npm", "--workspace", "server/api", "run", "dev"]
