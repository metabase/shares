// The `share` CLI. Same commands as the bash CLI (bin/share) plus login,
// logout, whoami, log and --json. API shapes: src/api-types.ts.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type {
  Comment, CommentCreate, CommentThread, CommentUpdate, DeviceStartResponse, DeviceTokenResponse, PublishRequest,
  PublishResponse, ServiceTokenCreate, ServiceTokenCreated, ServiceTokenInfo, ShareAttrs, ShareInfo, TokenInfo, VersionInfo, Visibility, WhoAmI,
} from '../src/api-types'
import { filePathUrl, parseLines, parseViews } from '../src/api-types'
import { DEFAULT_APP, loadConfig, loginConfigPath, updateConfig, type Config } from './config'
import { collect, defaultName, deslug, linkedComment, localCopy, localPath, mirror, randomSuffix, readBytes, sha256, type LocalFile } from './files'
import { client, HttpError, pool, sleep, UsageError, type Client } from './http'
import {
  binaryName, fetchBinary, installCommand, isNewer, latestRelease, NotWritable, refreshSkill, releaseBase, replaceBinary,
  skillInstallCommand, skillNotice, skillPath, type SkillState, tagOf, tooOld, updateNotice, writableTarget,
} from './update'

declare const SHARE_VERSION: string
export const VERSION = typeof SHARE_VERSION === 'string' ? SHARE_VERSION : 'dev'

const PARALLEL = 8

export const HELP = `usage: share <file-or-dir> [name]        publish (new slug w/ random suffix)
       share <files...>                  glob form: one share named for parent dir
       share -e <file-or-dir> <slug>     overwrite existing share (same URL)
       share -x <file-or-dir> <name>     exact slug, no random suffix (fails if taken)
       ... | share -f <name> [slug]      publish stdin as file <name> (-e: <slug> needed)
       share rm <url-or-slug>            delete a share (local mirror copy stays)
       share collection rm <slug>        delete a collection; keep its shares
       share download <url-or-slug> [dest]  pull a share's files into dest/ (default: slug/)
       share cat <url-or-slug>[/file]    print share contents to stdout (URL ok as-is)
       share ls <url-or-slug>            list files in a share
       share log <url-or-slug>           versions of a share, newest first
       share --local <url-or-slug>[/file]  print the local path a share came from
       share views <url-or-slug>         who viewed a share (email, count, last)
       share comments <url-or-slug>[/file] [--file <path>] [--all]
                                         open comment threads of a share or of one
                                         file; --all adds the resolved ones
       share comments <comment-link>     the thread of that comment, open or resolved
       share comment <url-or-slug>[/file] -m <text> [--file <path>] [--quote <text>]
                                         start a thread on the share, on a file, or
                                         on text of a file (--quote)
       share comment <url-or-slug> --reply <id> -m <text>
                                         reply to a thread
       share comment <comment-link> -m <text>
                                         reply to the thread of that comment
       share resolve <url-or-slug> <id>  resolve a thread
       share reopen <url-or-slug> <id>   open a resolved thread again
                                         (both take a <comment-link> with no id)
       share login [app-url]             approve a new token in the browser, save it
       share logout                      revoke this machine's token
       share whoami                      the account of the saved token
       share set <url-or-slug> [--private|--org|--public] [--unlisted|--listed] [-t <title>] [-c <slug>|--no-collection] [-m k=v]...
                                         change who can read or find a share, its title, collection or metadata
       share public <url-or-slug> on|off  same as \`share set --public\` / \`--org\` (off keeps a private share private)
       share api <path>                  GET /_api/<path> as JSON (collections, shares, versions)
       share token ls [--service]        your CLI tokens (admin, --service: service tokens)
       share token create <name> --scope <scope>... [--on-behalf-of <email>] [--days <n>]
                                         admin: a service token for an agent or CI, shown once
       share token revoke <id> [--service]  revoke a token
       share update [--check] [--version <x.y.z>]
                                         replace this binary with the latest release
                                         (or that version) and refresh an installed
                                         Claude Code skill; --check only reports
       share                             list all shares

publish and set options:
      --private             only you can read it (also hides it from lists of others)
      --org                 anyone at Metabase with a login can read it (the default)
  -p, --public              anyone with the link, no login (only if the server allows it)
      --unlisted            readable as above with the link, but left out of the lists,
                            search and collections of others (admin included)
      --listed              undo --unlisted (the default)
  -c, --collection <slug>   publish into a collection (made if missing)
      --no-collection       take the share out of its collection
  -t, --title <text>        share title (set: -t '' clears it)
  -m, --meta <key=value>    share metadata, repeatable
      --message <text>      version message (shown by \`share log\`)
A new share is --org and listed unless you say otherwise. A republish (-e)
without these flags keeps the share's visibility and listing.
comment options:
  -m <text>                 the comment (\`-m -\` reads it from stdin); for the
                            other commands -m is --meta
      --file <path>         a file of the share (same as a file URL)
      --quote <text>        the text of the file that the thread is about
      --reply <id>          the thread to reply to (ids: \`share comments\`)
      --all                 comments: resolved threads too
  <comment-link>            the URL of "Copy link" on a comment in the web app:
                            https://…/_s/<slug>#cm-<id> or
                            https://…/<slug>/<file>?comment=<id>
token options:
      --scope <scope>       read:<collection> or write:<collection>, a trailing *
                            matches any rest (write:metareview/*), or read:org
                            (read every share that is not private); repeatable
      --on-behalf-of <email>  the person who owns the shares the token makes
      --days <n>            expiry, 1 to 365 (default 365)
global options:
      --json                one JSON value on stdout (errors too: {"error": ...})
  -V, --version             print the version

examples:
  share thing.md                   publish file -> prints URL instantly
  share ./some-dir                 publish whole directory
  share ./dir cool-name            custom name (still gets random suffix)
  share --private notes.md         only you can open the link
  share set notes-a3f2b --org      now anyone at Metabase can
  share --unlisted notes.md        anyone at Metabase with the link; in no one else's lists
  share -x report.md standup       exact memorable URL: /standup/ (guessable!)
  pbpaste | share -f slides.html   stdin; .html/.md becomes the share's index
  share -e ./dir cool-name-a3f2b   overwrite existing share, same URL
  share cat https://…/report-a3f2b/   read a pasted share URL (agent-friendly)
  share --json ./out | jq -r .url  scripts and agents
  share --collection metareview/pr-85416 --meta pr=85416 --title "Run 1" ./out
                                   publish into a collection with metadata
  share api 'shares?collection=metareview/pr-85416&meta.pr=85416'
  share comments report-a3f2b      open threads, with their ids
  share comment report-a3f2b --reply c41d0... -m 'Fixed in v3'
  share resolve report-a3f2b c41d0...

Viewers need a @metabase.com Google login (a --private share: yours); URLs
are safe to paste anywhere.
A single .md/.html file publishes as the share's index (remote name
index.md/index.html) so the slug URL renders it directly. file:// URLs work
as publish paths. Every publish also lands in ~/.local/share/mb-shares/<slug>/
(MIRROR_DIR in the config overrides it); -e replaces that copy, rm leaves it.
Config: ~/.config/shares/config (mode 0600), written by \`share login\`.
SHARES_URL, SHARES_CONTENT_URL and SHARES_TOKEN in the environment override it.
When the server names a newer release, one line on stderr says so, at most
once a day; SHARE_NO_UPDATE_CHECK=1 turns it off (off too under CI and when
stderr is not a terminal). An installed Claude Code skill
(~/.claude/skills/mb-shares/SKILL.md) that differs from the server's gets a
stderr line too, at most once a day (also when stderr is not a terminal).
`

