// Comment threads of a share as HTML, with their forms, for pages on the
// app host: the threads grouped by file, open threads first, resolved
// threads folded. The forms post an `action` field to the page that shows
// them; commentPost does the action. Comment text is never put into the
// page as HTML: it is escaped, and only http(s) URLs in it become links.

import { COMMENT_LIMITS } from '../api-types'
import type { Comment, CommentAnchor, CommentThread } from '../api-types'
import { esc } from '../render/page'
import { StoreError, type QueryStore } from '../store'
import { copyLink, person, when } from './shell'

export interface CommentView {
  // the URL that the forms post to
  action: string
  // origin of the content host; '' when the page is on the same host
  base: string
  slug: string
  // the live version and its file paths
  live: number
  files: string[]
  // the reader
  email: string
  // the delete buttons: none, on the reader's own comments, or on all
  remove: 'none' | 'own' | 'any'
  // the window that links to share content open in; the panel is in a
  // frame and gives "_blank"
  target?: string
  // the URL of the page that shows the comments next to the text: Copy link
  // then gives this page with ?comment=<id>. Default: the share page.
  page?: string
}

// Put it before the section. All rules are under .cm.
export const COMMENT_STYLE = `<style>
  .cm h3{font-size:.8rem;font-weight:500;color:var(--muted);margin:1rem 0 .4rem}
  .cm h3 a{color:var(--fg);text-decoration:none}
  .cm h3 a:hover{color:var(--link)}
  .cm-t{border:1px solid var(--border);border-radius:8px;margin:0 0 .6rem;max-width:46rem}
  /* the page marks a :target with a background: right for one comment, not for the section */
  .cm:target{background:none}
  .cm-c{padding:.55rem .8rem;border-radius:8px}
  .cm-c+.cm-c{border-top:1px solid var(--border);border-radius:0;margin-left:1.2rem;padding-left:.6rem}
  .cm-h{display:flex;flex-wrap:wrap;align-items:center;gap:.2rem .7rem;font-size:.78rem;color:var(--muted);margin:0}
  /* last in the line, also after the place tag that the panel script adds */
  .cm-h .cp{order:1;margin:0 0 0 auto}
  .cm-h .who{color:var(--fg);font-size:.85rem;font-weight:500;overflow-wrap:anywhere}
  .cm-b{margin:.3rem 0 0;font-size:.9rem;white-space:pre-wrap;overflow-wrap:anywhere}
  .cm-q{margin:.4rem 0 0;padding:.15rem .7rem;border-left:3px solid var(--acc1);color:var(--muted);font-size:.85rem;
    white-space:pre-wrap;overflow-wrap:anywhere;max-height:7.5rem;overflow-y:auto}
  .cm-acts,.cm-ft{display:flex;flex-wrap:wrap;align-items:flex-start;gap:.3rem .9rem;font-size:.78rem}
  .cm-acts{margin-top:.3rem}
  .cm-ft{border-top:1px solid var(--border);padding:.45rem .8rem;align-items:center}
  .cm .cm-ft>form{margin:0 0 0 auto}
  .cm summary{cursor:pointer;color:var(--muted);width:fit-content}
  .cm summary:hover{color:var(--fg)}
  .cm-acts details[open],.cm-ft details[open]{flex-basis:100%}
  .cm form{display:grid;gap:.4rem;margin:.4rem 0 0;justify-items:start}
  .cm textarea{font:inherit;font-size:.85rem;line-height:1.45;background:var(--code-bg);color:var(--fg);
    border:1px solid var(--border);border-radius:6px;padding:.4rem .6rem;width:100%;min-height:4.5rem;
    box-sizing:border-box;resize:vertical}
  .cm textarea:focus-visible,.cm select:focus-visible,.cm summary:focus-visible{outline:2px solid var(--link);outline-offset:1px}
  .cm label{font-size:.78rem;color:var(--muted)}
  .cm select{font:inherit;font-size:.85rem;background:var(--code-bg);color:var(--fg);border:1px solid var(--border);
    border-radius:6px;padding:.3rem .4rem;max-width:100%}
  .cm-res{margin:1rem 0 0}
  .cm-res>summary{font-size:.85rem}
  .cm-res .cm-t{opacity:.85}
  .cm-new{max-width:46rem;margin-top:1rem}
  .cm-new>label,.cm-new textarea{display:block;width:100%}
  .cm-new textarea{margin-top:.2rem}
  .cm-row{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem 1rem;width:100%}
  .cm-row label{display:flex;align-items:center;gap:.4rem;min-width:0;flex:1 1 12rem}
  .cm-row select{min-width:0;flex:0 1 auto}
</style>`

