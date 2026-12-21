# docket

Version control for autonomous agents, on top of git.

Git assumes a person at a keyboard: they pick a branch, push when they think it's ready, open a pull request, wait for
someone to look. Agents work differently. There are many of them, they work in parallel, they never get tired of
redoing work, and nobody should have to read every diff they produce. Docket keeps git as the storage and replaces
the workflow around it:

- **Intents, not branches.** Work starts as an intent: what should be true when it is done, optionally scoped to paths.
  Overlapping open intents are flagged when they are filed.
- **Attempts under a lease.** An agent takes an attempt at an intent and gets its own branch from the newest base, plus
  a lease that cannot be extended. Several agents (or models) can race on the same intent: the first attempt that
  merges wins, the rest are superseded and archived, not lost.
- **The merge result is what gets judged.** Submitting puts the attempt in a queue. The queue merges it onto the newest
  base and checks the result against the intent's scope, the agent's token scope and the size limit. Then it runs the
  repository's checks on that merge result, not on the branch alone. The outcome is the evidence.
- **Risk tiers per path.** `docket.json` on the base branch says which paths merge on evidence alone, which also need
  a person, and which agents may never touch. The rules come from the base, so a change cannot rewrite the rules it is
  judged by. With no checks there is no evidence, so nothing merges without a person.
- **Conflicts go back to the agent.** If the base moved, the attempt returns with the conflicting files and the next
  steps. A person is never asked to resolve an agent's conflict.
- **Identities the server issues.** Every agent and person gets a named token, optionally scoped to paths and a maximum
  change size. Only people approve, reject and revert, and nobody approves their own work, except an **owner**: a
  person who may approve their own changes, so that a lone maintainer can still change protected paths through the
  queue. A self-approval is recorded as one, in the log and in the commit.
- **Everything is in the repository.** State lives under `refs/docket/*` and every step is a commit on
  `refs/docket/log`, an append-only log you can read with `git log refs/docket/log`. A new server on a new machine picks
  up where the old one stopped.
- **One server, one or many repositories.** A server gates one repository, or several at once: one sign-in, one set of
  tokens and one page for people, with a separate queue, rules and log for each repository.
- **API and MCP first.** Agents use the HTTP API or `docket mcp` (an MCP server on stdio). Every response says what to
  do next, and agents wait on a long-poll for the outcome instead of polling.

Merges land as normal commits (squash by default) with trailers:

```
Fix the login timeout

Docket-Intent: 4f2a9c
Docket-Attempt: 81be03
Docket-Agent: claude (claude-opus)
Docket-Evidence: tests, lint passed on the merge result
Docket-Approved-By: ana
```

## Install

```sh
npm install -g @consultingcloud/docket
```

Node 20+ and git 2.38+. No dependencies.

## How it runs

![How Docket fits together](docs/diagrams/parts.svg)

The full decision flow, the parts, attempt states, agent sign-in and GitHub Actions are in
[docs/architecture.md](docs/architecture.md).

