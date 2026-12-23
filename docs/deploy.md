# Deploying to the home lab

> The step-by-step of the live setup is in [hosting.md](hosting.md). This page covers the general options, such as NAS and S3 storage.

The app runs as one Docker container on a VM in Proxmox, reachable only over the tailnet.

## 1. Create the VM

- Debian 12 (or Ubuntu 24.04) VM or LXC on Proxmox. 1 vCPU and 1 GB RAM is plenty to start.
- Install Docker: `curl -fsSL https://get.docker.com | sh`
- Install Tailscale and join the tailnet: `curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`

## 2. Mount the books folder

Book files live on the NAS; the database stays on the VM's own disk (SQLite does not like network filesystems).

NFS example (`/etc/fstab`):

```
nas.local:/volume1/books  /mnt/nas/books  nfs  defaults,_netdev  0 0
```

SMB example:

```
//nas.local/books  /mnt/nas/books  cifs  credentials=/root/.smb-books,uid=1000,gid=1000,_netdev  0 0
```

Then `sudo mkdir -p /mnt/nas/books && sudo mount -a`.

Prefer object storage? Run MinIO (or Garage) and set `STORAGE_DRIVER=s3` plus the `S3_*` settings in `.env` instead. More detail (Proxmox bind mounts, S3 settings) is in [storage.md](storage.md).

## 3. Run the app

```sh
git clone https://github.com/OccupiedPorcupine/library.git && cd library
cp .env.example .env   # set BOOKS_PATH=/mnt/nas/books
docker compose up -d     # pulls the image CI published to ghcr.io
```

To build from source instead (development, or a fork): `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

The container listens on `127.0.0.1:8080` only.

Optional: to read DOCX, RTF, DJVU (text layer only) and other formats, or to fix old MOBI files, add the Calibre converter sidecar with `docker compose --profile converter up -d --build` and `CONVERTER_URL=http://converter:8080` in `.env`. See [conversion.md](conversion.md).

## 4. Put it on the tailnet

```sh
sudo tailscale serve --bg 8080
```

The app is now at `https://<vm-name>.<tailnet>.ts.net` with a real HTTPS certificate (needed later for the PWA and offline mode), and is not reachable from the LAN or the internet.

Already have books in the folder? Import them with:

```sh
curl -X POST http://127.0.0.1:8080/api/library/scan
```

## Updating

Deploys are automatic once the timer in [hosting.md](hosting.md#automatic-deploys) is installed. By hand:

```sh
docker compose pull && docker compose up -d
```

For a local build: `git pull && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

## Backups

Back up `./data/library.db` (shelves, progress, metadata) along with the books folder. Covers are stored next to the books under `covers/` and can be regenerated.

> The app has its own login. To reach it from outside the tailnet, put Cloudflare Access in front: see [cloudflare.md](cloudflare.md).
