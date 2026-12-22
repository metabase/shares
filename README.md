# shares

Private file sharing for Metabase. `share <path>` publishes files and prints a link that only
@metabase.com Google accounts can open. Agents publish runs into collections with metadata and
read them back as JSON.

Without the CLI: on the app's share list, Upload (or drop files or a folder on the page) makes a
new share; on a share page, Upload version replaces its files with a new version.

- Share links: `https://shares.metabase.fyi/<slug>/` (content host: user files only)
- App: `https://app.shares.metabase.fyi` (API, login, tokens, share list, search)

User HTML runs only on the content host, never on the origin that holds tokens, the API or the UI.

## Install

```sh
curl -fsSL https://app.shares.metabase.fyi/install.sh | sh   # binary to ~/.local/bin/share
                                                             # Windows (PowerShell): irm https://app.shares.metabase.fyi/install.ps1 | iex
share login                                                  # approve in the browser
share report.md                                              # prints the link
share --private notes.md                                     # a link only you can open
share set <url-or-slug> --org                                # now anyone at Metabase can
```

A share is readable by anyone at Metabase (`--org`, the default), by its owner only
(`--private`), or by anyone with the link (`--public`, only when the server allows it).
Separately, `--unlisted` keeps a share out of the lists, search and collections of everyone but its
owner (admin included); people with the link can still open it.
`share set` changes the visibility, listing, title, collection or metadata of a share without a
publish.

Delete a collection with `share collection rm <slug>`. Its shares leave the collection but keep their files and versions.
User tokens require ownership or admin access. Service tokens require write scope and access to the collection.
After deletion, service tokens lose access to its shares because those shares have no collection.

Binaries are for macOS and Linux (glibc), arm64 and x64. On Windows, use WSL.
`share -h` lists every command.

`share update` replaces the binary with the latest release (`--version <x.y.z>` for another
one, `--check` to only report); it checks the download against `SHA256SUMS` first. When the
server names a newer release, the CLI says so on stderr, at most once a day
(`SHARE_NO_UPDATE_CHECK=1` turns it off; it is off under CI and when stderr is not a terminal).
It never updates itself. A server with `CLI_MIN_VERSION` set stops older CLIs with a request to
run `share update`.

`share update` also refreshes an installed Claude Code skill
(`~/.claude/skills/mb-shares/SKILL.md`, or under `$CLAUDE_CONFIG_DIR`) from `<app>/_skill`; with
`--check` it only says whether the skill is current. It does not install a skill that is absent
(it prints the install command) and leaves a symbolic link as it is. API answers carry
`x-share-skill`, the sha256 of the served skill: when the installed skill differs, the CLI says so
on stderr, at most once a day. This notice shows also when stderr is not a terminal, because its
reader is often an agent; `SHARE_NO_UPDATE_CHECK=1` and CI turn it off.

The config is `~/.config/shares/config` (mode 0600, written by `share login`). `SHARES_URL`,
`SHARES_CONTENT_URL` and `SHARES_TOKEN` in the environment override it, for CI and agents.

## Comments

Everyone who can read a share can comment on it, signed in on the web app or with a token.
Readers of a public share without a login see no comments. A thread is on the whole share, on
one file, or on selected text of a file. It has one level of replies and is open or resolved.
Every reader replies, resolves and reopens; authors edit and delete their own comments; the owner
of the share and admins delete any comment. A service token comments as `agent:<name>` and needs
write scope on the share's collection (with read scope it reads the threads).

Comments are written only on the app host, never from a share's own page: script in a share must
not be able to post as its viewer. (Shared checkboxes are the one exception, see below.)

On a rendered page (markdown, code, CSV, JSON) a signed-in reader selects text and clicks
**Comment**, or opens the **comments** button: a drawer shows the threads of the file. The drawer
is a frame of the app host (`/_c/<slug>?f=<file>`), so the page around it cannot read or write
comments; it has no delete (the share page has it). Open threads are highlighted in the text.
After a new version the page finds each thread again: by its exact text and the text around it,
else by text with a few edits ("text changed"), else at its heading ("near its section"), else
the thread is "outdated" at the top of the drawer with a link to the version it was written on.
A share in a frame and one combined host (local dev) have no drawer: comment on the share page.

A raw HTML file of a share gets the same drawer when a signed-in reader opens it as a page. The
content host adds one script element after the last byte of the file (`/_comments.js`, the
comment client); a `fetch()` of the file, a frame, an anonymous reader and every other file type
get the bytes of the file with no change. The client keeps out of the way of the page: its
**comments** button (bottom right), the drawer and the **Comment** control are in a shadow root
of one element outside `<body>`, it adds no global name and no style rule but `::highlight()`
rules for its own highlights, and it removes its script element when it starts. A page that
builds its text with script is searched again after the load and when its DOM changes; a thread
with no place is "outdated" only after the page is settled. Text in a frame or in a shadow root
of the page gets no comments. To turn the client off:

