import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig, loginConfigPath, parseConfig, updateConfig } from '../config'
import { collect, defaultName, deslug, linkedComment, localCopy, mirror } from '../files'
import type { CommentThread } from '../../src/api-types'
import { commentTarget, HELP, type Io, loginBase, main, parseArgs, setAttrs, threadText } from '../main'

const tmp = () => mkdtempSync(join(tmpdir(), 'share-unit-'))

describe('parseArgs', () => {
  it('reads publish flags anywhere and keeps positionals in order', () => {
    const { opts, args } = parseArgs(['-e', 'dir', '--json', 'slug-a3f2b', '-m', 'pr=1', '-m', 'k=a=b', '-c', 'x/y'])
    expect(args).toEqual(['dir', 'slug-a3f2b'])
    expect(opts).toMatchObject({ edit: true, json: true, collection: 'x/y', meta: { pr: '1', k: 'a=b' } })
  })

  it('maps --local, -h and -V to commands', () => {
    expect(parseArgs(['--local', 'x']).args).toEqual(['local', 'x'])
    expect(parseArgs(['-h']).args).toEqual(['help'])
    expect(parseArgs(['-V']).args).toEqual(['version'])
  })

  it('takes everything after -- as positionals', () => {
    expect(parseArgs(['--', '-x', '--json']).args).toEqual(['-x', '--json'])
  })

  it('refuses unknown options and bad meta', () => {
    expect(() => parseArgs(['--nope'])).toThrow(/unknown option/)
    expect(() => parseArgs(['-m', 'novalue'])).toThrow(/key=value/)
    expect(() => parseArgs(['-f'])).toThrow(/needs a value/)
  })

  it('maps --private, --org and -p/--public to a visibility', () => {
    expect(parseArgs(['--private', 'x.md']).opts.visibility).toBe('private')
    expect(parseArgs(['--org', 'x.md']).opts.visibility).toBe('org')
    expect(parseArgs(['-p', 'x.md']).opts.visibility).toBe('public')
    expect(parseArgs(['--public', '--public', 'x.md']).opts.visibility).toBe('public')
    expect(parseArgs(['x.md']).opts.visibility).toBeUndefined()
  })

  it('refuses two different visibilities, and -c with --no-collection', () => {
    expect(() => parseArgs(['--private', '--public', 'x.md'])).toThrow(/--public and --private together/)
    expect(() => parseArgs(['-p', '--private', 'x.md'])).toThrow(/--private and --public together/)
    expect(() => parseArgs(['--org', '--private'])).toThrow(/together/)
    expect(() => parseArgs(['set', 's', '-c', 'a', '--no-collection'])).toThrow(/--no-collection together/)
  })

    it('collects repeated scopes for token create', () => {
    const { opts } = parseArgs(['token', 'create', 'bot', '--scope', 'write:a/*', '--scope', 'read:b', '--days', '30'])
    expect(opts.scopes).toEqual(['write:a/*', 'read:b'])
    expect(opts.days).toBe(30)
  })
})

describe('share set', () => {
  it('sends only the given attributes', () => {
    const { opts, args } = parseArgs(['set', 'https://h/s-a3f2b/', '--org', '-t', 'T', '-c', 'a/b', '-m', 'pr=1'])
    expect(args).toEqual(['set', 'https://h/s-a3f2b/'])
    expect(setAttrs(opts)).toEqual({ visibility: 'org', title: 'T', collection: 'a/b', meta: { pr: '1' } })
    expect(setAttrs(parseArgs(['set', 's', '--private']).opts)).toEqual({ visibility: 'private' })
    expect(setAttrs(parseArgs(['set', 's', '--unlisted']).opts)).toEqual({ listed: false })
    expect(setAttrs(parseArgs(['set', 's', '--listed']).opts)).toEqual({ listed: true })
  })

  it('refuses --listed with --unlisted', () => {
    expect(() => parseArgs(['--listed', '--unlisted', 'x.md'])).toThrow(/together/)
    expect(parseArgs(['x.md']).opts.listed).toBeUndefined()
  })

  it('clears the title with -t "" and the collection with --no-collection', () => {
    expect(setAttrs(parseArgs(['set', 's', '-t', '', '--no-collection']).opts)).toEqual({ title: null, collection: null })
  })

  it('refuses a set with nothing to change', () => {
    expect(() => setAttrs(parseArgs(['set', 's']).opts)).toThrow(/nothing to change/)
  })

  it('is in the help text, with --private', () => {
    expect(HELP).toMatch(/share set <url-or-slug> \[--private\|--org\|--public\]/)
    expect(HELP).toMatch(/--private\s+only you can read it/)
  })
})

