# Public access through Cloudflare

How to reach the library from outside the tailnet (#14): a Cloudflare Tunnel (no open ports), Cloudflare Access in front, and the app's own login behind it. The tailnet route (`tailscale serve`) keeps working unchanged.

```
browser ──HTTPS──> Cloudflare: Access login, no caching ──tunnel──> cloudflared ──> app :8080 ──> app login
tailnet device ──HTTPS──> tailscale serve ─────────────────────────────────────────> app :8080 ──> app login
```

Placeholders below: `library.example.com` is your public hostname, `<your-team>` your Zero Trust team name. Keep real values in `.env` and the Cloudflare dashboard, never in this repo.

## Before you start

- The owner account must already exist. The app refuses first-run setup through Cloudflare, so create it over the tailnet first.
- `TRUST_PROXY=1` (the default) is right for both routes: the app believes only the proxy directly in front of it.

## 1. Access application (do this first)

Create the login before the hostname exists, so the site is never public without one.

**Zero Trust → Access → Applications → Add an application → Self-hosted**

- Application domain: `library.example.com`.
- Session duration: something long, such as 1 month. When the Access session ends, the app's background requests fail until you reload the page and sign in to Access again.
- Policy: action **Allow**, Include → **Emails** → your address (or **Emails ending in** for a family domain). One-time PIN login works without extra setup.
- After saving, copy the **Application Audience (AUD) Tag** from the application's overview. You need it in step 5.

## 2. Tunnel and public hostname

**Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**, name it `library`. Copy the token from the install command. It is a secret.

Run the connector in **one** of two ways:

- **Next to the app in Docker Compose** (recommended): in `.env` set

  ```sh
  COMPOSE_PROFILES=cloudflare
  TUNNEL_TOKEN=<paste the token>
  ```

  then `docker compose up -d`. Service URL in the next step: `http://library:8080`.
- **As a system service on the host**: `cloudflared service install <token>` (see [hosting.md](hosting.md#5b-tunnel)). Service URL: `http://localhost:8080`.

Then add the route (**Public hostname**, called **Published application routes** in newer dashboards): subdomain `library`, your domain, type `HTTP`, and the service URL above. Cloudflare creates the DNS record.

## 3. Never cache the library

Book files and covers are sent as `Cache-Control: private, max-age=31536000, immutable` and API data as `private, no-store`, so Cloudflare's default rules won't store them. A rule makes that hold even if someone adds a "cache everything" rule later:

**Your domain → Caching → Cache Rules → Create rule**: When **Hostname equals** `library.example.com`, then **Bypass cache**. (At the very least, cover URI paths starting with `/api/`.)

Also turn on **SSL/TLS → Edge Certificates → Always Use HTTPS**, so the session cookie (sent with `Secure` through Cloudflare) always works.

## 4. Tell the app its public hostname

In `.env`:

```sh
PUBLIC_HOSTNAME=library.example.com
```

The app spots requests through Cloudflare by the headers Cloudflare always adds (`CF-Ray`, `CF-Connecting-IP`), and by this hostname as a second signal. For those requests it refuses first-run setup and always marks the session cookie `Secure`.

## 5. Turn on the Access check in the app (optional, recommended)

With this on, the app itself checks the Cloudflare Access login on every request that came through Cloudflare. A mistake in the Access policy then still doesn't expose the app's login page. Tailnet requests don't need it.

```sh
CF_ACCESS_TEAM_DOMAIN=<your-team>.cloudflareaccess.com
CF_ACCESS_AUD=<the AUD tag from step 1>
```

`docker compose up -d` to apply. The app fetches the team's public keys from `https://<your-team>.cloudflareaccess.com/cdn-cgi/access/certs` (cached for an hour) and checks the `Cf-Access-Jwt-Assertion` header's signature, audience, issuer and expiry. Requests through Cloudflare without a valid one get `403`. If the keys can't be fetched at first, they get `503`.

## Check each step

From outside the tailnet (or with Tailscale off):

```sh
# Access is in front: a redirect to the Access login, not the app.
curl -sI https://library.example.com/ | grep -iE '^(HTTP|location)'
#   HTTP/2 302
#   location: https://<your-team>.cloudflareaccess.com/cdn-cgi/access/login/...

curl -sI https://library.example.com/api/library | head -1    # also 302: the API is covered too
```

In a browser: `https://library.example.com` shows the Cloudflare login first (enter your email, then the PIN), and after that **the app's own login**. Signing in there opens the library.

With an Access session in the terminal (`cloudflared access login https://library.example.com` once):

```sh
cloudflared access curl https://library.example.com/api/library -sI | head -1   # 401: the app login still applies
cloudflared access curl https://library.example.com/api/library -sI | grep -i cache-control
#   cache-control: private, no-store
```

Caching: open a book in the browser, then in the developer tools' network tab the book file's response shows `cf-cache-status: BYPASS` or `DYNAMIC`, never `HIT`.

The Access check in the app (step 5), on the VM:

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/health                                 # 200: the tailnet route needs no token
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: library.example.com' http://127.0.0.1:8080/api/health  # 403: looks public, no token
```

The tailnet route: `https://library.<your-tailnet>.ts.net` still opens straight to the app's login, with no Cloudflare page.

## Notes

- **Installed app on iPhone:** a Home Screen app keeps its own cookies, so it asks for the Access login once on its own. The tailnet address avoids that.
- **Telling the routes apart:** the app treats a request as public if it carries Cloudflare's headers or asks for `PUBLIC_HOSTNAME`. Cloudflare always adds those headers and a visitor can't remove them, so nothing through the tunnel passes as tailnet traffic. A tailnet device can add them, but that only makes its own request stricter. The alternative, a second port that only the tunnel uses, would not depend on headers, but it would fail open if the tunnel were ever pointed at the normal port.
- **Rotating the tunnel token:** Zero Trust → Networks → Tunnels → `library` → Refresh token, then update `TUNNEL_TOKEN` and `docker compose up -d`.
- **Turning public access off:** delete the public hostname in the tunnel, or run `docker compose stop cloudflared` and remove `COMPOSE_PROFILES` from `.env`. The tailnet route doesn't change.
