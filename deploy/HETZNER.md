# Running docket on a Hetzner VPS

About €10 a month: one small server running two containers, docket and Caddy (which handles HTTPS). Any VPS with
Docker works the same way; Hetzner is just cheap and in the EU.

## 1. The server

In the Hetzner Cloud console:

- **Firewall**: inbound TCP 22, TCP 80, TCP 443 and ICMP from anywhere. Port 80 is needed for Caddy to get the
  certificate.
- **Server**: CPX12 or bigger (2 GB RAM is the floor once checks run), Ubuntu 24.04, **IPv4 on** (github.com has no
  IPv6), your SSH key, the firewall above, backups on.
- **Cloud config** (optional, saves step 2):

  ```yaml
  #cloud-config
  package_update: true
  package_upgrade: true
  packages: [git, unattended-upgrades]
  ssh_pwauth: false
  swap:
    filename: /swapfile
    size: 4G
  runcmd:
    - curl -fsSL https://get.docker.com | sh
  ```

## 2. Prepare it

```sh
ssh root@<server-ip>
docker --version; swapon --show       # both should print something; if not, run the cloud-config steps by hand
```

If the login banner says *System restart required*, run `reboot` and log in again.

## 3. A name

At your DNS provider add an **A record** for a subdomain, for example `docket.example.com`, pointing at the server's
IPv4 address. Check from your laptop with `dig +short docket.example.com`.

## 4. A GitHub token

docket pushes merges, branches and its state to the repository, so it needs write access to it, and nothing else.

GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token:

- Repository access: **Only select repositories**, the repository docket will manage.
- Permissions: **Contents: Read and write**. Metadata: Read-only is added automatically.
- If `docket.json` uses GitHub CI (`"ci": { "github": [...] }`), also: **Pull requests: Read and write**, **Checks:
  Read-only**, **Commit statuses: Read-only**. To let changes to `.github/workflows` merge, **Workflows: Read and
  write**.
- If `docket.json` lands through GitHub's merge queue (`"land": "github-merge-queue"`): **Contents: Read and write**
  and **Pull requests: Read and write**, and no branch-protection bypass. Nothing else.
- Expiration: your call; when it expires, merges stop with a clear error until you replace it.

Better still, create it on a separate machine account rather than your own, so docket's pushes are clearly not yours
and the token can't reach your other repositories. If the branch is protected, give that account a bypass.

## 5. Install docket

```sh
git clone https://github.com/Tiobold/docket.git /opt/docket
cd /opt/docket/deploy
cp .env.example .env
chmod 600 .env
nano .env
```

If the repository is private, git asks for a username and password: give your GitHub username and a token with read
access to it as the password. It is not stored.

Fill in `.env`:

```sh
DOCKET_DOMAIN=docket.example.com
DOCKET_REPO=https://github.com/owner/repo.git
DOCKET_GIT_TOKEN=github_pat_...
```

Then:

```sh
docker compose up -d --build
docker compose logs -f docket          # wait for "serving https://github.com/..."; Ctrl-C to stop watching
curl https://docket.example.com/healthz
```

The first request can take a few seconds while Caddy gets the certificate.

## 6. Tokens

```sh
docker compose exec docket docket token add <your-name> --owner     # you may approve your own changes, on the record
docker compose exec docket docket token add claude --agent
docker compose exec docket docket token ls
```

Each token is printed once. Only its hash is kept.

People review at `https://docket.example.com`: sign in with a human token, or with single sign-on (below).

### Single sign-on with Microsoft Entra ID

With SSO, nobody hands out tokens by hand. People sign in on the page with their work account. `docket login <url>`
signs them in through the browser and saves a 90-day token. Each agent session started with `docket mcp` signs itself in
the same way and gets its own token for the day.

1. Azure portal → Microsoft Entra ID → App registrations → New registration. Name: Docket. Supported account types:
   Single tenant. Redirect URI: platform **Web**, `https://docket.example.com/auth/callback`. Register.
2. From the Overview, copy the **Application (client) ID** and the **Directory (tenant) ID**.
3. Certificates & secrets → New client secret. Copy its **Value** (not the Secret ID) straight into `.env` on the
   server. It is shown once. Set a reminder for its expiry.
4. Optional, to choose owners: App roles → Create app role. Display name: Docket owner. Allowed member types: Users/Groups.
   Value: `docket.owner`. Then go to Enterprise applications → Docket → Users and groups → Add user/group, and give
   yourself that role. Roles for `approvers` in docket.json (say `docket.security` for `"approvers":
   ["role:docket.security"]`) are made the same way; nothing changes in `.env` for them. People sign in again to pick
   up a new role.
5. Optional, to choose who may sign in at all: Enterprise applications → Docket → Properties → Assignment required:
   Yes. Then only assigned users and groups get in.
6. In `.env`:
   ```sh
   DOCKET_OIDC_ISSUER=https://login.microsoftonline.com/<tenant id>/v2.0
   DOCKET_OIDC_CLIENT_ID=<application id>
   DOCKET_OIDC_CLIENT_SECRET=<secret value>
   DOCKET_OIDC_ALLOW=@yourcompany.com
   DOCKET_OIDC_OWNERS=role:docket.owner
   ```
   and `docker compose up -d`. The page now shows "Sign in with Microsoft".

The default permission (Microsoft Graph, User.Read) is enough. Docket asks only for `openid email profile`. Some
tenants need an admin to consent once.

For Slack messages, create an incoming webhook in Slack (Apps → Incoming Webhooks → Add to a channel), put it in
`.env` as `DOCKET_SLACK_WEBHOOK=...`, and run `docker compose up -d`.

## 7. Use it

On your laptop:

```sh
npm install -g @consultingcloud/docket
docket login https://docket.example.com          # with SSO: signs you in in the browser
docket login https://docket.example.com dk_...   # without: the token you were given
docket whoami
```

Then add a `docket.json` with at least one check to the repository (see the README). Without checks there is no
evidence, so every change waits for a person.

## Day to day

| | |
|---|---|
| Update docket | `cd /opt/docket && git pull && cd deploy && docker compose up -d --build` |
| Logs | `docker compose logs -f docket` |
| Restart | `docker compose restart docket` |
| Change the token | edit `.env`, then `docker compose up -d` |
| Checks need a tool (python, go...) | add it to the `Dockerfile` (`apt-get install`), then rebuild |

## What lives where

- **The repository** holds everything that matters: merges, attempt branches, and docket's state and log under
  `refs/docket/*`. A new server pointed at the same repository picks it up.
- **The `docket-data` volume** holds the tokens and a mirror that can be rebuilt. Losing it means issuing new tokens.
  Hetzner's backups cover it.
- **`.env`** holds the GitHub token. It is readable by root only, and never reaches the checks.
