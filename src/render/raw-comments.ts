// Comments on the raw HTML files of a share. The content host streams
// such a file as it is; for a reader who can comment it adds one script
// element at the end of the document. The script is the comment client
// (src/client/comments-raw.js.txt), served from a fixed path of the
// content host. Share HTML is not trusted and the client holds no secret:
// writes go through the panel, a frame of the app host.

import ANCHOR_JS from '../client/anchor.js.txt' // text modules
import CORE_JS from '../client/comments-core.js.txt'
import RAW_JS from '../client/comments-raw.js.txt'
import { esc, vhash } from './page'

export const RAW_CLIENT_PATH = '/_comments.js'

// one function: the client adds no global name to the page
const CLIENT = `(function () {\n${ANCHOR_JS}\n${CORE_JS}\n${RAW_JS}\n})()\n`
const VERSION = vhash(CLIENT)

// The client script. It needs no login: the repository is public. The
// script element carries the version, so that URL can stay in the cache.
export function rawClient(url: URL) {
  return new Response(CLIENT, {
    headers: {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': url.searchParams.get('v') === VERSION ? 'public, max-age=604800, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    },
  })
}

// The response of an HTML file with the script element after its last
// byte. panel: the URL of the comment panel of the file. The bytes of the
// file do not change; a document with no <head> or <body> tags gets the
// element too.
export function withRawComments(res: Response, panel: string) {
  const tag = `<script async src="${RAW_CLIENT_PATH}?v=${VERSION}" data-panel="${esc(panel)}"></script>`
  return new HTMLRewriter().onDocument({ end(end) { end.append(tag, { html: true }) } }).transform(res)
}