const COMMANDS = new Set([
  'login', 'logout', 'whoami', 'rm', 'collection', 'ls', 'cat', 'download', 'views', 'log', 'public',
  'set', 'api', 'local', 'help', 'version', 'token', 'update', 'comments', 'comment', 'resolve', 'reopen',
])

// commands that run also when the server says this CLI is too old
const ALWAYS = new Set(['update', 'version', 'help', 'login', 'logout'])

const LABEL: Record<Visibility, string> = {
  private: 'only you',
  org: 'anyone at Metabase',
  public: 'anyone with the link, no login',
}

export interface Opts {
  json: boolean
  edit: boolean
  exact: boolean
  visibility?: Visibility
  listed?: boolean
  filename?: string
  collection?: string
  noCollection: boolean
  title?: string
  meta: Record<string, string>
  message?: string
  service: boolean
  scopes: string[]
  onBehalfOf?: string
  days?: number
  check: boolean
  updateVersion?: string
  // share comments, share comment
  all: boolean
  file?: string
  quote?: string
  reply?: string
  body?: string
}

export interface Io {
  stdout: (s: string | Uint8Array) => void
  stderr: (s: string) => void
  stdin: () => Promise<Uint8Array>
  env: Record<string, string | undefined>
  cwd: string
  stderrIsTTY?: boolean
  // the running binary, for `share update`
  execPath?: string
}

export function parseArgs(argv: string[]): { opts: Opts; args: string[] } {
  const opts: Opts = { json: false, edit: false, exact: false, noCollection: false, meta: {}, service: false, scopes: [], check: false, all: false }
  const args: string[] = []
  // -m values: the comment of `share comment`, key=value metadata elsewhere
  const ms: string[] = []
  const meta = (kv: string) => {
    const j = kv.indexOf('=')
    if (j < 1) throw new UsageError('usage: --meta key=value')
    opts.meta[kv.slice(0, j)] = kv.slice(j + 1)
  }
  const value = (i: number, flag: string) => {
    const v = argv[i + 1]
    if (v === undefined) throw new UsageError(`${flag} needs a value`)
    return v
  }
  const vis = (v: Visibility, flag: string) => {
    if (opts.visibility !== undefined && opts.visibility !== v) {
      throw new UsageError(`${flag} and --${opts.visibility} together: give one of --private, --org, --public`)
    }
    opts.visibility = v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { args.push(...argv.slice(i + 1)); break }
    switch (a) {
      case '--json': opts.json = true; break
      case '-e': case '--edit': opts.edit = true; break
      case '-x': case '--exact': opts.exact = true; break
      case '-p': case '--public': vis('public', a); break
      case '--private': vis('private', a); break
      case '--org': vis('org', a); break
      case '--listed': case '--unlisted': {
        const l = a === '--listed'
        if (opts.listed !== undefined && opts.listed !== l) throw new UsageError('--listed and --unlisted together: give one')
        opts.listed = l
        break
      }
      case '--no-collection': opts.noCollection = true; break
      case '-h': case '--help': args.unshift('help'); break
      // `share update --version <x.y.z>` names a release; elsewhere it prints the version
      case '--version':
        if (args[0] === 'update') opts.updateVersion = value(i++, a)
        else args.unshift('version')
        break
      case '-V': args.unshift('version'); break
      case '--check': opts.check = true; break
      case '--local': args.unshift('local'); break
      case '-f': case '--filename': opts.filename = value(i++, a); break
      case '-c': case '--collection': opts.collection = value(i++, a); break
      case '-t': case '--title': opts.title = value(i++, a); break
      case '--message': opts.message = value(i++, a); break
      case '--service': opts.service = true; break
      case '--scope': opts.scopes.push(value(i++, a)); break
      case '--on-behalf-of': opts.onBehalfOf = value(i++, a); break
      case '--days': {
        const n = Number(value(i++, a))
        if (!Number.isInteger(n) || n < 1) throw new UsageError('--days takes a whole number of days')
        opts.days = n
        break
      }
      case '-m': ms.push(value(i++, a)); break
      case '--meta': meta(value(i++, a)); break
      case '--all': opts.all = true; break
      case '--file': opts.file = value(i++, a); break
      case '--quote': opts.quote = value(i++, a); break
      case '--reply': opts.reply = value(i++, a); break
      default:
        if (a.startsWith('-') && a.length > 1) throw new UsageError(`unknown option ${a} (share -h)`)
        args.push(a)
    }
  }
  if (args[0] === 'comment') {
    if (ms.length > 1) throw new UsageError('share comment: give -m once')
    // --message is the long form here
    opts.body = ms[0] ?? opts.message
    delete opts.message
  } else {
    ms.forEach(meta)
  }
  if (opts.noCollection && opts.collection !== undefined) throw new UsageError('-c and --no-collection together: give one')
  return { opts, args }
}