const URL_RE = /https?:\/\/[^\s<>"]+/g

// The text of a comment as HTML: escaped, with http(s) URLs as links. The
// line breaks stay in the text; the stylesheet shows them (pre-wrap).
export function commentText(body: string) {
  let out = ''
  let at = 0
  for (const m of body.matchAll(URL_RE)) {
    // punctuation at the end belongs to the sentence
    const url = m[0].replace(/[.,;:!?)\]}'"]+$/, '')
    if (/^https?:\/\/$/.test(url)) continue
    out += `${esc(body.slice(at, m.index))}<a href="${esc(url)}" rel="noopener noreferrer nofollow" target="_blank">${esc(url)}</a>`
    at = m.index + url.length
  }
  return out + esc(body.slice(at))
}

export const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/')

const form = (v: CommentView, action: string, body: string, cls = '', id = '') =>
  `<form method="post" action="${esc(v.action)}"${cls ? ` class="${cls}"` : ''}${id ? ` id="${id}"` : ''}><input type="hidden" name="action" value="${action}">${body}</form>`

const hidden = (id: string) => `<input type="hidden" name="id" value="${esc(id)}">`

// a newline after the tag: the parser drops the first one of the content
const textarea = (label: string, value = '') =>
  `<textarea name="body" required maxlength="${COMMENT_LIMITS.body}" aria-label="${label}">\n${esc(value)}</textarea>`

function comment(c: Comment, v: CommentView) {
  if (c.deleted) return `<div class="cm-c" id="cm-${esc(c.id)}"><p class="cm-h">Comment deleted</p></div>`
  const own = c.author === v.email
  const edit = own ? `<details><summary>Edit</summary>${form(v, 'comment-edit', `${hidden(c.id)}${textarea('Comment text', c.body)}<button>Save</button>`)}</details>` : ''
  const del = v.remove === 'any' || (v.remove === 'own' && own)
    ? `<details><summary>Delete</summary>${form(v, 'comment-delete', `${hidden(c.id)}<button class="danger">Delete this comment</button>`)}</details>` : ''
  // the place the thread was written on: the pinned version of the file
  const on = c.parent ? '' : `<span>on <a href="${esc(`${v.base}/${encodeURIComponent(v.slug)}@${c.version}/${encPath(c.path)}`)}"${
    v.target ? ` target="${v.target}" rel="noopener"` : ''}>v${c.version}</a>${
    c.version === v.live ? '' : ' <span class="tag">older version</span>'}</span>`
  const link = copyLink(v.page ? `${v.page}?comment=${c.id}` : `/_s/${encodeURIComponent(v.slug)}#cm-${c.id}`)
  return `<div class="cm-c" id="cm-${esc(c.id)}"><p class="cm-h">${person(c.author)}${when(c.createdAt)}${
    c.editedAt ? `<span title="${new Date(c.editedAt).toISOString()}">edited</span>` : ''}${on}${link}</p>${
    c.anchor ? `<blockquote class="cm-q">${esc(c.anchor.exact)}</blockquote>` : ''}
<div class="cm-b">${commentText(c.body)}</div>${edit || del ? `<div class="cm-acts">${edit}${del}</div>` : ''}</div>`
}

function thread(t: CommentThread, v: CommentView) {
  const reply = `<details><summary>Reply</summary>${form(v, 'reply', `${hidden(t.id)}${textarea('Reply')}<button class="pri">Reply</button>`)}</details>`
  const state = t.resolvedAt === null
    ? form(v, 'resolve', `${hidden(t.id)}<button>Resolve</button>`)
    : `<span class="cm-h">Resolved by ${person(t.resolvedBy ?? '')}${when(t.resolvedAt)}</span>${form(v, 'reopen', `${hidden(t.id)}<button>Reopen</button>`)}`
  return `<article class="cm-t${t.resolvedAt === null ? '' : ' res'}" data-t="${esc(t.id)}">${comment(t, v)}${t.replies.map((r) => comment(r, v)).join('')}
<div class="cm-ft">${reply}${state}</div></article>`
}

// the threads under one heading per file; the threads on the whole share first
function groups(threads: CommentThread[], v: CommentView) {
  const by = new Map<string, CommentThread[]>()
  for (const t of threads) by.set(t.path, [...(by.get(t.path) ?? []), t])
  const live = new Set(v.files)
  return [...by.keys()].sort((a, b) => a.localeCompare(b)).map((p) => {
    const head = !p ? 'Whole share'
      : live.has(p) ? `<a class="mono" href="${esc(`${v.base}/${encodeURIComponent(v.slug)}/${encPath(p)}`)}">${esc(p)}</a>`
        : `<span class="mono">${esc(p)}</span> <span class="tag">not in the live version</span>`
    return `<h3>${head}</h3>${by.get(p)!.map((t) => thread(t, v)).join('\n')}`
  }).join('\n')
}

export const openCount = (threads: CommentThread[]) => threads.filter((t) => t.resolvedAt === null).length

