import type { Env } from '../env'
import type { ShareStore } from '../store'
import { CHECK_LIMITS } from '../api-types'
import { CODE_LANGS, esc, page } from './page'
import { withRawComments } from './raw-comments'

import { marked, type Tokens } from 'marked'
import markedFootnote from 'marked-footnote'
import { zipSync } from 'fflate'
import CLI_SH from '../bin/share' // text module (wrangler.toml rules), served at /_cli
import SKILL_MD from '../skill/SKILL.md' // ditto, served at /_skill

marked.use(markedFootnote()) // GFM [^1] footnotes
// marked-footnote drops the raw label into an aria-label attribute; strip
// labels to a safe charset so [^x" onclick=...] can't inject attributes
const fnLabel = (l: string) => l.replace(/[^\w-]/g, '_')
marked.use({
  walkTokens(t) {
    if (t.type === 'footnoteRef') t.label = fnLabel(t.label)
    if (t.type === 'footnotes') t.items.forEach((i: { label: string }) => { i.label = fnLabel(i.label) })
  },
})

// Task list items get the key of their shared state (see migrations/0008_checks.sql):
// the first line of the item's text, and " #2", " #3" for a second and third
// item with the same text. The box stays disabled; the comment client
// enables it when the shared state has loaded.
type TaskItem = Tokens.ListItem & { shareKey?: string }
let taskKey: string | undefined
marked.use({
  hooks: {
    processAllTokens(tokens) {
      const seen = new Map<string, number>()
      marked.walkTokens(tokens, (t) => {
        if (t.type !== 'list_item' || !t.task) return
        const text = (t as TaskItem).text.split('\n')[0].replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, CHECK_LIMITS.key - 8) || '(empty)'
        const n = (seen.get(text) ?? 0) + 1
        seen.set(text, n)
        ;(t as TaskItem).shareKey = n === 1 ? text : `${text} #${n}`
      })
      return tokens
    },
  },
  renderer: {
    // the default listitem renders the box first, with this.checkbox
    listitem(item) { taskKey = (item as TaskItem).shareKey; return false },
    checkbox({ checked }) {
      const key = taskKey
      taskKey = undefined
      if (key === undefined) return false
      return `<input type="checkbox" disabled data-share-check="${esc(key)}"${checked ? ' checked' : ''}>`
    },
  },
})

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript',
  json: 'application/json', txt: 'text/plain; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon',
  pdf: 'application/pdf', csv: 'text/csv', mp4: 'video/mp4', wasm: 'application/wasm',
  jsonl: 'application/x-ndjson', ndjson: 'application/x-ndjson',
}

function codePage(env: Env, key: string, text: string, lang: string | undefined, etag: string | undefined,
  info?: string, comments?: string) {
  // page() carries hljs for all rendered pages; the class is enough
  return page(
    key.split('/').pop()!,
    `<pre><code${lang ? ` class="language-${lang}"` : ''}>${esc(text)}</code></pre>`,
    { copy: true, slug: !env.PUBLIC && key.split('/')[0], info, comments, etag },
  )
}

// Reformat json/jsonl for display; malformed input passes through untouched.
function prettyJson(text: string, ext: string) {
  try {
    if (ext === 'json') return JSON.stringify(JSON.parse(text), null, 2)
    return text.trim().split('\n')
      .map((l) => JSON.stringify(JSON.parse(l), null, 2)).join('\n\n')
  } catch { return text }
}

// Minimal CSV parser: quoted fields, "" escapes, CRLF. No streaming (KV
// values cap at 25MB; csvPage slices input before parsing anyway).
function csvCells(text: string) {
  const rows: string[][] = [[]]
  let cell = '', q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++ } else q = false }
      else cell += c
    } else if (c === '"') q = true
    else if (c === ',') { rows.at(-1)!.push(cell); cell = '' }
    else if (c === '\n') { rows.at(-1)!.push(cell.replace(/\r$/, '')); cell = ''; rows.push([]) }
    else cell += c
  }
  rows.at(-1)!.push(cell)
  if (rows.at(-1)!.length === 1 && rows.at(-1)![0] === '') rows.pop()
  return rows
}