`docket serve <git-url> [<git-url> ...]` runs on any machine that can push to the repositories it is given: one, or
[several](#several-repositories). For each it keeps a bare mirror, runs the queue, and pushes merges, branches and its
own state to the remote. The remote can be GitHub, GitLab, or any git host:
docket needs a git URL and push access, nothing else. See [deploy/HETZNER.md](deploy/HETZNER.md) for a complete setup
on a small VPS with Docker and automatic HTTPS.

Behind a reverse proxy or load balancer, the server keeps an idle connection open for 125 seconds, longer than most
proxies do (AWS's Application Load Balancer keeps them 60 by default). If the server closed one first, a proxy reusing
it at that moment would answer 502 for a request docket never saw. Set `DOCKET_KEEP_ALIVE_SECONDS` above your proxy's
idle timeout if it is longer.

Checks run the change's own code, so docket treats them as hostile. They run on a plain copy of the merge result
(not a worktree of the server's mirror), with a minimal environment that never includes the server's own (so never
`DOCKET_GIT_TOKEN`). The copy is a git repository with two commits: the base, then the merge result on top of it, on
the branch `docket/check`. The base is also at `origin/<base branch>` and in `DOCKET_BASE_SHA`, so a check can work on
the change alone (`git diff --name-only "$DOCKET_BASE_SHA" HEAD`), which is what large repositories need, without
seeing any other history. They also get the intent: `DOCKET_INTENT`, `DOCKET_INTENT_TITLE` and
`DOCKET_INTENT_DESCRIPTION`, so a check can hold the change to the spec the intent states. In the Docker image they run as an unprivileged user who cannot read the data directory or the
server's process. Anything a check leaves running is killed when it exits. They still have the network and the CPU,
so give the box nothing else worth stealing.

### Starting from a ticket

Docket knows nothing about ticket systems. If something else turns a ticket into a spec and files the intent (a spec
agent, a workflow), the page can hand it the ticket:

```sh
DOCKET_TICKET_HOOK_URL=https://spec.example.com/docket/tickets
DOCKET_TICKET_HOOK_SECRET=<at least 32 characters>
DOCKET_TICKET_URL=https://example.atlassian.net/browse/{key}   # optional: links a ticket
DOCKET_TICKET_PATTERN='^[A-Z][A-Z0-9]+-\d+$'                    # optional: what a key looks like
```

With these set, signed-in people get **Start from a ticket** on the page. Docket POSTs
`{ ticket, repo, requestedBy: { name, email }, docket }` to the hook, signed
(`x-docket-signature: sha256=HMAC(secret, "<x-docket-timestamp>.<body>")`), and shows what it answers: `{ message, url }`
on success, `{ error }` with a 4xx to refuse. The request is listed as "spec in progress" until an intent whose title
starts with the ticket key is filed in that repository. Agents cannot start tickets, and nothing is filed by Docket
itself.

## Several repositories

Give `docket serve` more than one URL (or `DOCKET_REPOS`, separated by spaces or commas) and one server manages them
all:

```sh
docket serve https://github.com/acme/api.git https://github.com/acme/web.git
```

People sign in once and hold one token; the review page opens on what waits for a person in any repository, with a
page for each. Nothing changes in how a repository is judged: each has its own `docket.json`, queue, log and state
under its own `refs/docket/*`.

- **One worker per repository.** The process you start is a front: it signs people in, holds the tokens, serves the
  page, and passes each request to that repository's worker, a child process with its own mirror, queue and checks. So
  each repository still has exactly one writer, a long check in one does not hold up another, and a worker that dies is
  started again without the others noticing. Workers listen on the machine itself and answer nobody but the front.
- **Which repository.** Requests about work name it: `/r/<owner>/<name>/v1/...`, where owner and name are the last two
  parts of the URL. The command line and the MCP server take it from the `origin` of the clone they run in; outside a
  clone, say `--repo <owner>/<name>` or set `DOCKET_REPOSITORY`.
- **Tokens.** A token works in every repository unless it is limited: `docket token add <name> --agent --repos
  acme/api`, `docket login <url> --agent <name> --repos acme/api`, or the Repositories field on the Tokens page.
- **GitHub App.** Each worker asks for its own installation token, limited to its repository. Install the App on each
  one. `DOCKET_GITHUB_REPO` names a single repository, so leave it unset.
- **Data.** `tokens.json` and `people.json` stay at the top of the data directory; each repository gets
  `repos/<owner>__<name>/`. A data directory that served one repository is taken over as it is when that repository is
  among the several: its mirror moves to its worker's folder, and tokens keep working.
- **The same for everyone.** Owners, single sign-on rules, the Slack webhook and the check environment are the
  server's, so they apply to every repository. Who must approve what is still each repository's `docket.json`.

A server with one repository behaves as before, and also answers under `/r/<owner>/<name>/`.

### As a GitHub App

Instead of a personal token, the server can run as a GitHub App, so its merges, branches and CI pull requests are the
App's bot and not a person. Set `DOCKET_GITHUB_APP_ID` (the App's ID or client ID) and
`DOCKET_GITHUB_APP_PRIVATE_KEY_FILE` (its private key, PEM), and leave `DOCKET_GIT_TOKEN` unset: the server refuses
both. At start, and again whenever less than 15 minutes are left, it signs a JWT with the key and asks GitHub for an
installation token limited to the one repository it serves and to **Contents: write**, **Pull requests: write**,
**Checks: read** and **Commit statuses: read** (`DOCKET_GITHUB_APP_PERMISSIONS`, e.g.
`contents:write,checks:read`, to ask for less or more; add `workflows:write` only if workflow changes must merge). The
App must be installed on the repository with at least those permissions. Checks never see the key or the token: keep
the key file readable by the server's user only (in the Docker image, owned by root with mode 600).

The server also commits as the App: at start it reads the App's slug and its bot user from GitHub and sets the
repository's committer to `<slug>[bot]` with the bot's noreply address, so GitHub shows the merges as committed by the
App and links them to it. Each commit's author is the agent that made the change (`docket-<person>-agent-xxxx`). If GitHub
cannot be read, the server logs it and keeps the committer it has. To commit as someone else, with or without an App,
set both `DOCKET_GIT_COMMITTER_NAME` and `DOCKET_GIT_COMMITTER_EMAIL`.

If `main` is protected, the App, not a person, is what you add as a bypass actor. Every holder of a key of that App
can then push to `main`, so give the server a key of its own, and prefer an App used by nothing else.

A caller that names no repository (one written for a single-repository server) is refused, unless its token is for
exactly one repository, or the server has a default: `DOCKET_DEFAULT_REPO=<owner>/<name>`. Docket's own command line and
MCP server never use the default; they work out the repository from the clone they run in.

## docket.json

```json
{
  "checks": [
    { "name": "tests", "run": "npm ci && npm test", "timeoutSec": 900 }
  ],
  "rules": [
    { "paths": [".github/**", "docket.json"], "merge": "never" },
    { "paths": ["migrations/**"], "merge": "human" },
    { "paths": ["src/auth/**"], "merge": "human", "approvers": ["role:security", "dana@example.com"] },
    { "paths": ["**"], "merge": "auto" }
  ],
  "maxLines": 1000,
  "leaseHours": 4,
  "maxAttempts": 3,
  "mergeMethod": "squash",
  "ownerSelfApproval": true
}
```

A rule's paths match the files an attempt changes, and the first matching rule decides for each file. A `"human"` rule
can name `approvers`: then only those people approve the files it matches. Each entry is an email, an `@domain`, a
docket name, `role:<app role>` or `group:<group id>` (the last two come from single sign-on). An attempt touching
files under several such rules needs one approval that satisfies each of them, so the approver must be on every list;
the page says who may approve which files and greys Approve out for everyone else. Rules without `approvers` take any
person, as before. A GitHub team (`@org/team`) is refused: docket cannot read GitHub teams, so map the team to an app
role or group in your identity provider.

### Approving for a person

A chat bot or another tool can carry a person's approval, so they can approve from where they already are. The
approval stays theirs: docket checks them as if they had pressed Approve on the page, and records the agent beside them.

On the server, grant the agent the scope (a token issued to that agent later starts without it):

```sh
docket token scope chat-bot approve-for        # --off to withdraw it
```

The agent then approves with the person and the head it showed them:

```
POST /v1/attempts/<id>/approve   { "onBehalfOf": "ana@example.com", "headSha": "<the head the person saw>" }
```

`onBehalfOf` is a docket name or an email. The person must be known to the server: signed in with single sign-on within
`DOCKET_DELEGATE_MAX_AGE_DAYS` (30 by default; the roles and groups of that sign-in count), or holding a live person
token. Then the usual rules apply: the rule's `approvers`, nobody approving their own work unless an owner the policy
lets, and the attempt still waiting at that head. A head that moved, an agent without the scope, a person caller
sending `onBehalfOf`, and an agent approving its own attempt are all refused. The merge carries both trailers:

```
Docket-Approved-By: ana
Docket-Approved-Via: chat-bot
```

The scope trusts the agent to say who the person is, so grant it only to an agent that authenticates them itself.

### Spec first: what an intent must say

```json
"intents": {
  "titlePattern": "^[A-Z][A-Z0-9]+-\\d+ ",
  "minDescription": 200,
  "descriptionMatches": ["^#* *Why", "GIVEN[\\s\\S]*THEN|docs/specs/"],
  "hint": "Start the title with the ticket key. The description is the spec: why, and the scenarios it must satisfy."
}
```

With `intents`, docket refuses to file an intent that does not say what the repository needs before work starts: a
title matching `titlePattern` (a ticket key, say), a description of at least `minDescription` characters, and one
matching every pattern in `descriptionMatches` (case-insensitive, `^` and `$` per line). The refusal names each miss
and adds the `hint`. Nothing is stored, no branch is cut, so no code exists without a spec. The rules come from the
intent's base, like the rest of docket.json.

### Your existing CI (GitHub Actions)

Checks can also be the workflows you already have. Add:

```json
"ci": { "github": ["test", "lint"], "trigger": "pull_request", "timeoutSec": 1800, "draft": true, "skipped": "pass" }
```

docket pushes the merge result to `docket/ci/<attempt>` and opens a pull request from it into the base, so workflows
that run `on: pull_request` run unchanged. It waits for the named jobs (the names GitHub shows for the checks; `"*"`
means all that report), then closes the pull request and deletes the branch. It never merges through that pull
request: when the evidence is in, it pushes the merge as usual. Failures come back to the agent with links to the
runs. The pull request's body ends with the intent's description, so workflows that read the body (a spec link, the
requirements a change satisfies) see what a person's pull request would carry. Use `"trigger": "push"` for workflows that run on push (they must include `docket/ci/**` in their branches).

The pull request is a draft where the plan allows it. Workflows that skip drafts (`if: github.event.pull_request.draft
== false`) then report their jobs as skipped, and like branch protection docket counts a skipped check as passed: set
`"draft": false` to open it ready for review, so those jobs run. `"skipped": "fail"` makes a named check that reports
skipped fail the attempt instead, for repositories where a required check must always run; under `"*"` skipped checks
are never required. Either way, a named check that was skipped is marked as skipped in the evidence, on the review page
and in `docket show`, with the likely cause, so a check that never ran is not mistaken for one that passed.

`"mustRun"` is the narrower tool: a check that may not skip when the change touches certain paths, while it still may
for the rest.

```json
"ci": { "github": ["test", "validate"], "mustRun": { "validate": ["force-app/**"] } }
```

Here a change under `force-app/` fails if `validate` reports skipped (or never reports at all, under `"*"`), and a
docs-only change still merges when it skips.

`"keepPullForApproval": true` (off by default, `"trigger": "pull_request"` only) keeps the CI pull request open when
the checks passed and the attempt waits for a person, so people find and read the change where they already work. Its
title and body then say that it waits for a person's approval and why (the paths that need one, and who may approve
them), that an approval recorded in docket lands it, and that it must not be merged on GitHub. The attempt carries it
as `ciPull: { number, url, branch, head }` (`head` is the merge result), in `GET /v1/attempts/<id>` and in the
queue's `waiting` list. When the attempt stops waiting, docket comments why (approved and landed as which commit,
rejected, abandoned, superseded, a newer push) and closes it, and deletes `docket/ci/<attempt>`.