// the body of POST /_api/shares/<slug> for `share set`
export function setAttrs(opts: Opts): ShareAttrs {
  const a: ShareAttrs = {
    ...(opts.visibility !== undefined && { visibility: opts.visibility }),
    ...(opts.listed !== undefined && { listed: opts.listed }),
    ...(opts.title !== undefined && { title: opts.title || null }),
    ...(opts.collection !== undefined && { collection: opts.collection }),
    ...(opts.noCollection && { collection: null }),
    ...(Object.keys(opts.meta).length && { meta: opts.meta }),
  }
  if (!Object.keys(a).length) throw new UsageError('share set: nothing to change (--private, --org, --public, --unlisted, --listed, -t, -c, --no-collection, -m)')
  return a
}

const enc = encodeURIComponent

class Ctx {
  // set for the ALWAYS commands: no too-old stop
  allowOld = false
  private noticed = false
  private skillNoticed = false

  constructor(readonly io: Io, readonly opts: Opts, readonly cfg: Config) {}

  // the version headers of a server answer (src/cli-version.ts)
  private versionHeaders = (res: Response) => {
    const old = tooOld(res.headers.get('x-share-cli-min'), VERSION)
    if (old && !this.allowOld) throw new Error(old)
    if (!this.noticed) this.noticed = updateNotice(res.headers.get('x-share-cli-latest'), VERSION, this.io)
    if (!this.skillNoticed) this.skillNoticed = skillNotice(res.headers.get('x-share-skill'), this.io)
  }

  // the app URL for files anyone may fetch (/_skill, /install.sh)
  get appUrl() { return (this.cfg.legacy ? undefined : this.cfg.baseUrl) || DEFAULT_APP }

  // human output; --json prints only the final value
  say(s: string) { if (!this.opts.json) this.io.stdout(s.endsWith('\n') ? s : s + '\n') }
  note(s: string) { this.io.stderr(s.endsWith('\n') ? s : s + '\n') }
  emit(v: unknown) { if (this.opts.json) this.io.stdout(JSON.stringify(v) + '\n') }

  get api(): Client {
    if (!this.cfg.baseUrl || !this.cfg.token) {
      throw new UsageError(`not logged in: run \`share login\` (config ${this.cfg.path})`)
    }
    return client(this.cfg.baseUrl, this.cfg.token, this.versionHeaders)
  }

  get contentBase() { return this.cfg.contentUrl || this.cfg.baseUrl! }

  async files(slug: string): Promise<string[]> {
    return parseLines(await this.api.text('GET', `/_list?prefix=${enc(slug + '/')}`))
  }

  // the share's attributes; null when the server has no JSON API (KV store)
  async shareInfo(slug: string): Promise<ShareInfo | null> {
    try { return await this.api.json<ShareInfo>('GET', `/_api/shares/${enc(slug)}`) } catch (e) {
      if (e instanceof HttpError && (e.status === 404 || e.status === 501)) return null
      throw e
    }
  }

  async exists(slug: string) {
    try { return (await this.files(slug)).length > 0 } catch (e) {
      if (e instanceof HttpError && e.status === 404) return false
      throw e
    }
  }

  async shareFiles(slug: string) {
    const fs = await this.files(slug)
    if (!fs.length) throw new Error(`no share '${slug}' (run \`share\` to list)`)
    return fs
  }

  // raw bytes of one share file; path = "<slug>/<file>"
  async bytes(path: string) {
    const res = await this.api.request('GET', filePathUrl('', path))
    if (!res.ok) throw new HttpError(res.status, await res.text(), `GET /${path}`)
    return new Uint8Array(await res.arrayBuffer())
  }
}

const need = (v: string | undefined, usage: string) => {
  if (!v) throw new UsageError(`usage: ${usage}`)
  return v
}

export async function main(argv: string[], io: Io): Promise<number> {
  let json = argv.includes('--json')
  try {
    const { opts, args } = parseArgs(argv)
    json = opts.json
    const ctx = new Ctx(io, opts, loadConfig(io.env))
    const [cmd, ...rest] = args
    ctx.allowOld = cmd !== undefined && ALWAYS.has(cmd)
    if (cmd !== undefined && COMMANDS.has(cmd)) await run(ctx, cmd, rest)
    // -f takes the file from stdin, so it publishes also with no positional arg
    else if (cmd === undefined && opts.filename === undefined) await list(ctx)
    else await publish(ctx, args)
    return 0
  } catch (e) {
    const msg = (e as Error).message
    if (json) io.stdout(JSON.stringify({ error: msg, ...(e instanceof HttpError ? { status: e.status } : {}) }) + '\n')
    io.stderr(`share: ${msg}\n`)
    return e instanceof UsageError ? 2 : 1
  }
}

