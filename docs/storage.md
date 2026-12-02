# Storage

Book files and covers go through one small interface with two drivers, chosen by `STORAGE_DRIVER` in `.env`:

| Driver | Use it when | Where the files are |
| --- | --- | --- |
| `local` (default) | The books sit on a disk or a NAS share mounted on the machine that runs Docker | A folder (`LOCAL_STORAGE_PATH`) |
| `s3` | You run an S3-compatible server (MinIO, Garage, SeaweedFS) or AWS | A bucket |

The SQLite database always stays on the app's own disk (`DATA_DIR`), never on the NAS: SQLite does not like network filesystems. Only the book files and covers move.

The quick version of mounting a NAS is in [deploy.md](deploy.md#2-mount-the-books-folder). This page has the details.

## Local folder on a NAS share

The app runs in a container, the container sees a folder, and that folder is a NAS share mounted on the host. Two mounts, one after the other.

### 1. Mount the share on the Docker host

Where this happens depends on how the app is hosted:

- **A VM:** mount inside the VM as below.
- **An LXC container on Proxmox:** an unprivileged LXC cannot mount NFS or SMB itself. Mount the share on the **Proxmox host** and bind-mount that folder into the LXC (step 2 below).

NFS, in `/etc/fstab` on the host:

```
<nas-host>:/<export-path>  /mnt/nas/books  nfs  defaults,_netdev,nofail  0 0
```

SMB, with the login kept in a root-only file (never in git):

```
//<nas-host>/<share>  /mnt/nas/books  cifs  credentials=/root/.smb-books,uid=1000,gid=1000,_netdev,nofail  0 0
```

`/root/.smb-books`, mode `600`:

```
username=<share-user>
password=<share-password>
```

Then `mkdir -p /mnt/nas/books && mount -a` and check that `ls /mnt/nas/books` shows your files.

`uid` and `gid` must match the user the container runs as, so the app can write. If a share is read-only for the app, uploads and cover saving fail at startup with a clear message (the app writes a small test file when it starts).

### 2. Proxmox LXC: bind-mount the host folder

Only when the app runs in an LXC. On the Proxmox host (`<ID>` is the container's number):

```sh
pct set <ID> -mp0 /mnt/nas/books,mp=/mnt/nas/books
```

For an unprivileged container the files must be writable by the container's mapped user. Either map the share's owner to that user (`uid`/`gid` options above, shifted by 100000 for the default mapping), or use a privileged container if you accept the trade-off.

### 3. Bind-mount the folder into the Docker container

`docker-compose.yml` already mounts `BOOKS_PATH` at `/books`. In `.env`:

```
BOOKS_PATH=/mnt/nas/books
STORAGE_DRIVER=local
```

Restart with `docker compose up -d`. Already have books in the folder? Import them: `curl -X POST http://127.0.0.1:8080/api/library/scan` (needs a signed-in session, see the login notes in the README).

If the NAS is down at boot the mount can be empty and the app would start writing to the empty folder underneath. The `nofail` option keeps the host booting; to be strict, make Docker wait for the mount (`RequiresMountsFor=/mnt/nas/books` in a systemd drop-in for `docker.service`).

## S3-compatible storage

Run MinIO (or Garage) anywhere the app can reach, create a bucket and an access key limited to it, then in `.env`:

```
STORAGE_DRIVER=s3
S3_ENDPOINT=http://<s3-host>:9000
S3_REGION=us-east-1
S3_BUCKET=library
S3_ACCESS_KEY_ID=<access-key>
S3_SECRET_ACCESS_KEY=<secret-key>
S3_FORCE_PATH_STYLE=true
S3_PREFIX=
```

- `S3_ENDPOINT` is empty for AWS itself and set for everything else.
- `S3_FORCE_PATH_STYLE=true` is what MinIO and most self-hosted servers need (`http://host/bucket/key` rather than `http://bucket.host/key`). Set it to `false` for AWS.
- `S3_PREFIX` puts everything under a folder in the bucket, handy when the bucket is shared.
- The bucket must exist; the app checks access at startup and refuses to start if it can't reach it.
- Keep the keys in `.env` only. Never commit them.

Book files are read with HTTP range requests, so the reader and PDF viewer fetch only the parts they need.

## Tests

`npm test` runs the same checks (put, get, byte ranges, head, delete, list) against the local driver. The S3 driver runs them against a real server when these are set, and is skipped otherwise:

```
S3_TEST_ENDPOINT=http://127.0.0.1:9000
S3_TEST_ACCESS_KEY_ID=<access-key>
S3_TEST_SECRET_ACCESS_KEY=<secret-key>
S3_TEST_BUCKET=library-test        # optional, created if missing
```

CI starts a throwaway SeaweedFS container (S3 API) and sets these.
