// HTTP API of the Worker, for clients (the TS CLI). No imports: the
// CLI imports this file without the Worker's runtime types.
//
// Every endpoint but /_cli, /_skill, /_install.sh, /_install.ps1 and /_device/* takes
// `Authorization: Bearer <token>`. A missing, bad, expired or revoked token
// gives 401 "unauthorized". Bodies are text unless noted. Errors are
// text with a trailing newline: 400 (reserved path, bad slug, empty
// manifest), 403 ("owned by <email>"; "owned by another user" for a
// private share of another owner), 404 ("not found").
//
// Private shares of other owners are never listed and never readable, also
// not by admin: every read answers as for a slug that does not exist.

// A share file path: "<slug>/<relative path>". Slugs never start with "_".
export type FilePath = string

export interface ApiEndpoints {
  // install script of the `share` CLI
  'GET /_cli': { response: string }
  // Claude Code skill (SKILL.md)
  'GET /_skill': { response: string }
  // install script of the TS `share` binary (`curl -fsSL <app>/install.sh | sh`).
  // /install.sh on the app host, /_install.sh on every host.
  'GET /_install.sh': { response: string }
  // the same for Windows PowerShell (`irm <app>/install.ps1 | iex`).
  // /install.ps1 on the app host, /_install.ps1 on every host.
  'GET /_install.ps1': { response: string }
  // without prefix: slugs of your shares (admin: all but the private and
  // unlisted shares of others), sorted.
  // with ?prefix=<slug>/ or <slug>/<dir>/: full paths of the files under it.
  'GET /_list': { query: { prefix?: string }; response: Lines<string> }
  // Versioned publish: 1. ask which blobs the store lacks, 2. upload them,
  // 3. commit the manifest. The commit makes a new version live in one step;
  // until then readers see the previous version. 501 on the KV store.
  // A visibility in the request applies in the same commit.
  // sha256 hex lines in, the ones not stored out
  'POST /_blobs/missing': { body: Lines<string>; response: Lines<string> }
  // one blob; 400 when the body's sha256 differs
  'PUT /_blobs/<sha256>': { body: ArrayBuffer; response: 'ok\n' }
  // 400 on a bad path, duplicate path or missing blob; 403 owned by another
  // user; 409 on a concurrent publish to the same slug (retry)
  'POST /_publish/<slug>': { body: PublishRequest; response: PublishResponse }
  // Legacy publish (bash CLI): PUT each file, then finalize. The PUTs fill a
  // pending version; finalize makes it live. The first PUT to a slug claims
  // it for the caller.
  'PUT /<slug>/<path>': { body: ArrayBuffer; response: 'ok\n' }
  // after the uploads: newline-separated relative paths of the share; 400
  // when one of them was not uploaded (the previous version stays live).
  // The query sets the share's attributes in the same commit: `collection`,
  // `title`, `visibility`, `listed` (1 or 0), and `meta=<key>=<value>`
  // (repeatable; the value is a JSON string).
  'POST /_finalize/<slug>': { query: FinalizeQuery; body: Lines<string>; response: 'ok\n' }
  // raw bytes of one file
  'GET /<slug>/<path>': { response: ArrayBuffer }
  // the same file in version <n> (complete versions only). Browsers open
  // /<slug>@<n>/ on the content host too. Writes to <slug>@<n> give 400.
  'GET /<slug>@<n>/<path>': { response: ArrayBuffer }
  // who viewed the share (owner or admin)
  'GET /<slug>/_views': { response: Lines<ViewLine> }
  // remove the share and all its files; response "deleted <n>\n"
  'DELETE /<slug>/': { response: string }
  // admin: rebuild manifests and owners; response "migrated <n>\n"
  'POST /_migrate': { response: string }
  // admin: one share from the mb-shares KV export, blobs first
  // (/_blobs). 409 when another owner has the slug; 501 on KV.
  'POST /_import/<slug>': { body: ImportRequest; response: ImportResponse }
  // the caller of this token (JSON; KV store too)
  'GET /_api/whoami': { response: WhoAmI }
  // your CLI tokens, newest first (JSON)
  'GET /_api/tokens': { response: TokenInfo[] }
  // revoke a token of yours; "current": the token of this request
  // (`share logout`). 404 {"error"} when no live token has that id.
  'DELETE /_api/tokens/<id>': { response: { revoked: string } }
  // admin: service tokens for agents and CI. POST makes one; the
  // token is in the response only. ?kind=service on GET lists all of them,
  // on DELETE revokes one of them.
  'POST /_api/tokens': { body: ServiceTokenCreate; response: ServiceTokenCreated }
  'GET /_api/tokens?kind=service': { response: ServiceTokenInfo[] }
  'DELETE /_api/tokens/<id>?kind=service': { response: { revoked: string } }
  // `share login`, no bearer token (RFC 8628 device flow). Open
  // verification_uri_complete, then poll /_device/token every `interval`
  // seconds until it returns the token.
  'POST /_device/code': { body: { name?: string }; response: DeviceStartResponse }
  // 400 with error authorization_pending (poll again), access_denied or
  // expired_token (start again); 200 with the token
  'POST /_device/token': { body: { device_code: string }; response: DeviceTokenResponse }
  // legacy switch of the public visibility. "on": visibility public, owner
  // only, 403 "public sharing is disabled" when the server flag is off.
  // "off": owner or admin; a public share becomes org, a private or org
  // share stays as it is. 404 when the slug does not exist; 501 on KV.
  'POST /_public/<slug>': { body: 'on' | 'off'; response: 'on\n' | 'off\n' }
  // admin: newest audit rows (?limit=1..1000, default 100)
  'GET /_audit': { query: { limit?: number }; response: Lines<AuditLine> }

