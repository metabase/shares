import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { D1R2Store } from '../src/store/d1r2'
import { commentText } from '../src/web/comments'
import { ADMIN, ORIGIN, api, browse, fetchWorker, publish, sessionCookie, slug, userToken } from './helpers'

const store = new D1R2Store(env)
const ANN = 'ann@metabase.com'
const BOB = 'bob@metabase.com'
const CAT = 'cat@metabase.com'

// a share of `owner` with two files
async function share(owner = ANN, name = 'cw') {
  const top = slug(name)
  expect((await publish(top, { 'index.md': '# one\n\nsome text', 'docs/notes.md': 'notes' }, await userToken(owner))).status).toBe(200)
  return top
}

// a form submit of the share page, as a browser sends it
async function submit(top: string, fields: Record<string, string>, email: string, headers: Record<string, string> = {}) {
  return fetchWorker(`/_s/${top}`, {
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

const html = async (path: string, email: string) => {
  const r = await browse(path, email)
  return { status: r.status, body: await r.text() }
}

// the Comments section of the share page
const section = async (top: string, email: string) => {
  const { body } = await html(`/_s/${top}`, email)
  return body.slice(body.indexOf('<section class="cm"'), body.indexOf('</section>'))
}

describe('comment text', () => {
  it('escapes HTML and keeps the line breaks', () => {
    expect(commentText('<img src=x onerror=alert(1)>\n"two" & more')).toBe('&lt;img src=x onerror=alert(1)&gt;\n&quot;two&quot; &amp; more')
  })

  it('links http and https URLs only, without the punctuation after them', () => {
    expect(commentText('see https://example.com/a?b=1&c=2.')).toBe(
      'see <a href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer nofollow" target="_blank">https://example.com/a?b=1&amp;c=2</a>.')
    expect(commentText('javascript:alert(1) and ftp://x')).toBe('javascript:alert(1) and ftp://x')
    expect(commentText('http://a.test/"onmouseover="x')).toBe(
      '<a href="http://a.test/" rel="noopener noreferrer nofollow" target="_blank">http://a.test/</a>&quot;onmouseover=&quot;x')
  })
})

describe('comments on the share page', () => {
  it('shows an empty section with the new comment form and the live files to a reader', async () => {
    const top = await share()
    const s = await section(top, BOB)
    expect(s).toContain('No comments yet.')
    expect(s).toContain('name="action" value="comment"')
    expect(s).toContain('<option value="">Whole share</option><option value="docs/notes.md">docs/notes.md</option><option value="index.md">index.md</option>')
    expect((await html(`/_s/${top}`, BOB)).body).not.toContain('open thread')
  })

  it('gives each comment and reply a copy button for its link, and a deleted comment none', async () => {
    const top = await share()
    const root = await store.addComment(top, { body: 'why?' }, BOB)
    const reply = await store.addComment(top, { body: 'because', parent: root.id }, ANN)
    const button = (id: string) => `data-u="/_s/${top}#cm-${id}" aria-label="Copy link"`
    expect(await section(top, BOB)).toContain(button(root.id))
    expect(await section(top, BOB)).toContain(button(reply.id))
    await store.deleteComment(top, root.id, BOB)
    expect(await section(top, BOB)).not.toContain(button(root.id))
  })

  it('adds a thread on the whole share and on a file, and goes back to the new comment', async () => {
    const top = await share()
    const r = await submit(top, { action: 'comment', body: 'line one\r\nline two <b>', path: '' }, BOB)
    expect(r.status).toBe(303)
    const [whole] = await store.comments(top)
    expect(r.headers.get('location')).toBe(`/_s/${top}#cm-${whole.id}`)
    expect(whole).toMatchObject({ author: BOB, path: '', body: 'line one\nline two <b>', version: 1 })
    expect((await submit(top, { action: 'comment', body: 'on notes', path: 'docs/notes.md' }, CAT)).status).toBe(303)

    const s = await section(top, ANN)
    expect(s).toContain('<span class="tag">2 open</span>')
    expect(s).toContain('line one\nline two &lt;b&gt;')
    expect(s.indexOf('<h3>Whole share</h3>')).toBeLessThan(s.indexOf(`<h3><a class="mono" href="/${top}/docs/notes.md">docs/notes.md</a></h3>`))
    expect(s).toContain(`on <a href="/${top}@1/docs/notes.md">v1</a>`)
    expect(s).toContain(`on <a href="/${top}@1/">v1</a>`)
  })

  it('refuses an empty comment, a file that the live version does not have, and a share that the reader cannot read', async () => {
    const top = await share()
    expect((await submit(top, { action: 'comment', body: '  ' }, BOB)).status).toBe(400)
    expect((await submit(top, { action: 'comment', body: 'x', path: 'none.md' }, BOB)).status).toBe(400)
    await store.setAttrs(top, { visibility: 'private' }, ANN)
    expect((await submit(top, { action: 'comment', body: 'x' }, BOB)).status).toBe(404)
    expect((await submit(top, { action: 'comment', body: 'x' }, ADMIN)).status).toBe(404)
    expect(await store.comments(top)).toEqual([])
  })

  it('refuses a comment form post from another origin or from a fetch()', async () => {
    const top = await share()
    expect((await submit(top, { action: 'comment', body: 'x' }, BOB, { origin: 'https://evil.test' })).status).toBe(403)
    expect((await submit(top, { action: 'comment', body: 'x' }, BOB, { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status).toBe(403)
    expect(await store.comments(top)).toEqual([])
  })

  it('adds a reply to a thread, and refuses a reply to a reply or to a missing thread', async () => {
    const top = await share()
    const root = await store.addComment(top, { body: 'root', path: 'index.md' }, BOB)
    const r = await submit(top, { action: 'reply', id: root.id, body: 'answer' }, CAT)
    expect(r.status).toBe(303)
    const [t] = await store.comments(top)
    expect(t.replies).toMatchObject([{ author: CAT, body: 'answer', path: 'index.md' }])
    expect(r.headers.get('location')).toBe(`/_s/${top}#cm-${t.replies[0].id}`)
    expect((await submit(top, { action: 'reply', id: t.replies[0].id, body: 'nested' }, BOB)).status).toBe(400)
    expect((await submit(top, { action: 'reply', id: 'cnone', body: 'x' }, BOB)).status).toBe(404)
    const s = await section(top, ANN)
    expect(s.indexOf('root')).toBeLessThan(s.indexOf('answer'))
  })

  it('lets every reader resolve and reopen a thread, and folds resolved threads below the open ones', async () => {
    const top = await share()
    const a = await store.addComment(top, { body: 'first thread' }, BOB)
    const b = await store.addComment(top, { body: 'second thread' }, BOB)
    const r = await submit(top, { action: 'resolve', id: a.id }, CAT)
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe(`/_s/${top}#comments`)
    expect(await store.comment(top, a.id)).toMatchObject({ resolvedBy: CAT })

    const s = await section(top, ANN)
    expect(s).toContain('<span class="tag">1 open</span>')
    expect(s).toContain('<details class="cm-res"><summary>1 resolved thread</summary>')
    expect(s.indexOf('second thread')).toBeLessThan(s.indexOf('cm-res'))
    expect(s.indexOf('cm-res')).toBeLessThan(s.indexOf('first thread'))
    expect(s).toContain('Resolved by')
    expect(s).toContain('name="action" value="reopen"')

    const reply = await store.addComment(top, { body: 'r', parent: b.id }, CAT)
    expect((await submit(top, { action: 'resolve', id: reply.id }, CAT)).status).toBe(400)
    expect((await submit(top, { action: 'resolve', id: 'cnone' }, CAT)).status).toBe(404)
    const back = await submit(top, { action: 'reopen', id: a.id }, ANN)
    expect(back.headers.get('location')).toBe(`/_s/${top}#cm-${a.id}`)
    expect(await store.comment(top, a.id)).toMatchObject({ resolvedAt: null, resolvedBy: null })
    expect(await section(top, ANN)).not.toContain('cm-res')
  })

  it('lets only the author edit a comment, and shows the edit form to the author only', async () => {
    const top = await share()
    const c = await store.addComment(top, { body: 'frist' }, BOB)
    expect((await submit(top, { action: 'comment-edit', id: c.id, body: 'hacked' }, CAT)).status).toBe(403)
    expect((await submit(top, { action: 'comment-edit', id: c.id, body: 'hacked' }, ANN)).status).toBe(403)
    expect((await submit(top, { action: 'comment-edit', id: c.id, body: 'hacked' }, ADMIN)).status).toBe(403)
    expect((await submit(top, { action: 'comment-edit', id: c.id, body: '' }, BOB)).status).toBe(400)
    const r = await submit(top, { action: 'comment-edit', id: c.id, body: 'first' }, BOB)
    expect(r.headers.get('location')).toBe(`/_s/${top}#cm-${c.id}`)
    const now = await store.comment(top, c.id)
    expect(now?.body).toBe('first')
    expect(now?.editedAt).not.toBeNull()
    expect(await section(top, BOB)).toContain('name="action" value="comment-edit"')
    const other = await section(top, CAT)
    expect(other).toContain('>edited</span>')
    expect(other).not.toContain('value="comment-edit"')
  })

  it('lets the author, the owner and an admin delete a comment, and no other reader', async () => {
    const top = await share()
    const ids = []
    for (let i = 0; i < 3; i++) ids.push((await store.addComment(top, { body: `text ${i}` }, BOB)).id)
    expect((await submit(top, { action: 'comment-delete', id: ids[0] }, CAT)).status).toBe(403)
    expect(await section(top, CAT)).not.toContain('value="comment-delete"')
    expect(await section(top, BOB)).toContain('value="comment-delete"')
    expect(await section(top, ANN)).toContain('value="comment-delete"')

    const r = await submit(top, { action: 'comment-delete', id: ids[0] }, BOB)
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe(`/_s/${top}#comments`)
    expect((await submit(top, { action: 'comment-delete', id: ids[1] }, ANN)).status).toBe(303)
    expect((await submit(top, { action: 'comment-delete', id: ids[2] }, ADMIN)).status).toBe(303)
    expect((await submit(top, { action: 'comment-delete', id: ids[2] }, ADMIN)).status).toBe(404)
    expect(await store.comments(top)).toEqual([])
    expect(await (await api('GET', '/_audit')).text()).toContain(`comment.delete\t${top}`)
  })

  it('keeps a deleted thread that has replies, without its text', async () => {
    const top = await share()
    const root = await store.addComment(top, { body: 'secret text' }, BOB)
    await store.addComment(top, { body: 'the answer', parent: root.id }, CAT)
    expect((await submit(top, { action: 'comment-delete', id: root.id }, BOB)).status).toBe(303)
    const s = await section(top, ANN)
    expect(s).toContain('Comment deleted')
    expect(s).toContain('the answer')
    expect(s).not.toContain('secret text')
    expect((await submit(top, { action: 'comment-edit', id: root.id, body: 'again' }, BOB)).status).toBe(404)
  })

  it('shows the quoted text of an anchor, and marks a thread of an older version and of a file that is gone', async () => {
    const top = await share()
    await store.addComment(top, { body: 'about this', path: 'docs/notes.md', anchor: { exact: 'no<tes' } }, BOB)
    expect((await publish(top, { 'index.md': '# two' }, await userToken(ANN))).status).toBe(200)
    const s = await section(top, CAT)
    expect(s).toContain('<blockquote class="cm-q">no&lt;tes</blockquote>')
    expect(s).toContain(`on <a href="/${top}@1/docs/notes.md">v1</a> <span class="tag">older version</span>`)
    expect(s).toContain('<span class="mono">docs/notes.md</span> <span class="tag">not in the live version</span>')
  })

  it('keeps the owner forms for the owner and admins only', async () => {
    const top = await share()
    expect((await submit(top, { action: 'title', title: 'x' }, BOB)).status).toBe(403)
    expect((await submit(top, { action: 'nope' }, BOB)).status).toBe(403)
    expect((await submit(top, { action: 'nope' }, ANN)).status).toBe(400)
    expect((await submit(top, { action: 'title', title: 'x' }, ANN)).status).toBe(303)
  })
})

describe('open thread count', () => {
  it('shows in the share page head and in the list row, and leaves out resolved threads', async () => {
    const top = await share()
    const a = await store.addComment(top, { body: 'one' }, BOB)
    await store.addComment(top, { body: 'two' }, BOB)
    expect((await html(`/_s/${top}`, BOB)).body).toContain('<a href="#comments">2 open threads</a>')
    const row = (body: string) => body.slice(body.indexOf(`<tr data-p="/${top}/">`)).split('</tr>')[0]
    expect(row((await html('/', ANN)).body)).toContain(`href="/_s/${top}#comments" title="2 open comment threads"`)

    await store.resolveComment(top, a.id, BOB)
    expect((await html(`/_s/${top}`, BOB)).body).toContain('<a href="#comments">1 open thread</a>')
    expect(row((await html('/', ANN)).body)).toContain('title="1 open comment thread"')
    const quiet = await share()
    expect((await html('/', ANN)).body.slice((await html('/', ANN)).body.indexOf(`<tr data-p="/${quiet}/">`)).split('</tr>')[0]).not.toContain('class="oc"')
  })
})