```sh
share set <url-or-slug> --meta comments=off    # every HTML file of the share; --meta comments=on turns it on again
```

or add `?comments=0` to the URL for one request.

```sh
share comments <url-or-slug> [--file <path>] [--all]      # open threads; --all: resolved too
share comment <url-or-slug> -m "text"                     # a thread on the whole share
share comment <url-or-slug> --file index.md --quote "exact text" -m "text"
share comment <url-or-slug> --reply <id> -m "text"        # -m - reads the text from stdin
share resolve <url-or-slug> <id>
share reopen <url-or-slug> <id>
share comments <comment-link>                             # one thread, open or resolved
```

**Copy link** on a comment or a reply gives its link, to send to a person or an agent. In the
drawer it is the file, `<content>/<slug>/<file>?comment=<id>`: the page opens with the drawer at
the comment and scrolls to its text. On the share page it is `<app>/_s/<slug>#cm-<id>`. `share comments`, `share comment` (a
reply), `share resolve` and `share reopen` take it in place of the slug and the id; the link of a
reply names its thread. With `--json` each comment has its share page link as `url`.

A thread keeps the version of the share it was written on, and a thread on text keeps an anchor:
the quoted text, the text before and after it, its offset and the nearest heading. When the file
changes, the reader's page finds the place again from the anchor. The server does not move
anchors at publish. A thread whose text is gone is outdated: it stays in the list, with a link to
the version it was written on (`/<slug>@<n>/<path>`).

API (bearer token; types `Comment`, `CommentThread`, `CommentCreate`, `CommentUpdate` and the
limits `COMMENT_LIMITS` in [src/api-types.ts](src/api-types.ts)):

| Route | What |
| --- | --- |
| `GET /_api/shares/<slug>/comments` | threads, oldest first, each with its `replies`. `?path=<file>`: one file (`path=` empty: threads on the whole share). `?open=1`: no resolved threads |
| `POST /_api/shares/<slug>/comments` | `{body, path?, version?, anchor?}` starts a thread; `{body, parent}` replies |
| `POST /_api/shares/<slug>/comments/<id>` | `{body}` edits (the author); `{resolved: true or false}` resolves or reopens a thread |
| `DELETE /_api/shares/<slug>/comments/<id>` | the author, the owner of the share, or an admin. A deleted thread with replies stays in the list without its text |

A share holds at most 2000 comments; a comment at most 10000 characters.

## Shared checkboxes

Checkboxes of a share have one state that every reader shares, like a checklist on a GitHub
issue. A signed-in reader who can comment checks or unchecks a box, and the next reader sees the
change; the box's tooltip says who changed it last and when. A box that nobody changed has the
state of the file.

- Markdown: every task list item (`- [ ] text`, `- [x] text`). Its key is the first line of its
  text (`text #2`, `text #3` for more items with the same text), so the state stays across
  versions while the text stays. Until the state loads, and for readers with no comment drawer
  (anonymous, framed, combined host), the boxes are disabled.
- HTML: only `<input type="checkbox" data-share-check="KEY">`. Other checkboxes of the page stay
  as the page makes them. The comment client (see above) gives each marked box its state, also a
  box that script of the page adds later, and sends the page `input` and `change` events for
  each box it changes, so the page's own script sees the state. `--meta comments=off` turns this
  off too.

The state is saved through the comment panel of the file (a frame of the app host), not by the
page. Script of a share can still ask the panel to set a box of its own file in the name of the
reader; it cannot do anything else with the reader's session.

| Route | What |
| --- | --- |
| `GET /_api/shares/<slug>/checks` | the boxes that a reader changed (`Check`): `path`, `key`, `checked`, `changedBy`, `changedAt`. `?path=<file>`: one file |
| `POST /_api/shares/<slug>/checks` | `{path, key, checked}` sets a box. A service token needs write scope and sets it as `agent:<name>` |

A share holds at most 5000 boxes with a stored state; a key has at most 200 characters.

## Claude Code skill

```sh
mkdir -p ~/.claude/skills/mb-shares
curl -fsS https://app.shares.metabase.fyi/_skill -o ~/.claude/skills/mb-shares/SKILL.md
```

The source is [skill/SKILL.md](skill/SKILL.md); the worker serves it at `/_skill`. The skill
keeps the name `mb-shares`, so the install replaces the skill of the old mb-shares worker.
After the first install, `share update` keeps it current (see above).
Agents use `--json` on any command: stdout is one JSON value, errors too.

