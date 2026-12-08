// Storage behind the routes. The routes see share files and share metadata
// only, never KV keys or D1 rows. Adapters: store/d1r2.ts (R2 blobs + D1
// metadata, versioned), store/kv.ts (the inherited KV layout, env.pub).
//
// Paths: a share file is "<slug>/<relative path>". A prefix is "<slug>/" or
// "<slug>/<subdir>/", always with the trailing slash.

export interface Manifest {
  files: string[] // relative paths, sorted
  t: number // last finalize, ms since epoch
  o: string // owner email
}

export interface ShareSummary {
  n: number // file count
  t: number // newest timestamp, 0 when unknown
  o?: string // owner email; undefined on legacy shares (= ADMIN_EMAIL)
  vis?: Visibility // D1+R2 only; undefined = 'org'
  unlisted?: true // D1+R2 only; see ShareAttrs.listed
  title?: string // D1+R2 only
  c?: string // collection; D1+R2 only
}

// one audit log row, newest first from audit()
export interface AuditEntry {
  at: number // ms since epoch
  actor: string
  action: string
  share: string | null
}

// the numbers of one owner on the activity page. Only live shares that
// are not private count. views and viewers leave out the owner's own
// views; comments leave out the owner's own comments and deleted ones.
export interface OwnerActivity {
  owner: string
  shares: number
  files: number // files of the live versions
  pushes: number // complete versions
  views: number
  viewers: number // distinct people who viewed
  comments: number
}

export interface Activity {
  owners: OwnerActivity[]
  // viewers: distinct people across all owners; publishers: distinct
  // people who published a version in the last 7 days
  totals: { shares: number; views: number; viewers: number; publishers: number }
}

import type {
  Check, CheckSet, Comment, CommentCreate, CommentThread, Collection, CollectionUpdate, ImportRequest, ImportResponse, ShareAttrs, ShareInfo, ShareManifest, VersionInfo, Visibility,
} from '../api-types'

export type { Check, CheckSet, Comment, CommentCreate, CommentThread, Collection, CollectionUpdate, ShareAttrs, ShareInfo, ShareManifest, VersionInfo, Visibility }

export const VISIBILITIES: readonly Visibility[] = ['private', 'org', 'public']

// who owns a share and who can read it
export interface Access {
  owner: string
  visibility: Visibility
}

// The read rule of every read path: a private share is for its owner only.
// viewer: the signed-in email, or null for an anonymous reader. Public
// shares need the PUBLIC_SHARING check of the caller as well.
export const canRead = (a: Access, viewer: string | null) => a.visibility !== 'private' || a.owner === viewer

// one file of a versioned publish (POST /_publish/<slug>)
export interface CommitFile {
  path: string // relative to the share
  sha256: string // hex; the blob must be uploaded first
  contentType?: string
}

// a request error the API answers with `status` and the message
export class StoreError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

// email -> view count and last view (ms)
export type ViewLog = Record<string, { n: number; last: number }>

export interface ShareStore {
  // file bodies, or null when the file does not exist
  getText(path: string): Promise<string | null>
  getBytes(path: string): Promise<ArrayBuffer | null>
  getStream(path: string): Promise<ReadableStream | null>
  // a value that changes when the bytes of the file change, or null when
  // the file does not exist. It must cost less than a read and a render:
  // the auto-refresh poll of each open page asks for it.
  fingerprint(path: string): Promise<string | null>
  putFile(path: string, body: ArrayBuffer, uploader: string): Promise<void>

  // owner of a slug, or null when nobody has claimed it
  owner(slug: string): Promise<string | null>
  claim(slug: string, owner: string): Promise<void>

  // heal (default true): rebuild a missing manifest from the stored files.
  // heal false is a cheap existence check for redirects.
  manifest(slug: string, opts?: { heal?: boolean }): Promise<Manifest | null>
  // record the files of a publish, written after the uploads by `by`.
  // attrs: QueryStore only, the caller refuses them on other stores.
  finalize(slug: string, files: string[], owner: string, by: string, attrs?: ShareAttrs): Promise<Manifest>
  // full paths of the files under a prefix, from the slug's manifest
  filesUnder(prefix: string): Promise<string[]>
  // every share, by slug
  shares(): Promise<Map<string, ShareSummary>>
  // remove the share, its files and its bookkeeping; returns the file count.
  // by: who deletes it, for the audit log (D1+R2)
  deleteShare(slug: string, by?: string): Promise<number>
  // rebuild every manifest and owner from the stored files; returns the
  // share count
  rebuildAll(): Promise<number>

  views(slug: string): Promise<ViewLog | null>
  recordView(slug: string, email: string): Promise<void>
  // publish count per email
  pushes(): Promise<Record<string, number>>
  countPush(who: string): Promise<void>

  // Versioned publish, D1+R2 only: blobs first, then one commit that makes
  // a new version live. Absent on the KV adapter.
  // shas the store does not have
  missingBlobs?(shas: string[]): Promise<string[]>
  putBlob?(sha: string, body: ArrayBuffer): Promise<void>
  // returns the new version number. owner: of a new share, default by
  commit?(slug: string, files: CommitFile[], by: string, message?: string, attrs?: ShareAttrs, owner?: string): Promise<number>