The pull request is only there to be seen. docket does not read reviews on it: approving still happens in docket, on
its page, with `docket approve`, or through an agent granted `approve-for` that carries a person's approval from
wherever they gave it (a GitHub review, a chat tool). An approval merges on the evidence already gathered, so CI does
not run again. Never merge that pull request on GitHub: docket lands the change by pushing its own commit to the base,
which is why the pull request ends closed, not merged.

Local `checks` still run first when there are any; GitHub CI alone counts as evidence. Because GitHub runs the
workflow files of the commit it is given, a change to `.github/**` always needs a person when `ci` is set. Evidence
is not gathered twice: an approval after a passing run merges without running CI again.

The server's GitHub token then also needs **Pull requests: read and write**, **Checks: read** and **Commit
statuses: read**. To let changes to `.github/workflows` merge at all, it needs **Workflows: read and write** too.

### Landing through GitHub's merge queue

For repositories where `main` is protected and uses GitHub's merge queue:

```json
"land": "github-merge-queue"
```

docket stays the way in: intents, leases, attempts, scope, risk tiers, approvals and the log work as above. When an
attempt passes them, docket opens a pull request from the attempt's branch (its description carries the
`Docket-*` lines) and adds it to the merge queue. GitHub tests it on top of everything ahead of it and merges it, or
takes it out. docket watches the pull request: merged is merged, taken out goes back to the agent with GitHub's reason
(a conflict as a conflict), closed on GitHub is a rejection. Resubmitting queues the same pull request again.