describe('share collection rm', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it.each([
    { args: ['collection'] },
    { args: ['collection', 'rm'] },
    { args: ['collection', 'rm', ''] },
    { args: ['collection', 'rm', 'team/run', 'extra'] },
    { args: ['collection', 'nope', 'team/run'] },
  ])('rejects invalid arguments $args before making a request', async ({ args }) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    let stdout = ''
    const home = tmp()
    const code = await main([...args, '--json'], {
      stdout: (s) => { stdout += s },
      stderr: () => {},
      stdin: async () => new Uint8Array(),
      env: { HOME: home, SHARES_URL: 'https://app.test', SHARES_TOKEN: 't' },
      cwd: home,
    })
    expect(code).toBe(2)
    expect(JSON.parse(stdout)).toEqual({ error: 'usage: share collection rm <slug>' })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('share comments, comment, resolve, reopen', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const comment = {
    id: 'c01', share: 'doc-a1', path: '', version: 2, parent: null, author: 'a@metabase.com', body: 'Why?', anchor: null,
    createdAt: Date.UTC(2026, 10, 30, 12, 5), editedAt: null, resolvedAt: null, resolvedBy: null, deleted: false,
  }
  const thread: CommentThread = {
    ...comment, path: 'notes/a.md', anchor: { exact: 'two\nlines' }, body: 'Why?\nSay more.',
    replies: [{ ...comment, id: 'c02', parent: 'c01', author: 'agent:bot', body: 'Fixed in v3', createdAt: Date.UTC(2026, 10, 30, 13) }],
  }

  const link = 'https://app.test/_s/doc-a1#cm-'

  // a fake server that answers every request with `answer`, or with what it
  // returns for "<method> <path>"
  function run(argv: string[], answer: unknown = comment, stdin = '') {
    const reqs: { call: string; body?: unknown }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const u = new URL(url)
      reqs.push({ call: `${init.method} ${u.pathname}${u.search}`, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
      return Response.json(typeof answer === 'function' ? answer(reqs.at(-1)!.call) : answer)
    })
    const home = tmp()
    let stdout = ''
    let stderr = ''
    const io: Io = {
      stdout: (s) => { stdout += s },
      stderr: (s) => { stderr += s },
      stdin: async () => new TextEncoder().encode(stdin),
      env: { HOME: home, SHARES_URL: 'https://app.test', SHARES_TOKEN: 't' },
      cwd: home,
    }
    return main(argv, io).then((code) => ({ code, stdout, stderr, reqs }))
  }

  it('takes -m as the comment for `comment` and as metadata for the other commands', () => {
    expect(parseArgs(['comment', 'doc-a1', '-m', 'a=b']).opts).toMatchObject({ body: 'a=b', meta: {} })
    expect(parseArgs(['-m', 'no equals sign', 'comment', 'doc-a1']).opts.body).toBe('no equals sign')
    expect(parseArgs(['comment', 'doc-a1', '--message', 'long form']).opts).toMatchObject({ body: 'long form' })
    expect(parseArgs(['set', 'doc-a1', '-m', 'a=b']).opts).toMatchObject({ meta: { a: 'b' } })
    expect(parseArgs(['set', 'doc-a1', '-m', 'a=b']).opts.body).toBeUndefined()
    expect(() => parseArgs(['comment', 'doc-a1', '-m', 'a', '-m', 'b'])).toThrow(/-m once/)
  })

  it('reads the share, the version and the file from a slug or a URL', () => {
    expect(commentTarget('doc-a1')).toEqual({ slug: 'doc-a1' })
    expect(commentTarget('https://shares.test/doc-a1/')).toEqual({ slug: 'doc-a1' })
    expect(commentTarget('https://shares.test/doc-a1/notes/a%20b.md#h')).toEqual({ slug: 'doc-a1', path: 'notes/a b.md' })
    expect(commentTarget('https://shares.test/doc-a1@3/index.md')).toEqual({ slug: 'doc-a1', version: 3, path: 'index.md' })
    expect(commentTarget('doc-a1/index.md', './notes/a.md')).toEqual({ slug: 'doc-a1', path: 'notes/a.md' })
  })

  it('lists open threads, and with --all and --file the resolved ones of one file', async () => {
    const open = await run(['comments', 'https://shares.test/doc-a1/'], [thread])
    expect(open.reqs).toEqual([{ call: 'GET /_api/shares/doc-a1/comments?open=1' }])
    expect(open.stdout).toBe([
      'c01  open  notes/a.md  v2  a@metabase.com  2026-11-30 12:05',
      '  > two',
      '  > lines',
      '  Why?',
      '  Say more.',
      '  c02  agent:bot  2026-11-30 13:00',
      '    Fixed in v3',
      '',
    ].join('\n'))
    const all = await run(['comments', 'doc-a1', '--file', 'notes/a.md', '--all', '--json'], [thread])
    expect(all.reqs).toEqual([{ call: 'GET /_api/shares/doc-a1/comments?path=notes%2Fa.md' }])
    expect(JSON.parse(all.stdout)).toEqual([{
      ...thread, url: `${link}c01`, replies: [{ ...thread.replies[0], url: `${link}c02` }],
    }])
  })

  it('shows who resolved a thread, a thread on the whole share and a deleted root', () => {
    const t = { ...thread, path: '', anchor: null, body: '', deleted: true, resolvedAt: 1, resolvedBy: 'b@metabase.com' }
    expect(threadText(t).split('\n').slice(0, 2)).toEqual([
      'c01  resolved by b@metabase.com  (whole share)  v2  a@metabase.com  2026-11-30 12:05',
      '  (deleted)',
    ])
  })

  it('says on stderr that a share has no open comments, and prints [] with --json', async () => {
    const r = await run(['comments', 'doc-a1'], [])
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: 'no open comments (--all shows resolved ones)\n' })
    expect((await run(['comments', 'doc-a1', '--json'], [])).stdout).toBe('[]\n')
  })

  it('starts a thread on the share, on a file, and on quoted text of a file', async () => {
    const whole = await run(['comment', 'doc-a1', '-m', 'Why?'])
    expect(whole.reqs).toEqual([{ call: 'POST /_api/shares/doc-a1/comments', body: { body: 'Why?' } }])
    expect(whole.stdout).toBe('started thread c01\n')
    const file = await run(['comment', 'https://shares.test/doc-a1@2/notes/a.md', '-m', 'Why?'], { ...comment, path: 'notes/a.md' })
    expect(file.reqs[0].body).toEqual({ body: 'Why?', path: 'notes/a.md', version: 2 })
    expect(file.stdout).toBe('started thread c01 on notes/a.md\n')
    const quote = await run(['comment', 'doc-a1', '--file', 'index.md', '--quote', 'the text', '-m', 'Why?', '--json'])
    expect(quote.reqs[0].body).toEqual({ body: 'Why?', path: 'index.md', anchor: { exact: 'the text' } })
    expect(JSON.parse(quote.stdout)).toEqual({ ...comment, url: `${link}c01` })
  })

  it('replies to a thread, with the text from stdin for -m -', async () => {
    const r = await run(['comment', 'doc-a1', '--reply', 'c01', '-m', '-'], { ...comment, id: 'c02', parent: 'c01' }, 'Fixed in v3\n')
    expect(r.reqs).toEqual([{ call: 'POST /_api/shares/doc-a1/comments', body: { body: 'Fixed in v3', parent: 'c01' } }])
    expect(r.stdout).toBe('replied to c01: c02\n')
  })

  it('resolves and reopens a thread', async () => {
    const done = await run(['resolve', 'https://shares.test/doc-a1/', 'c01'])
    expect(done.reqs).toEqual([{ call: 'POST /_api/shares/doc-a1/comments/c01', body: { resolved: true } }])
    expect(done.stdout).toBe('resolved c01\n')
    const again = await run(['reopen', 'doc-a1', 'c01', '--json'])
    expect(again.reqs[0].body).toEqual({ resolved: false })
    expect(JSON.parse(again.stdout)).toEqual({ ...comment, url: `${link}c01` })
  })

  const list = { call: 'GET /_api/shares/doc-a1/comments' }
  const other = { ...thread, id: 'c09', replies: [] }

  it.each([`${link}c01`, `${link}c02`, 'https://shares.test/doc-a1/notes/a.md?comment=c02'])('prints only the thread of the comment link %s, open or resolved', async (url) => {
    const r = await run(['comments', url], [other, { ...thread, resolvedAt: 1, resolvedBy: 'b@metabase.com' }])
    expect(r.reqs).toEqual([list])
    expect(r.stdout).toMatch(/^c01  resolved by b@metabase.com/)
    expect(r.stdout).not.toContain('c09')
  })

  it.each(['c01', 'c02'])('replies to and resolves the thread of a comment link (%s)', async (id) => {
    const post = (body: unknown) => (call: string) => (call.startsWith('GET') ? [other, thread] : { ...comment, ...(body as object) })
    const reply = await run(['comment', link + id, '-m', 'Done'], post({ id: 'c03', parent: 'c01' }))
    expect(reply.reqs).toEqual([list, { call: 'POST /_api/shares/doc-a1/comments', body: { body: 'Done', parent: 'c01' } }])
    const done = await run(['resolve', link + id], post({}))
    expect(done.reqs).toEqual([list, { call: 'POST /_api/shares/doc-a1/comments/c01', body: { resolved: true } }])
  })

  it('uses an id in the arguments before the id of the link', async () => {
    expect((await run(['resolve', `${link}c02`, 'c09'])).reqs.map((q) => q.call)).toEqual(['POST /_api/shares/doc-a1/comments/c09'])
    expect((await run(['comment', `${link}c02`, '--reply', 'c09', '-m', 'x'])).reqs[0].body).toEqual({ body: 'x', parent: 'c09' })
  })

  it('writes nothing when the comment of the link is not there', async () => {
    const r = await run(['resolve', `${link}gone`], [thread])
    expect(r).toMatchObject({ code: 1, stderr: 'share: no comment gone on doc-a1 (deleted?)\n', reqs: [list] })
  })

  it.each([
    { args: ['comments'], error: /usage: share comments/ },
    { args: ['comment', 'doc-a1'], error: /usage: share comment/ },
    { args: ['comment', '-m', 'text'], error: /usage: share comment/ },
    { args: ['comment', 'doc-a1', '-m', '  '], error: /the comment is empty/ },
    { args: ['comment', 'doc-a1', '-m', '-'], error: /the comment is empty/ },
    { args: ['comment', 'doc-a1', '--quote', 'x', '-m', 'text'], error: /name the file/ },
    { args: ['comment', 'doc-a1', '--reply', 'c01', '--file', 'a.md', '-m', 'text'], error: /leave out --file and --quote/ },
    { args: ['comment', 'https://app.test/_s/doc-a1#cm-c01', '--file', 'a.md', '-m', 'text'], error: /leave out --file and --quote/ },
    { args: ['comments', 'https://app.test/_s/doc-a1#cm-c01', '--file', 'a.md'], error: /leave out --file/ },
    { args: ['rm', 'https://app.test/_s/doc-a1#cm-c01'], error: /deletes a whole share/ },
    { args: ['resolve', 'doc-a1'], error: /usage: share resolve <url-or-slug> <id>/ },
    { args: ['reopen'], error: /usage: share reopen <url-or-slug> <id>/ },
  ])('gives a usage error for $args and makes no request', async ({ args, error }) => {
    const r = await run(args)
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(error)
    expect(r.reqs).toEqual([])
  })

  it('is in the help text', () => {
    for (const c of ['share comments <url-or-slug>', 'share comment <url-or-slug>', 'share resolve <url-or-slug> <id>', 'share reopen <url-or-slug> <id>']) {
      expect(HELP).toContain(c)
    }
  })
})

