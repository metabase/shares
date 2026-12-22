---
name: mb-shares
description: Publish files, dirs, or stdin to Metabase shares (shares.metabase.fyi, private to @metabase.com Google accounts) with the `share` CLI, read a pasted share or comment link, pull a share's files back down, read and answer the comments on a share, or publish agent output into a collection with metadata. Use when the user wants to share a file/doc/report/code with coworkers, read/download an existing share or a shares.metabase.fyi / mb-shares URL someone sent, says "share this", "mb-shares", "publish this for the team", "address the comments on this share", or wants a private link viewable by @metabase.com Google accounts.
---

# Metabase shares

Private gist-alike on Cloudflare (Worker + D1 + R2), repo
https://github.com/metabase/shares. Viewers sign in with a @metabase.com
Google account; the CLI uses a bearer token. URLs are safe to paste anywhere
(login-gated); slugs carry a random suffix, so they are not guessable.

- Share links: `https://shares.metabase.fyi/<slug>/` (content host: user files only)
- App: `https://app.shares.metabase.fyi` (API, login, tokens, share list and search)
- This skill: served at `<app>/_skill`. `share update` refreshes an installed copy
  (`share update --check` only reports). First install:
  `mkdir -p ~/.claude/skills/mb-shares && curl -fsS https://app.shares.metabase.fyi/_skill -o ~/.claude/skills/mb-shares/SKILL.md`

## Setup

```bash
command -v share && share whoami        # already set up?
curl -fsSL https://app.shares.metabase.fyi/install.sh | sh   # binary to ~/.local/bin/share
share login                             # opens the browser; approve; token saved
```

`share login` prints a URL and a code. In an agent session, show both to the
user and wait: the user approves in the browser, then the command saves the
token to `~/.config/shares/config` (mode 0600) and exits. Binaries are for
macOS, Linux (glibc) and Windows x64. On Windows, install in PowerShell with
`irm https://app.shares.metabase.fyi/install.ps1 | iex`.

Old mb-shares setup (`~/.config/mb-shares/env`, a token from `/_token` on
mb-shares.escherize.workers.dev): run `share login` once. The new CLI
still reads the old env file until then.

`share X is out (you have Y): share update` or `the mb-shares skill at
<path> is out of date: share update` on stderr: run `share update` (the user
may need to approve it); it replaces the binary and this skill. After a skill
refresh, read the new skill again before you go on. `share Y is too old for
this server: run share update` stops every command until you do.

Agents and CI without a login use the environment instead of the config:
`SHARES_URL=https://app.shares.metabase.fyi SHARES_TOKEN=shr_...`. An admin
makes a scoped service token for them (see Service tokens).

## Usage

```bash
share thing.md                   # publish one file -> prints URL instantly
share ./some-dir                 # whole directory, slug = dir name
share ./dir/*                    # glob form: one share named for parent dir
share ./dir cool-name            # custom name (still gets random suffix)
share -x report.md standup       # exact slug -> /standup/, no suffix; fails if
                                 #   taken. Guessable by any logged-in viewer --
                                 #   only for shares meant to be findable
pbpaste | share -f slides.html   # stdin; .html/.md becomes the share's index
share -e ./dir cool-name-a3f2b   # new version of an existing share, same URL
share --private notes.md         # only you can open it (not in others' lists)
share set <url-or-slug> --org    # change who can read it: --private, --org, --public
share --unlisted notes.md        # readable with the link, in no one else's lists
share set <slug> -t "New title" -c team/x -m k=v   # or title, collection, metadata
share set <slug> -t '' --no-collection             # clear the title, leave the collection
share                            # list your shares
share rm cool-name-a3f2b         # delete
share download cool-name-a3f2b   # pull all files into ./cool-name-a3f2b/
share download cool-name-a3f2b x # ... into ./x/ (nested paths preserved)
share cat <url-or-slug>[/file]   # print contents to stdout; pasted URL ok as-is
share ls <url-or-slug>           # files in a share
share log <url-or-slug>          # visibility, then versions, newest first
share --local <url>[/file]       # url -> local path it was published from
share views <url-or-slug>        # who viewed a share (email, count, last)
share comments <url-or-slug>     # open comment threads (see Comments)
share whoami                     # account of the saved token
share logout                     # revoke this machine's token
share update                     # replace the binary with the latest release
share update --check             # only report whether a newer release is out
share -h                         # full help
```

Each publish is a new version; the share URL shows the newest, and
`<slug>@<n>/` is version n. `share log` lists them.

Visibility: `--org` (the default: anyone with a @metabase.com login),
`--private` (only you; others get the same answer as for a missing share),
`--public` (no login; only if the server allows it). `-e` without a flag
keeps the share's visibility. `--unlisted` (and `--listed` to undo it) is separate: the
share stays readable as above, but only you see it in lists, search and collections, admin
included. `-e` without it keeps the listing. Do not combine `-x` with `--private`: the
slug is guessable, and script in any share you open could read it.