- Branch protection stays on, and docket's token needs no bypass: every merge is a pull request merged by GitHub.
- GitHub tests several queued pull requests at once, so throughput is GitHub's, not one-at-a-time.
- One attempt per intent is in the queue at a time, since GitHub would merge two.
- If the ruleset requires a review, docket turns on auto-merge instead: the pull request joins the queue when
  someone approves it on GitHub. A docket approval does not count as a GitHub review.
- Reverts go through GitHub's Revert button, since docket cannot push to a protected branch.

On GitHub:

1. The base branch's ruleset (or branch protection) has **Require merge queue** and the required status checks.
2. Every workflow that provides a required check also runs on `merge_group`:
   ```yaml
   on:
     pull_request:
     merge_group:
   ```
3. Settings → General: **Allow auto-merge** on (needed only when reviews are required), and for squash merges,
   default commit message **Pull request title and description**, so the `Docket-*` lines land in the commit.
4. The server's token: **Contents: read and write**, **Pull requests: read and write**.

GitHub offers the merge queue on organization repositories: public ones, and private ones on GitHub Enterprise Cloud.

The first rule that matches a file decides how that file may merge, and the strictest file decides for the change.
`never` stops agents only; a person's attempt that touches those paths waits for another person's approval, or for
the owner's own approval when an owner submitted it. Once you are more than one person, set `ownerSelfApproval` to
`false` so every change to a protected path takes a second pair of eyes.

