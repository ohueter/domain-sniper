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
- **WHOIS & RDAP** -- Registration, expiry, registrar details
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
- **Blacklist Check** -- 8 DNS blocklists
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
| `s` | Cycle status filter |
| `o` | Cycle sort |
| `b` | Portfolio dashboard |
| `?` | Help |
| `q` | Quit |

**Domain actions** (press `Enter` on a selected domain to open context menu):

| Key | Action |
|-----|--------|
| `r` | Register domain (shows the price and asks first) |
| `z` | Snipe (auto-register when it drops) |
| `p` | Add to portfolio |
| `d` | Suggest similar names |
| `v` | Generate variations |
| `e` | Check other TLDs |
| `w` | Tag for watching |
| `h` | View scan history |
| `c` | Clear cache |
| `Enter` | Rescan |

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

- a sniped domain expires, is about to drop, is bought, or could not be bought
- a drop catch succeeds or gives up
- a watched domain (`w`) becomes available or expires
- a sniped domain could not be checked three times in a row
- a scan in the TUI finds available or expired domains (one message per scan)

macOS also shows desktop notifications, except for scans. Send a test message to every service with:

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
- To register `.md` and `.it`, companies need `INWX_VAT_NUMBER` and private persons `INWX_ID_NUMBER` (ID card or passport). They are only sent for TLDs that require them.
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
