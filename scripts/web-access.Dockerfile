FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /opt/web
RUN npm init -y && npm install --ignore-scripts --no-audit --no-fund --save-exact pi-web-access@0.48.0 && node -e "if (require('./package-lock.json').packages['node_modules/pi-web-access'].integrity !== 'sha512-9+B5e2kLtN0qYs2LZ6D8yOI9TbjQTnf4AKON/Qy2nseE//fH71u60Icul6Ua7Pp7R5Ro1oPJpiDqdUut730UOg==') process.exit(1)" && npm cache clean --force
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
USER node
ENTRYPOINT ["node","node_modules/pi-web-access/dist/mcp-cli.js"]