## Using it

```sh
# on the server
docket token add claudio --owner       # a person who may approve their own work, recorded as self-approved
docket token add ana --human
docket token owner ana                 # make an existing person an owner, same token (--off to undo)
docket token add claude --agent --paths 'src/**,test/**' --max-lines 400

# anywhere
docket login https://docket.example.com      # with single sign-on: in the browser, a 90-day token for you is saved
docket login https://docket.example.com dk_...   # or a token you were given
docket file "Fix the login timeout" --paths 'src/auth/**'
docket start 4f2a9c --model claude-opus      # prints the branch and the next steps
#   ...commit on the branch, git push...
docket submit 81be03 --wait                  # merged, conflict, failed (with the check output) or awaiting-approval
docket queue                                 # what waits for a person
docket approve 81be03                        # people only; owners may approve their own
docket revert 4f2a9c                         # people only: a revert commit on the base
docket log
```

Every command takes `--json`. On a server with several repositories, the commands work in the repository your clone is
of; anywhere else add `--repo <owner>/<name>` or set `DOCKET_REPOSITORY`.

### The review page

The server also serves a page for people, at its root URL. Sign in once with your token; the browser keeps a session
cookie, never the token, and agent tokens cannot sign in.

- **My work** gathers what is yours across every repository on the server: attempts that wait for your decision (not
  the ones `docket.json` gives to other approvers, and not your own unless you are an owner), what your agents have in
  progress, and the open intents you or they filed.
