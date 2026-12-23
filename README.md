# domsniper

All-in-one domain intelligence toolkit -- WHOIS, DNS, security recon, portfolio management, and automated domain sniping. Built with Bun.

[![npm](https://img.shields.io/npm/v/domsniper)](https://www.npmjs.com/package/domsniper)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Install

```bash
# Run directly (no install)
bunx domsniper

# Install globally
bun add -g domsniper

# Or clone for development
git clone https://github.com/t-rhex/domain-sniper.git
cd domain-sniper && bun install
```

To run it around the clock on a server, see [Run it on a server with Docker](#run-it-on-a-server-with-docker).

**Requirements:** [Bun](https://bun.sh) runtime, `whois` and `dig` CLI tools.

## Quick Start

```bash
# Interactive TUI
domsniper

# Check a domain
domsniper example.com --headless

# JSON output (pipe to jq)
domsniper --headless --json example.com

# Full security recon
domsniper recon example.com

# Generate name ideas
domsniper suggest startup --check

# Snipe a domain (auto-register when it drops)
domsniper snipe add expiring-domain.com
domsniper snipe run
```

## Features

### Domain Intelligence
- **RDAP & WHOIS** -- Registration, expiry, registrar details (RDAP first, WHOIS for TLDs without it)
- **DNS Records** -- A, AAAA, MX, TXT, CNAME
- **HTTP Probe** -- Status, redirects, parked domain detection
- **SSL Certificates** -- Issuer, expiry, SANs, protocol
- **Domain Scoring** -- 0-100 (length, TLD, readability, brandability, SEO)
- **Wayback Machine** -- Archive history, snapshot count
- **Social Media** -- Username availability (12 platforms)
- **Tech Stack** -- 40+ technologies (CMS, frameworks, CDN, analytics)
- **Backlinks** -- PageRank + CommonCrawl estimation
- **Suggestions** -- Name ideas from keywords
- **TLD Expansion** -- Check a name across all major TLDs
- **Variations** -- Typos, plurals, prefixes, suffixes

### Security Recon (off by default, toggle with `n` key)

Actively probes the target's servers. Only use it on domains you are allowed to test.

- **Port Scanner** -- 20 ports, banner grabbing
- **Security Headers** -- 9 headers, A+ to F grading
- **Email Security** -- SPF/DKIM/DMARC audit
- **WAF Detection** -- 10 firewalls (Cloudflare, AWS, Akamai, etc.)
- **Blacklist Check** -- Spamhaus DBL, SURBL and URIBL
- **Sensitive Paths** -- 37 paths (.env, .git, admin panels, SQL dumps)
- **CORS Check** -- 6 attack vectors
- **Cert Transparency** -- Subdomain discovery via crt.sh
- **Subdomain Takeover** -- 16 services (GitHub Pages, Heroku, S3, etc.)
- **DNS Zone Transfer** -- AXFR vulnerability check
- **Reverse IP** -- Shared hosting discovery
- **ASN/Geolocation** -- Network, ISP, location

### Portfolio Manager
- Track domains with purchase price, renewal dates, registrar
- P&L tracking, transactions, valuations, ROI
- Renewal calendar with alerts (90/60/30/7 days)
- Health monitoring (WHOIS, DNS, HTTP, SSL)
- Categories, pipeline, bulk operations
- CSV export (portfolio, transactions, tax)

### Automation
- **Snipe Engine** -- Watch -> detect expiry -> auto-register -> notify
- **Watch Mode** -- Hourly monitoring
- **Drop Catch** -- 30-second polling for pending-delete domains
- **Notifications** -- Telegram, Slack, Discord, any webhook, macOS desktop

### HTTP Proxy
- Intercept and log HTTP traffic
- Request replay
- CA cert generation for HTTPS
- Credential redaction in logs

## TUI Usage

**Global shortcuts** (work anywhere):

| Key | Action |
|-----|--------|
| `/` or `i` | Scan domains |
| `f` | Load from file |
| `e` | TLD expansion |
| `Space` | Tag/untag domain |
| `Tab` | Cycle intel tabs (Overview / DNS / Security / Recon) |
| `n` | Toggle recon mode |
| `Backspace` | Remove from the list: the tagged domains, or the selected one |
| `Shift+X` | Remove all shown domains (asks first) |
| `u` | Rescan the tagged domains, or all that are shown |
| `s` | Cycle status filter |
| `o` | Cycle sort |
| `b` | Portfolio dashboard |
| `t` | Snipe list, see below |
| `?` | Help |
| `q` | Quit |

**Domain actions** (press `Enter` on a selected domain to open context menu):

| Key | Action |
|-----|--------|
| `r` | Register domain (shows the price and asks first) |
| `z` | Snipe (auto-register when it drops); asks for a price limit |
| `p` | Add to portfolio |
| `d` | Suggest similar names |
| `v` | Generate variations |
| `e` | Check other TLDs |
| `w` | Tag for watching |
| `h` | View scan history |
| `c` | Clear cache |
| `Enter` | Rescan |

**Scanned domains** stay in the list, with their results and tags, until you remove them. The details show how old a result is. Scanning a domain that is already in the list updates it. To clean up after trying many names, press `s` until only the taken ones are shown, then `Shift+X`. Rescanning with `u` never buys anything, even with `--auto-register`.

**Snipe list** (`t`; opens first if you have active snipes):

| Key | Action |
|-----|--------|
| `a` | Add a domain with a price limit |
| `Enter` | Change the price limit |
| `x` | Remove (asks first) |
| `t` or `Esc` | Close |

It shows when each domain was last checked and what came out, and warns you if the snipe engine does not seem to be running.

**Mouse:** Click domain list items, INTEL tabs, and footer buttons.

## CLI Commands

```bash
# Scanning
domsniper example.com --headless          # Quick check
domsniper --headless --json example.com   # JSON output
domsniper --headless --recon example.com  # With security recon
domsniper recon example.com              # Standalone recon report

# Domain discovery
domsniper suggest startup --check         # Generate + check ideas
domsniper expiring --tld com             # Browse expiring domains

# Sniping
domsniper snipe add example.com           # Add snipe target
domsniper snipe add example.com --max-price 20  # Do not pay more than 20
domsniper snipe list                      # List targets
domsniper snipe run                       # Start snipe engine
domsniper snipe report                    # Send a report about all targets now
domsniper dropcatch example.com           # Direct drop catch

# Portfolio
domsniper portfolio --dashboard           # Overview
domsniper portfolio --pnl                 # Profit & loss
domsniper portfolio --health              # Health check all domains
domsniper portfolio --renewals            # Renewal calendar
domsniper portfolio --export-csv out.csv  # Export

# Proxy
domsniper proxy start --port 8080         # Start interceptor
domsniper proxy history --host target.com # Browse captured traffic
domsniper proxy replay 42                 # Replay a request

# Utilities
domsniper db --stats                      # Database stats
domsniper config --show                   # View config
domsniper check-update                    # Check for updates
domsniper completions zsh                 # Shell completions
```

## Configuration

```bash
cp .env.example .env
```

Key settings:
- `REGISTRAR_PROVIDER` / `REGISTRAR_API_KEY` -- For domain registration (GoDaddy/Namecheap/Cloudflare)
- `REGISTRAR_PROVIDER=inwx` / `INWX_USERNAME` / `INWX_PASSWORD` -- For domain registration via INWX, see below
- `S3_BUCKET` / `S3_ACCESS_KEY_ID` -- Cloud export storage

```bash
# Persistent config
domsniper config --set concurrency=10
```

### Notifications

Set any of these in `.env`. Every service you set gets every notification:

| Setting | Service |
|---|---|
| `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` | Telegram, see below |
| `SLACK_WEBHOOK_URL` | Slack incoming webhook |
| `DISCORD_WEBHOOK_URL` | Discord webhook |
| `WEBHOOK_URL` | Anything else; receives the data as JSON |

You are notified when

- you buy a domain in the TUI (`r`), or `--auto-register` buys one
- a sniped domain expires, is about to drop, is bought, or could not be bought
- it is Monday, 9:00: a weekly report shows that the snipe engine is running and when each sniped domain was last checked
- a drop catch succeeds or gives up
- a watched domain (`w`) becomes available or expires
- a sniped domain could not be checked three times in a row
- a scan in the TUI finds available or expired domains (one message per scan)

If the weekly report does not come although there are active snipes, the snipe engine or its connection is down. If the engine was off on Monday, it sends the report when it starts again. `domsniper snipe report` sends one at any time.

macOS also shows desktop notifications, except for scans and purchases in the TUI. Send a test message to every service with:

```bash
domsniper notify test
```

Keep these values secret: anyone who has them can post in your channel. The older `notifications.webhookUrl` setting of the config file still works.

#### Telegram

1. Send `/newbot` to [@BotFather](https://t.me/BotFather) and put the token it gives you in `.env` as `TELEGRAM_BOT_TOKEN`.
2. Run `domsniper notify test`. It waits for a message, so that it can show you the chat ID.
3. Choose where the messages should go:
   - **Private chat:** open your bot, press Start and send it a message.
   - **Channel:** add the bot as an administrator who may post messages, then post something in the channel.
4. Copy the `TELEGRAM_CHAT_ID=…` line it shows into `.env`, and run the command again to get a test message.

For a public channel you can also use its name: `TELEGRAM_CHAT_ID=@yourchannel`.

### Price limits

`--max-price` is in the currency of your registrar account. If the price is higher, or the registrar reports none (Namecheap, Cloudflare), nothing is bought.

### INWX

INWX runs in its **sandbox** unless you set `INWX_ENV=production`. The sandbox is a separate, free test system with its own accounts ([ote.inwx.de](https://ote.inwx.de)); registrations there are not real.

```bash
REGISTRAR_PROVIDER=inwx
INWX_USERNAME=your-sandbox-username
INWX_PASSWORD=your-sandbox-password
```

- The domain owner is the default registrant of your account, or the contact set in `INWX_REGISTRANT_ID`. The other contacts are your account's defaults, or the owner if there are none.
- Some TLDs, such as `.md` and `.it`, need `INWX_ID_NUMBER` (ID card or passport) from private persons or `INWX_VAT_NUMBER` from companies. They are only sent for TLDs that require them. See the [requirements by TLD](#appendix-inwx-requirements-by-tld).
- For `.dev`, `.app` and similar TLDs, the app confirms to INWX that you know that browsers open websites there only over HTTPS.
- New domains use the default nameservers of your account. Add the DNS records at INWX to connect a website or email.
- Domains are renewed (and charged) automatically. Set `INWX_RENEWAL_MODE=AUTOEXPIRE` to let them expire instead.
- Prices include VAT. Premium domains are only bought with a price limit.
- Accounts with two-factor authentication need `INWX_OTP_SECRET` (see below).

#### Two-factor authentication

`INWX_OTP_SECRET` is the secret your authenticator app creates its codes from, not one of the 6-digit codes. INWX calls it the "shared secret" and shows it only while you turn on two-factor authentication ("Mobile TAN"):

1. Log in to INWX ([ote.inwx.de](https://ote.inwx.de) for the sandbox) and turn on Mobile TAN in your account settings. If it is already on and you did not save the secret, turn it off and on again; this creates a new secret.
2. Copy the code next to the QR code into `.env` as `INWX_OTP_SECRET`.
3. Scan the QR code with your authenticator app and finish the setup. Replace any old entry for this account, because its codes no longer work.

To check the secret, compare this code with the one in your authenticator app:

```bash
bun -e 'import { generateTotp } from "./src/core/inwx.ts"; console.log(generateTotp(process.env.INWX_OTP_SECRET))'
```

INWX accepts each code only once, so a second login within 30 seconds waits for the next code. Sandbox and production accounts have different secrets. Anyone who can read `.env` has both your password and your second factor, so keep the file private.

#### Testing

Test the connection, including a sandbox registration:

```bash
INWX_SANDBOX_TEST=1 bun test tests/inwx.sandbox.test.ts
```

## How often snipes are checked

| Domain | Lookup (RDAP or whois) |
|---|---|
| in use | every hour |
| expired, or deleted but still restorable | every 5 minutes |
| about to be released ("pending delete") | every 30 seconds |

Some registries, such as those of `.at`, `.be`, `.ch`, `.eu` and `.nl`, do not publish an expiry date, so nothing announces a drop. For these domains, the app also asks the registry's DNS server every minute whether the domain still exists. Once it is missing there, a lookup follows every 5 minutes.

For `.de` and `.md`, the DNS server is always asked, and the lookup follows every minute once the domain is missing there or has expired.

If a registry replies that the app asks too often, only the intervals in the table apply for an hour.

If an order is refused, for example because your balance is too low, the engine tries again at most 3 times: after 30 seconds, 5 minutes and 1 hour. Then it gives up, so that your registrar does not block you. You get a message after the first and the last attempt. Once the problem is solved, select the domain in the snipe list and press `Enter` to start again. A price above your limit is not tried again at all.

A deleted `.de` domain is held back for about 30 days before anyone can register it.

## Run it on a server with Docker

The container runs the snipe engine around the clock and starts again after a crash or reboot. The server needs Git and Docker with Docker Compose, but not Bun.

1. Get the code:

   ```bash
   git clone https://github.com/ohueter/domain-sniper.git
   cd domain-sniper
   ```

2. Create the settings file, which only you can read, and fill in your registrar and [notifications](#notifications). If you already have a `.env` on another computer, copy that one instead.

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

3. Build and start it:

   ```bash
   docker compose up -d --build
   ```

4. Check that notifications arrive and that the engine is running:

   ```bash
   docker compose exec sniper domsniper notify test
   docker compose logs
   ```

5. Open the dashboard and add domains:

   ```bash
   docker compose exec sniper domsniper
   ```

INWX uses its free test system until you set `INWX_ENV=production`, together with the login of your real account, and run `docker compose up -d` again. The log shows `inwx SANDBOX` as long as nothing real is bought.

The container uses UTC. For the weekly report at 9:00 your time, add your time zone to `.env`, for example `TZ=Europe/Berlin`.

Put values with special characters such as `$` or `#` in single quotes in `.env`: `INWX_PASSWORD='pa$$word#1'`.

| Task | Command |
|---|---|
| Open the dashboard | `docker compose exec sniper domsniper` |
| Add a domain | `docker compose exec sniper domsniper snipe add example.com --max-price 50` |
| Show the list | `docker compose exec sniper domsniper snipe list` |
| Send the weekly report now | `docker compose exec sniper domsniper snipe report` |
| Test notifications | `docker compose exec sniper domsniper notify test` |
| Read the log | `docker compose logs -f` |
| Apply changes to `.env` | `docker compose up -d` |
| Update | `git pull && docker compose up -d --build` |

- The engine picks up new domains within 30 seconds. You can close the dashboard; the engine keeps running.
- In the dashboard, `t` shows the snipe list, where you can add, change and remove domains. You can also scan a domain and press `z`.
- For expired domains, the dashboard also offers to watch from its own window. Decline that on the server, where the engine already does it.
- All data is in the Docker volume `data` (`~/.domain-sniper` in the container). It survives updates and `docker compose down`, but **not** `docker compose down -v`.
- The list on the server is separate from the one on your own computer.

To make a backup:

```bash
docker compose stop && docker compose cp sniper:/home/bun/.domain-sniper ./backup && docker compose start
```

## Architecture

```
src/core/              Portable business logic (40+ modules)
src/core/db.ts         SQLite database (scans, portfolio, cache, snipes)
src/proxy/             HTTP/HTTPS interceptor
src/app.tsx            TUI (React + @opentui)
src/index.tsx          CLI (Commander)
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/SECURITY.md](docs/SECURITY.md).

## Contributing

1. Fork and clone
2. `bun install`
3. Write tests: `bun test`
4. Type check: `bunx tsc --noEmit`
5. Submit PR

## License

MIT

## Appendix: INWX requirements by TLD

Most TLDs need nothing extra, including `.com`, `.net`, `.org`, `.io`, `.ai`, `.co`, `.me`, `.de`, `.at`, `.ch`, `.nl`, `.fr` and `.eu`. The others are listed here for owners who live in the EU, but not in the TLD's own country. Owners elsewhere may need other values, such as an Italian tax code for `.it`.

As of December 2026, according to the INWX sandbox. INWX can change these rules, and registries may have further conditions.

### Covered by a setting

| Setting | Owner | TLDs |
|---|---|---|
| `INWX_ID_NUMBER` | private person | `.al` `.ao` `.ax` `.ba` `.by` `.it` `.lk` `.ma` `.md` `.nu` `.pa` `.ro` `.rs` `.se` `.sg` `.uz` |
| `INWX_VAT_NUMBER` | company | `.ao` `.az` `.ba` `.gw` `.hr` `.it` `.lv` `.md` `.pt` `.rs` `.uz` |
| `INWX_VAT_NUMBER` | private person | `.gw` |
| both | company | `.al` |
| none, confirmed automatically | anyone | HTTPS-only TLDs: `.app` `.boo` `.dad` `.day` `.dev` `.eat` `.esq` `.fly` `.foo` `.here` `.ing` `.meme` `.mov` `.nexus` `.page` `.phd` `.prof` `.rsvp` `.zip` |

Endings below these TLDs, such as `.co.it`, usually need the same. If a value is missing, INWX refuses the order and the app names the setting.

### Not covered

These need values that the app cannot send, so register them on the INWX website. The table names only those values; an ID or VAT number may be needed as well. "OK" means that this kind of owner can use the app, with the setting from the table above if it is listed there.

| TLDs | Company | Private person |
|---|---|---|
| `.ax` `.lk` `.nu` `.ro` `.se` `.sg` | company number | OK |
| `.lt` `.tw` | company number | OK |
| `.ma` | tax number | OK |
| `.tr` | tax number and tax office | OK |
| `.az` `.pt` | OK | tax number |
| `.ru` `.su` | OK | date of birth, issuer and issue date of the ID |
| `.cy` `.fi` | company number | date of birth |
| `.no` | company number | Norwegian personal identifier |
| `.rio` | Brazilian company tax number | Brazilian personal tax number |
| `.th` | company number | company number |
| `.kg` | tax number | tax number, issuer and issue date of the ID |
| `.sm` | legal representative | tax number, date and city of birth |
| `.ee` | company number, dates of birth of the admin and tech contacts | dates of birth of the owner, admin and tech contacts |
| `.moscow` | tax number, date of birth and ID of the admin contact | the same, and the owner's date of birth |
| `.vn` | company number, ID of the admin contact | ID of the admin contact |
| `.bg` | ID of the admin contact, two confirmations | ID of the admin contact, one confirmation |
| `.cn` | company number, one confirmation | one confirmation |
| `.hk` | industry, country of the ID | country of the ID |
| `.ir` | details of the company's registration | issuer and country of the ID |
| `.ve` | company number, trademark number | trademark number |
| `.ua` | trademark number | trademark number |
| `.es` | Spanish ID fields of all contacts | Spanish ID fields of all contacts |
| `.au` | company number, eligibility details | company number, eligibility details |
| `.us` | intended use and connection to the US | intended use and connection to the US |
| `.ca` `.ie` | type of owner | type of owner |
| `.swiss` | intended use, Swiss company ID | intended use, Swiss personal ID |
| `.zuerich` | company ID | company ID |
| `.ni` `.py` | intended use, company number | intended use |
| `.barcelona` `.cat` `.dj` `.eus` `.gal` `.madrid` `.quebec` `.radio` `.scot` `.sport` | intended use | intended use |
| `.gm` | intended use, one confirmation | intended use, one confirmation |
| `.dk` | two confirmations | two confirmations |
| `.hu` `.mk` | consent to a trustee | consent to a trustee |
| `.ae` `.bank` `.channel` `.coop` `.gay` `.insurance` `.music` `.new` `.ngo` `.ong` `.travel` | confirmation that you meet the registry's conditions | confirmation that you meet the registry's conditions |
| `.aero` | ID and key from the registry | ID and key from the registry |

### Look up a TLD

This prints the current rules for a TLD, here `.md`. It uses the INWX login from `.env` and does not order anything:

```bash
bun -e 'import { InwxClient } from "./src/core/inwx.ts"; import { loadConfigFromEnv } from "./src/core/registrar.ts"; const inwx = new InwxClient(loadConfigFromEnv()); console.log(JSON.stringify((await inwx.call("domain.getextradatarules", { tld: "md" })).resData, null, 2)); await inwx.logout()'
```