  // JSON query API (D1+R2 store; 501 on KV). Bodies and responses are JSON;
  // errors are ApiError with the status. Collection slugs can contain "/"
  // (metareview/metabase-85416): the rest of the path is the slug.
  // collections, newest activity first; ?prefix= matches the slug start
  'GET /_api/collections': { query: { prefix?: string }; response: Collection[] }
  'GET /_api/collections/<slug>': { response: Collection }
  // create (owner = caller) or update (owner or admin)
  'PUT /_api/collections/<slug>': { body: CollectionUpdate; response: Collection }
  // Delete as owner/admin, or with service-token write scope and collection access.
  // Shares leave the collection and keep their files and versions. Missing: 404.
  // Service tokens lose access to shares without a collection.
  'DELETE /_api/collections/<slug>': { response: { deleted: string } }
  // shares with a live version, newest first. Without `collection`, a
  // non-admin sees only their own shares. Private and unlisted shares of
  // others are never in the list.
  'GET /_api/shares': { query: ShareQuery; response: ShareInfo[] }
  'GET /_api/shares/<slug>': { response: ShareInfo }
  // set attributes without a publish (owner or admin). visibility: the
  // owner sets any value (public only while PUBLIC_SHARING is on); admin
  // only changes public to org. listed: the owner only.
  'POST /_api/shares/<slug>': { body: ShareAttrs; response: ShareInfo }
  // every version, newest first, pending ones too
  'GET /_api/shares/<slug>/versions': { response: VersionInfo[] }
  // files of the live version, or of ?version=<n>
  'GET /_api/shares/<slug>/manifest': { query: { version?: number }; response: ShareManifest }
  // Comment threads of a share (D1+R2 store). Everyone who can read the
  // share reads its threads, starts a thread, replies, resolves and reopens.
  // Oldest thread first. ?path= gives the threads of one file ("" = the
  // threads on the whole share); ?open=1 leaves out resolved threads.
  'GET /_api/shares/<slug>/comments': { query: { path?: string; open?: '1' }; response: CommentThread[] }
  // a new thread, or with `parent` a reply. 400 on a bad body, path, version
  // or anchor, and when the share has COMMENT_LIMITS.perShare comments.
  'POST /_api/shares/<slug>/comments': { body: CommentCreate; response: Comment }
  // body: a new text, the author only. resolved: true resolves the thread,
  // false opens it again; thread roots only.
  'POST /_api/shares/<slug>/comments/<id>': { body: CommentUpdate; response: Comment }
  // the author, the owner of the share, or admin. A deleted thread root
  // stays in the list, without its text, while it has replies.
  'DELETE /_api/shares/<slug>/comments/<id>': { response: { deleted: string } }
  // The checkboxes that the readers of a share check together (D1+R2
  // store): task list items of markdown files and the HTML checkboxes with
  // a data-share-check attribute. Only the boxes that a reader changed;
  // the others have the state of the file. ?path= gives one file.
  'GET /_api/shares/<slug>/checks': { query: { path?: string }; response: Check[] }
  // Everyone who can read the share sets a box. 400 on a bad path or key,
  // and when the share has CHECK_LIMITS.perShare boxes.
  'POST /_api/shares/<slug>/checks': { body: CheckSet; response: Check }
}