describe('deslug', () => {
  it('strips scheme, host, query and the trailing slash', () => {
    expect(deslug('https://shares.metabase.fyi/report-a3f2b/')).toBe('report-a3f2b')
    expect(deslug('https://shares.metabase.fyi/report-a3f2b/sub/a%20b.md?x=1')).toBe('report-a3f2b/sub/a b.md')
    expect(deslug('report-a3f2b')).toBe('report-a3f2b')
  })

  it('reads the share of a share page URL', () => {
    expect(deslug('https://app.shares.metabase.fyi/_s/report-a3f2b?v=2#comments')).toBe('report-a3f2b')
  })
})

describe('linkedComment', () => {
  it('reads the comment of a file URL', () => {
    expect(linkedComment('https://shares.test/doc-a1/notes/a%20b.md?comment=c01')).toBe('c01')
    expect(linkedComment('https://shares.test/doc-a1@2/a.html?x=1&comment=c01#top')).toBe('c01')
    expect(linkedComment('https://shares.test/doc-a1/a.html?comments=0')).toBeUndefined()
    expect(linkedComment('https://shares.test/doc-a1/a.html#/x?comment=c01')).toBeUndefined()
  })

  it('reads the comment of a share page URL', () => {
    expect(linkedComment('https://app.test/_s/doc-a1#cm-c01')).toBe('c01')
    expect(linkedComment('https://app.test/_s/doc-a1?v=2#cm-c01')).toBe('c01')
    expect(linkedComment('https://app.test/_s/doc-a1#comments')).toBeUndefined()
    // a heading of the page
    expect(linkedComment('https://shares.test/doc-a1/index.md#cm-notes')).toBeUndefined()
    expect(linkedComment('doc-a1')).toBeUndefined()
  })
})

