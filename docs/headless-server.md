# Headless Server (Machine B) & Cloudflare Email OTP Setup

Use the `server` profile for a trusted owner's headless Linux/ARM server (**Machine B**). It exposes Dev plus Local (`terminal`, `skill-library`, owner MCPs, and the hidden `dev` fallback mirror) with no desktop, WSLg, Host, or Browser providers.

## 1. Install on Machine B

Prerequisites: Linux with user-systemd, Node.js 24+, `npm`, `tmux`, `git`, `curl`, `flock`, and native `cloudflared` (`aarch64` or `x86_64`).

```bash
git clone <your-webharness-repo> ~/repo/webharness
cd ~/repo/webharness
cp .env.example .env
# Set MCP_PUBLIC_URL=https://mcp-server.example.com and MCP_TUNNEL_NAME=<tunnel-name-or-empty>

./bin/webharness doctor --profile server
./bin/webharness setup --profile server --enable-startup
just init-connector-policy   # optional: copy-if-missing starter policy (auto-detects Gemini)
just sync-skills             # optional: sync local Skillshare skills into gitignored skill-library/packs/
./bin/webharness status
```

## 2. Cloudflare Tunnel with an existing domain

If you already manage a domain on Cloudflare (e.g. `example.com`) and run Machine A on `mcp.example.com`, give Machine B its own tunnel, UUID, hostname (`mcp-server.example.com`), and OAuth state. Never share one tunnel UUID across two MCP hosts as replicas.

Run these steps once from **Machine A** (which has a browser and your Cloudflare account login):

```bash
# 1. Authenticate cloudflared once on Machine A (opens browser, saves ~/.cloudflared/cert.pem)
cloudflared tunnel login

# 2. Create a dedicated tunnel for Machine B
cloudflared tunnel create webharness-arm
# Note the printed Tunnel UUID and credentials file: ~/.cloudflared/<UUID>.json

# 3. Route a subdomain on your existing Cloudflare domain to the new tunnel UUID
#    (--config /dev/null prevents Machine A's default tunnel config from hijacking the route)
cloudflared tunnel --config /dev/null route dns <TUNNEL_UUID> mcp-server.example.com

# 4. Copy ONLY that tunnel's JSON credential to Machine B (keep cert.pem on Machine A)
scp ~/.cloudflared/<TUNNEL_UUID>.json user@machine-b:~/.cloudflared/
ssh user@machine-b 'chmod 600 ~/.cloudflared/<TUNNEL_UUID>.json'
```

## 3. Approve headless Machine B from Machine A via Cloudflare Access Email OTP

Machine B has no browser, and web connectors (ChatGPT, Claude, Gemini) register their own HTTPS callbacks (`https://<platform>/callback`). You approve each connector from **Machine A's browser**. **Cloudflare Zero Trust Access (Email One-Time PIN)** protects the browser-facing routes. The bridge verifies the signed Access identity before displaying or accepting consent.

### Browser routes behind Access

Both `personal` and `server` support email sign-in. Keep the existing profile, port, and unrelated tunnel routes. Use a separate Access application for each machine, with both paths below in that application. Keep protocol traffic outside the interactive login.

| Path | Cloudflare Access | Routed to |
|---|---|---|
| `/authorize`, `/oauth/consent` | **Protected (owner email OTP only)** | `http://127.0.0.1:3050` |
| `/mcp`, `/register`, `/token`, `/revoke`, `/.well-known/*`, `/health/ready`, `/v1/*` | **No Access app** (direct protocol/Bearer traffic) | `http://127.0.0.1:3050` |

Never apply Access to the whole hostname—interactive login on `/mcp`, `/register`, `/token`, or `/.well-known/*` breaks MCP clients.

### One-time Cloudflare Zero Trust setup (on Machine A browser)

1. In your Cloudflare Zero Trust organization, enable [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/) as a login method.
2. Go to **Access** -> **Applications** -> **Add an application** -> **Self-hosted**.
3. Name it (e.g. `WebHarness Machine B Approval`) and set **Session Duration** to `720h` (30 days—this only governs browser approval logins, not MCP tokens).
4. Add these paths for the public hostname in that same application:
   - `mcp-server.example.com` with path `authorize`
   - `mcp-server.example.com` with path `oauth/consent`