  // owner and visibility of the share that a top segment ("<slug>" or
  // "<slug>@<n>") reads; null when the share does not exist. The KV
  // adapter has no visibility: always null, every share reads as org.
  access(top: string): Promise<Access | null>
  audit?(limit: number): Promise<AuditEntry[]>

  // One share from the mb-shares KV export, D1+R2 only. by: the
  // admin who imports, for the audit log.
  importShare?(slug: string, r: ImportRequest, by: string): Promise<ImportResponse>
}

// filters of queryShares; all given ones must match
export interface ShareFilter {
  collection?: string
  owner?: string
  meta?: Record<string, string> // key -> JSON value or its string form
  // the reader: private shares of other owners are left out. null: an
  // anonymous reader, who gets no private share.
  viewer: string | null
  limit: number
  before?: number
}

// Collections, share attributes and JSON reads. D1+R2 only.
export interface QueryStore {
  // Collection.shares counts the shares that viewer can read. A
  // collection without a live org or public share is private: it is
  // left out (null) for every viewer but its owner and the owners of
  // shares in it.
  collections(prefix: string, viewer: string | null): Promise<Collection[]>
  collection(slug: string, viewer: string | null): Promise<Collection | null>
  // the collections of the viewer's own list: the ones the viewer owns
  // and the ones that hold a live share of the viewer, newest first
  collectionsFor(viewer: string): Promise<Collection[]>
  // owner of the collection, without the read check; for write checks
  // only, never shown to the writer
  collectionOwner(slug: string): Promise<string | null>
  putCollection(slug: string, update: CollectionUpdate, by: string): Promise<Collection>
  // Remove the collection and clear its shares' collection, with an audit entry.
  // Check access in the transaction; the caller checks service-token scope.
  // Return false when absent or access changed. Throw StoreError(400) for an invalid slug.
  deleteCollection(slug: string, by: string,
    access: { viewer: string; mode: 'owner' | 'readable' | 'admin' }): Promise<boolean>
  // attributes of a share without a publish
  setAttrs(slug: string, attrs: ShareAttrs, by: string): Promise<void>
  queryShares(filter: ShareFilter): Promise<ShareInfo[]>
  // null when the share has no live version
  share(slug: string): Promise<ShareInfo | null>
  versions(slug: string): Promise<VersionInfo[]>
  // live version when version is undefined; null when there is none
  shareManifest(slug: string, version?: number): Promise<ShareManifest | null>
  // the index page that the content host shows at /<slug>/ (INDEX_PAGES,
  // top level of the live version) of each slug that has one
  indexPages(slugs: string[]): Promise<Map<string, string>>

  // Web app. Full text search over slug, title, collection, owner,
  // file paths and metadata; every word is a prefix. Best match first.
  // Private shares of others than viewer are left out.
  search(q: string, owner: string | undefined, viewer: string | null, limit: number): Promise<ShareInfo[]>
  // bytes of a blob from a manifest, any version
  blobBytes(sha: string): Promise<ArrayBuffer | null>
  // new slug for the share with all its versions; audit logged
  rename(slug: string, to: string, by: string): Promise<void>
  // new owner; audit logged; the visibility stays. The caller checks the email.
  transfer(slug: string, to: string, by: string): Promise<void>

  // Comment threads. The caller checks who may do what; the store checks
  // the values. A missing comment or share is StoreError(404).
  // Threads oldest first. path: the threads of one file ('' = on the whole
  // share). open: only threads that are not resolved.
  comments(slug: string, filter?: { path?: string; open?: boolean }): Promise<CommentThread[]>
  // one comment, also a deleted one; null when the share has no such comment
  comment(slug: string, id: string): Promise<Comment | null>
  // a new thread, or a reply when c.parent names a thread root
  addComment(slug: string, c: CommentCreate, author: string): Promise<Comment>
  editComment(slug: string, id: string, body: string): Promise<Comment>
  // by: who resolves the thread; null opens it again. A deleted root is a
  // thread only while it has a live reply (the list shows it); else 404.
  resolveComment(slug: string, id: string, by: string | null): Promise<Comment>
  // removes the text and keeps the row; audit logged
  deleteComment(slug: string, id: string, by: string): Promise<void>
  // The shared state of checkboxes: the boxes that a reader changed, of
  // one file or of all files. A missing share is StoreError(404).
  checks(slug: string, path?: string): Promise<Check[]>
  // path: a file of the live version
  setCheck(slug: string, c: CheckSet, by: string): Promise<Check>
  // open threads per slug, for lists; slugs without one are left out
  openThreads(slugs: string[]): Promise<Map<string, number>>

  // numbers per owner for the activity page, most views first
  activity(now?: number): Promise<Activity>
}

// the files that the content host renders at /<slug>/, first match wins
export const INDEX_PAGES = ['index.md', 'index.html']

export function isQueryStore(s: ShareStore): s is ShareStore & QueryStore {
  return 'queryShares' in s
}

// "<slug>@<n>" as the top segment of a read path names version n of a
// share: /<slug>@3/report.html. Only complete versions are
// readable. Writes refuse such a slug, so it never names a share of its own.
const PINNED = /^(.+)@([1-9][0-9]{0,8})$/

export function pinned(top: string): { slug: string; version: number } | null {
  const m = PINNED.exec(top)
  return m ? { slug: m[1], version: Number(m[2]) } : null
}

// the share a top segment reads: "<slug>@<n>" -> "<slug>"
export const baseSlug = (top: string) => pinned(top)?.slug ?? top