describe('collect', () => {
  it('publishes a single .md or .html file as the index', () => {
    const d = tmp()
    writeFileSync(join(d, 'x.md'), '# x')
    writeFileSync(join(d, 'y.html'), '<p>')
    writeFileSync(join(d, 'z.csv'), 'a')
    expect(collect([join(d, 'x.md')]).map((f) => f.path)).toEqual(['index.md'])
    expect(collect([join(d, 'y.html')]).map((f) => f.path)).toEqual(['index.html'])
    expect(collect([join(d, 'z.csv')]).map((f) => f.path)).toEqual(['z.csv'])
  })

  it('walks a dir with symlinks followed and .git skipped', () => {
    const d = tmp()
    mkdirSync(join(d, 'a/.git'), { recursive: true })
    mkdirSync(join(d, 'other'))
    writeFileSync(join(d, 'a/one.txt'), '1')
    writeFileSync(join(d, 'a/.git/HEAD'), 'x')
    writeFileSync(join(d, 'other/two.txt'), '2')
    symlinkSync(join(d, 'other'), join(d, 'a/link'))
    expect(collect([join(d, 'a')]).map((f) => f.path)).toEqual(['link/two.txt', 'one.txt'])
  })

  it('puts files at the top and dirs under their name in the glob form', () => {
    const d = tmp()
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, 'a.md'), 'a')
    writeFileSync(join(d, 'sub/b.txt'), 'b')
    expect(collect([join(d, 'a.md'), join(d, 'sub')]).map((f) => f.path)).toEqual(['a.md', 'sub/b.txt'])
  })

  it('refuses a missing path', () => {
    expect(() => collect(['/no/such/path'])).toThrow(/no such path/)
  })
})