export interface TokenInfo {
  id: string
  name: string
  // ms since the epoch
  created_at: number
  last_used_at: number | null
  expires_at: number | null
  revoked_at: number | null
}

export interface WhoAmI {
  kind: 'user' | 'service'
  // a service token: the owner of the shares it makes (ServiceTokenCreate)
  email: string
  admin: boolean
  // id of this token; null for the shared UPLOAD_TOKEN
  token: string | null
  // service tokens only
  agent?: string
  scopes?: string[]
}

// A service token acts as agent:<name>: it is the created_by of its
// versions, the author of its comments, and the owner of the shares it makes unless on_behalf_of names a
// person. It can only publish (/_blobs, /_publish), read and delete shares,
// read and write collections, and read and write comments, in scope, and
// GET /_api/whoami; other routes give 403. Comments: it reads the threads of
// a share it can read; it posts, edits its own, resolves and reopens with
// write scope on the share's collection; it deletes its own comments, and
// every comment of a share that it owns. Scopes:
// "read:<collection>" or "write:<collection>" (write implies read); a
// trailing "*" matches any rest, "write:metareview/*". A share is in scope
// when its collection is. "read:org" reads every share that is not private,
// with or without a collection, and lists them with GET /_api/shares
// without a collection.
export interface ServiceTokenCreate {
  name: string
  scopes: string[]
  on_behalf_of?: string | null
  // default and maximum 365
  expires_days?: number
}

export interface ServiceTokenCreated {
  id: string
  token: string
  name: string
  scopes: string[]
  on_behalf_of: string | null
}

export interface ServiceTokenInfo extends TokenInfo {
  // the admin who made it
  created_by: string
  scopes: string[]
  on_behalf_of: string | null
}

export interface DeviceStartResponse {
  device_code: string
  // XXXX-XXXX
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
  // the API (app host) and where share links point (content host)
  base_url: string
  content_url: string
}

export type DeviceTokenResponse =
  | { error: 'authorization_pending' | 'access_denied' | 'expired_token' }
  | { token: string; email: string; name: string }

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue }

// who can read a share. private: the owner only. org (the default): every
// signed-in user. public: also anonymous readers, only while the server
// flag PUBLIC_SHARING is on; with the flag off it reads as org.
export type Visibility = 'private' | 'org' | 'public'

// Free-form share attributes. Omitted fields stay as they are. A null
// collection or title clears it; a null meta value removes that key. A
// collection that does not exist is made, owned by the caller. Anyone can
// publish into any collection.
export interface ShareAttrs {
  title?: string | null
  collection?: string | null
  meta?: Record<string, JsonValue>
  // a service token sets private or org only
  visibility?: Visibility
  // false: the share is left out of lists, search and collections for
  // everyone but its owner; readers need the link. Default true.
  listed?: boolean
}

export interface PublishRequest extends ShareAttrs {
  files: { path: string; sha256: string; contentType?: string }[]
  message?: string
}

// A share of the old mb-shares store. Times are ms since the epoch.
export interface ImportRequest {
  owner: string
  // the uploader of the files (the version's created_by)
  createdBy: string
  createdAt: number // first upload
  updatedAt: number // last upload or finalize; the version's time
  files: { path: string; sha256: string; contentType?: string }[]
  // email -> view count and last view; merged with max()
  views?: Record<string, { n: number; last: number }>
}

// created: a new share; updated: a new version (other files); same: the
// live version has these files, only the views changed
export interface ImportResponse {
  slug: string
  result: 'created' | 'updated' | 'same'
  version: number
}

export interface FinalizeQuery {
  collection?: string
  title?: string
  visibility?: Visibility
  listed?: '1' | '0'
  meta?: string[] // "<key>=<value>"
}

export interface ApiError {
  error: string
}

export interface Collection {
  slug: string
  title: string | null
  owner: string
  meta: Record<string, JsonValue>
  shares: number // shares with a live version that the caller can read
  createdAt: number // ms since epoch
  updatedAt: number // last change or publish into it
}

export interface CollectionUpdate {
  title?: string | null
  meta?: Record<string, JsonValue> // replaces the collection's meta
}