- **Each repository** has an overview (what waits for a person, the queue, open intents, recent activity), its intents
  by status, and its activity log. The pages update live.
- **An attempt's page** shows the intent, the agent and model, why it needs a person, each check with its output and
  links to CI runs, the agent's notes and the full diff, with Approve and Reject at the end. Owners get "Approve
  (self, as owner)" on their own work.
- **Tokens** lists the tokens you issued (owners: all of them) and issues new ones for remote agents. With several
  repositories, the list narrows to one repository, and a new token is for all of them or for the ones you tick.

### Single sign-on and tokens

Set `DOCKET_OIDC_ISSUER`, `DOCKET_OIDC_CLIENT_ID` and `DOCKET_OIDC_CLIENT_SECRET` and the page offers "Sign in with
Microsoft" (any OpenID Connect provider works: Entra ID, Okta, Google). `DOCKET_OIDC_ALLOW` says who may sign in and
`DOCKET_OIDC_OWNERS` who is an owner: emails, `@domains`, `role:<app role>`, `group:<group id>`. Setting it up with
Entra ID is in [deploy/HETZNER.md](deploy/HETZNER.md).

Then nobody hands out tokens by hand:

- **People**: `docket login <url>` opens the browser and saves a token for you, good for 90 days.
- **Agents on your computer**: `docket mcp` signs itself in through your SSO the first time a tool is called and gets
  its own agent token, named `docket-<you>-xxxx`, good for a day. Each session is its own agent in the log. If your
  browser is already signed in, nobody clicks anything. `docket mcp --as <name>` is one named agent instead, whose token
  is kept and reused. `--paths` and `--max-lines` limit what it may change.
- **Agents somewhere else** (a cloud sandbox, CI): issue a token on the page under Tokens and paste it into that
  environment's secrets as `DOCKET_TOKEN`, with `DOCKET_URL`. Every session there uses it.

Tokens issued this way expire, record who issued them, and can be revoked on the page. Issuing and revoking are in the
log. An agent never works with its person's own token. Someone who leaves loses access when SSO stops letting them in
and their tokens expire.

How the browser hand-off is safe: the CLI listens on `127.0.0.1`, and the page sends a one-time code there. The CLI trades
it for a token with a PKCE verifier only it holds. A link someone sends you can only deliver a code to your own computer.

### Slack

Set `DOCKET_SLACK_WEBHOOK` to a Slack incoming webhook and `DOCKET_PUBLIC_URL` to the server's address. docket then
posts when something needs a person (with a link to review it), and when work merges, is rejected or is reverted.
`DOCKET_NOTIFY_EVENTS` changes which (also: `failed`, `conflict`). A webhook that fails never holds up the queue.

### MCP

```json
{
  "mcpServers": {
    "docket": {
      "command": "npx",
      "args": ["-y", "@consultingcloud/docket", "mcp"],
      "env": { "DOCKET_URL": "https://docket.example.com" }
    }
  }
}
```

With Claude Code: `claude mcp add docket -e DOCKET_URL=https://docket.example.com -- npx -y @consultingcloud/docket mcp`.
With single sign-on, each session signs itself in (see above). Without it, or for a remote agent, add
`-e DOCKET_TOKEN=dk_...`.

Tools: `docket_whoami`, `docket_list_intents`, `docket_file_intent`, `docket_show`, `docket_start_attempt`,
`docket_submit` (waits for the verdict), `docket_wait`, `docket_abandon`, `docket_queue`. The server's instructions
tell the agent the whole loop, so it needs no other prompt.

