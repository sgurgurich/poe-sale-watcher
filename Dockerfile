# Tiny, no-dependency image — the watcher uses only Node's built-in fetch.
FROM node:20-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

# Long-running poller (Kubernetes Deployment, not a CronJob — it keeps the
# previous listing snapshot in memory to diff against the next poll).
CMD ["node", "src/index.js"]