// query string of GET /_api/shares
export interface ShareQuery {
  // a service token without read:org must give a collection in its scope
  collection?: string
  owner?: string
  // meta.<key>=<value>, repeatable, all must match. The value matches the
  // JSON value or its string form: meta.pr=85416 matches 85416 and "85416".
  [meta: `meta.${string}`]: string
  limit?: number // default 100, at most 1000
  before?: number // updatedAt of the last row of the previous page
}

export interface ShareInfo {
  slug: string
  title: string | null
  owner: string
  collection: string | null
  meta: Record<string, JsonValue>
  visibility: Visibility
  listed: boolean
  version: number // the live version
  fileCount: number
  totalBytes: number
  createdAt: number
  updatedAt: number
}

export interface VersionInfo {
  version: number
  state: 'pending' | 'complete'
  live: boolean
  createdBy: string
  createdAt: number
  fileCount: number
  totalBytes: number
  message: string | null
}

export interface ShareManifest {
  slug: string
  version: number
  files: { path: string; sha256: string; size: number; contentType: string | null }[]
}

// Where a thread is in the text of a rendered page. The reader's client
// finds the place again from these fields when the file changes.
export interface CommentAnchor {
  exact: string // the selected text
  prefix?: string // the text before it
  suffix?: string // the text after it
  start?: number // offset of `exact` in the text of the page
  heading?: string // the nearest heading above it
}

export interface Comment {
  id: string
  share: string
  path: string // a file of the share; "" = the whole share
  version: number // the version of the share the comment was written on
  parent: string | null // the thread root of a reply
  // an email, or agent:<name> for a service token
  author: string
  body: string // "" when deleted
  anchor: CommentAnchor | null // thread roots only
  createdAt: number // ms since epoch
  editedAt: number | null
  // thread roots only
  resolvedAt: number | null
  resolvedBy: string | null
  deleted: boolean
}

// a thread root with its replies, oldest first; deleted replies are left out
export interface CommentThread extends Comment {
  replies: Comment[]
}

export interface CommentCreate {
  body: string
  // a reply to this thread root; path, version and anchor are then refused
  parent?: string
  path?: string // default ""; else a file of `version`
  version?: number // default the live version; a complete version
  anchor?: CommentAnchor
}

// at least one field
export interface CommentUpdate {
  body?: string
  resolved?: boolean
}

export const COMMENT_LIMITS = {
  body: 10000, // characters
  exact: 1000,
  context: 300, // prefix, suffix and heading, each
  perShare: 2000, // comments of one share, deleted ones included
} as const

// The shared state of one checkbox of a share file. key: the text of a
// markdown task list item (with " #2", " #3" for a second and third item
// with the same text), or the data-share-check value of an HTML checkbox.
export interface Check {
  path: string
  key: string
  checked: boolean
  // the last reader that changed it: an email, or agent:<name>
  changedBy: string
  changedAt: number // ms since epoch
}

export interface CheckSet {
  path: string // a file of the live version
  key: string
  checked: boolean
}

export const CHECK_LIMITS = {
  key: 200, // characters
  perShare: 5000, // boxes of one share with a stored state
} as const

export interface PublishResponse {
  slug: string
  version: number
  url: string // the share on the content host; follows the live version
  versionUrl: string // this version only: <content>/<slug>@<version>/
}

// newline-separated values, each line ends with "\n"
export type Lines<_T> = string

// one line of GET /<slug>/_views: tab-separated email, view count, ISO time
// of the last view; newest first
export interface ViewLine {
  email: string
  count: number
  last: string
}

// one line of GET /_audit: tab-separated ISO time, actor email, action
// (visibility.private, visibility.org, visibility.public, share.listed,
// share.unlisted, share.rename, comment.delete,
// ...), share slug
export interface AuditLine {
  at: string
  actor: string
  action: string
  share: string
}

export function parseAudit(body: string): AuditLine[] {
  return parseLines(body).map((l) => {
    const [at, actor, action, share] = l.split('\t')
    return { at, actor, action, share }
  })
}

export function parseLines(body: string): string[] {
  return body.split('\n').filter(Boolean)
}

export function parseViews(body: string): ViewLine[] {
  return parseLines(body).map((l) => {
    const [email, count, last] = l.split('\t')
    return { email, count: Number(count), last }
  })
}

// encodeURIComponent per segment, "/" kept
export function filePathUrl(base: string, path: FilePath): string {
  return `${base.replace(/\/$/, '')}/${path.split('/').map(encodeURIComponent).join('/')}`
}
