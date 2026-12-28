# Aula MCP Server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server that gives Claude access to [Aula.dk](https://www.aula.dk), the Danish school platform. Ask Claude about your children's school day, upcoming events, messages from teachers, who is in the class and more, translated from Danish on the fly.

This is a fork of [ilenhart/aula-mcp-server](https://github.com/ilenhart/aula-mcp-server) that adds:

- **Remote use** from claude.ai and the Claude mobile app: an HTTP mode published with **Tailscale Funnel**
- **A login that renews itself**: the server stores a refresh token and opens a new Aula session when the old one dies; MitID is only needed again if Aula refuses that token
- **Docker**: runs as a container that starts with Docker, without a browser inside
- **Several children**: every data tool takes a `child` parameter
- **Groups and class members** (`aula_list_groups`, `aula_get_class_members`)
- **Automated tests** and CI on Linux and Windows

## Contents

- [How it fits together](#how-it-fits-together)
- [Setup with Docker and Tailscale Funnel](#setup-with-docker-and-tailscale-funnel)
- [Login and reconnect](#login-and-reconnect)
- [Without Docker](#without-docker)
- [Local use with Claude Desktop (stdio)](#local-use-with-claude-desktop-stdio)
- [Tools](#tools)
- [Configuration](#configuration)
- [Development and tests](#development-and-tests)
- [Troubleshooting](#troubleshooting)

## How it fits together

```
Claude (web / phone / desktop)
        │  HTTPS  https://<pc>.<tailnet>.ts.net/mcp/<token>
        ▼
Tailscale Funnel  ──►  http://127.0.0.1:7878  (the container, on your PC)
                                │  your Aula session, renewed with a refresh token
                                ▼
                            aula.dk
```

The server runs on your own PC. Funnel gives it a public HTTPS address; a long random token in the URL keeps others out. Your Aula tokens stay on the PC, in the Docker volume `aula-mcp_data`.

## Setup with Docker and Tailscale Funnel

### 1. Prerequisites

- **Docker** – on Windows, Docker Desktop set to start when you sign in
- A **MitID** login as a guardian on Aula
- **Tailscale** – <https://tailscale.com/download/windows>, signed in

### 2. Get the code

```powershell
git clone https://github.com/buhlj/aula-mcp-server.git
cd aula-mcp-server
```

### 3. Configure `.env`

```powershell
copy .env.example .env
notepad .env
```

Set `AULA_MCP_TOKEN` to at least 24 random characters:

```powershell
-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})
```

### 4. Build and start

```powershell
docker compose up -d --build --wait    # the build also runs the tests
curl.exe http://127.0.0.1:7878/health  # → ok
```

Run the same first command after an update. `docker compose logs --tail 100` shows the log.

### 5. Turn on Tailscale Funnel

Funnel must be allowed for your tailnet once: in the [Tailscale admin console](https://login.tailscale.com/admin/acls) enable **HTTPS certificates** (DNS page) and allow the `funnel` attribute for your device (Tailscale asks you to do this the first time you run the command below and gives a link).

```powershell
tailscale funnel --bg 7878
tailscale funnel status
```

`--bg` makes the setting permanent: Tailscale keeps publishing the port after reboots. `funnel status` shows your public address, for example `https://my-pc.tail1234.ts.net`.

### 6. Add the connector in Claude

In Claude, open **Settings → Connectors → Add custom connector** and enter:

```
https://my-pc.tail1234.ts.net/mcp/<your AULA_MCP_TOKEN>
```

The token in the path is how the server knows the request is yours, so treat the whole URL like a password. (Clients that can send headers may use `https://…/mcp` with `Authorization: Bearer <token>` instead.)

### 7. Log in to Aula once

Ask Claude: **"Log me into Aula"**. Claude gives you a link. Open it, preferably on a computer, and log in with MitID. The browser ends on an almost empty page with a "Fortsæt login" button. Do not press it; copy the whole address from the address bar and paste it to Claude. The address holds a one-time code that only this server can use, and only for a short time.

## Login and reconnect

The login uses the same OAuth flow as the Aula mobile app. This is unofficial, so Aula can change or block it. How long an unused refresh token lasts is not documented; the server renews it while it runs.

| Situation | What the server does |
|-----------|----------------------|
| PC or container restarts | Opens a new session with the stored tokens; retries with backoff (5 s → 5 min) until Aula answers |
| Aula ends the session | Opens a new one at the next keepalive, or before a tool call after 2 minutes of idle time |
| The access token runs out | Swaps the refresh token for a new pair and stores it before using it |
| Network or Aula briefly down | Keeps the login and reconnects with backoff |
| Aula refuses the refresh token | Marks the login expired; ask Claude to log you in again |

Each refresh token works once, so never run two servers on copies of the same data. `docker compose down` keeps the login; `docker compose down -v` deletes it.

## Without Docker

With Node.js 20+: `npm install`, `npm run build`, then `npm run start:http`. To start it when you sign in to Windows:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1     # add -Funnel to publish it
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1   # remove it again
```

Do not use this together with the container; both use port 7878.

## Local use with Claude Desktop (stdio)

Without HTTP mode, Claude Desktop can start the server itself. In `%APPDATA%\Claude\claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "aula": {
      "command": "node",
      "args": ["C:/projects/aula-mcp/server/dist/index.js"]
    }
  }
}
```

## Tools

Every data tool takes an optional `child` (first name, partial match, or `all`; default all children).

### Authentication

| Tool | Description |
|------|-------------|
| `aula_login` | Confirms the existing login, or gives a MitID login link |
| `aula_complete_login` | Finishes the login with the address the browser ended on |
| `aula_session_status` | Session and connection state (`connected`, `connecting`, `disconnected`, `expired`) |

### School data

| Tool | Description |
|------|-------------|
| `aula_list_children` | Your children and their schools |
| `aula_get_posts` | School announcements and updates |
| `aula_get_messages` | Recent messages |
| `aula_get_threads` / `aula_get_thread` | Message threads with full history |
| `aula_get_calendar` | Calendar events, filterable (lessons, excursions, special events) |
| `aula_get_daily_overview` | Today's attendance, check-in/out times, notes |
| `aula_get_gallery` | Recent photo albums (links) |
| `aula_get_meebook` | MeeBook weekly plans and book lists |
| `aula_find_people` | Search parents, children, teachers and staff by name |
| `aula_list_groups` | The groups each child is in (class, choir, SFO…); the class is marked `isClass` |
| `aula_get_class_members` | The children in a class or any group, optionally with guardians' names |
| `aula_get_attachment` / `aula_view_attachment` | Download and view a post or message attachment |

`aula_get_class_members` returns **names and roles only**. Aula's contact list also contains phone numbers, e-mails and addresses – including for people who have not agreed to show them – and the server never passes those on.

## Configuration

Set in `.env` (or the `env` block of a Claude Desktop config).

| Variable | Default | Description |
|----------|---------|-------------|
| `AULA_MCP_TOKEN` | – | Secret for HTTP mode, at least 24 characters (required with `--http`) |
| `AULA_MCP_PORT` | `7878` | HTTP port |
| `AULA_MCP_HOST` | `127.0.0.1` | HTTP interface; keep it local, Funnel connects locally. `compose.yaml` sets it inside the container |
| `AULA_CHILD_NAME` | first child | Default child for tools that need one |
| `AULA_INSTITUTION_NAME` | first found | School (partial match) |
| `AULA_API_URL` | `https://www.aula.dk/api/` | Aula API base URL |
| `PING_INTERVAL_MINUTES` | `15` | Keepalive interval; also how often a lost connection is retried at the latest |
| `AULA_DATA_DIR` | `./data` | Where `session.json`, logs and attachments are kept |

## Development and tests

```bash
npm install
npm run build
npm test            # unit tests + HTTP integration test (needs the build)
npm run test:unit   # unit tests only
npm run typecheck
npm run dev         # run from source (stdio)
```

Tests use Node's built-in test runner through `tsx`:

- `test/oauth.test.ts`, `test/sessionManager.test.ts` – login link and callback, token renewal and rotation, storage
- `test/connection.test.ts` – restore, keepalive, backoff, on-demand reconnect, and that network errors never throw away a valid session
- `test/groups.test.ts` – parsing groups and the contact list, choosing the class, paging, and that no contact details get through
- `test/http.integration.test.ts` – starts the built server in HTTP mode and checks health, token checks, the tool list and the not-logged-in answers

GitHub Actions runs all of it on Ubuntu and Windows for every push, and checks that the PowerShell scripts parse.

New Aula endpoints are added one at a time: a pure function in `src/lib/` with unit tests against recorded answer shapes, then a thin tool in `src/tools/`.

## Troubleshooting

**Claude says the connector can't be reached (502).** The PC is off or asleep, Docker or the container isn't running, or Funnel is off. Check `docker compose ps`, `docker compose logs --tail 100` and `tailscale funnel status`.

**"Aula could not be reached right now".** A network or Aula problem; the login is kept and the server keeps retrying. Nothing to do.

**"Call aula_login".** There is no login, or Aula refused the refresh token. Ask Claude to log you in.

**Claude does not know `aula_complete_login`.** Claude still has the old tool list; disconnect and reconnect the connector.

## How it works

The server uses [`@ilenhart/aula-apiclient-ts`](https://github.com/ilenhart/AulaAPIClient) for Aula's internal API and opens its sessions with OAuth tokens (`src/lib/oauth.ts`). Content from Aula is in Danish; Claude translates it.

## License

MIT – see [LICENSE](LICENSE). Original work by Isaac Lenhart.
