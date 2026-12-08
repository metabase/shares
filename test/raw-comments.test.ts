import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it } from 'vitest'
import { COOKIE, CONTENT_TAG, signEmail } from '../src/auth'
import { D1R2Store } from '../src/store/d1r2'
import { APP, CONTENT, api, browse, fetchWorker, publish, slug, userToken } from './helpers'

const store = new D1R2Store(env)
const ANN = 'ann@metabase.com'
const BOB = 'bob@metabase.com'

const NAV = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html,*/*' }

// no <head>, no <body>, no end tags: the bytes must stay as they are
const HTML = '<!doctype html>\n<title>t</title>\n<p class=a>some  text &amp; more\n<script>var x = "</p>"</script>\n'
const FILES = { 'index.html': HTML, 'sub/page.html': '<html><body><h1 id="a">A</h1></body></html>', 'app.js': 'var a = 1\n',
  'style.css': 'p{color:red}', 'pic.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'notes.md': '# n' }

const contentCookie = async (email: string) => `${COOKIE.content}=${await signEmail(env, email, 3600, CONTENT_TAG)}`
const onContent = (path: string, init?: RequestInit) => fetchWorker(path, init, CONTENT)

async function share(files: Record<string, string> = FILES) {
  const top = slug('rw')
  expect((await publish(top, files, await userToken(ANN))).status).toBe(200)
  return top
}

// a signed-in reader opens the path as a page
const open = async (path: string, email = BOB, headers: Record<string, string> = {}) =>
  onContent(path, { headers: { ...NAV, cookie: await contentCookie(email), ...headers } })

const TAG = /<script async src="\/_comments\.js\?v=([0-9a-z]+)" data-panel="([^"]*)"><\/script>$/

describe('comment client on raw HTML files', () => {
  afterEach(() => {
    delete env.PUBLIC_SHARING
    delete env.PUBLIC
  })

  it('adds one script element after the bytes of the file when a signed-in reader opens it', async () => {
    const top = await share()
    const r = await open(`/${top}/index.html`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const body = await r.text()
    const m = body.match(TAG)!
    expect(m).not.toBeNull()
    expect(body).toBe(HTML + m[0])
    expect(m[2]).toBe(`${APP}/_c/${top}?f=index.html`)
    expect(body.match(/_comments\.js/g)).toHaveLength(1)
  })

  it('gives the panel of the file for the index page, a file in a directory and a pinned version', async () => {
    const top = await share()
    expect((await (await open(`/${top}/`)).text()).match(TAG)![2]).toBe(`${APP}/_c/${top}?f=index.html`)
    expect((await (await open(`/${top}/sub/page.html`)).text()).match(TAG)![2]).toBe(`${APP}/_c/${top}?f=sub%2Fpage.html`)
    expect((await (await open(`/${top}@1/index.html`)).text()).match(TAG)![2]).toBe(`${APP}/_c/${top}?v=1&amp;f=index.html`)
  })

  it('keeps the bytes of the file for a request that is not a document navigation', async () => {
    const top = await share()
    const cookie = await contentCookie(BOB)
    const same = async (headers: Record<string, string>) =>
      expect(await (await onContent(`/${top}/index.html`, { headers: { cookie, ...headers } })).text()).toBe(HTML)
    // fetch() of script in the share
    await same({ 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', accept: '*/*' })
    await same({ 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty', accept: 'text/html' })
    // a frame: the index frame of the share page, or a frame of a share
    await same({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', accept: 'text/html' })
    await same({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'object', accept: 'text/html' })
    // a client that sends no fetch metadata
    await same({ accept: 'text/html' })
    await same({})
  })

  it('keeps the bytes of files that are not HTML', async () => {
    const top = await share()
    for (const [path, text] of [['app.js', FILES['app.js']], ['style.css', FILES['style.css']], ['pic.svg', FILES['pic.svg']]]) {
      expect(await (await open(`/${top}/${path}`)).text()).toBe(text)
    }
    // a rendered page has the drawer of rendered pages, not the client
    expect(await (await open(`/${top}/notes.md`)).text()).not.toContain('_comments.js')
  })

  it('keeps the bytes for an anonymous reader of a public share', async () => {
    const top = await share()
    env.PUBLIC_SHARING = '1'
    expect((await api('POST', `/_public/${top}`, { token: await userToken(ANN), body: 'on' })).status).toBe(200)
    const anon = await onContent(`/${top}/index.html`, { headers: NAV })
    expect(anon.status).toBe(200)
    expect(await anon.text()).toBe(HTML)
    // the signed-in reader of the same share gets the client
    expect(await (await open(`/${top}/index.html`)).text()).toMatch(TAG)
  })

  it('keeps the bytes on the combined host and on the PUBLIC deploy', async () => {
    const top = await share()
    const r = await browse(`/${top}/index.html`, BOB)
    expect(r.status).toBe(200)
    expect(await r.text()).toBe(HTML)
    env.PUBLIC = '1'
    const pub = await open(`/${top}/index.html`)
    if (pub.status === 200) expect(await pub.text()).not.toContain('_comments.js')
    expect((await onContent('/_comments.js')).headers.get('content-type')).not.toContain('javascript')
  })

  it('keeps the bytes when the request has comments=0', async () => {
    const top = await share()
    expect(await (await open(`/${top}/index.html?comments=0`)).text()).toBe(HTML)
    expect(await (await open(`/${top}/?comments=0`)).text()).toBe(HTML)
    expect(await (await open(`/${top}/index.html?comments=1`)).text()).toMatch(TAG)
  })

  it('keeps the bytes of every HTML file of a share with the metadata comments=off', async () => {
    const top = await share()
    await store.setAttrs(top, { meta: { comments: 'off' } }, ANN)
    expect(await (await open(`/${top}/index.html`)).text()).toBe(HTML)
    expect(await (await open(`/${top}/sub/page.html`)).text()).toBe(FILES['sub/page.html'])
    expect(await (await open(`/${top}@1/index.html`)).text()).toBe(HTML)
    // rendered pages keep their drawer
    expect(await (await open(`/${top}/notes.md`)).text()).toContain('id="cmd"')
    await store.setAttrs(top, { meta: { comments: null } }, ANN)
    expect(await (await open(`/${top}/index.html`)).text()).toMatch(TAG)
  })

  it('answers a missing HTML file and a share that the reader may not read with no client', async () => {
    const top = await share()
    const missing = await open(`/${top}/none.html`)
    expect(await missing.text()).not.toContain('_comments.js')
    await store.setAttrs(top, { visibility: 'private' }, ANN)
    expect(await (await open(`/${top}/index.html`)).text()).not.toContain('_comments.js')
  })
})

