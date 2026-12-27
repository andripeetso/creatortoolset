# Self-hosting Creator Toolset

This guide sets up Creator Toolset on a server of your own, for you: the app in Docker, HTTPS on your own
domain, your account, optional storage in an S3-compatible bucket, and the Mac app on your Mac for AI.
It is written to be followed top to bottom, by you or by an AI agent working for you. Each step ends with a
check. If a check fails, fix that before going on.

Ground rules for whoever runs it:

- Secrets (`APP_SECRET`, API keys, bucket keys) go into `.env` on the server, never into chat, a commit, a
  ticket or a screenshot. Generate `APP_SECRET` on the server. Ask the person to paste their own provider keys
  into `.env` themselves.
- Commands run on the server unless a step says "on your Mac".
- Ask before deleting anything. Deleting a Docker volume deletes the projects, the account and the videos in it.

## 0. What you get

- The web app and its server, in one container, behind Caddy, which obtains and renews the HTTPS certificate
  for your domain.
- An owner account for you. On a team server you can invite people from **Settings → Team**.
- Your data on the server's disk, or in a private S3-compatible bucket you own.
- AI from your own subscription: you install Claude Code (or Codex) on your own Mac and sign in with your own
  subscription; the Mac app relays only your own requests to it. Or add your own Anthropic key in
  Settings → API keys.