async function run(ctx: Ctx, cmd: string, a: string[]) {
  switch (cmd) {
    case 'help': ctx.io.stdout(HELP); return
    case 'version': ctx.say(`share ${VERSION}`); ctx.emit({ version: VERSION }); return
    case 'login': return login(ctx, a[0])
    case 'token': return token(ctx, a)
    case 'collection': {
      if (a[0] !== 'rm' || a.length !== 2 || !a[1]) throw new UsageError('usage: share collection rm <slug>')
      const result = await ctx.api.json<{ deleted: string }>('DELETE', `/_api/collections/${enc(a[1])}`)
      ctx.say(`deleted collection ${result.deleted} (shares kept)`)
      ctx.emit(result)
      return
    }
    case 'update': return update(ctx)
    case 'comments': return comments(ctx, a)
    case 'comment': return comment(ctx, a)
    case 'resolve': case 'reopen': return resolve(ctx, cmd, a)
    case 'logout': return logout(ctx)
    case 'whoami': {
      const w = await ctx.api.json<WhoAmI>('GET', '/_api/whoami')
      ctx.say(w.kind === 'service'
        ? `${w.agent} (service token, ${w.scopes?.join(',')}; shares owned by ${w.email}) on ${ctx.cfg.baseUrl}`
        : `${w.email}${w.admin ? ' (admin)' : ''} on ${ctx.cfg.baseUrl}`)
      ctx.emit({ ...w, base_url: ctx.cfg.baseUrl, content_url: ctx.contentBase })
      return
    }
    case 'local': {
      const arg = deslug(need(a[0], 'share --local <url-or-slug>[/file]'))
      const p = localCopy(ctx.cfg.mirrorDir, arg)
      if (!p) throw new Error(`no local copy of '${arg.split('/')[0]}' (published from another machine?)`)
      ctx.say(p)
      ctx.emit({ path: p })
      return
    }
    case 'api': {
      const path = need(a[0], 'share api <path>').replace(/^\/+/, '')
      const text = await ctx.api.text('GET', `/_api/${path}`)
      ctx.io.stdout(text.endsWith('\n') ? text : text + '\n')
      return
    }
    case 'views': {
      const slug = deslug(need(a[0], 'share views <url-or-slug>'))
      const views = parseViews(await ctx.api.text('GET', `/${enc(slug)}/_views`))
      if (!views.length && !ctx.opts.json) ctx.note('no views yet')
      else ctx.say(table(views.map((v) => [v.email, String(v.count), v.last])))
      ctx.emit(views)
      return
    }
    case 'log': {
      const slug = deslug(need(a[0], 'share log <url-or-slug>'))
      const [vs, info] = await Promise.all([
        ctx.api.json<VersionInfo[]>('GET', `/_api/shares/${enc(slug)}/versions`),
        ctx.api.json<ShareInfo>('GET', `/_api/shares/${enc(slug)}`),
      ])
      if (info.visibility) ctx.say(`visibility: ${info.visibility} (${LABEL[info.visibility]})`)
      ctx.say(table(vs.map((v) => [
        `v${v.version}`, v.live ? 'live' : v.state === 'pending' ? 'pending' : '', v.createdBy,
        new Date(v.createdAt).toISOString().replace('T', ' ').slice(0, 16),
        `${v.fileCount} file${v.fileCount === 1 ? '' : 's'}`, size(v.totalBytes), v.message ?? '',
      ])))
      ctx.emit(vs)
      return
    }
    case 'public': {
      const slug = deslug(need(a[0], 'share public <url-or-slug> on|off'))
      const v = a[1]
      if (v !== 'on' && v !== 'off') throw new UsageError('usage: share public <url-or-slug> on|off')
      ctx.say((await ctx.api.text('POST', `/_public/${enc(slug)}`, { body: v })).trim())
      const visibility = (await ctx.shareInfo(slug))?.visibility
      ctx.emit({ slug, public: v === 'on', ...(visibility && { visibility }) })
      return
    }
    case 'set': {
      const slug = deslug(need(a[0], 'share set <url-or-slug> [--private|--org|--public] [--unlisted|--listed] [-t <title>] [-c <slug>|--no-collection] [-m k=v]...'))
      if (!slug || slug.includes('/')) throw new UsageError('usage: share set <url-or-slug> (a whole share, not a file)')
      const s = await ctx.api.json<ShareInfo>('POST', `/_api/shares/${enc(slug)}`, { json: setAttrs(ctx.opts) })
      if (ctx.opts.visibility !== undefined && s.visibility !== ctx.opts.visibility) {
        throw new Error(`the server did not set the visibility (it is ${s.visibility ?? 'unknown'}); is it older than this CLI?`)
      }
      if (ctx.opts.listed !== undefined && s.listed !== ctx.opts.listed) {
        throw new Error('the server did not set listed; is it older than this CLI?')
      }
      ctx.say(table([
        ['slug', s.slug], ['visibility', `${s.visibility} (${LABEL[s.visibility]})`], ['listed', String(s.listed)],
        ['title', s.title ?? ''], ['collection', s.collection ?? ''],
        ...Object.entries(s.meta).map(([k, v]) => [`meta.${k}`, typeof v === 'string' ? v : JSON.stringify(v)]),
      ]))
      ctx.emit(s)
      return
    }
    case 'rm': {
      const slug = deslug(need(a[0], 'share rm <url-or-slug>'))
      if (linkedComment(a[0])) throw new UsageError('share rm deletes a whole share, and this is the link of a comment; delete a comment in the web app')
      if (!slug || slug.includes('/')) throw new UsageError('usage: share rm <url-or-slug> (a whole share, not a file)')
      const out = (await ctx.api.text('DELETE', `/${enc(slug)}/`)).trim()
      ctx.say(out)
      ctx.emit({ slug, deleted: Number(out.replace(/^deleted /, '')) || 0 })
      return
    }
    case 'ls': {
      const slug = deslug(need(a[0], 'share ls <url-or-slug>'))
      const files = (await ctx.shareFiles(slug)).map((k) => k.slice(slug.length + 1))
      ctx.say(files.join('\n'))
      ctx.emit(files)
      return
    }
    case 'cat': {
      const arg = deslug(need(a[0], 'share cat <url-or-slug>[/file]'))
      const keys = arg.includes('/') ? [arg] : await ctx.shareFiles(arg)
      const dec = new TextDecoder()
      const out: { path: string; content: string }[] = []
      for (const k of keys) {
        const b = await ctx.bytes(k)
        if (ctx.opts.json) { out.push({ path: k, content: dec.decode(b) }); continue }
        if (keys.length > 1) ctx.io.stdout(`==> ${k.slice(arg.length + 1)} <==\n`)
        ctx.io.stdout(b)
        if (keys.length > 1) ctx.io.stdout('\n')
      }
      ctx.emit(out)
      return
    }
    case 'download': {
      const slug = deslug(need(a[0], 'share download <url-or-slug> [dest]'))
      const dest = a[1] ?? slug
      const keys = await ctx.shareFiles(slug)
      const done: string[] = []
      await pool(keys, PARALLEL, async (k) => {
        const rel = k.slice(slug.length + 1)
        const b = await ctx.bytes(k)
        const p = join(ctx.io.cwd, dest, rel)
        mkdirSync(dirname(p), { recursive: true })
        writeFileSync(p, b)
        done.push(rel)
      })
      ctx.note(`downloaded ${done.length} file(s) to ${dest}/`)
      ctx.emit({ slug, dest, files: done.sort() })
      return
    }
  }
}