## Agents and CI

An admin makes a scoped service token:

```sh
share token create metareview --scope 'write:metareview/*'
SHARES_URL=https://app.shares.metabase.fyi SHARES_TOKEN=shr_... \
  share --json --collection metareview/pr-1 --meta pr=1 ./out
share api 'shares?collection=metareview/pr-1'
```

The publish protocol (`/_blobs/missing`, `/_blobs/<sha256>`, `/_publish/<slug>`) and all API
types are in [src/api-types.ts](src/api-types.ts). [docs/metareview.md](docs/metareview.md) is
the metareview contract.

## Develop

```sh
bun install
cp .dev.vars.example .dev.vars    # local secrets; DEV_LOGIN=1 signs in without Google
bun run db:migrate:local          # local D1
bun run dev                       # wrangler dev on http://localhost:8787: local D1 + R2 + KV, one host for content and app
bun run test                      # tsc (worker, cli) + worker tests + CLI unit and e2e tests
```

Local data for UI work, with `bun run dev` running:

1. `bun run dev:seed`: 39 shares of 4 owners and 6 collections (every renderer, versions,
   collections, 5 private shares, one private collection). Run it again: unchanged shares are
   skipped.
2. Open http://localhost:8787/_dev/login: you sign in as `ADMIN_EMAIL` (set it in `.dev.vars`
   for the admin view). `/_dev/login?email=sam.chen@metabase.com` signs in as another user,
   for the non-admin view. The session cookie is shared by every port on `localhost`: for a
   second worker, use `127.0.0.1:<port>` or another browser profile.
3. `bun run dev:reset`: stop `bun run dev` first (the reset refuses while a process holds the
   state). It wipes the local state, applies the migrations and seeds it again, on its own
   temporary worker. Then `bun run dev`.

Local data is in `.wrangler/state/v3` (`d1/`, `r2/`, `kv/`). Inspect it with
`bun x wrangler d1 execute shares --local --command "select slug, owner from shares"`.

Layout:

| Path | What |
| --- | --- |
| `src/index.ts`, `src/routes.ts` | Worker entry; `contentHost`, `appHost`, `handle` |
| `src/auth.ts`, `src/tokens.ts` | Google OAuth, sessions, CLI and service tokens, device flow |
| `src/api/` | bearer API: `cli.ts` (files), `json.ts` (`/_api`), `service.ts` (service tokens), `comments.ts` (comment threads) |
| `src/store/` | `ShareStore`; `d1r2.ts` is the versioned R2 + D1 store |
| `src/web/`, `src/render/` | web app pages; file renderers (md, csv, json, code) |
| `src/client/` | browser scripts as text (`*.js.txt`): the comment drawer of rendered pages and of raw HTML files, the panel in its frame, the anchor search |
| `src/api-types.ts` | HTTP API types, shared with the CLI |
| `cli/` | the TypeScript `share` CLI, `install.sh`, `install.ps1` (Windows), `build.ts` (bun binaries) |
| `bin/share` | the bash CLI of mb-shares, still served at `/_cli` |
| `migrations/` | D1 schema |
| `skill/SKILL.md` | the Claude Code skill |

## Deploy

CI (`.github/workflows/ci.yml`) tests every pull request without secrets. A push to `main`
applies D1 migrations and runs `wrangler deploy --env metabase` to the Metabase Cloudflare
account, through the GitHub environment `production`. Worker secrets:
`bun x wrangler secret put <NAME> --env metabase` (`SESSION_SECRET`, `GOOGLE_CLIENT_SECRET`).

CLI releases (`.github/workflows/release.yml`) put the CLI binaries and `SHA256SUMS` on a GitHub
release `cli-v<semver>`, which install.sh and install.ps1 download. After the deploy of a push to `main`, CI
releases the CLI when `cli/`, `src/api-types.ts` or `bun.lock` changed since the newest
`cli-v<x.y.z>` tag. The new version is that tag plus a patch bump. For a minor or major bump, put
a line `cli: minor` or `cli: major` in the pull request body or the commit message. A hand-pushed
tag `cli-v<semver>` still makes a release; a tag with a `-` (`cli-v0.3.0-rc.1`) makes a
prerelease, which install.sh skips. To try the release path on a branch without publishing:
`gh workflow run ci.yml --ref <branch> -f release_dry_run=true`.

Public sharing (`share --public`) is off unless the var `PUBLIC_SHARING = "1"` is set.

This repository is public: no secrets in code or in workflows that fork pull requests can run.