// The Comments section: open threads, the resolved threads folded, and the
// form for a new comment on the share or on one of its live files.
export function commentSection(threads: CommentThread[], v: CommentView) {
  const open = threads.filter((t) => t.resolvedAt === null)
  const done = threads.filter((t) => t.resolvedAt !== null)
  const files = v.files.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')
  return `<section class="cm" id="comments"><h2>Comments${open.length ? ` <span class="tag">${open.length} open</span>` : ''}</h2>
${threads.length ? '' : '<p class="sub">No comments yet.</p>'}${groups(open, v)}
${done.length ? `<details class="cm-res"><summary>${done.length} resolved thread${done.length === 1 ? '' : 's'}</summary>${groups(done, v)}</details>` : ''}
${form(v, 'comment', `<label>New comment${textarea('New comment')}</label>
<div class="cm-row"><label>On <select name="path"><option value="">Whole share</option>${files}</select></label>
<button class="pri">Comment</button></div>`, 'cm-new')}</section>`
}

// The panel of one file, for a frame in the rendered page of that file:
// its open threads, the form for a new comment on the file (the script of
// the panel puts the selected text of the page in `anchor`), and the
// resolved threads folded. `version` is the version that the reader sees.
// The script moves the threads whose text is not on the page to #cm-out.
export function commentPanel(threads: CommentThread[], v: CommentView, path: string, version: number) {
  const open = threads.filter((t) => t.resolvedAt === null)
  const done = threads.filter((t) => t.resolvedAt !== null)
  return `<section class="cm" id="comments">
<div id="cm-out" hidden><h3>Outdated: the text is not in this version</h3></div>
<div id="cm-open">${open.map((t) => thread(t, v)).join('\n')}</div>
${open.length ? '' : '<p class="sub">No open comments on this file.</p>'}
${form(v, 'comment', `<input type="hidden" name="path" value="${esc(path)}"><input type="hidden" name="version" value="${version}"><input type="hidden" name="anchor" value="">
<blockquote class="cm-q" id="cm-quote" hidden></blockquote><button type="button" class="sm" id="cm-unq" hidden>Remove the quote</button>
<label>New comment${textarea('New comment')}</label>
<div class="cm-row"><span class="sub">Select text on the page to comment on it.</span><button class="pri">Comment</button></div>`, 'cm-new', 'cm-new')}
${done.length ? `<details class="cm-res"><summary>${done.length} resolved thread${done.length === 1 ? '' : 's'}</summary>${
    done.map((t) => thread(t, v)).join('\n')}</details>` : ''}</section>`
}

// The comment actions of a form post: comment (body, path, and from the
// panel the version and the anchor as JSON text), reply (id of
// the thread, body), resolve and reopen (id), comment-edit (id, body) and
// comment-delete (id). The caller has checked that who.email reads the
// share. Returns the fragment of the page to show after it; null when
// `action` is not a comment action. Throws StoreError: 403 for a comment of
// another author, 400 and 404 from the store.
export async function commentPost(store: QueryStore, slug: string, action: string, field: (k: string) => string,
  who: { email: string; remove: CommentView['remove'] }): Promise<string | null> {
  const id = field('id')
  // a browser sends the line breaks of a textarea as CRLF
  const body = () => field('body').replace(/\r\n?/g, '\n')
  const own = async () => {
    const c = await store.comment(slug, id)
    if (!c || c.deleted) throw new StoreError(404, 'not found')
    return c
  }
  switch (action) {
    case 'comment': {
      const path = field('path')
      const version = field('version')
      let anchor: CommentAnchor | undefined
      if (field('anchor')) {
        try { anchor = JSON.parse(field('anchor')) as CommentAnchor } catch { throw new StoreError(400, 'bad anchor: JSON text') }
      }
      return `cm-${(await store.addComment(slug, {
        body: body(), ...(path ? { path } : {}), ...(version ? { version: Number(version) } : {}), ...(anchor === undefined ? {} : { anchor }),
      }, who.email)).id}`
    }
    case 'reply':
      return `cm-${(await store.addComment(slug, { body: body(), parent: id }, who.email)).id}`
    case 'resolve':
      await store.resolveComment(slug, id, who.email)
      return 'comments'
    case 'reopen':
      await store.resolveComment(slug, id, null)
      return `cm-${id}`
    case 'comment-edit': {
      const c = await own()
      if (c.author !== who.email) throw new StoreError(403, `written by ${c.author}`)
      await store.editComment(slug, id, body())
      return `cm-${id}`
    }
    case 'comment-delete': {
      const c = await own()
      if (who.remove !== 'any' && !(who.remove === 'own' && c.author === who.email)) throw new StoreError(403, `written by ${c.author}`)
      await store.deleteComment(slug, id, who.email)
      return 'comments'
    }
    default:
      return null
  }
}