// The share and file that a comment command names: "<slug>[@<n>][/<file>]"
// of a slug or a pasted URL. --file names the file too.
export function commentTarget(arg: string, file?: string): { slug: string; version?: number; path?: string } {
  const d = deslug(arg)
  const i = d.indexOf('/')
  const m = /^(.+)@(\d+)$/.exec(i < 0 ? d : d.slice(0, i))
  const slug = m ? m[1] : i < 0 ? d : d.slice(0, i)
  const path = (file ?? (i < 0 ? '' : d.slice(i + 1))).replace(/^(\.?\/)+/, '')
  return { slug, ...(m && { version: Number(m[2]) }), ...(path && { path }) }
}

const when = (t: number) => new Date(t).toISOString().replace('T', ' ').slice(0, 16)
const indent = (text: string, pad: string) => text.split('\n').map((l) => (pad + l).trimEnd())

// One thread for people: a head line, the quoted text, the comment, then
// each reply under its own head line.
export function threadText(t: CommentThread): string {
  const lines = [[
    t.id, t.resolvedAt ? `resolved by ${t.resolvedBy}` : 'open', t.path || '(whole share)', `v${t.version}`, t.author, when(t.createdAt),
  ].join('  ')]
  if (t.anchor) lines.push(...indent(t.anchor.exact, '  > '))
  lines.push(...indent(t.deleted ? '(deleted)' : t.body, '  '))
  for (const r of t.replies) {
    lines.push(`  ${r.id}  ${r.author}  ${when(r.createdAt)}`, ...indent(r.body, '    '))
  }
  return lines.join('\n')
}

const commentsUrl = (slug: string, id?: string) => `/_api/shares/${enc(slug)}/comments${id ? `/${enc(id)}` : ''}`

// the link of a comment on the share page: it works for each comment, also
// on the whole share and on a file with no comment drawer
const withUrl = <T extends Comment>(ctx: Ctx, c: T) => ({ ...c, url: `${ctx.cfg.baseUrl}/_s/${enc(c.share)}#cm-${c.id}` })

// The thread of a comment: its first comment or one of its replies.
async function threadOf(ctx: Ctx, slug: string, id: string) {
  const threads = await ctx.api.json<CommentThread[]>('GET', commentsUrl(slug))
  const t = threads.find((x) => x.id === id || x.replies.some((r) => r.id === id))
  if (!t) throw new Error(`no comment ${id} on ${slug} (deleted?)`)
  return t
}

// share comments <url-or-slug>[/file] [--file <path>] [--all]
// share comments <comment-link>
async function comments(ctx: Ctx, a: string[]) {
  const { slug, path } = commentTarget(need(a[0], 'share comments <url-or-slug>[/file] [--file <path>] [--all]'), ctx.opts.file)
  const linked = linkedComment(a[0])
  if (linked && ctx.opts.file !== undefined) throw new UsageError('share comments: a comment link names one thread; leave out --file')
  const q = new URLSearchParams()
  if (!ctx.opts.all) q.set('open', '1')
  if (path) q.set('path', path)
  const threads = linked ? [await threadOf(ctx, slug, linked)]
    : await ctx.api.json<CommentThread[]>('GET', `${commentsUrl(slug)}${q.size ? `?${q}` : ''}`)
  if (!threads.length && !ctx.opts.json) ctx.note(ctx.opts.all ? 'no comments' : 'no open comments (--all shows resolved ones)')
  else ctx.say(threads.map(threadText).join('\n\n'))
  ctx.emit(threads.map((t) => ({ ...withUrl(ctx, t), replies: t.replies.map((r) => withUrl(ctx, r)) })))
}

// share comment <url-or-slug>[/file] -m <text> [--file <path>] [--quote <text>] [--reply <id>]
// share comment <comment-link> -m <text>: a reply
async function comment(ctx: Ctx, a: string[]) {
  const { opts } = ctx
  const usage = 'share comment <url-or-slug>[/file] -m <text> [--file <path>] [--quote <text>] | --reply <id> -m <text>'
  const { slug, version, path } = commentTarget(need(a[0], usage), opts.file)
  if (opts.body === undefined) throw new UsageError(`usage: ${usage}`)
  const linked = linkedComment(a[0])
  if ((opts.reply !== undefined || linked) && (opts.file !== undefined || opts.quote !== undefined)) {
    throw new UsageError('share comment: a reply (--reply, or a comment link) goes to its thread; leave out --file and --quote')
  }
  if (opts.quote !== undefined && !path) throw new UsageError('share comment --quote: name the file (--file <path>, or a file URL)')
  const body = opts.body === '-' ? new TextDecoder().decode(await ctx.io.stdin()).trim() : opts.body
  if (!body.trim()) throw new UsageError('share comment: the comment is empty')
  const parent = opts.reply ?? (linked && (await threadOf(ctx, slug, linked)).id)
  const req: CommentCreate = parent !== undefined
    ? { body, parent }
    : {
        body,
        ...(path && { path }),
        ...(version !== undefined && { version }),
        ...(opts.quote !== undefined && { anchor: { exact: opts.quote } }),
      }
  const c = await ctx.api.json<Comment>('POST', commentsUrl(slug), { json: req })
  ctx.say(c.parent ? `replied to ${c.parent}: ${c.id}` : `started thread ${c.id}${c.path ? ` on ${c.path}` : ''}`)
  ctx.emit(withUrl(ctx, c))
}

