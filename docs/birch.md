# Birch on your server

Birch is a small town your members play together inside Haven. It runs as a separate program, the Birch bot, next to Haven. Haven does not ship it and does not need it.

When you set it up, Birch appears as a card in Activities on web and desktop, and in Games in the mobile apps. When you do not, nothing changes: there is no card, and `/birch` answers 404.

## How it fits together

- The Birch bot listens on its own port, on this machine only.
- Haven forwards `/birch/...` on its own address to the bot for signed-in members. Members never see the bot's port, and no second certificate or domain is needed.
- Members sign in to Haven once. Haven verifies the member's session and mints a short-lived Birch token signed with a dedicated secret (`BIRCH_JWT_SECRET`), so Birch never receives Haven's master `JWT_SECRET` or user session tokens.
- Haven shows the card only while the bot answers and accepts that key. If the bot stops, the card disappears within about ten seconds. If it starts again, the card comes back within about thirty.

## Set it up

1. Download the Birch bot bundle (`birch-bot-<version>-linux-x86_64.tar.gz`) and its `.sha256` file from the [Birch bot releases](https://github.com/Amnibro/Haven/releases/tag/birch-bot-v1.0.0), and check it with `sha256sum -c`.
2. Unpack it somewhere the Haven user can run it, for example `~/birch-bot`. Inside are `haven-bot`, `web/`, `.env.example`, a systemd unit and a Dockerfile. The bundle's own README has the details.
3. Generate a dedicated random secret for Birch (separate from Haven's `JWT_SECRET`), for example `openssl rand -base64 48`.
4. Copy `.env.example` to `.env`. It already says `GAME_ONLY=true`, `PORT=3002` and `BIND_ADDRESS=127.0.0.1`. Set `HAVEN_JWT_SECRET=<your-birch-secret>` in the bot's `.env` (do not point `HAVEN_ENV_FILE` at Haven's data folder).
5. Start the bot: `./haven-bot` from the unpacked folder, or install the systemd unit from the bundle.
6. Tell Haven where the bot is and give it the same dedicated Birch secret. Add these to the environment Haven starts with (or to its data folder `.env`) and restart Haven:

   ```
   BIRCH_PROXY_URL=http://127.0.0.1:3002
   BIRCH_JWT_SECRET=<your-birch-secret>
   ```

7. Open Activities. The Birch card is there.

With Docker Compose, unpack the bundle into `./birch-bot` next to `docker-compose.yml`, set `BIRCH_PROXY_URL=http://birch:3002` and a dedicated `BIRCH_JWT_SECRET` in your compose `.env`, and run `docker compose --profile birch up -d`. The `birch` service receives only `HAVEN_JWT_SECRET` and its own `birch_data` volume (never Haven's `/data` volume).

## Only point it at a Birch you run

`/birch` is served from Haven's own origin. Set `BIRCH_PROXY_URL` only to a Birch bot you installed yourself, never to someone else's server or an address you do not control. Haven refuses to send Birch tokens over non-loopback plaintext `http://` unless an internal container hostname is explicitly configured via `BIRCH_ALLOW_HTTP_HOST`; use `https://` or loopback (`127.0.0.1` / `localhost` / `::1`).

Haven requires an authenticated Haven session on `/birch` and passes only the pages and the three game calls (`/api/v1/state`, `/api/v1/action`, `/api/v1/events`) through. The bot's other routes are not reachable through `/birch`. Cookies, client `Authorization` headers, and forwarding headers are stripped before proxying, and the bot's own security headers are replaced by Haven's.

## When the card does not show

Admins can see why. While signed in as an admin, `GET /api/birch/status` answers `{ "enabled": false, "reason": "..." }`. Haven also logs one line each time the state changes.

| reason | meaning | fix |
| --- | --- | --- |
| `off` | `BIRCH_PROXY_URL` is not set | set it and restart Haven |
| `unreachable` | nothing answers at that address | start the bot; check the port and `BIND_ADDRESS` |
| `secret` | `BIRCH_JWT_SECRET` is unset, or the bot refused it | set `BIRCH_JWT_SECRET` in Haven and matching `HAVEN_JWT_SECRET` in Birch (separate from Haven's `JWT_SECRET`) |
| `insecure` | `BIRCH_PROXY_URL` uses plaintext `http://` on a non-loopback host | use `https://`, loopback (`127.0.0.1`/`localhost`/`::1`), or set `BIRCH_ALLOW_HTTP_HOST` for an internal container hostname |
| `not-birch` | something else answers there | point `BIRCH_PROXY_URL` at the bot |
| `ok` | working | none |

Members who are not admins only see whether Birch is on.

## Notes

- The bot keeps its world in the file named by `STATE_FILE` (default `./data/world.tsv`). Back that file up with your other data.
- Behind a reverse proxy, forward `/birch/` like the rest of Haven. No extra setup is needed.
- `GAME_ONLY=true` runs only the game. The bot's chat commands (`/fish`, `/cat` and so on) need the bot webhook settings in the bundle's README and are optional.
- Mobile apps from Haven 9.2.0 on look for `/birch/api/v1/state` and show Birch when it answers. No app setting is needed.
