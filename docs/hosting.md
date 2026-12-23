# Hosting runbook

How the library is hosted on the home lab, written so the same steps work for the next project.

The short version:

```
browser ──HTTPS──> Cloudflare (Access login) ──tunnel──> cloudflared ─┐
                                                                       ├─> Docker container :8080
phone/laptop on tailnet ──HTTPS──> tailscale serve ────────────────────┘
                                   (all inside one LXC container "library" on a Proxmox host)
```

Nothing on the home network is opened to the internet. Both paths are outbound connections from the container.

## The pieces, in plain words

| Piece | What it does |
| --- | --- |
| **Proxmox** | The machine that runs all the home lab "computers". |
| **LXC container** | A lightweight Linux box inside Proxmox. Shares Proxmox's kernel, so it starts in seconds and uses little memory. A VM is the heavier alternative. |
| **Docker Compose** | Runs the app image that CI publishes to ghcr.io, restarting it if it crashes. Config is `docker-compose.yml`. |
| **Tailscale** | A private network between your own devices. `tailscale serve` gives the app an HTTPS address only your devices can reach. |
| **Cloudflare Tunnel** | `cloudflared` runs in the container and dials out to Cloudflare, so the public domain reaches the app without port forwarding. |
| **Cloudflare Access** | A login page Cloudflare shows before anyone reaches the app. A second gate in front of the app's own login: it keeps the login page itself off the open internet. |
| **DNS** | `library.example.com` points at the tunnel. Cloudflare creates this record when you add the tunnel's public hostname. |

## 1. Create the container (Proxmox)

On the Proxmox host (`ssh root@<proxmox-host>`):

```sh
pvesh get /cluster/nextid            # next free ID, use it as <ID> below
pveam list local                     # templates already downloaded

pct create <ID> local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst \
  --hostname library --cores 2 --memory 2048 --swap 512 \
  --rootfs local:16 \
  --mp0 local:32,mp=/srv/books,backup=1 \
  --net0 name=eth0,bridge=vmbr0,gw=<gateway-ip>,ip=<container-ip>/24 \
  --nameserver "1.1.1.1 9.9.9.9" \
  --features nesting=1,keyctl=1 --unprivileged 1 --onboot 1
```

- `nesting=1,keyctl=1` lets Docker run inside the container.
- `--mp0` is a separate disk for the book files, so the system disk can be rebuilt without touching them.
- Use the same bridge and subnet as your other guests.

Tailscale needs the TUN device, so add these two lines to `/etc/pve/lxc/<ID>.conf` before starting:

```
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
```

Start it and get a shell inside:

```sh
pct start <ID>
pct enter <ID>
```

The container has no root password; `pct enter` from the Proxmox shell is how you get in.

## 2. Install Docker, Tailscale and cloudflared

Install each from its official signed apt repository (avoid `curl | sh` installers):

```sh
apt-get update && apt-get install -y curl git ca-certificates gnupg
install -m 0755 -d /etc/apt/keyrings

# Docker
curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable" \
  > /etc/apt/sources.list.d/docker.list

# Tailscale
curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg \
  -o /usr/share/keyrings/tailscale-archive-keyring.gpg
curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.tailscale-keyring.list \
  -o /etc/apt/sources.list.d/tailscale.list

# cloudflared
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
  > /etc/apt/sources.list.d/cloudflared.list

apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
  tailscale cloudflared

docker run --rm hello-world          # proves Docker works inside the LXC
```

`trixie` is Debian 13. Use `bookworm` on Debian 12.

## 3. Run the app

```sh
cd /opt
git clone https://github.com/OccupiedPorcupine/library.git && cd library
cp .env.example .env
sed -i 's#^BOOKS_PATH=.*#BOOKS_PATH=/srv/books#' .env
docker compose up -d                  # pulls ghcr.io/occupiedporcupine/library:latest

curl http://127.0.0.1:8080/api/health   # {"ok":true,...}
```

The app only listens on `127.0.0.1:8080` inside the container. Tailscale and the tunnel are the only ways in.

