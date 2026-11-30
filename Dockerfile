# Espelho público das imagens oficiais (evita o limite de downloads anônimos do Docker Hub em IPs de provedores)
FROM public.ecr.aws/docker/library/node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY public ./public
COPY scripts ./scripts
USER node
EXPOSE 3000
# As migrações rodam sozinhas ao subir (src/server.js chama migrate()).
CMD ["node", "src/server.js"]
