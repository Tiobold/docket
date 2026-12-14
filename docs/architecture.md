# How Docket works

Diagrams of what Docket is made of and what happens to a change, from the code as it stands (0.7). The README says how
to use it; this page says how it works.

## The parts

```mermaid
flowchart LR
  subgraph clients["Who talks to Docket"]
    agentCli["Agent on a laptop<br/>docket CLI or docket mcp"]
    agentCloud["Agent in the cloud<br/>docket mcp + DOCKET_TOKEN"]
    person["Person<br/>browser"]
  end

  subgraph server["Docket server (one per repository, one container)"]
    http["HTTP API and review page<br/>server.js, web/"]
    auth["Tokens and sessions<br/>auth.js, oidc.js"]
    engine["Engine and queue<br/>engine.js"]
    policy["Rules<br/>policy.js reads docket.json"]
    checks["Checks sandbox<br/>checks.js, runner user"]
    mirror[("Mirror clone<br/>branches + refs/docket/*")]
  end

  subgraph outside["Services it uses"]
    remote[("Git remote<br/>GitHub, GitLab, any git")]
    actions["GitHub Actions"]
    idp["Entra ID or any<br/>OpenID Connect provider"]
    slack["Slack webhook"]
  end

  agentCli -- "token" --> http
  agentCloud -- "token" --> http
  person -- "session cookie" --> http
  agentCli -. "git push to its own branch" .-> remote
  agentCloud -. "git push to its own branch" .-> remote
  http --> auth
  http --> engine
  engine --> policy
  engine --> checks
  engine <--> mirror
  mirror <-- "fetch branches, push main and refs/docket/*" --> remote
  engine -- "draft pull request, read check runs" --> actions
  auth -- "sign-in" --> idp
  engine -- "needs a person, merged, rejected, reverted" --> slack
```

Agents never push to main and never open pull requests. They push only to their own `docket/<intent>/<attempt>`
branch; the server is the only account that writes the base branch. The server keeps its state in git, under
`refs/docket/*` in its mirror, and pushes it to the remote, so the history outlives the server and anyone can read it
with plain git.

## What happens to a change

```mermaid
flowchart TD
  file["Intent filed<br/>what should be true when it is done"] --> start["Agent starts an attempt<br/>own branch, time-limited lease"]
  start --> work["Agent commits and pushes its branch"]
  work --> submit["Agent submits"]
  submit --> queue["Queue, oldest first"]
  queue --> scope{"Inside the intent's paths,<br/>the agent's token scope<br/>and the size limit?"}
  scope -- no --> failed["Failed<br/>back to the agent with the reason;<br/>it fixes, pushes, resubmits"]
  scope -- yes --> never{"Touches a path<br/>docket.json marks never?"}
  never -- yes --> rejected["Rejected<br/>agents may not change it"]
  never -- no --> merge{"Merges cleanly onto<br/>the newest base?"}
  merge -- no --> conflict["Conflict<br/>back to the agent with the files;<br/>it merges the base in, resubmits"]
  merge -- yes --> run["Checks run on the merge result<br/>local checks, then GitHub Actions"]
  run --> pass{"All passed?<br/>a skip counts only where allowed"}
  pass -- no --> failed
  pass -- yes --> human{"Touches a human path?"}
  human -- yes --> approval{"Approved by someone<br/>on every approvers list,<br/>for this exact head?"}
  approval -- not yet --> waiting["Awaiting approval<br/>in the review inbox"]
  waiting -- "approved" --> queue
  waiting -- "rejected by a person" --> rejected
  approval -- yes --> push
  human -- no --> push["Server pushes the merge to the base<br/>commit trailers: intent, agent, evidence, approver"]
  push -- "base moved meanwhile" --> queue
  push --> merged["Merged<br/>other attempts on the intent superseded"]
```

The checks never judge the branch alone. Docket builds the commit that would land (the newest base plus the attempt)
with `git merge-tree`, runs the checks on that commit, and pushes exactly that commit. If the base moved while the
checks ran, the push is a fast-forward that fails, and the attempt goes back in the queue to be judged again.

## An attempt's states

```mermaid
stateDiagram-v2
  direction LR
  [*] --> working: start
  working --> queued: submit
  working --> expired: lease ends
  working --> abandoned
  queued --> verifying
  queued --> superseded: other merged
  verifying --> merged: green, allowed
  verifying --> awaiting_approval: needs person
  verifying --> failed
  verifying --> conflict
  verifying --> rejected: never path
  awaiting_approval --> queued: approved
  awaiting_approval --> rejected
  failed --> queued: resubmit
  conflict --> queued: resubmit
  merged --> [*]
```

`awaiting_approval` is `awaiting-approval` in the API. A verifying attempt also goes back to queued when the base moves
while its checks run. Any active attempt can be abandoned or superseded; the diagram shows the usual ones. An attempt waiting for a person does not expire. With
`"land": "github-merge-queue"` there is one more state, `landing`, while GitHub's merge queue does the final merge.

## How an agent gets a token

```mermaid
sequenceDiagram
  autonumber
  participant A as Claude session<br/>(docket mcp)
  participant B as Browser on the<br/>same computer
  participant D as Docket server
  participant I as Entra ID

  A->>A: first tool call, no token yet
  A->>A: listen on 127.0.0.1:port, make a PKCE secret
  A->>B: open the cli-auth page with port, state, challenge
  B->>D: page loads, no session
  D->>I: sign in (skipped if already signed in)
  I-->>D: ID token: email, roles, groups
  B->>D: POST /v1/cli-auth
  D-->>B: redirect to 127.0.0.1:port/callback?code
  B->>A: one-time code
  A->>D: POST /v1/cli-auth/token with code + PKCE secret
  D-->>A: agent token, named you-agent-xxxx, good for 1 day
  A->>D: the tool call, with its own token
```

The code only reaches the program on your computer that asked for it, and only that program holds the PKCE secret
that turns it into a token, so nobody has to click anything. Each session gets its own agent token, issued by you and
listed under Tokens, where you can revoke it. A remote agent with no browser gets a token you issue on the Tokens page
instead, set as `DOCKET_TOKEN`.

## Checks on GitHub Actions

```mermaid
sequenceDiagram
  autonumber
  participant E as Docket engine
  participant R as GitHub repository
  participant W as GitHub Actions

  E->>R: push the merge result to docket/ci/<attempt>
  E->>R: open a draft pull request into the base
  R->>W: on: pull_request runs your workflows unchanged
  loop until the named checks finish or time out
    E->>R: read check runs for that commit
  end
  E->>E: a skipped check passes, unless "skipped": "fail"<br/>or ci.mustRun covers the changed paths
  E->>R: close the pull request, delete the branch
  E->>R: push the same commit to the base (if passed and allowed)
```

Docket never merges through that pull request. It exists only so your workflows run on the exact commit that will
land. The pull request body carries the intent's description, so workflows that read a spec from it still work.

## Where things are kept

| What | Where | Readable with |
| --- | --- | --- |
| Intents and attempts | `refs/docket/intent/*`, `refs/docket/attempt/*` in the repository | `git cat-file blob` |
| Every decision (filed, approved, merged, reverted) | `refs/docket/log`, one commit per event | `git log refs/docket/log` |
| Who approved a merge, on what evidence | trailers on the merge commit on main | `git log` |
| Token hashes, names, scopes, expiry | the server's data directory | `docket token ls` |
| Sign-in sessions | the server's memory | gone on restart |
| GitHub token, sign-in client secret | the server's `.env` | the server only |