// share resolve|reopen <url-or-slug> <id> | <comment-link>
async function resolve(ctx: Ctx, cmd: string, a: string[]) {
  const usage = `share ${cmd} <url-or-slug> <id> | <comment-link>`
  const { slug } = commentTarget(need(a[0], usage))
  const linked = linkedComment(a[0])
  const id = a[1] ?? (linked ? (await threadOf(ctx, slug, linked)).id : need(a[1], usage))
  const u: CommentUpdate = { resolved: cmd === 'resolve' }
  const c = await ctx.api.json<Comment>('POST', commentsUrl(slug, id), { json: u })
  ctx.say(`${cmd === 'resolve' ? 'resolved' : 'reopened'} ${c.id}`)
  ctx.emit(withUrl(ctx, c))
}

// CLI tokens: your own, or (admin, --service) service tokens
async function token(ctx: Ctx, a: string[]) {
  const usage = 'share token ls|create|revoke (share -h)'
  const kind = ctx.opts.service ? '?kind=service' : ''
  const day = (t: number | null) => t ? new Date(t).toISOString().slice(0, 10) : ''
  switch (a[0]) {
    case 'ls': case 'list': {
      const ts = await ctx.api.json<(TokenInfo & Partial<ServiceTokenInfo>)[]>('GET', `/_api/tokens${kind}`)
      ctx.say(table(ts.map((t) => [
        t.id, t.name, t.revoked_at ? 'revoked' : t.expires_at && t.expires_at <= Date.now() ? 'expired' : `expires ${day(t.expires_at)}`,
        t.last_used_at ? `used ${day(t.last_used_at)}` : 'never used',
        ...(t.scopes ? [t.scopes.join(','), t.on_behalf_of ?? ''] : []),
      ])))
      ctx.emit(ts)
      return
    }
    case 'create': {
      const name = need(a[1], 'share token create <name> --scope <scope>...')
      if (!ctx.opts.scopes.length) throw new UsageError('a service token needs at least one --scope')
      const body: ServiceTokenCreate = {
        name, scopes: ctx.opts.scopes,
        ...(ctx.opts.onBehalfOf !== undefined && { on_behalf_of: ctx.opts.onBehalfOf }),
        ...(ctx.opts.days !== undefined && { expires_days: ctx.opts.days }),
      }
      const t = await ctx.api.json<ServiceTokenCreated>('POST', '/_api/tokens', { json: body })
      ctx.say(t.token)
      if (!ctx.opts.json) ctx.note(`service token ${t.id} (agent:${t.name}, ${t.scopes.join(',')}); shown once. Use: SHARES_TOKEN=<token> SHARES_URL=${ctx.cfg.baseUrl} share ...`)
      ctx.emit({ ...t, base_url: ctx.cfg.baseUrl, content_url: ctx.contentBase })
      return
    }
    case 'revoke': case 'rm': {
      const id = need(a[1], 'share token revoke <id> [--service]')
      const r = await ctx.api.json<{ revoked: string }>('DELETE', `/_api/tokens/${enc(id)}${kind}`)
      ctx.say(`revoked ${r.revoked}`)
      ctx.emit(r)
      return
    }
    default: throw new UsageError(`usage: ${usage}`)
  }
}

// The installed skill against <app>/_skill: refreshed, or with --check
// only compared. A failure is a stderr note: the binary update goes on.
async function updateSkill(ctx: Ctx): Promise<{ state: SkillState | 'error'; path: string }> {
  const path = skillPath(ctx.io.env)
  let state: SkillState
  try {
    const res = await client(ctx.appUrl).request('GET', '/_skill', { auth: false })
    const body = new Uint8Array(await res.arrayBuffer())
    if (!res.ok) throw new Error(`GET ${ctx.appUrl}/_skill: ${res.status}`)
    if (!/^---\r?\nname: mb-shares\b/.test(new TextDecoder().decode(body.slice(0, 64)))) {
      throw new Error(`GET ${ctx.appUrl}/_skill is not the mb-shares skill`)
    }
    state = refreshSkill(ctx.io.env, body, ctx.opts.check)
  } catch (e) {
    ctx.note(`share: cannot check the mb-shares skill: ${(e as Error).message}`)
    return { state: 'error', path }
  }
  ctx.say({
    absent: `no mb-shares skill at ${path}; to install it: ${skillInstallCommand(ctx.appUrl, path)}`,
    linked: `the mb-shares skill at ${path} is a symbolic link; left as it is`,
    current: `the mb-shares skill is up to date (${path})`,
    stale: `the mb-shares skill at ${path} is out of date: share update`,
    updated: `updated the mb-shares skill (${path})`,
  }[state])
  return { state, path }
}