describe('defaultName', () => {
  it('drops the extension of a file and turns spaces into dashes', () => {
    const d = tmp()
    writeFileSync(join(d, 'my report.md'), '')
    expect(defaultName(join(d, 'my report.md'))).toBe('my-report')
    expect(defaultName(d)).toMatch(/^share-unit-/)
  })
})

describe('config', () => {
  it('parses shell assignments with quotes and export', () => {
    expect(parseConfig('export BASE_URL="https://a"\nUPLOAD_TOKEN=\'t\'\n# c\nCONTENT_URL=https://c\n'))
      .toEqual({ BASE_URL: 'https://a', UPLOAD_TOKEN: 't', CONTENT_URL: 'https://c' })
  })

  it('reads the old mb-shares env file when the new one is missing', () => {
    const home = tmp()
    mkdirSync(join(home, '.config/mb-shares'), { recursive: true })
    writeFileSync(join(home, '.config/mb-shares/env'), 'BASE_URL=https://old/\nUPLOAD_TOKEN=t\n')
    const c = loadConfig({ HOME: home })
    expect(c).toMatchObject({ baseUrl: 'https://old', token: 't', path: join(home, '.config/mb-shares/env'), legacy: true })
  })

  it('saves the login token under the user profile when HOME is not set', () => {
    expect(loginConfigPath({})).toBe(join(homedir(), '.config/shares/config'))
    expect(loginConfigPath({ HOME: '/h' })).toBe(join('/h', '.config/shares/config'))
    expect(loginConfigPath({ HOME: '/h', SHARE_CONF: '/c' })).toBe('/c')
  })

  it('logs in at the default app, not the BASE_URL of the old mb-shares env file', () => {
    const home = tmp()
    mkdirSync(join(home, '.config/mb-shares'), { recursive: true })
    writeFileSync(join(home, '.config/mb-shares/env'), 'BASE_URL=https://old/\nUPLOAD_TOKEN=t\n')
    const env = { HOME: home }
    expect(loginBase(undefined, env, loadConfig(env))).toBe('https://app.shares.metabase.fyi')
    expect(loginBase('https://arg/', env, loadConfig(env))).toBe('https://arg')
  })

  it('logs in at the BASE_URL of the new config file', () => {
    const home = tmp()
    mkdirSync(join(home, '.config/shares'), { recursive: true })
    writeFileSync(join(home, '.config/shares/config'), 'BASE_URL=https://mine/\n')
    const env = { HOME: home }
    expect(loadConfig(env).legacy).toBe(false)
    expect(loginBase(undefined, env, loadConfig(env))).toBe('https://mine')
  })

  it('lets SHARES_TOKEN and SHARES_URL win over the file', () => {
    const home = tmp()
    const conf = join(home, 'c')
    writeFileSync(conf, 'BASE_URL=https://file\nUPLOAD_TOKEN=file\n')
    expect(loadConfig({ HOME: home, SHARE_CONF: conf, SHARES_TOKEN: 'env', SHARES_URL: 'https://env' }))
      .toMatchObject({ baseUrl: 'https://env', token: 'env' })
  })

  it('updates keys in place, keeps other lines and writes mode 0600', () => {
    const p = join(tmp(), 'sub/config')
    updateConfig(p, { BASE_URL: 'https://a', UPLOAD_TOKEN: 't' })
    writeFileSync(p, readFileSync(p, 'utf8') + 'MIRROR_DIR=/m\n')
    updateConfig(p, { UPLOAD_TOKEN: undefined })
    expect(readFileSync(p, 'utf8')).toBe('BASE_URL=https://a\nMIRROR_DIR=/m\n')
    expect(statSync(p).mode & 0o777).toBe(0o600)
  })
})