const MAX_CSV_ROWS = 1000

function csvPage(env: Env, key: string, text: string, etag: string | undefined, info?: string, comments?: string) {
  const clipped = text.length > 2_000_000
  const rows = csvCells(clipped ? text.slice(0, 2_000_000).replace(/\n[^\n]*$/, '') : text)
  const tr = (cells: string[], tag: string) => `<tr>${cells.map((c) => `<${tag}>${esc(c)}</${tag}>`).join('')}</tr>`
  const shown = rows.slice(1, MAX_CSV_ROWS + 1)
  const note = clipped || rows.length - 1 > shown.length
    ? `<p>showing first ${shown.length} rows — fetch the file directly (curl/wget) for all of it</p>` : ''
  return page(
    key.split('/').pop()!,
    `<table><thead>${tr(rows[0] || [], 'th')}</thead><tbody>${shown.map((r) => tr(r, 'td')).join('')}</tbody></table>${note}`,
    { copy: true, slug: !env.PUBLIC && key.split('/')[0], info, comments, etag },
  )
}

// Returns a Response, or null when the key doesn't exist. info: the link
// of the info button on rendered pages (none when undefined). panel: the
// URL of the comment panel of the share, ready for the `f` parameter (the
// file); rendered pages get the panel of their file (none when undefined).
// raw: asked only for an HTML file with a panel; true gives the file the
// script element of the comment client (none when undefined).
export async function render(key: string, env: Env, store: ShareStore, accept: string | null, info?: string,
  panel?: string, raw?: () => Promise<boolean>): Promise<Response | null> {
  const ext = key.split('.').pop()!.toLowerCase()
  const comments = panel ? `${panel}f=${encodeURIComponent(key.slice(key.indexOf('/') + 1))}` : undefined
  // browsers navigating (Accept: text/html) get pretty views; fetch()/curl
  // keep getting raw bytes so html shares can load their own data files
  const wantsHtml = /text\/html/.test(accept || '')
  // The fingerprint of a rendered page, for its auto-refresh poll. Read it
  // before the file: a publish between the two reads then gives an old
  // fingerprint with new text (one more reload), not a page that stays old.
  const etag = async () => await store.fingerprint(key) ?? undefined

  if (ext === 'md') {
    const tag = wantsHtml ? await etag() : undefined
    const md = await store.getText(key)
    if (md === null) return null
    if (!wantsHtml) {
      return new Response(md, {
        headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'private, no-cache' },
      })
    }
    const title = md.match(/^#\s+(.+)$/m)?.[1] ?? key
    return page(title, marked.parse(md, { async: false }), { copy: true, slug: !env.PUBLIC && key.split('/')[0], info, comments, etag: tag })
  }

  if (wantsHtml && ['json', 'jsonl', 'ndjson', 'csv'].includes(ext)) {
    const tag = await etag()
    const text = await store.getText(key)
    if (text === null) return null
    if (ext === 'csv') return csvPage(env, key, text, tag, info, comments)
    return codePage(env, key, prettyJson(text, ext), 'json', tag, info, comments)
  }

  if (TYPES[ext]) {
    const body = await store.getStream(key)
    if (body === null) return null
    const res = new Response(body, {
      headers: { 'content-type': TYPES[ext], 'cache-control': 'private, no-cache' },
    })
    return ext === 'html' && comments && raw && await raw() ? withRawComments(res, comments) : res
  }

  // Unknown extension: text renders as a highlighted <pre> page; binary
  // content (null byte early on) and non-browser requests get raw bytes.
  const tag = wantsHtml ? await etag() : undefined
  const buf = await store.getBytes(key)
  if (buf === null) return null
  const binary = new Uint8Array(buf, 0, Math.min(8192, buf.byteLength)).includes(0)
  if (binary || !wantsHtml) {
    return new Response(buf, {
      headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, no-cache' },
    })
  }
  return codePage(env, key, new TextDecoder().decode(buf), CODE_LANGS[ext], tag, info, comments)
}