- Every paid service on your own keys (Settings → API keys, or the server's `.env`). The server's Anthropic
  key is never used for AI. See "Whose keys pay" in step 8.
- A plain browser for viewing and downloading work. Use the Mac app to create and edit, or get the
  [iPhone app on the App Store](https://creatortoolset.com/iphone) for uploads, chat and reviewing on the go.
- Your server works with its own sign-in. Connecting a Creator Toolset account is optional.

## 1. Choose the server and the domain

Any small VPS works, or a machine at home that stays on (forward ports 80 and 443 to it on your router). Requirements:

- **Linux on x86_64 (amd64).** The Docker image installs a pinned x86_64 FFmpeg build and refuses to build
  elsewhere. Check with `uname -m`, which must print `x86_64`.
- **Resources.** Exports, enhancement and transcoding are CPU and memory heavy. Start with 4 vCPU and 8 GB of
  RAM, and add disk for your videos (or use a bucket, step 4).
- **Public address and open ports.** Ports 80 and 443 must reach the server. Port 80 is needed for the
  certificate.
- **A domain you control.** Use a name such as `tools.example.com`.
- **Docker Engine** with **Docker Compose v2.24 or newer** (`docker compose version`).

Create a DNS **A record** for the name, pointing at the server's public IPv4 address. Wait for it to resolve:

```sh
dig +short tools.example.com        # must print the server's address
```

Caddy cannot get a certificate until this matches. Allow a few minutes after you change DNS.

Check: the address printed is the server's, and `uname -m` prints `x86_64`.

## 2. Install Docker and get the code

On Debian or Ubuntu, follow Docker's own instructions for the Engine and the Compose plugin
(docs.docker.com/engine/install). Then:

```sh
docker --version && docker compose version
sudo mkdir -p /opt && sudo chown "$USER" /opt
git clone <this repository> /opt/creator-toolset
cd /opt/creator-toolset/apps/captions
```

Check: both version commands print, and the last command leaves you in `apps/captions`. Every later step runs
from that folder.

**The short way.** One command does step 3 and step 5:

```sh
scripts/setup-server.sh tools.example.com
```

It copies `.env.example` to `.env` (mode 600) if there is none, sets `DOMAIN` and `CT_SERVER=server`, writes a random `APP_SECRET` unless one
is set (it never prints it), and runs `docker compose up -d --build`. Run it again after a change; it keeps `.env`.
Then go on with step 4 (optional) and step 5's checks. The steps below do the same by hand.

## 3. Write `.env`

```sh
cp .env.example .env
chmod 600 .env
```

Set these in `.env` (edit the file, or use `sed`):

- `DOMAIN`: the name from step 1, e.g. `tools.example.com`. No `https://`.
- `APP_SECRET`: a long random value, generated on the server. It is the sign-in secret, and your account's first
  password. Changing it signs everyone out. Generate and write it without printing it:

  ```sh
  sed -i "s|^APP_SECRET=.*|APP_SECRET=$(openssl rand -base64 32)|" .env
  ```

- `ADMIN_USERNAME`: optional. Leave it empty for `admin`.
- `CT_SERVER=server`: says this is a server run for you or your team. It turns on Settings → Team, the server's
  keys and team budgets. `setup-server.sh` sets it.

Optional, now or later (see step 4 and `.env.example` for every variable):

- `DEEPGRAM_API_KEY`: cloud transcription.
- `ELEVENLABS_API_KEY`, `NVIDIA_API_KEY`: the Audio Enhancer's engines, for you. The ElevenLabs key also makes the voice of an AI Editor video with nothing filmed.
- `PERPLEXITY_API_KEY`: the Content Workshop's accuracy check, for you.

These are the server's keys, for you. For AI, add your own Anthropic key in Settings → API keys (step 8).
- `OBJECT_STORAGE_*`: a private bucket for uploads (step 5).
- `COOKIE_DOMAIN`: only if several subdomains of one server share the sign-in, e.g. `.example.com`. Empty = the exact host.

Leave everything else empty. An empty value switches that feature off.

Check: `grep -c '^APP_SECRET=.\{16,\}' .env` prints `1`, and `DOMAIN` is set. Do not print the file in full:
it contains secrets.

## 4. Decide where the videos live

Pick one.

**A. The server's disk (the default).** Projects, Review videos and exports go to the Docker volume
`creator-toolset_caption-data`. Make sure the disk has room for your footage and the copies the app keeps.

**B. A private S3-compatible bucket.** Works with AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO and
similar. Direct uploads send the video to the bucket. The server can still read the file to verify or process
it. Configure the bucket in the provider's console.

1. Create a bucket that is **private** (no public access).
2. Create a key that can read and write only that bucket.
3. Set the bucket's CORS rules to allow `PUT`, `GET` and `HEAD` from `https://tools.example.com` (your exact
   address), and to expose the `ETag` response header. Uploads are multipart and need it.
4. In `.env`, set `OBJECT_STORAGE_ENDPOINT` (the provider's S3 endpoint URL), `OBJECT_STORAGE_REGION` (if the
   provider names one), `OBJECT_STORAGE_BUCKET`, `OBJECT_STORAGE_ACCESS_KEY` and `OBJECT_STORAGE_SECRET_KEY`.
   Set `OBJECT_STORAGE_FORCE_PATH_STYLE=true` only if the provider requires path-style URLs (MinIO often does).

Set all four required values, or none. The doctor (step 6) tests the bucket with a small file and removes it.

### Media Library

Media Library has separate storage settings. In the Mac app, choose the workspace and add **Source media**
folders in Media Library settings. Existing files stay in place. The import folder on each computer receives
new copies. Changing it leaves previously indexed files where they are.

On a remote server, **Hosted media** shows where originals and proxies are stored and how much space they
use. Each library uses the server disk by default. Choosing what to upload affects new files. Preview missing
uploads before starting a transfer of existing files. Turning off uploads leaves existing hosted media in place.

A phone can send an original through the server even when hosting originals is off. Keep space available until
the owner's computer has saved and verified the file. Check **Library status** for a waiting or failed transfer.
A disconnected drive, unfinished work or a shared download can keep a server copy in use.

For an existing bucket installation, keep the configured credentials and allow `GET` from your address for
signed playback links. The server bucket uses `LIBRARY_S3_BUCKET`, `LIBRARY_S3_ENDPOINT` and
`LIBRARY_S3_REGION` with keys in `.env` or Settings → API keys. Changing the project upload bucket does
not move library files. The storage summary is read-only. Keep the original store available when moving a server.

## 5. Start it

```sh
docker compose up -d --build
docker compose ps
```

The first build takes a long time: it downloads Chromium and FFmpeg and installs the dependencies. Later
builds are faster. Wait until `app` and `caddy` both show `running`.

```sh
docker compose logs --tail=50 app
curl -fsS https://tools.example.com/api/health
```

The health call must print `{"ok":true,...}`. If it does not, read the logs of `caddy` (certificate problems)
and `app` (startup problems: a missing `APP_SECRET` stops the app on purpose).

## 6. Check the install

```sh
docker compose exec app node scripts/doctor.mjs
```

The doctor checks, in order: the server answers, sign-in is on, the data folder is writable, FFmpeg runs,
storage works (if you set a bucket), and each AI key you set is accepted. It prints `ok`, `warn`, `skip` or
`FAIL` for each. Fix every `FAIL`. A `warn` is worth reading. A `skip` means the feature is off, or the check
cannot run from the server (AI on a Mac is checked in the app).

Run it again after each change to `.env`: `docker compose up -d` applies the change.

## 7. Sign in to your account

1. Open `https://tools.example.com` in a browser to check your installation.
2. Sign in as `admin` (or your `ADMIN_USERNAME`), with `APP_SECRET` as the password. The account was created on
   first start.
3. Choose **Open in Creator Toolset** on a Mac, or add your server in the Mac app as described below.
   Sign in there and set a new password in **Settings → Account**. The password is then no longer the secret that signs the
   sign-in cookies.
4. Keep `APP_SECRET` in a password manager. You need it to run the server.

Behind your own proxy (not the Docker kit's Caddy), the proxy must send `X-Forwarded-Proto` (most do): the sign-in cookie is marked Secure only when the
request came in over HTTPS.

### Social calendar and private replies

Open **Finals → Social calendar**. Connect Instagram professional accounts and Facebook Pages in
**Settings → Social accounts**. After changing the Meta app configuration, sign in again for each account.
A Facebook Login for Business configuration supplies the permissions itself. For a login without a configuration ID,
set `META_PUBLISH=1` for Reels and `META_SOCIAL=1` for messaging and ad reports on the server handling sign-in.
The additional permissions include `instagram_manage_messages`, `pages_messaging`, `pages_manage_metadata`
and `ads_read`. The calendar has no action to remove posts, comments or messages from Meta.

- The server checks for due posts every 15 seconds. Keep it running and the original video accessible.
  A stopped server picks up overdue posts on restart. Times use the calendar viewer’s local time zone.
  Trial reels require a video URL Instagram can fetch, such as a signed bucket URL or a server with an HTTPS `PUBLIC_ORIGIN`.
- Save a keyword rule paused, test a sample comment, then enable replies. The server polls about once a minute
  for new comments on the latest 25 posts or one chosen post. A pinned rule takes priority over a general one.
  A comment is reserved before sending. If delivery is uncertain, check the inbox. The server does not retry a send.
- Audience looks for similar questions in the most recent 25 posts and 25 conversations, reading up to 50 comments or
  messages from each. It groups the text locally. Starting a Workshop draft copies the selected idea into it.
- Trial reels groups published versions by Finals piece and account. Marking the winner changes the piece cover.
  Sharing a manual trial with followers is a separate step in Instagram.
- Ad results show 30 days of Meta-attributed purchases for the linked Page, grouped by creative or ad.
  Revenue and return on ad spend need purchase values in Meta. One person may make more than one purchase.

## 8. Open the Mac app and optionally connect AI

Creator Toolset never sends AI work to an account it does not belong to. There are two kinds of AI:

**Your own subscription, on your own Mac (recommended).** You install Claude Code (or Codex) on your Mac and sign
in with your own Claude (or ChatGPT) subscription. The Mac app relays only your own requests to it.

On your Mac:

1. Build or install the Mac app. From a checkout of this repository: `pnpm build:mac`, then open
   `apps/mac/build/Creator Toolset.app`. A build you make yourself runs only on your Mac. For other Macs,
   see `apps/mac/README.md` on signing and notarizing.
2. Add your server: **Servers → Add server…** in the app's menu bar (or the server picker right of the window
   buttons, or **Servers → This Mac…**), with `https://tools.example.com`. Each server keeps its own
   sign-in; ⌥⌘1…⌥⌘9 switch between them. **Servers → Run your own server…** has the short form of this guide,
   with a check for HTTPS, the health call and the sign-in.
3. Sign in to your server in the app's window.
4. From Home, try the included sample, choose a video, or write a script. **Explore Home** skips the picker.
   For AI, choose **Connect your AI** or turn on **Take work from this server** in the Mac app.
5. In the app, **Settings → Providers → Add provider** shows the install and sign-in commands for Claude
   Code and Codex when that Mac doesn't have them yet. Run them once in Terminal on that Mac, then pick
   **Test now** in the provider's menu.

**An API key of your own.** Add your own Anthropic key in **Settings → API keys**: it answers only your
account, and Anthropic bills you. There is no fallback: with no provider and no key, a tool that needs AI says so.
You can write in Content Workshop by hand. Its chat and writing suggestions require your own connected AI provider.

### Whose keys pay

One resolver, `keyFor` in `apps/captions/api/my-keys.ts`, picks the key every paid call runs on: the person's own
key from **Settings → API keys** first. Else the server's key (`.env`), only for you,
the admin (or the one local account when `APP_SECRET` is unset), for every service except AI. A tool without a key
says which one to add. Instagram: the official Meta login reads a person's own posts and their numbers; other
creators' posts are read only with that person's own Apify key (**Settings → API keys**).

Check: **Settings → Providers** shows your Mac as online with a tool installed, and a test call passes.

Rules to keep:

- Your Mac and login serve you. Do not share one Mac or one subscription with another person.
- Do not put a subscription login in a shared place.

## 9. Backups

Two things need backing up: the server's data volume, and (if you use one) your bucket.

The data volume holds the account file, the settings, the projects, the exports and, with option A in
step 4, the videos. Back it up while the app is stopped, so the files are consistent:

```sh
cd /opt/creator-toolset/apps/captions
mkdir -p /opt/backups
docker compose stop app
docker run --rm \
  -v creator-toolset_caption-data:/data:ro \
  -v /opt/backups:/backup \
  alpine tar czf "/backup/data-$(date +%F).tgz" -C /data .
docker compose start app
```

Then copy the archive off the server (another machine, or a backup service): a backup on the same disk is lost
with the disk. Keep a copy of `.env` too, somewhere secure. It holds `APP_SECRET`.

Restore (stop the app first, and only into an empty volume you mean to replace):

```sh
docker compose stop app
docker run --rm -v creator-toolset_caption-data:/data -v /opt/backups:/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/data-YYYY-MM-DD.tgz -C /data'
docker compose start app
```

For a bucket, use the provider's own versioning or backup feature.

Check the backup: `tar tzf /opt/backups/data-*.tgz | head` lists files, and the doctor passes after a restore.

## 10. Update

```sh
cd /opt/creator-toolset
git pull
cd apps/captions
docker compose build
# wait while work is running that the restart would end (below)
until docker compose exec -T app node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>r.json()).then(h=>process.exit((h.answering||0)+(h.working||0)?1:0),()=>process.exit(0))"; do sleep 15; done
docker compose up -d
docker compose exec app node scripts/doctor.mjs
```

Read what is coming before you update: `git fetch && git log --oneline HEAD..origin/main` lists the new commits.
Back up first (step 9). To go back, check out the previous commit and run the same `build` and `up -d`.

To update from the app instead, run the updater from cron on the machine (as a user that may run Docker):

```sh
*/5 * * * * CT_UPDATE_HOUR=4 /opt/creator-toolset/apps/captions/scripts/server-update.sh >> /var/log/creator-toolset-update.log 2>&1
```

An admin then sees how many changes are waiting in Settings → Storage → Update, with **Update now**. With
`CT_UPDATE_HOUR` (0 to 23, the machine's clock) the server also updates in that hour each night; leave it out to
update only on the button. An update never cuts work the server is doing: the server takes no new job, and the
restart comes once the running ones are done, however long that takes (Settings says "Waiting for running work").
Then it is the steps above. A build that fails is left alone until an admin presses Retry or a newer change arrives.
There is no automatic way back: see above.

An update restarts the app. What that does to work in progress:

- **Goes on by itself:** uploads (they resume), and an assistant reply or a scheduled task that a computer is still
  writing. The app keeps what it needs for that in the data folder (`mac-claude-open/`, `job-tokens/`).
- **Is ended:** an AI answer that streams straight to an open page (the Workshop's chat, a script check), and
  renders, voice enhances and caption jobs. The page says so and the person starts it again.

The app counts the second kind in `/api/health`: `answering` and `working`. The `until` line above waits for both to
be 0, so the restart ends nothing. On an app older than this guide the fields are missing and the line does not wait.

## 11. When something is wrong

- **The certificate does not appear, or the browser warns.** DNS must point at the server, and ports 80 and 443
  must be open to the internet. `docker compose logs caddy` says why.
- **`APP_SECRET is required in production`.** `.env` is missing the value, or the file is not in
  `apps/captions`. Compose reads `.env` from the folder that holds `docker-compose.yml`.
- **Uploads fail or stall.** With a bucket: check the CORS rules (step 4) and the doctor's storage line. Without
  one: check the disk's free space.
- **Exports fail.** Read `docker compose logs app` around the failure. Exports need memory and `/dev/shm`
  (the compose file sets 1 GB) and the FFmpeg the image installs.
- **The Mac says it cannot reach the site.** Check the address in **This Mac → Servers**, and that the site opens in a
  browser on that Mac. **Servers → Run your own server…** runs the HTTPS and health checks and says which one fails. The Mac app's own log is in `~/Library/Logs/Creator Toolset.log` (menu bar: Open app log).
- **Something else.** Run the doctor and send its output with `docker compose logs --tail=200 app` to whoever
  maintains the server. Remove secrets from the output first.

## 12. Limits and what is not in the kit

- The Docker image is for x86_64 Linux only.
- The native video fingerprint tools (PDQ and TMK) are not built into the image, and the Media Library's footage
  fingerprints do not use them; `scripts/install-fingerprint-runtime.sh` in `apps/captions` builds them for a plug-in that does.
- There is no database server to run. The account and settings are files under the data volume.
- Keep the server patched (`apt upgrade`, Docker updates), and keep SSH on keys only.