// share update [--check] [--version <x.y.z>]: the installed skill first, then
// the release binary for this machine, checked against SHA256SUMS, renamed
// over the running binary
async function update(ctx: Ctx) {
  const { env } = ctx.io
  const skill = await updateSkill(ctx)
  if (VERSION === 'dev') throw new Error('this is a dev build (not a release binary); it does not update itself. Install a release: curl -fsSL <app>/install.sh | sh')
  const want = ctx.opts.updateVersion !== undefined ? tagOf(ctx.opts.updateVersion).version : undefined
  // SHARE_RELEASE_URL (tests, mirrors) holds files only, no version to compare
  const target = want ?? (env.SHARE_RELEASE_URL ? undefined : await latestRelease())
  if (ctx.opts.check) {
    if (!target) throw new Error('SHARE_RELEASE_URL is set: no latest version to compare (give --version)')
    const newer = isNewer(target, VERSION)
    ctx.say(newer ? `share ${target} is out (you have ${VERSION}): share update` : `share ${VERSION} is up to date (latest ${target})`)
    ctx.emit({ current: VERSION, latest: target, update: newer, skill })
    return
  }
  const path = ctx.io.execPath ?? process.execPath
  if (target && target === VERSION) {
    ctx.say(`share ${VERSION} is up to date`)
    ctx.emit({ current: VERSION, latest: target, updated: false, path, skill })
    return
  }
  const name = binaryName(env)
  const base = releaseBase(env, want)
  const notWritable = (e: unknown) => {
    if (!(e instanceof NotWritable)) return e
    return new Error(`${e.message}; run:\n  ${installCommand(ctx.appUrl, e.dir, want && tagOf(want).tag)}`)
  }
  try { writableTarget(path) } catch (e) { throw notWritable(e) }
  if (!ctx.opts.json) ctx.note(`downloading ${base}/${name}`)
  const bin = await fetchBinary(base, name)
  let got: string
  try { got = replaceBinary(path, bin) } catch (e) { throw notWritable(e) }
  ctx.say(`updated share ${VERSION} -> ${got} (${path})`)
  ctx.emit({ current: VERSION, latest: got, updated: true, path, skill })
}

async function list(ctx: Ctx) {
  const slugs = parseLines(await ctx.api.text('GET', '/_list'))
  ctx.say(slugs.join('\n'))
  ctx.emit(slugs)
}

async function publish(ctx: Ctx, args: string[]) {
  const { opts, io } = ctx
  const api = ctx.api
  let tmp: string | undefined
  try {
    if (opts.filename) {
      if (opts.filename.includes('/')) throw new UsageError('-f takes a file name, not a path')
      if (opts.edit && !args.length) throw new UsageError('usage: share -e -f <name> <slug> (-e needs the share to change)')
      tmp = mkdtempSync(join(tmpdir(), 'share-'))
      const p = join(tmp, opts.filename)
      writeFileSync(p, await io.stdin())
      args = [p, ...args]
    }
    if (!args.length) throw new UsageError('usage: share [-e] <file-or-dir> [name]')
    const src = localPath(args[0], io.cwd)
    // glob form (`share dir/*`): the second arg is an existing path too
    const multi = args.length > 1 && existsSync(localPath(args[1], io.cwd))
    const srcs = multi ? args.map((s) => localPath(s, io.cwd)) : [src]
    // -e takes the slug or a pasted share URL
    let name = (multi ? basename(dirname(src)) : args[1] !== undefined ? deslug(args[1]) : defaultName(src)).replace(/ /g, '-')
    const files = collect(srcs)
    if (!files.length) throw new Error(`no files found under ${src} -- nothing uploaded`)
    if (opts.exact && opts.visibility === 'private') {
      ctx.note('warning: -x makes a guessable slug. Private keeps other people out, but script in any share you open can read it by name.')
    }

    if (opts.edit) {
      if (!await ctx.exists(name)) throw new Error(`no existing share '${name}' (run \`share\` to list); omit -e to create new`)
    } else if (opts.exact) {
      if (await ctx.exists(name)) throw new Error(`share '${name}' already exists (yours? overwrite with -e)`)
    } else {
      name = `${name}-${randomSuffix()}`
    }

    const url = `${ctx.contentBase}/${enc(name)}/`
    ctx.say(url)
    mirror(ctx.cfg.mirrorDir, name, files, multi ? dirname(src) : src, opts.edit)

    const version = await upload(api, name, files, opts)
    const visibility = await checkVisibility(ctx, name, version)
    // a server older than `listed` ignores it and lists the share
    if (opts.listed === false && (version === null || (await ctx.shareInfo(name))?.listed !== false)) {
      throw new Error(`uploaded, but the server did not unlist it; run \`share rm ${name}\` if it must not stay`)
    }
    if (!opts.json) ctx.note(visibility ? `uploaded (${visibility}: ${LABEL[visibility]})` : 'uploaded')
    ctx.emit({
      url, slug: name, version, files: files.map((f) => f.path),
      ...(visibility && { visibility }), public: visibility === 'public',
    })
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  }
}

// The visibility after a publish. A server older than visibility ignores
// the attribute: --public then goes through POST /_public, and --private
// fails, because the share is readable by everyone at Metabase. Without a
// flag: org for a new share, unknown (kept) for -e.
async function checkVisibility(ctx: Ctx, slug: string, version: number | null): Promise<Visibility | undefined> {
  const want = ctx.opts.visibility
  if (want === undefined) return ctx.opts.edit ? undefined : 'org'
  // version null: the legacy publish of a KV store, which has no JSON API
  const got = version === null ? undefined : (await ctx.shareInfo(slug))?.visibility
  if (got === want) return got
  if (want === 'public') {
    try {
      await ctx.api.text('POST', `/_public/${enc(slug)}`, { body: 'on' })
    } catch (e) {
      throw new Error(`uploaded, but could not make it public (${(e as Error).message})`)
    }
    return 'public'
  }
  throw new Error(`uploaded, but the server did not make it ${want} (it is ${got ?? 'readable by anyone at Metabase'}); run \`share rm ${slug}\` if it must not stay`)
}