## For agents: --json

Add `--json` to any command: stdout is one JSON value, errors too
(`{"error": "...", "status": 403}`, exit code non-zero). Parse it instead of
the human output.

```bash
share --json report.md                # {"url","slug","version","files":[...],"visibility","public"}
share --json set <slug> --private     # the share: {slug, title, collection, meta, visibility, ...}
share --json cat <url>                # [{"path","content"}, ...]
share --json ls <slug>                # file list
share --json log <slug>               # [{version, message, ...}, ...]
share --json whoami                   # {email, ..., base_url, content_url}
share --json comments <slug>          # [{id, path, version, author, body, anchor, resolvedAt, replies: [...]}, ...]
url=$(share --json ./out | jq -r .url)
```

To read a share (e.g. the user pastes a share URL): `share cat <url>`.
Multi-file shares print with `==> name <==` headers. Do NOT WebFetch share
URLs: the Google login wall blocks it; `share cat` sends the bearer token.

## Comments

Everyone who can read a share can comment on it: on the whole share, on one
file, or on selected text of a rendered page or an HTML file. Threads have one level of
replies and are open or resolved. People comment in the web app; you read and
answer with the CLI.

```bash
share comments <url-or-slug>                    # open threads, oldest first, with ids
share comments <url-or-slug> --all              # resolved threads too
share comments <url-or-slug> --file index.md    # one file (a file URL works too)
share comment <url-or-slug> -m "text"           # new thread on the whole share
share comment <url-or-slug> --file index.md --quote "exact text" -m "text"
                                                # new thread on that text of the file
share comment <url-or-slug> --reply <id> -m "text"   # reply to a thread
... | share comment <url-or-slug> --reply <id> -m -  # long text from stdin
share resolve <url-or-slug> <id>                # resolve a thread
share reopen <url-or-slug> <id>                 # open it again
```

A link `https://shares.metabase.fyi/<slug>/<file>?comment=<id>` or
`https://app.shares.metabase.fyi/_s/<slug>#cm-<id>` ("Copy link" in the web
app) names one comment. When the user gives you one, work on that thread
only. Quote the link in the shell. It takes the place of the slug and the id:

```bash
share comments '<comment-link>'                 # that thread, also when resolved
share comment '<comment-link>' -m "text"        # reply to it
share resolve '<comment-link>'                  # resolve it (reopen: the same)
```

The link of a reply names its thread; the id in the link says which reply the
user means. If the CLI answers that the share `_s` does not exist, or
prints other threads too, it is too old: `share update`. To point the user at a comment, give them its `url` from
`--json`.

When the user asks you to address the comments on a share:

1. `share --json comments <url>`: the open threads. Each has `id`, `path`
   ("" = the whole share), `version` (the version it was written on),
   `author`, `body`, `anchor.exact` (the text it is about, if any; `prefix`,
   `suffix` and `heading` say where) and `replies`.
2. Get the source: `share --local <url>` for the path it was published
   from, else `share download <url>`. Change the files.
3. `share -e <path> <slug>`: publish the new version to the same URL.
4. For each thread you worked on: `share comment <slug> --reply <id> -m
   "what changed"`. Then `share resolve <slug> <id>` when the change does
   what the comment asked. For a question, a disagreement or a change you
   did not make, reply and leave the thread open: its author decides.

A thread keeps the version it was written on. After a new version the page
finds the quoted text again; when the text is gone, the thread shows as
outdated with a link to its version (`<slug>@<n>/<file>`), so a reply
should say what replaced the text. `--quote` text must be text of the
rendered page, copied exactly. An HTML file of a share gets a small
comments button when a signed-in reader opens it; when that is not wanted
(a kiosk page, a pixel-exact layout): `share set <slug> --meta comments=off`. A service token comments as `agent:<name>`
and needs write scope on the share's collection; with read scope it only
reads the threads. Edit and delete are in the web app (authors change their
own comments; the share owner and admins delete any).

Checkboxes are shared: when a reader checks a box, every other reader sees
it checked. This applies to markdown task lists (`- [ ] item`) and to HTML
checkboxes that have a key: `<input type="checkbox" data-share-check="KEY">`.
Give a key that stays the same in later versions (a finding id, not a
position), because the state follows the key. Use it for checklists that
people work through, such as findings to fix or steps to do. Do not put the
attribute on UI controls such as filters. To read the state:
`share api shares/<slug>/checks` (only the boxes that someone changed;
the others have the state of the file).

## Collections and metadata

Agent systems publish runs into collections with metadata, then query them.

```bash
share --collection metareview/pr-85416 --title "Run 1" --meta pr=85416 \
      --message "r1 4f1c..." ./out           # made if missing
share api collections                        # GET /_api/collections as JSON
share api 'shares?collection=metareview/pr-85416&meta.pr=85416'
share api shares/<slug>/versions
share collection rm metareview/pr-85416       # delete the collection; keep its shares
```