5. Select **One-time PIN** as the application's only login method. Set the **Allow** policy's single **Include** rule to **Emails** with `owner@example.com` replaced by your exact address. Check for other Allow or Bypass policies. A second Include rule for the login method would allow other addresses to qualify. See [Cloudflare policy rules](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/).
6. Save the application and copy two values from its **Overview** tab:
   - **Team domain prefix (`teamName`)**: the `<team>` part of `<team>.cloudflareaccess.com`.
   - **Application Audience (`AUD`) Tag**: the 64-character hex string.

**Before upgrading an existing Access deployment**, add the owner email to the bridge service. Use the same address as the Cloudflare Allow policy. Keep existing team and audience values for this machine. For a new installation, create `~/.config/systemd/user/mcp-dev-bridge.service.d/46-webharness-owner.conf` outside the checkout and replace all three example values.

```ini
[Service]
Environment=WEBHARNESS_ACCESS_TEAM=your-team
Environment=WEBHARNESS_ACCESS_AUD=replace-with-the-application-audience
Environment=WEBHARNESS_ACCESS_OWNER_EMAIL=owner@example.com
```

Run `systemctl --user daemon-reload` before restarting the bridge. Partial Access configuration prevents startup. The bridge checks the signed email on review and submission, ignoring letter case only. Lists, domains and wildcards are invalid. The bridge cannot control who receives an email from Cloudflare.

Setting only the owner email enables the permission picker while preserving local admin sign-in and workstation approval. Email OTP requires both the team and audience plus the corresponding Cloudflare application. Existing grants and token lifetimes are unchanged.

### Configure `~/.cloudflared/config.yml` on Machine B

Put the Access-validated approval rule **above** the unguarded protocol rule (replace `3050` if you changed `MCP_ONE_MCP_PORT`):

```yaml
tunnel: <TUNNEL_UUID>
credentials-file: /home/<user>/.cloudflared/<TUNNEL_UUID>.json

ingress:
  - hostname: mcp-server.example.com
    path: '^/(authorize|oauth/consent)/?$'
    service: http://127.0.0.1:3050
    originRequest:
      access:
        required: true
        teamName: <YOUR_TEAM_NAME>
        audTag:
          - <YOUR_APPLICATION_AUDIENCE_TAG>
  - hostname: mcp-server.example.com
    path: '^/(mcp/?|health/ready|\.well-known/oauth-(authorization-server|protected-resource)(/mcp)?|token|register|revoke|v1/.*)$'
    service: http://127.0.0.1:3050
  - service: http_status:403
```

Validate and restart on Machine B, then verify from Machine A before connecting an AI client:

```bash
# On Machine B:
cloudflared tunnel ingress validate
# Reload the tunnel using its service manager if you changed its ingress rules.
systemctl --user daemon-reload
./bin/webharness restart --wait

# From Machine A:
curl -sS -o /dev/null -w "health=%{http_code}\n" https://mcp-server.example.com/health/ready      # expect 200
curl -sS -o /dev/null -w "authorize=%{http_code}\n" https://mcp-server.example.com/authorize  # expect Access redirect or denial
curl -sS -o /dev/null -w "consent=%{http_code}\n" https://mcp-server.example.com/oauth/consent # expect Access redirect or denial
curl -fsS https://mcp-server.example.com/.well-known/oauth-authorization-server # expect JSON
```

### How the Email OTP approval flow works (Machine A -> Machine B)

1. In ChatGPT, Claude, or Gemini on **Machine A's browser**, add a new custom MCP app pointing to `https://mcp-server.example.com/mcp`.
2. The AI platform calls `POST /register` (unguarded) and redirects Machine A's browser to `https://mcp-server.example.com/authorize?...`.
3. **Cloudflare Access intercepts `/authorize`** and displays an email login prompt on Machine A.
4. Enter the exact owner email from the Allow policy. Check that inbox for the PIN.
5. Paste the 6-digit code in Machine A's browser. Cloudflare issues a signed Access JWT cookie and forwards the request through Tunnel B.
6. `cloudflared` on Machine B validates the JWT (`teamName` + `audTag`). The bridge independently checks the assertion signature, issuer, audience, expiry, and user identity, then displays consent at `/authorize`.
7. Check the connector, machine hostname and return address. Requested groups start selected. Clear any you do not need. Choose **Deny** to cancel, or leave at least one selected and choose **Approve**. The bridge verifies the signed owner identity again on `POST /oauth/consent`. The browser returns to the registered HTTPS callback and the platform exchanges the code at `POST /token`.

