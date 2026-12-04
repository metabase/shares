import { afterEach, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { D1R2Store, sha256Hex } from '../src/store/d1r2'
import { changedSpan, lineDiff, hunks } from '../src/web/diff'
import { shortSlug } from '../src/web/serve'
import { ADMIN, ORIGIN, api, browse, fetchWorker, sessionCookie, slug, userToken } from './helpers'

const OWNER = 'owner@metabase.com'
const OTHER = 'other@metabase.com'

const sha = (s: string) => sha256Hex(new TextEncoder().encode(s).buffer as ArrayBuffer)

async function commit(top: string, files: Record<string, string>, token: string, attrs: object = {}) {
  const entries = await Promise.all(Object.entries(files).map(async ([path, body]) => ({ path, body, sha256: await sha(body) })))
  for (const e of entries) await api('PUT', `/_blobs/${e.sha256}`, { token, body: e.body })
  const r = await api('POST', `/_publish/${top}`, {
    token, body: JSON.stringify({ files: entries.map(({ path, sha256 }) => ({ path, sha256 })), ...attrs }),
  })
  expect(r.status).toBe(200)
}

// a form submit of the share page, as a browser sends it
const submit = (top: string, fields: Record<string, string>, email = OWNER, headers: Record<string, string> = {}) =>
  formAt(`/_s/${top}`, fields, email, headers)

async function formAt(path: string, fields: Record<string, string>, email = OWNER, headers: Record<string, string> = {}) {
  return fetchWorker(path, {
    method: 'POST',
    body: new URLSearchParams(fields),
    headers: {
      cookie: await sessionCookie(email),
      origin: ORIGIN,
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      ...headers,
    },
  })
}

const text = async (path: string, email = OWNER) => {
  const r = await browse(path, email)
  return { status: r.status, body: await r.text() }
}

describe('short slug in a collection view', () => {
  it('drops the collection words at the start of the slug', () => {
    expect(shortSlug('metareview-metabase-metabase-pr-86277-0304359f-20261104t181327z', 'metareview/metabase-metabase/pr-86277'))
      .toBe('0304359f-20261104t181327z')
    expect(shortSlug('Notes_Y.abc', 'notes/y')).toBe('abc')
  })

  it('keeps the whole slug when the collection words are not all at its start, or nothing is left', () => {
    expect(shortSlug('metareview-metabase-metabase-pr-86278-0304359f', 'metareview/metabase-metabase/pr-86277'))
      .toBe('metareview-metabase-metabase-pr-86278-0304359f')
    expect(shortSlug('notesy-abc', 'notes/y')).toBe('notesy-abc')
    expect(shortSlug('notes-y', 'notes/y')).toBe('notes-y')
    expect(shortSlug('notes-y-', 'notes/y')).toBe('notes-y-')
  })
})

describe('line diff', () => {
  it('marks added and removed lines and keeps context around them', () => {
    const ops = lineDiff('a\nb\nc\nd', 'a\nB\nc\nd\ne')!
    expect(ops.map((o) => o.t + o.s)).toEqual([' a', '-b', '+B', ' c', ' d', '+e'])
    const a = Array.from({ length: 20 }, (_, i) => `l${i}`)
    const b = [...a]
    b[10] = 'x'
    const h = hunks(lineDiff(a.join('\n'), b.join('\n'))!, 2)
    expect(h[0]).toBeNull()
    expect(h.filter((o) => o?.t === '+').map((o) => o!.s)).toEqual(['x'])
    expect(h.filter(Boolean)).toHaveLength(6)
  })

  it('finds the changed words of a rewritten line', () => {
    const span = (a: string, b: string) => {
      const { head, tail } = changedSpan(a, b)
      return [a.slice(head, a.length - tail), b.slice(head, b.length - tail)]
    }
    expect(span('the interface. It is built from mbcode', 'the interface. The proposal is to build it from mbcode'))
      .toEqual(['It is built', 'The proposal is to build it'])
    expect(span('seven made', 'several made')).toEqual(['seven', 'several'])
    expect(span('a b', 'a b c')).toEqual(['', ' c'])
    expect(span('aa', 'a')).toEqual(['aa', 'a'])
    expect(span('x', 'y')).toEqual(['x', 'y'])
  })

  it('has no hunks for equal texts', () => {
    expect(hunks(lineDiff('a\nb', 'a\nb')!)).toEqual([])
  })

  it('gives an added file only added lines', () => {
    expect(lineDiff('', 'x\ny\n')!.map((o) => o.t + o.s)).toEqual(['+x', '+y'])
  })
})

describe('app nav', () => {
  it('marks the current page, has no Collections item and shows Activity to every member', async () => {
    const member = (await text('/_token', OTHER)).body
    expect(member).toContain('<a href="/_token" class="on" aria-current="page">Install</a>')
    expect(member).toContain('<a href="/">Shares</a>')
    expect(member).not.toContain('Collections</a>')
    expect(member).toContain('<a href="/_stats">Activity</a>')
    expect(member).toContain('<select data-thm')
    const stats = (await text('/_stats', OTHER)).body
    expect(stats).toContain('<a href="/_stats" class="on" aria-current="page">Activity</a>')
    expect(stats).toContain('<a href="/">Shares</a>')
  })

  it('titles the list "My shares" for a member and gives the admin a Mine / Everyone toggle that keeps the search', async () => {
    const member = (await text('/', OTHER)).body
    expect(member).toContain('<h1>My shares</h1>')
    expect(member).not.toContain('aria-label="Scope"')
    const every = (await text('/?q=zebra', ADMIN)).body
    expect(every).toContain('<a href="/?mine&q=zebra">Mine</a><a href="/?q=zebra" class="on" aria-current="true">Everyone</a>')
    const mine = (await text('/?mine', ADMIN)).body
    expect(mine).toContain('<h1>My shares</h1>')
    expect(mine).toContain('<a href="/?mine" class="on" aria-current="true">Mine</a><a href="/">Everyone</a>')
  })
})

describe('web app', () => {
  it('finds a share by a word of a file path, title or metadata, only among your own', async () => {
    const t = await userToken(OWNER)
    const top = slug('find')
    await commit(top, { 'reports/quarterly-zebra.md': '# z' }, t, { title: 'Ocelot summary', meta: { ticket: 'wombat-77' } })
    for (const q of ['zebra', 'ocelot', 'wombat', 'quart']) {
      expect((await text(`/?q=${q}`)).body, q).toContain(`/_s/${top}`)
    }
    expect((await text('/?q=zebra', OTHER)).body).not.toContain(top)
    expect((await text('/?q=zebra', ADMIN)).body).toContain(top)
  })

  it('sends /_collections to the Collections filter of the list', async () => {
    const r = await browse('/_collections', OTHER)
    expect(r.status).toBe(302)
    expect(new URL(r.headers.get('location')!).search).toBe('?view=collections')
  })

  it('lists your collections and a collection of another user that holds your share, not others\' collections', async () => {
    const [t, o] = [await userToken(OWNER), await userToken(OTHER)]
    const own = `mine/${slug('c')}`, theirs = `theirs/${slug('c')}`, other = `other/${slug('c')}`
    const [a, b, c, d] = [slug('ca'), slug('cb'), slug('cc'), slug('cd')]
    await commit(a, { 'a.md': 'a' }, t, { collection: own })
    await commit(b, { 'a.md': 'b' }, o, { collection: theirs })
    await commit(c, { 'a.md': 'c' }, t, { collection: theirs })
    await commit(d, { 'a.md': 'd' }, o, { collection: other })
    const body = (await text('/')).body
    const row = (k: string) => `<tr class="col"><td class="s"><a class="nm fd" href="/?c=${encodeURIComponent(k)}" title="${k}">`
    expect(body).toContain(row(own))
    expect(body).toContain(row(theirs))
    expect(body).not.toContain(encodeURIComponent(other))
    expect(body).toMatch(new RegExp(`${encodeURIComponent(theirs)}" title=.*?<td class="n">2 shares</td>`))
    expect(body).toContain(`<a class="ti sl" href="/_s/${c}" title="${c}">${c}</a><a class="cc" href="/?c=${encodeURIComponent(theirs)}" title="Collection ${theirs}">${theirs}</a>`)
    // one list by update time: the newest collection row comes before the older share row
    expect(body.indexOf(row(theirs))).toBeLessThan(body.indexOf(`data-p="/${a}/"`))
  })

  it('shows only collection rows with view=collections, and the filter keeps the search and the admin scope', async () => {
    const t = await userToken(OWNER)
    const col = `vw/${slug('c')}`, top = slug('vw')
    await commit(top, { 'a.md': 'a' }, t, { collection: col })
    const body = (await text('/?view=collections')).body
    expect(body).toContain(`href="/?c=${encodeURIComponent(col)}"`)
    expect(body).not.toContain(`data-p="/${top}/"`)
    expect(body).toContain('<a href="/">All</a><a href="/?view=collections" class="on" aria-current="true">Collections</a>')
    expect(body).toContain('<input type="hidden" name="view" value="collections">')
    expect((await text('/?q=zz', OWNER)).body).toContain('<a href="/?q=zz" class="on" aria-current="true">All</a><a href="/?view=collections&q=zz">Collections</a>')
    const admin = (await text('/?mine&view=collections', ADMIN)).body
    expect(admin).toContain('<a href="/?mine&view=collections" class="on" aria-current="true">Mine</a><a href="/?view=collections">Everyone</a>')
    expect(admin).toContain('<a href="/?mine">All</a>')
  })

  it('matches a collection title or slug word with q', async () => {
    const t = await userToken(OWNER)
    const col = `qc/${slug('c')}`
    await commit(slug('qc'), { 'a.md': 'a' }, t, { collection: col })
    expect((await api('PUT', `/_api/collections/${col}`, { token: t, body: JSON.stringify({ title: 'Pangolin reports' }) })).status).toBe(200)
    const row = `<a class="nm fd" href="/?c=${encodeURIComponent(col)}" title="${col}">`
    expect((await text('/?q=pangol')).body).toContain(row)
    expect((await text(`/?q=${col.split('/')[1]}&view=collections`)).body).toContain(row)
    expect((await text('/?q=narwhalzz')).body).not.toContain(row)
  })

  it('shows a collection of another user with its header and their org shares, not their private ones', async () => {
    const o = await userToken(OTHER)
    const col = `hd/${slug('c')}`, pub = slug('hdo'), priv = slug('hdp')
    await commit(pub, { 'a.md': 'a' }, o, { collection: col })
    await commit(priv, { 'a.md': 'p' }, o, { collection: col, visibility: 'private' })
    expect((await api('PUT', `/_api/collections/${col}`, { token: o, body: JSON.stringify({ title: 'Heron notes', meta: { pr: 7 } }) })).status).toBe(200)
    const body = (await text(`/?c=${encodeURIComponent(col)}`)).body
    expect(body).toContain('<h1>Heron notes</h1>')
    expect(body).toContain(`<span class="mono">${col}</span>`)
    expect(body).toContain('<span>1 share</span><span class="tag">pr: 7</span>')
    expect(body).toContain('other</span>')
    expect(body).toContain(`data-p="/${pub}/"`)
    expect(body).not.toContain(priv)
    expect((await text(`/?c=${encodeURIComponent(col)}`, OTHER)).body).toContain(`data-p="/${priv}/"`)
  })

  it('gives the admin every readable collection in Everyone and only own ones in Mine', async () => {
    const o = await userToken(OTHER)
    const col = `ad/${slug('c')}`
    await commit(slug('ad'), { 'a.md': 'a' }, o, { collection: col })
    const row = `<a class="nm fd" href="/?c=${encodeURIComponent(col)}" title="${col}">`
    const every = (await text('/', ADMIN)).body
    expect(every).toContain(row)
    expect(every).toMatch(new RegExp(`${encodeURIComponent(col)}" title=.*?<td class="o">`))
    expect((await text('/?mine', ADMIN)).body).not.toContain(row)
  })

  it('shows versions, the files of an old version as escaped text, and a diff', async () => {
    const t = await userToken(OWNER)
    const top = slug('ver')
    await commit(top, { 'a.md': 'one\ntwo\n<script>x</script>\n', 'gone.txt': 'g' }, t)
    await commit(top, { 'a.md': 'one\nTWO\n<script>x</script>\n', 'new.txt': 'n' }, t, { message: 'second' })

    const p = await text(`/_s/${top}`)
    expect(p.status).toBe(200)
    expect(p.body).not.toContain('<script>x</script>')
    expect(p.body).toContain('second')
    expect(p.body).toContain(`?diff=1..2`)

    const v1 = await text(`/_s/${top}?v=1&f=a.md`)
    expect(v1.body).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(v1.body).not.toContain('<script>x</script>')
    expect(v1.body).toContain('gone.txt')

    const d = (await text(`/_s/${top}?diff=1..2`)).body
    expect(d).toContain('3 of 3 files differ')
    expect(d).toContain('<code class="nohighlight" data-lang="md">')
    expect(d).toContain('<span class="d-del">- <span class="d-t">two</span>\n</span>')
    expect(d).toContain('<span class="d-add">+ <span class="d-t">TWO</span>\n</span>')
    expect(d).toMatch(/gone\.txt<\/b> <span class="tag removed">removed/)
    expect(d).toMatch(/new\.txt<\/b> <span class="tag added">added/)
    // the language hint is the extension of the file name only
    await commit(top, { 'a.md': 'x', 'v.2/Makefile': 'a' }, t)
    await commit(top, { 'a.md': 'x', 'v.2/Makefile': 'b' }, t)
    expect((await text(`/_s/${top}?diff=3..4`)).body).toContain('<code class="nohighlight" data-lang="">')
  })

  it('gives the list rows and the share page header icon buttons with a label, one toast and the link favicon', async () => {
    const t = await userToken(OWNER)
    const top = slug('ic')
    await commit(top, { 'a.md': 'a' }, t)
    const list = (await text('/')).body
    expect(list).toMatch(new RegExp(`class="ic cp" data-u="[^"]*/${top}/" aria-label="Copy link" title="Copy link"><svg`))
    expect(list).not.toContain('aria-label="Settings"')
    expect(list.match(/id="toast" role="status" aria-live="polite"/g)).toHaveLength(1)
    expect(list).toContain('<link rel="icon" href="data:image/svg+xml,')
    expect(list).toContain(encodeURIComponent('🔗'))
    const sh = (await text(`/_s/${top}`)).body
    expect(sh).toContain('aria-label="Copy link"')
    expect(sh).toMatch(/href="[^"]*_zip" aria-label="Download zip" title="Download zip"><svg/)
    expect(sh).toMatch(/href="#details" aria-label="Details and settings" title="Details and settings"><svg/)
    expect(sh).toMatch(/class="btn pri" href="[^"]*">Open page<\/a>/)
  })

  it('links a share row and its file count to the folder view, and keeps the copy link on the content URL', async () => {
    const t = await userToken(OWNER)
    const top = slug('row')
    await commit(top, { 'a.md': 'a', 'b.md': 'b' }, t, { title: 'Row title' })
    const list = (await text('/')).body
    expect(list).toContain(`<div class="nm"><a class="ti" href="/_s/${top}" title="${top}">Row title</a></div>`)
    expect(list).not.toContain(`>${top}<`)
    expect(list).toContain(`<td class="n"><a href="/_s/${top}">2 files</a></td>`)
    expect(list).toContain(`data-u="/${top}/"`)
    expect(list).not.toContain(`href="/${top}/"`)
  })

  it('shows a share row in a collection view without the collection words at the start of its slug, linked by the full slug', async () => {
    const t = await userToken(OWNER)
    const col = `fv/${slug('c')}`
    const top = `${col.replace('/', '-')}-0304359f`, other = slug('crow')
    await commit(top, { 'a.md': 'a' }, t, { collection: col })
    await commit(other, { 'a.md': 'a' }, t, { collection: col })
    const list = (await text(`/?c=${encodeURIComponent(col)}`)).body
    expect(list).toContain(`<a class="ti sl" href="/_s/${top}" title="${top}">0304359f</a></div>`)
    expect(list).toContain(`<a class="ti sl" href="/_s/${other}" title="${other}">${other}</a></div>`)
    expect(list).not.toContain('class="cc"')
  })

  it('shows a collection row by its title, else its slug, with the slug as the hover title', async () => {
    const t = await userToken(OWNER)
    const [named, bare] = [`cn/${slug('c')}`, `cb/${slug('c')}`]
    await commit(slug('cn'), { 'a.md': 'a' }, t, { collection: named })
    await commit(slug('cb'), { 'a.md': 'a' }, t, { collection: bare })
    expect((await api('PUT', `/_api/collections/${named}`, { token: t, body: JSON.stringify({ title: 'Kestrel runs' }) })).status).toBe(200)
    const body = (await text('/?view=collections')).body
    expect(body).toMatch(new RegExp(`title="${named}"><svg[^]*?</svg><span class="ti">Kestrel runs</span></a>`))
    expect(body).toMatch(new RegExp(`title="${bare}"><svg[^]*?</svg><span class="ti sl">${bare}</span></a>`))
  })

  it('shows the live files of a share grouped by folder, each linked to the content URL, without file contents', async () => {
    const t = await userToken(OWNER)
    const top = slug('fv')
    await commit(top, { 'a.md': 'old' }, t)
    await commit(top, {
      'index.html': '<script>alert(1)</script>', 'report.html': '<b>r</b>', 'findings.json': '{}',
      'nodes/b.md': '# <img src=x onerror=alert(2)>', 'nodes/a.md': 'a', 'diff.patch': '-x\n+y\n',
    }, t)
    const body = (await text(`/_s/${top}`)).body
    const names = [...body.matchAll(/<a class="fn" href="([^"]*)">.*?<span class="mono">([^<]*)<\/span><\/a>/g)].map((m) => [m[1], m[2]])
    expect(names).toEqual([
      [`/${top}/diff.patch`, 'diff.patch'], [`/${top}/findings.json`, 'findings.json'], [`/${top}/index.html`, 'index.html'],
      [`/${top}/report.html`, 'report.html'], [`/${top}/nodes/a.md`, 'a.md'], [`/${top}/nodes/b.md`, 'b.md'],
    ])
    expect(body).toContain('<tr class="dir"><td colspan="3"><span class="fn">')
    expect(body).toContain('<span class="mono">nodes/</span>')
    expect(body).toContain('<td class="ty">Diff</td>')
    expect(body).not.toContain('a.md</span></a></td><td class="ty">Markdown</td><td class="r">3 B')
    expect(body).not.toContain('alert(')
    expect(body).not.toContain('<b>r</b>')
  })

  it('shows the index page in a sandboxed frame: index.md, else README.md, else index.html', async () => {
    const t = await userToken(OWNER)
    const frameOf = async (files: Record<string, string>) => {
      const top = slug('ix')
      await commit(top, files, t)
      const body = (await text(`/_s/${top}`)).body
      return { top, body, src: body.match(/<iframe src="([^"]*)"/)?.[1], sandbox: body.match(/<iframe [^>]*sandbox="([^"]*)"/)?.[1] }
    }
    const md = await frameOf({ 'index.md': '<script>alert(1)</script>', 'README.md': 'r', 'index.html': 'h' })
    expect(md.src).toBe(`/${md.top}/index.md`)
    expect(md.sandbox).toBe('allow-same-origin allow-popups allow-popups-to-escape-sandbox')
    expect(md.body).not.toContain('alert(1)')
    expect(md.body).toContain('">Open page</a>')
    expect((await frameOf({ 'README.md': 'r', 'index.html': 'h', 'x.txt': 'x' })).src).toMatch(/\/README\.md$/)
    const rd = await frameOf({ 'README.md': 'r', 'x.txt': 'x' })
    expect(rd.src).toBe(`/${rd.top}/README.md`)
    expect(rd.body).not.toContain('">Open page</a>')
    expect((await frameOf({ 'index.html': 'h', 'x.txt': 'x' })).src).toMatch(/\/index\.html$/)
    const none = await frameOf({ 'a.txt': 'a', 'b.txt': 'b' })
    expect(none.src).toBeUndefined()
    expect(none.body).not.toContain('">Open page</a>')
    expect((await frameOf({ 'only.csv': 'a,b' })).body).toContain('">Open page</a>')
  })

  it('shows the files of an old version in place of the live files', async () => {
    const t = await userToken(OWNER)
    const top = slug('old')
    await commit(top, { 'one.md': '1' }, t)
    await commit(top, { 'two.md': '2' }, t)
    const body = (await text(`/_s/${top}?v=1`)).body
    expect(body).toContain('<h2>Files of v1</h2>')
    expect(body).not.toContain('class="fl"')
    expect(body).toContain(`<a href="/_s/${top}">Live files</a>`)
  })

  it('shows the manage forms and views to the owner only', async () => {
    const t = await userToken(OWNER)
    const top = slug('mg')
    await commit(top, { 'a.md': 'a' }, t)
    expect((await text(`/_s/${top}`)).body).toContain('name="action" value="delete"')
    const other = await text(`/_s/${top}`, OTHER)
    expect(other.status).toBe(200)
    expect(other.body).not.toContain('value="delete"')
    expect(other.body).not.toContain('<h2>Views</h2>')
  })

  it('deletes a share after the slug is typed, with an audit row', async () => {
    const t = await userToken(OWNER)
    const top = slug('del')
    await commit(top, { 'a.md': 'a' }, t)
    expect((await submit(top, { action: 'delete', confirm: 'nope' })).status).toBe(400)
    expect((await submit(top, { action: 'delete', confirm: top }, OTHER)).status).toBe(403)
    const r = await submit(top, { action: 'delete', confirm: top })
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe('/')
    expect((await text(`/_s/${top}`)).status).toBe(404)
    expect((await text(`/?q=${top}`)).body).not.toContain(`/_s/${top}`)
    expect((await api('GET', '/_audit')).ok && await (await api('GET', '/_audit')).text()).toContain(`share.delete\t${top}`)
  })

  it('refuses a form post from another origin or from a fetch()', async () => {
    const t = await userToken(OWNER)
    const top = slug('csrf')
    await commit(top, { 'a.md': 'a' }, t)
    expect((await submit(top, { action: 'delete', confirm: top }, OWNER, { origin: 'https://evil.test' })).status).toBe(403)
    expect((await submit(top, { action: 'delete', confirm: top }, OWNER, { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status).toBe(403)
    expect((await text(`/_s/${top}`)).status).toBe(200)
  })

  it('renames a share with all its versions, and refuses a taken slug', async () => {
    const t = await userToken(OWNER)
    const top = slug('ren')
    const to = slug('renamed')
    const taken = slug('taken')
    await commit(top, { 'a.md': 'v1' }, t, { title: 'Keep me', meta: { k: 'v' } })
    await commit(top, { 'a.md': 'v2' }, t)
    await commit(taken, { 'a.md': 'x' }, t)
    expect((await submit(top, { action: 'rename', to: taken })).status).toBe(409)
    expect((await submit(top, { action: 'rename', to: '_bad' })).status).toBe(400)

    const r = await submit(top, { action: 'rename', to })
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe(`/_s/${to}`)
    const info = await (await api('GET', `/_api/shares/${to}`, { token: t })).json() as any
    expect(info).toMatchObject({ slug: to, title: 'Keep me', meta: { k: 'v' }, version: 2, owner: OWNER })
    const vs = await (await api('GET', `/_api/shares/${to}/versions`, { token: t })).json() as any[]
    expect(vs.map((v) => v.version)).toEqual([2, 1])
    expect(await (await api('GET', `/${to}/a.md`, { token: t })).text()).toBe('v2')
    expect((await api('GET', `/_api/shares/${top}`, { token: t })).status).toBe(404)
    expect((await text('/?q=renamed')).body).toContain(`/_s/${to}`)
  })

  it('transfers a share to another @domain owner', async () => {
    const t = await userToken(OWNER)
    const top = slug('xfer')
    await commit(top, { 'a.md': 'a' }, t)
    expect((await submit(top, { action: 'transfer', to: 'someone@example.com' })).status).toBe(400)
    expect((await submit(top, { action: 'transfer', to: OTHER })).status).toBe(303)
    const info = await (await api('GET', `/_api/shares/${top}`, { token: t })).json() as any
    expect(info.owner).toBe(OTHER)
    expect((await submit(top, { action: 'delete', confirm: top })).status).toBe(403)
    expect((await text('/?q=xfer', OTHER)).body).toContain(`/_s/${top}`)
  })

  it('sets the title on its own form, and an empty title clears it', async () => {
    const t = await userToken(OWNER)
    const top = slug('attr')
    await commit(top, { 'a.md': 'a' }, t, { collection: 'notes/x' })
    expect((await submit(top, { action: 'title', title: 'Narwhal notes' })).status).toBe(303)
    let info = await (await api('GET', `/_api/shares/${top}`, { token: t })).json() as any
    expect(info).toMatchObject({ title: 'Narwhal notes', collection: 'notes/x' })
    expect((await text('/?q=narwhal')).body).toContain(`/_s/${top}`)
    await submit(top, { action: 'title', title: '' })
    info = await (await api('GET', `/_api/shares/${top}`, { token: t })).json() as any
    expect(info).toMatchObject({ title: null, collection: 'notes/x' })
  })

  it('moves a share to a collection of another owner, to a new path, and out of its collection', async () => {
    const t = await userToken(OWNER)
    const top = slug('mv')
    await commit(top, { 'a.md': 'a' }, t)
    await commit(slug('mvo'), { 'a.md': 'a' }, await userToken(OTHER), { collection: 'theirs/x' })
    const get = async () => (await (await api('GET', `/_api/shares/${top}`, { token: t })).json() as any).collection

    const r = await submit(top, { action: 'move', collection: 'theirs/x', new: '' })
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe(`/_s/${top}?moved`)
    expect(await get()).toBe('theirs/x')
    expect((await (await api('GET', '/_api/collections/theirs/x', { token: t })).json() as any).owner).toBe(OTHER)

    expect((await submit(top, { action: 'move', collection: 'theirs/x', new: '/Mine/New/' })).status).toBe(303)
    expect(await get()).toBe('mine/new')
    expect((await (await api('GET', '/_api/collections/mine/new', { token: t })).json() as any).owner).toBe(OWNER)

    expect((await submit(top, { action: 'move', new: 'a/b/c/d/e' })).status).toBe(400)
    expect((await submit(top, { action: 'move', collection: 'theirs/x' }, OTHER)).status).toBe(403)
    expect(await get()).toBe('mine/new')

    await submit(top, { action: 'move', collection: '' })
    expect(await get()).toBe(null)
  })

  it('shows the collection as a chip with a picker and a no-JS form, and a notice after a move', async () => {
    const t = await userToken(OWNER)
    const top = slug('pk')
    await commit(top, { 'a.md': 'a' }, t, { collection: 'pick/here' })
    await commit(slug('pk2'), { 'a.md': 'a' }, t, { collection: 'pick/there' })
    expect((await api('PUT', '/_api/collections/pick/there', { token: t, body: JSON.stringify({ title: 'There <b>' }) })).status).toBe(200)
    const own = (await text(`/_s/${top}`)).body
    expect(own).toContain('<span class="chip">pick/here</span>')
    expect(own).toContain('<button type="button" class="mvb" aria-haspopup="dialog">Move</button>')
    expect(own).toMatch(/<dialog class="pick"[^>]*>\s*<form method="post" action="[^"]+"><input type="hidden" name="action" value="move">/)
    expect(own).toMatch(/role="option" name="collection" value="pick\/here" disabled[^>]*>[^]*?<span class="tag">current<\/span>/)
    expect(own).toMatch(/value="pick\/there"\n data-k="pick\/there there &lt;b&gt;"><span class="p">pick\/there<\/span><span class="t">There &lt;b&gt;<\/span><span class="n">1 share<\/span>/)
    expect(own).toContain('<option value="pick/here" selected>pick/here</option>')
    expect(own).toContain('<label>Or a new path<input name="new"')
    expect(own).not.toContain('Moved to')
    const moved = (await text(`/_s/${top}?moved`)).body
    expect(moved).toContain('<noscript><p class="moved" role="status">Moved to pick/here</p></noscript>')
    expect(moved).toContain('appToast("Moved to pick/here", 3000)')
    expect((await text(`/_s/${top}`, OTHER)).body).not.toContain('class="pick"')
  })

  it('shows the slug under its collection, and the edit-access hint to the owner only', async () => {
    const t = await userToken(OWNER)
    const top = slug('head')
    await commit(top, { 'a.md': 'a' }, t, { collection: 'notes/y' })
    const own = (await text(`/_s/${top}`)).body
    expect(own).toContain(`<p class="slugline"><a href="/?c=notes%2Fy">notes/y</a> / ${top}</p>`)
    expect(own).toContain('You lose edit access.')
    expect(own).toMatch(/<p class="dzh">Delete share<\/p>\s*<form method="post" action="[^"]+" class="dz">/)
    expect((await text(`/_s/${top}`, ADMIN)).body).not.toContain('You lose edit access.')
  })

  it('lets the admin create, list and revoke service tokens on the token page', async () => {
    const name = slug('bot').toLowerCase()
    expect((await formAt('/_token', { action: 'service-create', name, scopes: 'write:x/*' }, OWNER)).status).toBe(403)
    expect((await text('/_token', OWNER)).body).not.toContain('Service tokens')
    const bad = await formAt('/_token', { action: 'service-create', name, scopes: 'nope' }, ADMIN)
    expect(bad.status).toBe(400)
    expect(await bad.text()).toContain('bad scopes')

    const r = await formAt('/_token', { action: 'service-create', name, scopes: 'write:bots/* read:other', on_behalf_of: OWNER }, ADMIN)
    expect(r.status).toBe(200)
    const token = (await r.text()).match(/shr_[0-9a-f]{12}_[0-9a-f]{64}/)![0]
    const list = await (await api('GET', '/_api/tokens?kind=service')).json() as any[]
    const row = list.find((t) => t.name === name)
    expect(row).toMatchObject({ scopes: ['write:bots/*', 'read:other'], on_behalf_of: OWNER })
    expect((await api('GET', '/_api/shares?collection=bots/a', { token })).status).toBe(200)
    expect((await text('/_token', ADMIN)).body).toContain(`agent:${name}`)

    expect((await formAt('/_token', { action: 'service-revoke', id: row.id }, ADMIN)).status).toBe(303)
    expect((await api('GET', '/_api/shares?collection=bots/a', { token })).status).toBe(401)
  })

  it('serves the pages on the app host and sends them there from the content host', async () => {
    const r = await fetchWorker('/_collections', {}, `https://${env.CONTENT_HOST}`)
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe(`https://${env.APP_HOST}/_collections`)
  })
})

describe('share access', () => {
  const flag = (on: boolean) => {
    if (on) env.PUBLIC_SHARING = '1'
    else delete env.PUBLIC_SHARING
  }
  afterEach(() => flag(false))
  const vis = async (top: string) =>
    (await env.DB.prepare('SELECT visibility FROM shares WHERE slug = ?').bind(top).first<{ visibility: string }>())!.visibility

  it('gives the owner an Access form with "Only you" and "Anyone at Metabase", and the public option only with the flag', async () => {
    const t = await userToken(OWNER)
    const top = slug('ac')
    await commit(top, { 'a.md': 'a' }, t)
    const off = (await text(`/_s/${top}`)).body
    expect(off).toMatch(/<dt>Access<\/dt><dd>Anyone at Metabase<\/dd>/)
    expect(off).toContain('name="action" value="visibility"')
    expect(off).toMatch(/value="private">Only you/)
    expect(off).toMatch(/value="org" checked>Anyone at Metabase/)
    expect(off).not.toContain('value="public"')
    flag(true)
    expect((await text(`/_s/${top}`)).body).toMatch(/value="public">Anyone with the link \(no login\)/)
    flag(false)
    expect((await submit(top, { action: 'visibility', visibility: 'public' })).status).toBe(403)
    expect(await vis(top)).toBe('org')
  })

  it('makes a share private and back, with a private tag for the owner and not-found for others', async () => {
    const t = await userToken(OWNER)
    const top = slug('ap')
    await commit(top, { 'a.md': 'a' }, t)
    expect((await submit(top, { action: 'visibility', visibility: 'private' })).status).toBe(303)
    expect(await vis(top)).toBe('private')
    const own = (await text(`/_s/${top}`)).body
    expect(own).toMatch(/<dt>Access<\/dt><dd>Only you<\/dd>/)
    expect(own).toMatch(/<div class="ttl"><h1[^>]*>[^<]*<\/h1><span class="prv"/)
    expect(own).toContain('you lose access to it')
    expect((await text(`/_s/${top}`, OTHER)).status).toBe(404)
    expect((await submit(top, { action: 'visibility', visibility: 'org' }, OTHER)).status).toBe(404)
    expect((await submit(top, { action: 'visibility', visibility: 'bogus' })).status).toBe(400)
    expect((await submit(top, { action: 'visibility', visibility: 'org' })).status).toBe(303)
    expect(await vis(top)).toBe('org')
    expect((await text(`/_s/${top}`, OTHER)).status).toBe(200)
  })

  it('shows another member no Access form', async () => {
    const t = await userToken(OWNER)
    const top = slug('ao')
    await commit(top, { 'a.md': 'a' }, t)
    const other = (await text(`/_s/${top}`, OTHER)).body
    expect(other).toMatch(/<dt>Access<\/dt>/)
    expect(other).not.toContain('value="visibility"')
    expect((await submit(top, { action: 'visibility', visibility: 'private' }, OTHER)).status).toBe(403)
  })

  it('gives admin on another owner\'s public share only a "Make org-only" button, and refuses other values', async () => {
    flag(true)
    const t = await userToken(OWNER)
    const top = slug('aa')
    const org = slug('ab')
    await commit(top, { 'a.md': 'a' }, t, { visibility: 'public' })
    await commit(org, { 'a.md': 'a' }, t)
    const adm = (await text(`/_s/${top}`, ADMIN)).body
    expect(adm).toContain('Make org-only')
    expect(adm).toContain('<input type="hidden" name="visibility" value="org">')
    expect(adm).not.toContain('type="radio" name="visibility"')
    expect((await text(`/_s/${org}`, ADMIN)).body).not.toContain('value="visibility"')
    expect((await submit(top, { action: 'visibility', visibility: 'private' }, ADMIN)).status).toBe(403)
    expect(await vis(top)).toBe('public')
    expect((await submit(top, { action: 'visibility', visibility: 'org' }, ADMIN)).status).toBe(303)
    expect(await vis(top)).toBe('org')
  })

  it('marks private shares in the list with a private badge, next to the public badge of public ones', async () => {
    flag(true)
    const t = await userToken(OWNER)
    const priv = slug('lp')
    const pub = slug('lq')
    await commit(priv, { 'a.md': 'a' }, t, { visibility: 'private' })
    await commit(pub, { 'a.md': 'a' }, t, { visibility: 'public' })
    const list = (await text('/')).body
    const row = (p: string) => list.match(new RegExp(`<tr data-p="/${p}/">.*?</tr>`, 's'))![0]
    expect(row(priv)).toMatch(/<span class="prv"[^>]*><svg[^>]*>.*<\/svg>private<\/span>/s)
    expect(row(priv)).not.toContain('class="pub"')
    expect(row(pub)).toContain('<span class="pub"')
    expect(row(pub)).not.toContain('class="prv"')
  })

  it('offers a Private checkbox on a new-share upload only', async () => {
    const list = (await text('/')).body
    expect(list).toMatch(/<input type="checkbox" name="private">Private/)
    const t = await userToken(OWNER)
    const top = slug('uv')
    await commit(top, { 'a.md': 'a' }, t)
    expect((await text(`/_s/${top}`)).body).not.toContain('name="private"')
  })
})

describe('activity page', () => {
  const store = new D1R2Store(env)
  const person = (name: string) => `${name}-${Date.now().toString(36)}@metabase.com`

  it('counts live org and public shares per owner, without private shares, self-views and own comments', async () => {
    const owner = person('act-owner')
    const [v1, v2] = [person('act-v1'), person('act-v2')]
    const t = await userToken(owner)
    await userToken(v1)
    await userToken(v2)
    const org = slug('act-org')
    const priv = slug('act-priv')
    await commit(org, { 'a.md': 'a' }, t)
    await commit(org, { 'a.md': 'a2', 'b.md': 'b' }, t)
    await commit(priv, { 'p.md': 'p' }, t, { visibility: 'private' })
    await store.recordView(org, v1)
    await store.recordView(org, v2)
    await store.recordView(org, owner)
    await store.recordView(priv, v1)
    await store.addComment(org, { body: 'nice' }, v1)
    await store.addComment(org, { body: 'thanks' }, owner)
    await store.addComment(priv, { body: 'hidden' }, v2)
    const before = Date.now()
    const a = await store.activity()
    expect(a.owners.find((r) => r.owner === owner)).toEqual({
      owner, shares: 1, files: 2, pushes: 2, views: 2, viewers: 2, comments: 1,
    })
    expect((await store.activity(before + 8 * 86_400_000)).totals.publishers).toBe(0)
    expect(a.totals.publishers).toBeGreaterThan(0)
  })

  it('leaves out an owner whose shares are all private', async () => {
    const owner = person('act-hidden')
    await commit(slug('act-hp'), { 'a.md': 'a' }, await userToken(owner), { visibility: 'private' })
    expect((await store.activity()).owners.some((r) => r.owner === owner)).toBe(false)
  })

  it('orders the rows by the metric of ?m=, views first by default, for any member', async () => {
    const viewed = person('act-viewed')
    const many = person('act-many')
    const viewer = person('act-viewer')
    await userToken(viewer)
    const top = slug('act-v')
    await commit(top, { 'a.md': 'a' }, await userToken(viewed))
    await store.recordView(top, viewer)
    const tm = await userToken(many)
    await commit(slug('act-m1'), { 'a.md': 'a' }, tm)
    await commit(slug('act-m2'), { 'a.md': 'a' }, tm)
    const order = (body: string) => body.indexOf(viewed.split('@')[0]) < body.indexOf(many.split('@')[0])

    const byViews = await text('/_stats', OTHER)
    expect(byViews.status).toBe(200)
    expect(byViews.body).toContain('<a href="/_stats?m=views" class="on" aria-current="true">Views</a>')
    expect(order(byViews.body)).toBe(true)
    const byShares = (await text('/_stats?m=shares', OTHER)).body
    expect(byShares).toContain('<a href="/_stats?m=shares" class="on" aria-current="true">Shares</a>')
    expect(order(byShares)).toBe(false)
    expect((await text('/_stats?m=nope', OTHER)).body).toContain('<a href="/_stats?m=views" class="on" aria-current="true">Views</a>')
    expect(byViews.body).not.toContain('Audit log')
  })
})