Collection deletion removes the collection from its shares. Files and versions stay intact.
User tokens require ownership or admin access. Service tokens require write scope and access to the collection.
After deletion, service tokens lose access to its shares because those shares have no collection.

The web app lists, searches (`?q=`) and filters (`?c=<collection>`) shares
at `https://app.shares.metabase.fyi/`; `/_s/<slug>` shows one share with its
versions and metadata.

## Service tokens (admin)

```bash
share token create metareview --scope 'write:metareview/*' [--on-behalf-of a@metabase.com] [--days 365]
share token ls --service
share token revoke <id> --service
```

The token is shown once. Scopes are `read:<collection>` and
`write:<collection>`; a trailing `*` matches any rest. `read:org` reads every
share that is not private, with or without a collection, and lists them with
`share api shares` without a collection. A service token can publish only
into its collections, owner `agent:<name>`.

## Public shares

Off by default; works only if the server enables it. `share -p file.md` or
`share set <slug> --public` makes a share open without login (`share public
<slug> on|off` still works; off makes a public share org, never private).
Ask the user before making anything public.

## What to share

Prefer a single `.md` or `.html` doc: it becomes the share's index and the
URL renders it directly. Markdown gets full rendering including ```mermaid
and ```reladraw fences as inline diagrams (theme-aware). HTML is served as-is,
so interactive pages work, and they can `fetch()` sibling files in the same
share (non-browser requests get raw bytes). Directory shares work too (nested
paths, listing page, zip download), but share a whole directory only when the
user asks or the files genuinely travel together.

Every publish is also mirrored to `~/.local/share/mb-shares/<slug>/`: grep
there to find what was previously shared ("which share had X in it").
`share --local <url>` prints the source path recorded at publish time, or the
mirror copy when the source is gone or was on another machine.

View analytics: each browser visit is logged per share (one view per viewer
per 30 min; raw fetches and hover previews do not count). `share views
<slug>` prints them. Owner or admin only.

Notes:
- A single `.md`/`.html` file publishes as `index.md`/`index.html`, so the
  slug URL renders it. Multi-file shares show a listing with a
  "download all (.zip)" link (`/slug/_zip`).
- `-e` needs the full slug (with suffix) from `share`.
- `-f` composes with `-e`: `pbpaste | share -e -f x.html x-a1b2c3`.

## Before you share a doc: lead with the question it answers

Any `.md`/`.html` doc meant for a human reader should open with the one
question it answers. A reader who lands on the URL cold should know in one
line whether this doc is for them. Put it as a blockquote under the title:

```markdown
# <title>

> **Question this answers:** <the single concrete question, with the specifics
> baked in — the branch, the commit, the dataset, the choice at stake — not a
> vague topic>.
```

Make it a real question with the specifics in it ("At commit X on branch Y,
which files are still vulnerable?"), not a topic label ("Security audit"). If
you can't state the question in one sentence, the doc isn't scoped yet. Skip
this only for raw data/code shares (`.csv`, `.clj`, logs).

## How files render

- `.md` -> styled page (marked). Headings and ordered-list items get hover
  `#` deep-link anchors. ```mermaid fences render as inline diagrams (CDN,
  theme follows the page; CDN failure degrades to highlighted code).
  ```reladraw fences (https://github.com/reladraw/reladraw) render the same
  way. Syntax: https://github.com/reladraw/reladraw/blob/main/SYNTAX.md.
  Check a fence with `npx reladraw x.reladraw -o -` (errors name the line);
  a fence that fails to parse stays code on the page.
- `.json` -> pretty-printed + highlighted; `.jsonl`/`.ndjson` -> one record
  per block. Malformed JSON shows raw.
- `.csv` -> table (first 1000 rows).
- Known types (html, css, js, txt, images, pdf, mp4, wasm) -> served raw.
- Other text files (`.clj`, `.py`, unknown ext) -> highlighted `<pre>` page.
- Binary without a known type -> download.
- Rendered pages auto-refresh when a `share -e` push changes the content.
- Pretty views only serve on browser navigation (`Accept: text/html`);
  `fetch()`/curl get raw bytes.

## Troubleshooting

- `401`: no token, or it was revoked or expired: `share login`.
- `403` on publish: the token cannot write there (service token scope, or the
  share belongs to someone else).
- `409` on publish: a concurrent publish to the same share: publish again.
- `400` on `share comment`: the file is not in the share (`share ls`), the
  text is over 10000 characters, or the share has 2000 comments.
- `404` on `share resolve`: no thread with that id; `400`: the id is a reply
  (resolve the thread, the first id of its block in `share comments`).
- Login loop in the browser: the Google account is not @metabase.com.
