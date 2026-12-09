# Aula MCP Server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server that gives Claude access to [Aula.dk](https://www.aula.dk), the Danish school platform. Ask Claude about your children's school day, upcoming events, messages from teachers, who is in the class and more, translated from Danish on the fly.

This is a fork of [ilenhart/aula-mcp-server](https://github.com/ilenhart/aula-mcp-server) that adds:

- **Remote use** from claude.ai and the Claude mobile app: an HTTP mode published with **Tailscale Funnel**
- **Automatic reconnect**: the stored Aula session is restored after a restart and reconnected after network drops; only a real "session expired" from Aula needs a new MitID scan
- **Autostart on Windows**, with a supervisor that restarts the server if it stops
- **Several children**: every data tool takes a `child` parameter
- **Groups and class members** (`aula_list_groups`, `aula_get_class_members`)
- **Automated tests** and CI on Linux and Windows

## Contents

- [How it fits together](#how-it-fits-together)
- [Setup on Windows with Tailscale Funnel](#setup-on-windows-with-tailscale-funnel)
- [Start automatically and reconnect](#start-automatically-and-reconnect)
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
Tailscale Funnel  ──►  http://127.0.0.1:7878  (this server, on your PC)
                                │  your Aula session (PHPSESSID)
                                ▼
                            aula.dk
```

The server runs on your own PC. Funnel gives it a public HTTPS address; a long random token in the URL keeps others out. Your Aula session never leaves the PC.

## Setup on Windows with Tailscale Funnel

### 1. Prerequisites

- **Node.js 20+** – <https://nodejs.org>
- **Google Chrome** – used once per login to show the MitID QR code
- **Git**
- A **MitID** login with access to your children on Aula
- **Tailscale** – <https://tailscale.com/download/windows>, signed in

### 2. Get the code and build it

```powershell
cd C:\projects
git clone https://github.com/buhlj/aula-mcp-server.git aula-mcp
cd aula-mcp
npm install
npm run build
npm test          # optional: runs the test suite
```

Already have the original running? Point the existing folder at this fork instead:

```powershell
cd C:\projects\aula-mcp\server
git remote set-url origin https://github.com/buhlj/aula-mcp-server.git
git fetch origin
git stash            # keeps any local edits aside
git checkout -B main origin/main
npm install
npm run build
```

Your `.env` and `data\` folder (with `session.json`) are not in git, so they are kept.

### 3. Configure `.env`

```powershell
copy .env.example .env
notepad .env
```

Set at least:

```ini
BROWSER_EXECUTABLE_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
AULA_MCP_TOKEN=<at least 24 random characters>
AULA_MCP_PORT=7878
```

Make a token in PowerShell:

```powershell
-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})
```

### 4. Test it locally

```powershell
npm run start:http
# in a second window:
curl http://127.0.0.1:7878/health      # → ok
```

Stop it with Ctrl+C when it works.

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

Ask Claude: **"Log me into Aula"**. Chrome opens on the PC with the MitID QR code (Claude also shows it); scan it with the MitID app. The session is saved in `data\session.json` and kept alive.

## Start automatically and reconnect

Install the autostart task once (from the project folder, in a normal – not admin – PowerShell):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Funnel
```

This:

- registers the scheduled task **"Aula MCP Server"** that starts at your Windows logon (30 s delay so the network is up);
- runs `scripts\run-server.ps1`, a small supervisor that restarts the server 10 s after it stops, and writes everything to `data\server.log` (rotated at 5 MB);
- tells Windows to restart the task if it fails (every minute, no time limit);
- with `-Funnel`, runs `tailscale funnel --bg <port>` so the public address stays the same.

The task runs in your desktop session because the MitID login needs a visible Chrome window. For a PC that should come back on its own after a power cut, turn on automatic sign-in for your Windows user and stop the PC from sleeping (`powercfg /change standby-timeout-ac 0`).

What happens on its own:

| Situation | What the server does |
|-----------|----------------------|
| PC/server restarts | Restores the session from `data\session.json`; retries with backoff (5 s → 5 min) until the network and Aula answer |
| Network or Aula briefly down | Keeps the session, keeps the last client through one or two failed pings, then reconnects with backoff |
| A tool is called while reconnecting | Waits up to 20 s for the reconnect, then answers that Aula is unreachable (the session is kept) |
| Aula says the session is invalid | Marks it expired; Claude must call `aula_login` and you scan a new QR code |
| Claude can't reach the server | Claude's connector reconnects by itself once the PC and Funnel are back; the URL does not change |

Remove it again with:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1          # add -Funnel to also turn Funnel off
```

## Local use with Claude Desktop (stdio)

Without HTTP mode, Claude Desktop can start the server itself. In `%APPDATA%\Claude\claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "aula": {
      "command": "node",
      "args": ["C:/projects/aula-mcp/dist/index.js"],
      "env": {
        "BROWSER_EXECUTABLE_PATH": "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
      }
    }
  }
}
```

## Tools

Every data tool takes an optional `child` (first name, partial match, or `all`; default all children).

### Authentication

| Tool | Description |
|------|-------------|
| `aula_login` | Confirms the existing session, or opens Chrome with the MitID QR code |
| `aula_check_auth` | Polls until the QR code has been scanned |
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
| `BROWSER_EXECUTABLE_PATH` | – | Path to `chrome.exe` (needed for login) |
| `AULA_MCP_TOKEN` | – | Secret for HTTP mode, at least 24 characters (required with `--http`) |
| `AULA_MCP_PORT` | `7878` | HTTP port |
| `AULA_MCP_HOST` | `127.0.0.1` | HTTP interface; keep it local, Funnel connects locally |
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

- `test/connection.test.ts` – restore, keepalive, backoff, on-demand reconnect, and that network errors never throw away a valid session
- `test/groups.test.ts` – parsing groups and the contact list, choosing the class, paging, and that no contact details get through
- `test/http.integration.test.ts` – starts the built server in HTTP mode and checks health, token checks, the tool list and the not-logged-in answers

GitHub Actions runs all of it on Ubuntu and Windows for every push, and checks that the PowerShell scripts parse.

New Aula endpoints are added one at a time: a pure function in `src/lib/` with unit tests against recorded answer shapes, then a thin tool in `src/tools/`.

## Troubleshooting

**Claude says the connector can't be reached (502).** The PC is off or asleep, the server isn't running, or Funnel is off. Check `data\server.log`, `Get-ScheduledTask "Aula MCP Server"`, `curl http://127.0.0.1:7878/health` and `tailscale funnel status`.

**"Aula could not be reached right now".** A network or Aula problem; the session is kept and the server keeps retrying. Nothing to do.

**"Session expired" / "Call aula_login".** Aula rejected the session (it happens after a while or after Aula maintenance). Ask Claude to log you in and scan the QR code.

**Chrome doesn't open.** Check `BROWSER_EXECUTABLE_PATH`, and that the server runs in your desktop session (the scheduled task does).

## How it works

The server uses [`@ilenhart/aula-apiclient-ts`](https://github.com/ilenhart/AulaAPIClient) for Aula's internal API, and `puppeteer-core` with your installed Chrome to capture the session cookie after the MitID login. Content from Aula is in Danish; Claude translates it.

## License

MIT – see [LICENSE](LICENSE). Original work by Isaac Lenhart.