### HTTP API

All under `/v1/`, with `Authorization: Bearer <token>`, JSON in and out.

| | |
|---|---|
| `GET /v1/whoami` | the token's identity |
| `GET /v1/intents?status=open` · `POST /v1/intents` | list, file (`title`, `description`, `paths`, `base`) |
| `GET /v1/intents/:id` | an intent with its attempts |
| `POST /v1/intents/:id/attempts` | start an attempt (`model`) |
| `POST /v1/intents/:id/abandon` · `/revert` | |
| `GET /v1/attempts/:id` | status, evidence, conflict, `next` steps |
| `POST /v1/attempts/:id/submit` · `/approve` · `/reject` · `/abandon` | |
| `GET /v1/events?after=<seq>&wait=<s>&attempt=<id>` | long-poll for what happened |
| `GET /v1/queue` · `GET /v1/log` | |
| `GET /v1/tokens` · `POST /v1/tokens` · `POST /v1/tokens/:id/revoke` | people: tokens they issued (owners: all), issue an agent token (`name`, `paths`, `maxLines`, `days`, `repos`) |
| `GET /v1/auth-methods` | no token needed: is single sign-on on |
| `GET /v1/repos` | with several repositories: the ones this token may use. Everything about work is then under `/r/<owner>/<name>/v1/...` |

## Honest limits

- One queue per repository, one merge at a time. That is a feature for correctness, and a limit for throughput: a
  slow test suite is the queue's speed.
- With several repositories, the workers share one machine and one check user. A check in one repository cannot read
  the server's tokens or keys, but it is not walled off from another repository's check running at the same moment.
  Put repositories that must not trust each other on separate servers.
- With several repositories, tokens being issued and revoked are written to the server's output, not to a repository's
  log.
- If the server's account must pass branch protection to push, give it a bypass. Otherwise every merge fails with the
  remote's reason. Docket does not loop on a refused push.
- Conflict detection is git's: textual. Two attempts that each pass alone and break together are caught because the
  checks run on the merge with the newest base, not because docket understands code.
- Overlap warnings compare path globs by their literal prefixes. They are a hint, not a lock.
- Single sign-on sessions live in the server's memory, so a restart signs people out of the page. Tokens survive.
  Owner status, roles and groups from SSO are read at sign-in and baked into a CLI token for its 90 days, so a role
  removed in the identity provider still approves through that token until it expires or is revoked.
- An approval needs one person who is on every `approvers` list the attempt touches. Split the work into separate
  intents when no single person is.
- The isolation of checks is a separate Unix user inside one container. It keeps the token and the data away from
  checks. It is not a VM: don't run checks you would not run in CI.

The Docker image also has `python3` and PyYAML, which many repositories' check scripts expect. Requires Node 20+ and git 2.38+ (`git merge-tree --write-tree`). No npm dependencies.

## Releases

To release, change `version` in `package.json` and push to main. `.github/workflows/release.yml` then runs the tests,
publishes that version to npm, tags the commit `v<version>` and creates a GitHub Release listing the commits since the
previous one. It publishes through npm's trusted publishing, so no npm token is stored in GitHub, and each version
carries a provenance statement linking it to the commit and the workflow run that built it.

Tags and Releases are made with a token from a small GitHub App (Contents and Workflows: read and write, installed on
this repository only), given as the `RELEASE_APP_ID` variable and `RELEASE_APP_PRIVATE_KEY` secret. The workflow's own
token cannot do it: GitHub refuses it any tag on a commit that contains workflow files. Without the App the workflow
still publishes, and warns.

A version published by hand still gets its tag, on the commit npm recorded, and its Release, within the hour. `npm
publish` refuses to run from uncommitted changes or from a main that differs from GitHub's, so that commit always
exists on main.

## License

MIT