describe('mirror and --local', () => {
  it('finds the source path, then the mirror copy', () => {
    const m = tmp()
    const src = tmp()
    writeFileSync(join(src, 'a.txt'), 'a')
    const files = collect([src])
    mirror(m, 's-1', files, src, false)
    expect(readFileSync(join(m, 's-1/a.txt'), 'utf8')).toBe('a')
    expect(localCopy(m, 's-1/a.txt')).toBe(join(src, 'a.txt'))
    mirror(m, 's-2', files, '/gone', false)
    expect(localCopy(m, 's-2/a.txt')).toBe(join(m, 's-2/a.txt'))
    expect(localCopy(m, 'nope')).toBeNull()
  })
})

describe('publish from stdin with -f', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  // a fake server that takes every blob; returns the requests as "METHOD path"
  function run(argv: string[]) {
    const reqs: string[] = []
    const published: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const u = new URL(url)
      reqs.push(`${init.method} ${u.pathname}`)
      if (u.pathname === '/_blobs/missing') return new Response(String(init.body))
      if (u.pathname.startsWith('/_publish/')) {
        published.push(JSON.parse(String(init.body)))
        return Response.json({ version: 1 })
      }
      return new Response('')
    })
    const home = tmp()
    let stdout = ''
    let stderr = ''
    const io: Io = {
      stdout: (s) => { stdout += typeof s === 'string' ? s : new TextDecoder().decode(s) },
      stderr: (s) => { stderr += s },
      stdin: async () => new TextEncoder().encode('hi\n'),
      env: { HOME: home, SHARES_URL: 'https://app.test', SHARES_CONTENT_URL: 'https://c.test', SHARES_TOKEN: 't', MIRROR_DIR: join(home, 'm') },
      cwd: home,
    }
    return main(argv, io).then((code) => ({ code, stdout, stderr, reqs, published }))
  }

  it('publishes stdin as one file named by -f when no slug is given', async () => {
    const r = await run(['-f', 'hi.txt'])
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/^https:\/\/c\.test\/hi-[a-z0-9]+\/\n$/)
    expect(r.reqs).not.toContain('GET /_list')
    const slug = r.stdout.trim().split('/').at(-2)
    expect(r.reqs).toContain(`POST /_publish/${slug}`)
    expect(r.published).toEqual([{ files: [{ path: 'hi.txt', sha256: expect.any(String) }] }])
  })

  it('gives a usage error for -e -f with no slug', async () => {
    const r = await run(['-e', '-f', 'hi.txt'])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/-e needs the share to change/)
    expect(r.reqs).toEqual([])
  })
})
