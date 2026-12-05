# sendnote

A tiny, self-destructing note sharer. Write a note, it's encrypted right in
your browser (AES-256-GCM), and you get a link back. The server only ever
sees ciphertext — the decryption key lives in the URL fragment, which never
gets sent over the network. Notes are stored in Redis with a TTL matching
whatever expiry you picked, so nothing lingers past its own expiration and
nothing is ever written in plaintext anywhere. You can also attach an image,
encrypted client-side the same way and stored as a file on the server rather
than in Redis (which keeps everything in memory, a poor fit for images).

## Running it locally

You need Redis. The quickest way is Docker:

```
docker run -d --name sendnote-redis -p 6379:6379 redis:8-alpine
npm install
npm start
```

Open `http://localhost:3000`. Encrypted images land in `./data/images`.

Optional env vars: `REDIS_URL` (default `redis://localhost:6379`),
`IMAGE_DIR` (default `./data/images`), `PORT` (default 3000),
`CREATE_RATE_LIMIT` / `READ_RATE_LIMIT` / `IMAGE_RATE_LIMIT` (per-IP limits,
default 30 creates and 20 image uploads per 15min, 60 reads/min), and
`TRUST_PROXY=1` if you're putting it behind a reverse proxy.

## Deploying to a VPS

`compose.yaml` runs the app and Redis (persisted to disk, append-only) on one
server (e.g. a Hetzner VPS) and publishes the app on `127.0.0.1:3000` only,
for nginx on the host to proxy to and terminate TLS. Without TLS in front,
the ciphertext travels over an unencrypted connection, which defeats a chunk
of the point.

1. With Docker and its Compose plugin installed, clone this repo on the
   server and run `docker compose up -d --build`. To use a port other than
   3000, put `PORT=...` in a `.env` next to `compose.yaml` (any of the
   optional env vars above go there too).
2. Point your domain at the server and add an nginx site for it:

   ```nginx
   server {
       listen 80;
       server_name your.domain;

       # Encrypted images are up to 8MB; nginx rejects bodies over 1MB by default.
       client_max_body_size 9m;

       location / {
           proxy_pass http://127.0.0.1:3000;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }
   }
   ```

3. Reload nginx and add a certificate, e.g. `sudo certbot --nginx -d your.domain`.

To deploy an update: `git pull && docker compose up -d --build`.

Notes live in the `redis` volume and encrypted images in the `images`
volume. The app itself sweeps images whose notes have expired every 5
minutes, so there's no cron to set up. Since it's one long-running process,
the rate limiter's counters are global and reliable; compose sets
`TRUST_PROXY=1` so they key on the client IP nginx puts in
`X-Forwarded-For`.

## What's already handled, what isn't

Baked in: rate limits, locked-down security headers/CSP, and note text is
only ever rendered as plain text (no `innerHTML`), so there's no
script-injection angle through note content. What it doesn't have is any
notion of accounts, moderation, or abuse reporting — it's a pastebin-shaped
tool, so if you put it in front of the public internet, you're the one
responsible for what people send through it.