// Versioned publish (POST /_blobs/missing, PUT /_blobs/<sha>, POST
// /_publish/<slug>); the KV store answers 501 and gets the legacy PUT +
// finalize. Returns the new version, null on the legacy path.
async function upload(api: Client, slug: string, files: LocalFile[], opts: Opts): Promise<number | null> {
  const blobs = files.map((f) => {
    const data = readBytes(f.src)
    return { ...f, data, sha256: sha256(data) }
  })
  let missing: Set<string>
  try {
    missing = new Set(parseLines(await api.text('POST', '/_blobs/missing',
      { body: [...new Set(blobs.map((b) => b.sha256))].join('\n') + '\n' })))
  } catch (e) {
    if (e instanceof HttpError && e.status === 501) return legacyUpload(api, slug, blobs, opts)
    throw e
  }
  const todo = blobs.filter((b) => missing.delete(b.sha256))
  await pool(todo, PARALLEL, async (b) => { await api.text('PUT', `/_blobs/${b.sha256}`, { body: b.data }) })

  const req: PublishRequest = {
    files: blobs.map((b) => ({ path: b.path, sha256: b.sha256 })),
    ...(opts.collection !== undefined && { collection: opts.collection }),
    ...(opts.noCollection && { collection: null }),
    ...(opts.title !== undefined && { title: opts.title }),
    ...(Object.keys(opts.meta).length && { meta: opts.meta }),
    ...(opts.message !== undefined && { message: opts.message }),
    ...(opts.visibility !== undefined && { visibility: opts.visibility }),
    ...(opts.listed !== undefined && { listed: opts.listed }),
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return (await api.json<PublishResponse>('POST', `/_publish/${enc(slug)}`, { json: req })).version
    } catch (e) {
      // 409: a concurrent publish to the same slug won the version number
      if (e instanceof HttpError && e.status === 409 && attempt < 3) { await sleep(200 * (attempt + 1)); continue }
      throw e
    }
  }
}

async function legacyUpload(api: Client, slug: string, blobs: (LocalFile & { data: Uint8Array<ArrayBuffer> })[], opts: Opts) {
  await pool(blobs, PARALLEL, async (b) => { await api.text('PUT', filePathUrl('', `${slug}/${b.path}`), { body: b.data }) })
  const q = new URLSearchParams()
  if (opts.collection !== undefined) q.set('collection', opts.collection)
  if (opts.title !== undefined) q.set('title', opts.title)
  if (opts.visibility !== undefined) q.set('visibility', opts.visibility)
  if (opts.listed !== undefined) q.set('listed', opts.listed ? '1' : '0')
  for (const [k, v] of Object.entries(opts.meta)) q.append('meta', `${k}=${v}`)
  const qs = q.size ? `?${q}` : ''
  await api.text('POST', `/_finalize/${enc(slug)}${qs}`, { body: blobs.map((b) => b.path).join('\n') + '\n' })
  return null
}

// The app to log in at. The old mb-shares env file names the old worker,
// which has no device flow, so login does not use its BASE_URL.
export function loginBase(arg: string | undefined, env: Record<string, string | undefined>, cfg: Config) {
  return (arg || env.SHARES_URL || (cfg.legacy ? undefined : cfg.baseUrl) || DEFAULT_APP).replace(/\/+$/, '')
}

// device flow: the app host shows a code,
// a signed-in user approves it, this polls until the token comes
async function login(ctx: Ctx, arg?: string) {
  const base = loginBase(arg, ctx.io.env, ctx.cfg)
  const anon = client(base)
  const host = (() => { try { return hostname().split('.')[0] } catch { return 'unknown' } })()
  const start = await anon.json<DeviceStartResponse>('POST', '/_device/code', { json: { name: `share cli on ${host}` }, auth: false })
  ctx.note(`code: ${start.user_code}`)
  ctx.note(`approve it at: ${start.verification_uri_complete}`)
  if (!ctx.io.env.SHARE_NO_BROWSER) openBrowser(start.verification_uri_complete)

  let interval = start.interval
  const deadline = Date.now() + start.expires_in * 1000
  while (Date.now() < deadline) {
    await sleep(interval * 1000)
    const res = await anon.request('POST', '/_device/token', { json: { device_code: start.device_code }, auth: false })
    const text = await res.text()
    let r: DeviceTokenResponse | { error: string }
    try { r = JSON.parse(text) } catch { throw new Error(`login failed: ${res.status} ${text.trim()}`) }
    if ('error' in r) {
      if (r.error === 'authorization_pending') continue
      if (r.error === 'slow_down') { interval += 5; continue }
      if (r.error === 'access_denied') throw new Error('denied in the browser; no token was created')
      if (r.error === 'expired_token') break
      throw new Error(`login failed: ${r.error}`)
    }
    const path = loginConfigPath(ctx.io.env)
    updateConfig(path, { BASE_URL: start.base_url, CONTENT_URL: start.content_url, UPLOAD_TOKEN: r.token })
    ctx.note(`logged in as ${r.email}; token saved to ${path}`)
    ctx.emit({ email: r.email, name: r.name, base_url: start.base_url, content_url: start.content_url, config: path })
    return
  }
  throw new Error('code expired; run `share login` again')
}

async function logout(ctx: Ctx) {
  if (!ctx.cfg.token) throw new Error('not logged in')
  let revoked = true
  try {
    await ctx.api.text('DELETE', '/_api/tokens/current')
  } catch (e) {
    revoked = false
    ctx.note(`the server did not revoke the token (${(e as Error).message}); removing it here`)
  }
  updateConfig(ctx.cfg.path, { UPLOAD_TOKEN: undefined })
  ctx.note(revoked ? 'logged out; token revoked' : 'logged out')
  ctx.emit({ revoked, config: ctx.cfg.path })
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
  try {
    const p = spawn(cmd, [url], { stdio: 'ignore', detached: true })
    p.on('error', () => {})
    p.unref()
  } catch { /* no browser: the URL is printed */ }
}

// columns padded to their widest cell, two spaces apart; last column ragged
function table(rows: string[][]) {
  const w = rows[0]?.map((_, i) => Math.max(...rows.map((r) => r[i].length))) ?? []
  return rows.map((r) => r.map((c, i) => i < r.length - 1 ? c.padEnd(w[i]) : c).join('  ').trimEnd()).join('\n')
}

function size(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