describe('comment client script', () => {
  it('is on the content host at the path of the script element, with no login', async () => {
    const top = await share()
    const v = (await (await open(`/${top}/index.html`)).text()).match(TAG)![1]
    const r = await onContent(`/_comments.js?v=${v}`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(r.headers.get('cache-control')).toBe('public, max-age=604800, immutable')
    const js = await r.text()
    expect(js).toContain('function cmLocate(')
    expect(js).toContain('function cmStart(')
    expect(js).toContain("attachShadow({ mode: 'closed' })")
    // a URL with another version is not kept in a cache
    expect((await onContent('/_comments.js?v=old')).headers.get('cache-control')).toBe('no-cache')
    expect((await onContent('/_comments.js')).headers.get('cache-control')).toBe('no-cache')
  })

  it('is one function, so it adds no global name to the page', async () => {
    const js = await (await onContent('/_comments.js')).text()
    expect(js.startsWith('(function () {\n')).toBe(true)
    expect(js.endsWith('\n})()\n')).toBe(true)
    // it parses as the body of a function
    expect(() => new Function(js)).not.toThrow()
    expect(js).not.toMatch(/window\.__/)
  })

  it('is not on the app host and not on the combined host', async () => {
    const onApp = await fetchWorker('/_comments.js', { headers: NAV }, APP)
    expect(onApp.headers.get('content-type') ?? '').not.toContain('javascript')
    const combined = await browse('/_comments.js', BOB)
    expect(combined.headers.get('content-type') ?? '').not.toContain('javascript')
  })
})