Update later: automatically (see [Automatic deploys](#automatic-deploys)), or by hand with:

```sh
cd /opt/library && docker compose pull && docker compose up -d
```

To build from the checkout instead: `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

## 4. Private access over Tailscale

```sh
tailscale up --hostname=library      # prints a login URL: open it and approve the machine
tailscale serve --bg 8080
```

The app is now at `https://library.<your-tailnet>.ts.net`, with a real certificate, for your own devices only.

If a device can't open it, check that device's Tailscale is connected (`tailscale status`). Some networks block Tailscale.

## 5. Public access with Cloudflare

Do the login (Access) **before** the tunnel's public hostname, so the site is never public without a login. The full guide, with the cache rule, the app's own Access check and how to verify each step, is [cloudflare.md](cloudflare.md).

### 5a. Access login

Cloudflare dashboard → **Zero Trust → Access → Applications → Add an application → Self-hosted**:

- Domain: `library.example.com`
- Policy: **Allow**, Include → **Emails** → your email
- One-time PIN login works without any extra setup.

### 5b. Tunnel

**Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**, name it after the app:

1. On the install screen pick **Debian** and copy only the `cloudflared service install <token>` command. That token is a secret: don't paste it into chats, docs or git.
2. Run it inside the container (`pct enter <ID>`, drop the `sudo`). The connector turns **Connected**.
3. **Public hostname**: subdomain `library`, domain `example.com` (your domain), type `HTTP`, URL `localhost:8080`. Save. Cloudflare creates the DNS record.

Check from any browser: `https://library.example.com` should show the Cloudflare login first, then the app's own login (or the one-time setup screen on first run).

## Automatic deploys

Merging to `main` deploys with no manual steps. CI builds the image, and only if the checks pass publishes it to `ghcr.io/occupiedporcupine/library` (tags `latest` and `sha-<short sha>`). A systemd timer in the container runs `scripts/deploy/library-update.sh` every 5 minutes. The script pulls, restarts only when the image changed, waits for the Docker health check, and rolls back to the previous image if the new one never turns healthy. The home lab only makes outbound connections.

### One-time setup

1. **Make the package public.** After the first CI publish on `main`: GitHub, your profile, Packages, `library`, Package settings, Change visibility, Public. The image contains no secrets (`.env` is never copied in).
   Prefer private? Create a classic personal access token with only `read:packages` and run `docker login ghcr.io -u <github-user>` in the container (it is stored in `/root/.docker/config.json`). Never commit the token.
2. **Install the timer** (inside the container, `pct enter <ID>`):

```sh
cd /opt/library && git pull
docker compose pull && docker compose up -d       # switch to the published image once
install -m 0755 scripts/deploy/library-update.sh /usr/local/bin/library-update
install -m 0644 scripts/deploy/library-update.service scripts/deploy/library-update.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now library-update.timer
```

The script uses `/opt/library` by default. For another folder, run `systemctl edit library-update` and add `Environment=LIBRARY_APP_DIR=/path` under `[Service]`.

### Day to day

| Want to | Command |
| --- | --- |
| Watch it | `journalctl -u library-update -f` |
| Deploy right now | `systemctl start library-update` |
| See when it runs next | `systemctl list-timers library-update.timer` |
| Pause automatic deploys | `systemctl stop library-update.timer` (resume with `start`) |
| Roll back by hand | Stop the timer, set `image: ghcr.io/occupiedporcupine/library:sha-<short sha>` in `docker-compose.yml` (find the SHA on the GitHub Packages page), then `docker compose up -d` |

A failed deploy shows in the journal as `DEPLOY FAILED` and the unit ends in the failed state (`systemctl status library-update`).

### When a deploy fails

If the new image does not turn healthy within 3 minutes, the script puts the previous image back and records the bad image's ID in `/var/lib/library-update/bad-image`. Later runs see the same bad image on the registry, log `skipping known-bad image <id>` and leave the working app alone. The next different image clears the file and deploys. To retry the same image (say the failure was a one-off): `rm /var/lib/library-update/bad-image && systemctl start library-update`.

After a rollback the older code runs against a database the newer image may already have migrated. Our migrations only add tables and columns, so the old code keeps working. Migrations must stay additive (no dropping or renaming) for this to hold.

### Changes to the repo

Code changes no longer need `git pull` on the server, since the image carries the code. Only changes to `docker-compose.yml` or `scripts/deploy/` do: run `git pull` in `/opt/library`, then `docker compose up -d`. If the script or unit files changed, re-run the two `install` lines above, then `systemctl daemon-reload`.

## Reusing this for a new project

1. New LXC with the next free ID (step 1), sized for the app.
2. Install Docker, Tailscale, cloudflared (step 2).
3. Run the app with Docker Compose bound to `127.0.0.1:<port>` (step 3).
4. `tailscale up` + `tailscale serve --bg <port>` (step 4).
5. Access app first, then a new tunnel and public hostname (step 5).

## Where things are

| What | Where |
| --- | --- |
| Compose file, `.env`, deploy scripts | `/opt/library` in the container |
| App image | `ghcr.io/occupiedporcupine/library` (built by CI) |
| Database | `/opt/library/data/library.db` |
| Book files | `/srv/books` in the container (separate Proxmox volume) |
| Tunnel config | Cloudflare dashboard (Zero Trust → Networks → Tunnels) |
| Login rules | Cloudflare dashboard (Zero Trust → Access → Applications) |

## Secrets

The repo is public. `.env`, `*.pem`, `*.key`, `.cloudflared/` and cloudflared credential files are gitignored. Never put tokens, tunnel commands or keys in this repo, including in docs.
