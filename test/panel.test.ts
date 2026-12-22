import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it } from 'vitest'
import { COOKIE, CONTENT_TAG, signEmail } from '../src/auth'
import { D1R2Store } from '../src/store/d1r2'
import { APP, CONTENT, api, browse, fetchWorker, publish, slug, userToken } from './helpers'

const store = new D1R2Store(env)
const ANN = 'ann@metabase.com'
const BOB = 'bob@metabase.com'

const NAV = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html,*/*' }
// the navigation of a frame in a page of the content host
const FRAME = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-site', accept: 'text/html' }

const appCookie = async (email: string) => `${COOKIE.app}=${await signEmail(env, email, 3600)}`
const contentCookie = async (email: string) => `${COOKIE.content}=${await signEmail(env, email, 3600, CONTENT_TAG)}`

const onApp = (path: string, init?: RequestInit) => fetchWorker(path, init, APP)
const onContent = (path: string, init?: RequestInit) => fetchWorker(path, init, CONTENT)

async function share(owner = ANN, files: Record<string, string> = { 'index.md': '# one\n\nsome text', 'data.csv': 'a,b\n1,2' }) {
  const top = slug('pn')
  expect((await publish(top, files, await userToken(owner))).status).toBe(200)
  return top
}

const contentPage = async (path: string, email: string, headers: Record<string, string> = {}) =>
  (await onContent(path, { headers: { ...NAV, cookie: await contentCookie(email), ...headers } })).text()

const panel = async (path: string, email: string, headers: Record<string, string> = {}) =>
  onApp(path, { headers: { ...FRAME, cookie: await appCookie(email), ...headers } })

// a form submit of the panel in its frame, as a browser sends it
async function submit(path: string, fields: Record<string, string>, email: string | null, headers: Record<string, string> = {}) {
  return onApp(path, {
    method: 'POST',
    body: new URLSearchParams(fields),
    headers: {
      ...(email ? { cookie: await appCookie(email) } : {}),
      origin: APP,
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'iframe',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
  })
}

describe('comment panel on rendered pages', () => {
  afterEach(() => { delete env.PUBLIC_SHARING })

  it('gives a rendered page of the content host the panel of its file', async () => {
    const top = await share()
    const md = await contentPage(`/${top}/index.md`, BOB)
    expect(md).toContain(`<aside id="cmd" aria-label="Comments" data-src="${APP}/_c/${top}?f=index.md">`)
    expect(md).toContain('<button id="cmb"')
    expect(md).toContain('<div id="doc"><h1>one</h1>')
    expect(md).toContain('function cmLocate(')
    // the index page of the share is the file index.md
    expect(await contentPage(`/${top}/`, BOB)).toContain(`data-src="${APP}/_c/${top}?f=index.md"`)
    expect(await contentPage(`/${top}/data.csv`, BOB)).toContain(`data-src="${APP}/_c/${top}?f=data.csv"`)
  })

  it('gives the panel of a pinned page the version of the page', async () => {
    const top = await share()
    expect(await contentPage(`/${top}@1/index.md`, BOB)).toContain(`data-src="${APP}/_c/${top}?v=1&amp;f=index.md"`)
  })

  it('gives no panel to a page in a frame, to a file list and to an anonymous reader of a public share', async () => {
    const top = await share()
    expect(await contentPage(`/${top}/index.md`, BOB, { 'sec-fetch-dest': 'iframe' })).not.toContain('id="cmd"')
    const two = await share(ANN, { 'a.txt': 'a', 'b.txt': 'b' })
    expect(await contentPage(`/${two}/`, BOB)).not.toContain('id="cmd"')
    env.PUBLIC_SHARING = '1'
    expect((await api('POST', `/_public/${top}`, { token: await userToken(ANN), body: 'on' })).status).toBe(200)
    const anon = await onContent(`/${top}/index.md`, { headers: NAV })
    expect(anon.status).toBe(200)
    expect(await anon.text()).not.toContain('id="cmd"')
  })

  it('gives no panel on the combined host, and has no panel route there', async () => {
    const top = await share()
    const r = await browse(`/${top}/index.md`, BOB)
    expect(r.status).toBe(200)
    const body = await r.text()
    expect(body).not.toContain('id="cmd"')
    expect(body).not.toContain('id="doc"')
    const route = await (await browse(`/_c/${top}?f=index.md`, BOB, { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' })).text()
    expect(route).toContain('<h1>404</h1>')
    expect(route).not.toContain('cm-data')
  })

  it('has no panel route on the content host', async () => {
    const top = await share()
    const r = await onContent(`/_c/${top}?f=index.md`, { headers: { ...FRAME, cookie: await contentCookie(BOB) } })
    const body = await r.text()
    expect(body).toContain('<h1>404</h1>')
    expect(body).not.toContain('cm-data')
  })
})

describe('comment panel route', () => {
  it('lets only the content host frame it, and runs only its own script', async () => {
    const top = await share()
    const r = await panel(`/_c/${top}?f=index.md`, BOB)
    expect(r.status).toBe(200)
    const csp = r.headers.get('content-security-policy')!
    expect(csp).toMatch(new RegExp(`^frame-ancestors ${CONTENT}; default-src 'none'; .*script-src 'nonce-[0-9a-f-]{36}'$`))
    expect(r.headers.get('x-frame-options')).toBeNull()
    expect(r.headers.get('cache-control')).toBe('no-store')
    const body = await r.text()
    expect(body).toContain(`<script nonce="${csp.match(/nonce-([0-9a-f-]+)/)![1]}">`)
    expect(body).toContain(`"parent":"${CONTENT}"`)
    // every other app page still refuses framing
    const page = await onApp(`/_s/${top}`, { headers: { ...NAV, cookie: await appCookie(BOB) } })
    expect(page.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    expect(page.headers.get('x-frame-options')).toBe('DENY')
  })

  it('answers a frame navigation of a same-site page only', async () => {
    const top = await share()
    const path = `/_c/${top}?f=index.md`
    expect((await panel(path, BOB, { 'sec-fetch-site': 'same-origin' })).status).toBe(200)
    expect((await panel(path, BOB, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await panel(path, BOB, { 'sec-fetch-site': 'none' })).status).toBe(403)
    // fetch() of script in a share
    expect((await panel(path, BOB, { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: CONTENT })).status).toBe(403)
    // a request with no fetch metadata
    expect((await onApp(path, { headers: { cookie: await appCookie(BOB) } })).status).toBe(403)
  })

  it('sends a top-level navigation to the comments of the share page', async () => {
    const top = await share()
    const r = await onApp(`/_c/${top}?f=index.md`, { headers: { ...NAV, cookie: await appCookie(BOB) } })
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe(`${APP}/_s/${top}#comments`)
  })

  it('asks a reader without an app session to sign in, with no redirect in the frame', async () => {
    const top = await share()
    const r = await onApp(`/_c/${top}?f=index.md`, { headers: FRAME })
    expect(r.status).toBe(401)
    expect(r.headers.get('location')).toBeNull()
    expect(await r.text()).toContain('sign in to the app')
  })

  it('answers a share that the reader may not read as a share that does not exist', async () => {
    const top = await share()
    await store.setAttrs(top, { visibility: 'private' }, ANN)
    const hidden = await panel(`/_c/${top}?f=index.md`, BOB)
    const missing = await panel('/_c/no-such-share?f=index.md', BOB)
    expect(hidden.status).toBe(404)
    expect(missing.status).toBe(404)
    const strip = (s: string) => s.replace(/nonce="[^"]+"/, '')
    expect(strip(await hidden.text())).toBe(strip(await missing.text()))
    expect((await submit(`/_c/${top}?f=index.md`, { action: 'comment', body: 'x', path: 'index.md' }, BOB)).status).toBe(404)
    expect(await store.comments(top)).toEqual([])
  })

  it('shows the threads of the file with reply, resolve and edit, and no delete', async () => {
    const top = await share()
    const mine = await store.addComment(top, { body: 'on the text', path: 'index.md', anchor: { exact: 'some text', start: 4 } }, BOB)
    await store.addComment(top, { body: 'on the csv', path: 'data.csv' }, BOB)
    await store.addComment(top, { body: 'on the share' }, BOB)
    const done = await store.addComment(top, { body: 'old point', path: 'index.md', anchor: { exact: 'one' } }, ANN)
    await store.resolveComment(top, done.id, ANN)
    const body = await (await panel(`/_c/${top}?f=index.md&t=nord`, BOB)).text()
    expect(body).toContain('<html data-theme="nord">')
    expect(body).toContain('on the text')
    expect(body).toContain('<blockquote class="cm-q">some text</blockquote>')
    expect(body).not.toContain('on the csv')
    expect(body).not.toContain('on the share')
    expect(body).toContain('1 resolved thread')
    for (const action of ['comment', 'reply', 'resolve', 'reopen', 'comment-edit']) expect(body).toContain(`name="action" value="${action}"`)
    expect(body).not.toContain('comment-delete')
    expect(body).toContain(`action="/_c/${top}?f=index.md&amp;v=1&amp;t=nord"`)
    // the page gets the anchors of the open threads only
    const data = JSON.parse(body.match(/<script type="application\/json" id="cm-data">(.*?)<\/script>/)![1])
    expect(data.threads).toEqual([{ id: mine.id, anchor: { exact: 'some text', start: 4 } }])
    expect(data.open).toBe(1)
    expect(body).toContain(`data-u="${CONTENT}/${top}/index.md?comment=${mine.id}" aria-label="Copy link"`)
    // links to share content open outside the frame
    expect(body).toContain(`<a href="${CONTENT}/${top}@1/index.md" target="_blank" rel="noopener">v1</a>`)
    expect(body).toContain(`<a href="/_s/${top}#comments" target="_blank" rel="noopener">`)
  })

  it('links a comment to the version that the reader sees when the live version does not have the file', async () => {
    const top = await share()
    const c = await store.addComment(top, { body: 'x', path: 'data.csv' }, BOB)
    expect((await publish(top, { 'index.md': 'only this' }, await userToken(ANN))).status).toBe(200)
    expect(await (await panel(`/_c/${top}?f=data.csv&v=1`, BOB)).text()).toContain(`data-u="${CONTENT}/${top}@1/data.csv?comment=${c.id}"`)
  })

  it('keeps comment text out of the data block as HTML', async () => {
    const top = await share(ANN, { 'index.md': 'a </script><script>alert(1)</script> b' })
    await store.addComment(top, { body: 'x', path: 'index.md', anchor: { exact: '</script><script>alert(1)</script>' } }, BOB)
    const body = await (await panel(`/_c/${top}?f=index.md`, BOB)).text()
    expect(body).not.toContain('<script>alert(1)')
    expect(body).toContain('\\u003c/script>\\u003cscript>alert(1)')
  })

  it('adds a thread with the anchor on the version that the reader sees', async () => {
    const top = await share()
    expect((await publish(top, { 'index.md': '# one\n\nother text', 'data.csv': 'a,b' }, await userToken(ANN))).status).toBe(200)
    const anchor = { exact: 'some text', prefix: 'one', suffix: '', start: 3, heading: 'one' }
    const r = await submit(`/_c/${top}?f=index.md&v=1`, { action: 'comment', body: 'why?', path: 'index.md', version: '1', anchor: JSON.stringify(anchor) }, BOB)
    expect(r.status).toBe(303)
    const [t] = await store.comments(top)
    expect(r.headers.get('location')).toBe(`/_c/${top}?f=index.md&v=1#cm-${t.id}`)
    expect(t).toMatchObject({ author: BOB, body: 'why?', path: 'index.md', version: 1, anchor })
    // the forms of the panel keep that version
    const body = await (await panel(`/_c/${top}?f=index.md&v=1`, BOB)).text()
    expect(body).toContain('<input type="hidden" name="version" value="1">')
    expect(await (await panel(`/_c/${top}?f=index.md`, BOB)).text()).toContain('<input type="hidden" name="version" value="2">')
  })

  it('replies, resolves and reopens from the panel', async () => {
    const top = await share()
    const t = await store.addComment(top, { body: 'first', path: 'index.md' }, ANN)
    const path = `/_c/${top}?f=index.md&v=1`
    expect((await submit(path, { action: 'reply', id: t.id, body: 'answer' }, BOB)).status).toBe(303)
    expect((await submit(path, { action: 'resolve', id: t.id }, BOB)).status).toBe(303)
    let [now] = await store.comments(top)
    expect(now.replies.map((c) => c.body)).toEqual(['answer'])
    expect(now.resolvedBy).toBe(BOB)
    expect((await submit(path, { action: 'reopen', id: t.id }, BOB)).status).toBe(303)
    ;[now] = await store.comments(top)
    expect(now.resolvedAt).toBeNull()
  })

  it('refuses a post from another origin, and one with no Origin', async () => {
    const top = await share()
    const path = `/_c/${top}?f=index.md`
    const fields = { action: 'comment', body: 'x', path: 'index.md' }
    expect((await submit(path, fields, BOB, { origin: CONTENT, 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await submit(path, fields, BOB, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    // the right Origin, but fetch metadata of another site or of a top-level page
    expect((await submit(path, fields, BOB, { 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await submit(path, fields, BOB, { 'sec-fetch-dest': 'document' })).status).toBe(403)
    const bare = await onApp(path, { method: 'POST', body: new URLSearchParams(fields), headers: { cookie: await appCookie(BOB) } })
    expect(bare.status).toBe(403)
    expect((await submit(path, fields, null)).status).toBe(401)
    expect(await store.comments(top)).toEqual([])
  })

  it('does not delete a comment, also not for the owner of the share', async () => {
    const top = await share()
    const t = await store.addComment(top, { body: 'keep', path: 'index.md' }, ANN)
    const r = await submit(`/_c/${top}?f=index.md`, { action: 'comment-delete', id: t.id }, ANN)
    expect(r.status).toBe(403)
    expect(r.headers.get('content-security-policy')).toContain(`frame-ancestors ${CONTENT};`)
    expect((await store.comment(top, t.id))!.deleted).toBe(false)
  })

  it('refuses a bad anchor', async () => {
    const top = await share()
    const r = await submit(`/_c/${top}?f=index.md`, { action: 'comment', body: 'x', path: 'index.md', anchor: '{not json' }, BOB)
    expect(r.status).toBe(400)
    expect(await store.comments(top)).toEqual([])
  })
})