### Verify a phone or second computer

Start a fresh connection from the connector in a private browser window on each device. Keep the original tab open while checking email. Confirm that the browser returns to the connector and that only the selected groups are available. Repeat with **Deny** and confirm the new connection is declined. This flow approves a connector on the target machine. It does not sign you into the host operating system.

| Symptom | What to check |
|---|---|
| The browser shows the admin password form | Verify the hostname, bridge profile, team and audience. An owner email alone leaves admin sign-in active. |
| Cloudflare accepts the PIN but WebHarness returns 403 | Compare the signed-in address with the bridge owner setting. Check that both paths use the same Access application and its audience matches the tunnel and bridge. Restart the connection after a bridge restart. |
| Discovery or token exchange shows an HTML login | Restrict the interactive Access application to the two approval paths. |
| You need to verify who can sign in | Inspect the application's effective policies in Cloudflare. A login prompt or redirect alone cannot prove an email restriction. |

The Cloudflare browser session and connector grant expire independently. See [token lifetime and revocation](oauth-clients.md#lifetime-and-revocation) for profile differences.

*(Note: Clients using loopback redirects like `http://127.0.0.1:PORT/callback` must run on the same machine as the browser; use hosted web connectors for cross-device approval.)*

## 4. Fallback: temporary SSH approval (before Cloudflare Access is set up)

With the Access environment settings unset on the bridge, omit the browser routes (`/authorize`, `/admin`, and `/admin/*`) from public ingress and forward Machine B's port temporarily from Machine A:

```powershell
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:43070:127.0.0.1:3050 YOUR_SERVER_ALIAS
curl.exe -sS -o NUL -w "%{http_code}\n" http://127.0.0.1:43070/health/ready  # expect 200
```

Start connector setup in your browser, replace only the `/authorize?...` origin with `http://127.0.0.1:43070` (keep the full path/query intact), and complete sign-in and approval on the forwarded origin. Then press `Ctrl+C` on the SSH forward. Never commit full authorization/callback URLs.

## 5. Upgrades, CLI accelerators & `pueued.service`

- **One-command host-local upgrade:** Once `just` is installed, run `just update` directly on Machine B (`git pull --ff-only origin main`, auto-detects `MCP_BRIDGE_PROFILE=server` from `bridge.env`, and runs `just deploy`). Preserves `.env`, tunnel credentials, OAuth state, and `tmux`.
- **Headless CLI toolbox:** `scripts/bootstrap-server.sh` qualifies the required core (`git`, `rg`, `jq`, `node`, `tmux`) and installs optional accelerators (`ast-grep`, `fd`, `yq`, `pueue`, `pueued`, `difft`, `just`, `scc`, `hyperfine`, `mcp-inspector`) best-effort via `scripts/setup-personal-toolbox.sh --headless` (idempotent, SHA-256 verified, `--ignore-scripts` for `mcp-inspector`, `sudo -n` guarded).
- **Restart-proof builds:** `--enable-startup` (or `scripts/install-pueued-user.sh`) installs `pueued.service` (`parallel=1`) in its own user-systemd cgroup so `just queue <cmd>` survives bridge restarts.

## 6. Optional headless Browser Fast (aarch64/x86_64, no GPU)

To opt into `browser-fast` (and optionally `browser-devtools`) on a headless server via `MCP_LOCAL_SERVERS_FILE`:

1. Install `xvfb`, fonts, Chromium (`npx playwright install chromium`), and the standalone WH Browser CLI.
2. Run persistent user units for `Xvfb :99` and Chromium with `--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir=%h/.local/state/mcp-dev-bridge/chrome-profile --no-sandbox --use-gl=angle --use-angle=swiftshader --disable-dev-shm-usage`.
3. Set `~/.config/mcp-dev-bridge/browser-fast.json` to `{"version":1,"linux":{"browser":"cloakbrowser","cdpPort":9222}}` (V1 external CDP selector).
4. Register the absolute path to `wh-browser` with arguments `["mcp","fast"]` (optionally `["mcp","devtools"]` with `DISPLAY=:99`) in `MCP_LOCAL_SERVERS_FILE`, re-render, and restart. Keep port `9222` loopback-only.
