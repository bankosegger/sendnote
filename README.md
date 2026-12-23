# sendnote

Self-destructing, end-to-end encrypted notes. Notes (and optional image
attachments) are encrypted in the browser with AES-256-GCM; the key lives in
the URL fragment and never reaches the server. Images lose their metadata
(EXIF with its location, XMP, comments, ...) before they're encrypted.
Ciphertext is stored in Redis (notes, with a TTL matching the chosen expiry)
and as files on disk (images).

## Run locally

Needs Redis 7 or newer; the quickest way is Docker:

```
docker run -d --name sendnote-redis -p 127.0.0.1:6379:6379 redis:8-alpine
npm install
npm start   # http://localhost:3000
```

| Env var | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Listen port |
| `REDIS_URL` | `redis://localhost:6379` | Note storage |
| `IMAGE_DIR` | `./data/images` | Encrypted image storage |
| `CREATE_RATE_LIMIT` | 30 / 15 min | Per-IP note creations |
| `IMAGE_RATE_LIMIT` | 20 / 15 min | Per-IP image uploads |
| `READ_RATE_LIMIT` | 60 / min | Per-IP reads |
| `NOTE_BYTES_PER_IP` | 10 MiB / day | Per-IP note text, encrypted |
| `IMAGE_BYTES_PER_IP` | 50 MiB / day | Per-IP image uploads |
| `MAX_RESERVED_IMAGE_BYTES` | 1 GiB | Global image storage cap; keep below your free disk space |
| `REDIS_MAXMEMORY` | `256mb` | Redis memory cap (`compose.yaml` only); when reached, new notes are turned away, none are evicted |
| `TRUST_PROXY` | — | Set `1` behind a reverse proxy so rate limits see real IPs |
| `ADMIN_PASSWORD` | — | Enables the `/admin/` stats page (Basic auth, any username) |

## Tests

Run `npm test` with Node 20 or newer and Docker running. The integration tests
start a temporary Redis 8 container with its own disposable volume and remove
both when they finish. Set `SENDNOTE_TEST_REDIS_IMAGE` to use a different Redis
8 image.

## CLI

`bin/sendnote.js`: zero-dependency (Node 20+), shares `public/crypto.js` with
the browser, so links are interchangeable. Install from any deployment:

```
curl -fsSL https://send.phib.fyi/install.sh | sh     # macOS/Linux -> ~/.local/bin
irm https://send.phib.fyi/install.ps1 | iex          # Windows -> %LOCALAPPDATA%\sendnote, added to PATH
```

The server generates `/cli.js` (a standalone build with `crypto.js` inlined)
and both scripts with its own origin baked in, so the installed CLI talks to
that server by default. Installer env overrides: `SENDNOTE_INSTALL_DIR`,
`SENDNOTE_URL`, and `SENDNOTE_NO_MODIFY_PATH=1` (Windows). To uninstall,
delete the installed file (and on Windows remove the dir from your PATH). From
a checkout, `npm link` works too.

```
sendnote "the wifi password is hunter2"        # prints the link
cat secrets.env | sendnote send --ttl 1h       # stdin; burn/1h/1d/7d
sendnote send -p -i photo.jpg "see attached"   # password + image
sendnote read "https://send.phib.fyi/n/AbC...#key" # prints note, saves image
```

Server: `--server <url>` or `SENDNOTE_URL` (default: the host it was installed
from, or `https://send.phib.fyi` from a checkout; use
`SENDNOTE_URL=http://localhost:3000` for local dev);
`read` uses the link's host. Password: no-echo prompt or `SENDNOTE_PASSWORD`,
at least 8 characters. Only the link/note goes to stdout. See `sendnote --help`.

## Deploy

`compose.yaml` runs the app and Redis (append-only persistence) on one
server and publishes the app on `127.0.0.1:3000` only, for nginx on the host
to proxy to and terminate TLS.

1. With Docker and its Compose plugin installed, clone the repo on the server
   and run `docker compose up -d --build`. Env vars from the table above go in
   a `.env` next to `compose.yaml`; `PORT` there also moves the published port.
2. Point your domain at the server and add an nginx site:

   ```nginx
   server {
       listen 80;
       server_name your.domain;

       # Encrypted images are up to 8MB; nginx rejects bodies over 1MB by default.
       client_max_body_size 9m;

       # The default log would record which IP opened which note.
       access_log off;

       location / {
           proxy_pass http://127.0.0.1:3000;
           # Host and scheme get baked into the CLI installers.
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       }
   }
   ```

3. Reload nginx and get a certificate, e.g. `sudo certbot --nginx -d your.domain`.

Update: `git pull && docker compose up -d --build`. Notes live in the `redis`
volume, images in the `images` volume; the app sweeps images of expired notes
every 5 minutes and has Redis rewrite its files every hour, which clears
deleted notes off the disk, so there's no cron. Rate limits are global and
reliable on a single process; compose sets `TRUST_PROXY=1` so they key on the
client IP nginx forwards. Behind a CDN, have nginx restore the visitor's IP
first (`real_ip_header`), or everyone shares the same limits.

## Scope

Included: rate limits, strict security headers/CSP, note text rendered as
plain text only (no `innerHTML`). Not included: accounts, moderation, abuse
reporting. If public, you're responsible for what gets sent through it.
