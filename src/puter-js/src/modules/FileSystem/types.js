// Shapes shared across the `puter.fs` operations. JSDoc-only; no runtime exports.

/** @typedef {import('../FSItem.js').FSItem} FSItem */
/**
 * @template [T=unknown]
 * @typedef {import('../../lib/types.js').RequestCallbacks<T>} RequestCallbacks
 */

/**
 * Storage space information for the current user, in bytes.
 *
 * @typedef {Object} SpaceInfo
 * @property {number} capacity Total storage capacity available to the user, in bytes.
 * @property {number} used Amount of storage space used by the user, in bytes.
 * @property {number} [versions] How much of `used` is earlier versions of files, in bytes. Only
 * included where versions are kept.
 */

/**
 * @typedef {Object} CopyOptionsOwn
 * @property {string} [source] Path to the file or directory to copy. Required when passing options as
 * the only argument.
 * @property {string} [destination] Path to the destination. Required when passing options as the only
 * argument.
 * @property {boolean} [overwrite] Whether to overwrite the destination file or directory if it already
 * exists. Defaults to `false`.
 * @property {string} [newName] The new name to use for the copied file or directory. Defaults to
 * `undefined`.
 * @property {boolean} [dedupeName] Whether to deduplicate the file or directory name if it already
 * exists. Defaults to `false`.
 */

/**
 * Options for the `copy` operation.
 *
 * @typedef {CopyOptionsOwn & RequestCallbacks<FSItem>} CopyOptions
 */

/**
 * @typedef {Object} MoveOptionsOwn
 * @property {string} [source] Path to the file or directory to move. Required when passing options as
 * the only argument.
 * @property {string} [destination] Path to the destination. Required when passing options as the only
 * argument.
 * @property {boolean} [overwrite] Whether to overwrite the destination file or directory if it already
 * exists. Defaults to `false`.
 * @property {string} [newName] The new name to use for the moved file or directory. Defaults to
 * `undefined`.
 * @property {boolean} [createMissingParents] Whether to create missing parent directories. Defaults to
 * `false`.
 * @property {Record<string, unknown>} [newMetadata]
 * @property {string} [excludeSocketID]
 * @property {string} [original_client_socket_id]
 */

/**
 * Options for the `move` operation.
 *
 * @typedef {MoveOptionsOwn & RequestCallbacks<FSItem>} MoveOptions
 */

/**
 * @typedef {Object} MkdirOptionsOwn
 * @property {string} [path] The directory path to create if not specified via function parameter.
 * @property {boolean} [overwrite] Whether to overwrite the directory if it already exists. Defaults to
 * `false`.
 * @property {boolean} [dedupeName] Whether to deduplicate the directory name if it already exists.
 * Defaults to `false`.
 * @property {boolean} [rename]
 * @property {boolean} [createMissingParents] Whether to create missing parent directories. Defaults to
 * `false`.
 * @property {boolean} [recursive]
 * @property {string} [shortcutTo]
 */

/**
 * Options for the `mkdir` operation.
 *
 * @typedef {MkdirOptionsOwn & RequestCallbacks<FSItem>} MkdirOptions
 */

/**
 * @typedef {Object} DeleteOptionsOwn
 * @property {string | string[]} [paths] A single path or array of paths to delete. Required when
 * passing options as the only argument.
 * @property {boolean} [recursive] Whether to delete the directory recursively. Defaults to `true`.
 * @property {boolean} [descendantsOnly] Whether to delete only the descendants of the directory and not
 * the directory itself. Defaults to `false`.
 */

/**
 * Options for the `delete` operation.
 *
 * @typedef {DeleteOptionsOwn & RequestCallbacks<void>} DeleteOptions
 */

/**
 * @typedef {Object} ReadOptionsOwn
 * @property {string} [path] Path to the file to read. Required when passing options as the only
 * argument.
 * @property {number} [offset] The offset to start reading from.
 * @property {number} [byte_count] The number of bytes to read from the offset. Required if `offset` is
 * provided.
 * @property {string} [version] Version `id` from `listVersions()`, to read that version instead of
 * the current content. Needs write access.
 */

/**
 * Options for the `read` operation.
 *
 * @typedef {ReadOptionsOwn & RequestCallbacks<Blob>} ReadOptions
 */

/**
 * @typedef {Object} ReaddirOptionsOwn
 * @property {string} [path] The path to the directory to read. Required when passing options as the
 * only argument.
 * @property {string} [uid] The UID of the directory to read.
 * @property {boolean} [no_thumbs]
 * @property {boolean} [no_assocs]
 * @property {'strong' | 'eventual'} [consistency]
 * @property {number} [limit] Maximum number of entries to return.
 * @property {number} [offset] Skips the given number of entries. Prefer `cursor` for paging through
 * large directories.
 * @property {string | null} [cursor] Opaque continuation cursor from a previous page.
 * @property {boolean} [includeTotal] Include a `total` count of every entry across all pages.
 * @property {'name' | 'modified' | 'type' | 'size'} [sortBy] Sort field. Default is `name`. With
 * `recursive`, a `name` sort orders by full path.
 * @property {'asc' | 'desc'} [sortOrder] Sort direction. Default is `asc`.
 * @property {boolean} [recursive] Whether to also list the contents of subdirectories. Defaults to
 * `false`.
 * @property {number} [depth] How many levels to descend when `recursive` is `true`. Defaults to
 * `10`, which is also the maximum; larger values are clamped to `10`.
 * @property {boolean} [customMetadata] Add `customMetadata` to each item you can read. With `limit`
 * or `offset`, pass `cursor` too, `null` for the first page. Defaults to `false`.
 */

/**
 * Options for the `readdir` operation.
 *
 * @typedef {ReaddirOptionsOwn & RequestCallbacks<FSItemRead[]>} ReaddirOptions
 */

/**
 * @typedef {Object} RenameOptionsOwn
 * @property {string} [uid] The UID of the file or directory to rename. Can be used instead of `path`.
 * @property {string} [path] Path to the file or directory to rename. Required when passing options as
 * the only argument.
 * @property {string} [newName] The new name for the file or directory. Required when passing options as
 * the only argument.
 * @property {string} [excludeSocketID]
 * @property {string} [original_client_socket_id]
 */

/**
 * Options for the `rename` operation.
 *
 * @typedef {RenameOptionsOwn & RequestCallbacks<FSItem>} RenameOptions
 */

/**
 * @typedef {Object} StatOptionsOwn
 * @property {string} [path] Path to the file or directory. Required when passing options as the only
 * argument.
 * @property {string} [uid] The UID of the file or directory. Can be used instead of `path`.
 * @property {'strong' | 'eventual'} [consistency]
 * @property {boolean} [returnSubdomains] Whether to return subdomain information. Defaults to `false`.
 * @property {boolean} [returnWorkers] Whether to return the workers attached to the item. Workers are
 * served alongside subdomains, so this is an alias of `returnSubdomains` — setting either one returns
 * both. Defaults to `false`.
 * @property {boolean} [returnPermissions] Whether to return permission information. Defaults to `false`.
 * @property {boolean} [returnVersions] Whether to return version information. Defaults to `false`.
 * @property {boolean} [returnSize] Whether to return size information. Defaults to `false`.
 * @property {boolean} [returnShares] Whether to return who the item is shared with, as a `shares`
 * array on the result. Empty unless you can manage the item. Defaults to `false`.
 * @property {boolean} [customMetadata] Add `customMetadata` to the result if you can read the item.
 * Defaults to `false`.
 */

/**
 * Options for the `stat` operation.
 *
 * @typedef {StatOptionsOwn & RequestCallbacks<FSItemRead>} StatOptions
 */

/**
 * What `stat()` and `readdir()` return: an item plus the sharing state only
 * those two report. `is_shared` is null for items the caller does not own.
 *
 * @typedef {FSItem & { is_shared?: boolean | null, customMetadata?: Record<string, MetadataValue> }} FSItemRead
 */

/**
 * A file or folder as `search()` and `restoreVersion()` return it: a plain
 * object, without the `FSItem` methods.
 *
 * @typedef {Object} FSItemInfo
 * @property {string} id
 * @property {string} uid
 * @property {string} uuid
 * @property {string} name
 * @property {string} path
 * @property {string} dirname
 * @property {string} dirpath
 * @property {string | null} parent_id
 * @property {string | null} parent_uid
 * @property {boolean} is_dir
 * @property {number} is_shortcut
 * @property {string | number | null} shortcut_to
 * @property {number} is_symlink
 * @property {string | null} symlink_path
 * @property {number | null} size In bytes.
 * @property {number} modified Unix time in seconds.
 * @property {number | null} created
 * @property {number | null} accessed
 * @property {string | null} [type] MIME type.
 * @property {boolean} [writable]
 * @property {boolean | null} [is_public]
 * @property {boolean | null} [is_shared] Null for items the caller does not own.
 * @property {boolean} [is_empty] Folders only.
 * @property {boolean} [immutable]
 * @property {string | null} [thumbnail]
 * @property {string | null} [metadata]
 * @property {string | null} [layout]
 * @property {Record<string, unknown>[]} [subdomains]
 * @property {Record<string, unknown>[]} [workers]
 * @property {boolean} [has_website]
 * @property {Record<string, unknown>[]} [suggested_apps]
 * @property {Record<string, unknown> | null} [associated_app]
 * @property {string} [appdata_app]
 * @property {Record<string, MetadataValue>} [customMetadata] Set when asked for.
 */

/**
 * A `stat()` result with `returnShares` set.
 *
 * @typedef {FSItemRead & { shares: Share[] }} FSItemWithShares
 */

/**
 * @typedef {Object} ThumbnailGeneratorContext
 * @property {(file: File) => Promise<string | undefined>} defaultGenerator Built-in browser image generator.
 * @property {AbortSignal} [signal] Aborted when upload preparation is cancelled.
 */

/**
 * @typedef {(file: File, context: ThumbnailGeneratorContext) => string | undefined | Promise<string | undefined>} ThumbnailGenerator
 */

/**
 * @typedef {Object} UploadOptionsOwn
 * @property {boolean} [generateThumbnails] Generate browser image thumbnails before uploading. Defaults to `false`.
 * @property {ThumbnailGenerator} [thumbnailGenerator] Overrides image generation; return `undefined` to skip.
 * @property {string} [thumbnail] Thumbnail data URL or URL, used when no generated thumbnail is returned.
 * @property {boolean} [overwrite] Whether to overwrite the destination file if it already exists.
 * Defaults to `false`.
 * @property {boolean} [dedupeName] Whether to deduplicate the file name if it already exists. Defaults
 * to `true`. Ignored when `overwrite` is `true`.
 * @property {string} [name]
 * @property {boolean} [parsedDataTransferItems]
 * @property {boolean} [createFileParent]
 * @property {boolean} [createMissingAncestors]
 * @property {boolean} [createMissingParents] Whether to create missing parent directories. Defaults to
 * `false`.
 * @property {string} [shortcutTo]
 * @property {string} [appUID]
 * @property {boolean} [strict]
 * @property {(operationId: string, xhr: XMLHttpRequest) => void} [init]
 * @property {() => void} [start]
 * @property {(operationId: string, progress: number) => void} [progress]
 * @property {(operationId: string) => void} [abort]
 */

/**
 * Options for the `upload` operation.
 *
 * @typedef {UploadOptionsOwn & RequestCallbacks<FSItem | FSItem[]>} UploadOptions
 */

/**
 * One operation's outcome inside a failed upload: either a failed operation
 * (`error: true`, with its own `status`, `message`, and `code`) or the
 * `FSItem` a successful operation produced.
 *
 * @typedef {{ error: true, status?: number, message?: string, code?: string, [key: string]: unknown }
 *     | FSItem} UploadOperationResult
 */

/**
 * The rejection value of `upload()` when the batch request itself completed
 * but one or more of its operations failed.
 *
 * @typedef {Object} UploadBatchError
 * @property {string} message
 * @property {'batch_upload_failed' | 'batch_upload_partially_failed' | 'batch_upload_no_results'} code
 * `batch_upload_failed` when nothing was written, `batch_upload_partially_failed` when only some
 * operations failed, and `batch_upload_no_results` when the server reported success without saying what
 * it wrote.
 * @property {number} status
 * @property {UploadOperationResult[]} results Every operation's result, in the order the operations
 * were sent.
 * @property {UploadOperationResult[]} failedItems Just the operations that failed.
 * @property {number} failedCount
 * @property {number} totalCount
 */

/**
 * @typedef {Object} WriteOptionsOwn
 * @property {boolean} [overwrite] Whether to overwrite the file if it already exists. Defaults to
 * `true`.
 * @property {boolean} [dedupeName] Whether to deduplicate the file name if it already exists. Defaults
 * to `false`.
 * @property {boolean} [createMissingParents] Whether to create missing parent directories. Defaults to
 * `false`.
 * @property {boolean} [createMissingAncestors]
 * @property {(operationId: string, xhr: XMLHttpRequest) => void} [init]
 * @property {() => void} [start]
 * @property {(operationId: string, progress: number) => void} [progress]
 * @property {(operationId: string) => void} [abort]
 */

/**
 * Options for the `write` operation.
 *
 * @typedef {WriteOptionsOwn & RequestCallbacks<FSItem>} WriteOptions
 */

/**
 * What `sign()` resolves to.
 *
 * @template [T=Record<string, unknown>]
 * @typedef {Object} SignResult
 * @property {string} token
 * @property {T | T[]} items
 */

/**
 * Everything `upload()` accepts as its items argument.
 *
 * @typedef {DataTransferItemList
 *     | DataTransferItem
 *     | FileList
 *     | File[]
 *     | Blob[]
 *     | Blob
 *     | File
 *     | string
 *     | unknown[]} UploadItems
 */

/**
 * How much access a share grants. Stronger modes imply the weaker ones, so
 * `write` also allows reading, and `manage` — the strongest — allows
 * everything `write` does plus re-sharing the item with other people.
 *
 * `upload` is none of these. It is for a link to a directory with
 * `requireAccount: false`, through which people add files and see nothing.
 *
 * @typedef {'see' | 'list' | 'read' | 'write' | 'manage' | 'upload'} ShareMode
 */

/**
 * Who a share is for. Give an `email` or a `username`; a bare string is read
 * as an email when it contains `@` and a username otherwise.
 *
 * A team is named by `team` (uid) or `teamHandle`, never as a bare
 * string -- that spelling already means an email or a username. `{ anyone:
 * true }` is anyone with the link: every signed-in account that can name the
 * item, at `read` or `write`. Only the item's owner may set it, and only on a
 * paid plan; the link stops working while the owner has none. With
 * `requireAccount: false` it works without an account, at `read` or `upload`.
 *
 * @typedef {string | { email?: string, username?: string, team?: string, teamHandle?: string, anyone?: true, requireAccount?: boolean }} ShareRecipient
 */

/**
 * One live share.
 *
 * @typedef {Object} Share
 * @property {string} uid Identifier for this share.
 * @property {ShareMode} mode Access the recipient has.
 * @property {string} path Path of the shared item.
 * @property {string} entryUid UID of the shared item.
 * @property {boolean} isDir Whether the shared item is a directory.
 * @property {string | null} name The item's name. Not set by `getShares()`,
 * which describes access to an item the caller already named.
 * @property {string | null} type The item's content type, or `'folder'`. Only
 * set by the listings, `listShared()` and `listSharedByMe()`.
 * @property {string | null} thumbnail URL of the item's thumbnail, if it has
 * one. Only set by the listings, `listShared()` and `listSharedByMe()`.
 * @property {string | null} owner Username of the item's owner. Only set by
 * the listings, `listShared()` and `listSharedByMe()`.
 * @property {string | null} issuer Username of whoever granted it.
 * @property {string | null} holder Username of whoever received it. Null for a
 * team share (see `holderTeam`) and for a link share (see `anyone`), neither
 * of which has an individual holder.
 * @property {{ uid: string, name: string | null, handle: string | null }} [holderTeam]
 * The team this was shared with, when it was shared with one.
 * @property {boolean} [anyone] True when this is the item's "anyone with the
 * link" share: every signed-in account that names the item gets `mode`, while
 * the owner's plan covers link sharing.
 * @property {boolean} [requireAccount] `false` on a link that opens without an account. Left out on
 * other shares.
 * @property {string | null} [expiresAt] When a no-account link stops working, as an ISO 8601 date, or
 * `null` for never.
 * @property {string} [url] The address of a no-account link. Only the item's owner gets it.
 * @property {string | null} [title] What an upload link shows as its title. This and the next five are
 * only set on a link with `mode: 'upload'`.
 * @property {number} [maxFileSize] Largest file an upload link takes, in bytes.
 * @property {number} [maxFiles] How many files an upload link takes.
 * @property {number} [maxTotalSize] How much an upload link takes in all, in bytes.
 * @property {{ files: number, bytes: number }} [received] What an upload link has taken so far.
 * @property {'publishedSite' | 'publicFolder' | 'sharedWithAnyone'} [pausedBecause] Why an upload
 * link takes nothing for now. Its directory can be seen by people the owner didn't name.
 * @property {string | null} [inheritedFrom] Shared ancestor this access comes from, if any.
 * @property {string | null} [issuedByApp] UID of the app that asked for this
 * share, or `null` when a person made it directly.
 * @property {boolean} [pending] True when the recipient's email has no
 * confirmed account yet. The share is recorded but grants nothing until they
 * create an account with that address and confirm it.
 * @property {string | null} [recipientEmail] Address a pending share was sent
 * to. Only set when `pending`.
 * @property {number} modified Last-modified time of the item, unix seconds.
 * @property {number | null} size Size of the item in bytes; null for a directory.
 * @property {boolean} [isNew] Whether the call created access that did not exist
 * before. Set by `share()` only; a listing leaves it undefined.
 */

/**
 * @typedef {Object} ShareOptionsOwn
 * @property {string} [path] Item to share. Relative paths resolve against the
 * app's root directory.
 * @property {string} [uid] Item to share, by UID. Use instead of `path`.
 * @property {string[]} [paths] Several items to share in one call.
 * @property {ShareRecipient | ShareRecipient[]} [recipient] Who to share with.
 * @property {ShareRecipient | ShareRecipient[]} [recipients] Alias for
 * `recipient`.
 * @property {ShareMode} [mode] Access to grant. Defaults to `'read'`.
 * @property {Date | string | number | null} [expiresAt] When a no-account link stops working, as a
 * `Date`, ISO 8601 string, or epoch milliseconds, at most 366 days ahead. Left out, a link keeps the
 * expiry it has, and `null` removes it. Only for `requireAccount: false`.
 * @property {boolean} [rotate] Give a no-account link a new address, ending the old one. Only for
 * `requireAccount: false`.
 * @property {string | null} [title] What an upload link shows as its title, up to 100 characters. This
 * and the next three are only for `mode: 'upload'`. Left out, a link keeps what it has.
 * @property {number} [maxFileSize] Largest file an upload link takes, in bytes.
 * @property {number} [maxFiles] How many files an upload link takes.
 * @property {number} [maxTotalSize] How much an upload link takes in all, in bytes.
 */

/**
 * @typedef {ShareOptionsOwn & RequestCallbacks<Share[]>} ShareOptions
 */

/**
 * @typedef {Object} UnshareOptionsOwn
 * @property {string} [path] Item to stop sharing.
 * @property {string} [uid] Item to stop sharing, by UID.
 * @property {string[]} [paths] Several items to stop sharing in one call.
 * @property {ShareRecipient | ShareRecipient[]} [recipient] Who to withdraw
 * access from. Pass yourself to leave a share someone else granted you.
 * @property {ShareRecipient | ShareRecipient[]} [recipients] Alias for
 * `recipient`.
 * @property {'read' | 'write' | 'upload'} [mode] Which link to end, with
 * `{ anyone: true }`: `'upload'` for the one that adds files, any other for the
 * one that opens the item. Left out, both end.
 */

/**
 * One recipient/item pair an unshare call was refused for.
 *
 * @typedef {Object} UnshareFailure
 * @property {string} recipient The recipient as the call named it: a
 * username, an email, a team's uid or handle, or `'anyone'`.
 * @property {string} [path] The item's absolute path, when the call named
 * it by path. A relative path comes back resolved against the app's root
 * directory, and a leading `~` as the user's home directory.
 * @property {string} [uid] The item's UID as the call passed it, when the
 * call named it by UID.
 * @property {string} message Why the pair was refused.
 * @property {string} code The refusal's code; `unshare_failed` when the
 * server named none.
 */

/**
 * @typedef {Object} UnshareResult
 * @property {number} revoked How many grants were removed.
 * @property {UnshareFailure[]} failed The pairs that were refused; empty when
 * none were.
 */

/**
 * The rejection value of `unshare()` when every pair was refused. A request
 * that failed as a whole rejects with its own error, which has no `failed`.
 *
 * @typedef {Object} UnshareError
 * @property {string} message Why the first refused pair that names a code
 * other than `user_does_not_exist` or `subject_does_not_exist` was refused.
 * @property {string} code That pair's code.
 * @property {UnshareFailure[]} failed Every refused pair.
 */

/**
 * @typedef {UnshareOptionsOwn & RequestCallbacks<UnshareResult>} UnshareOptions
 */

/**
 * @typedef {Object} ListSharedOptionsOwn
 * @property {number} [limit] Maximum shares per page.
 * @property {string} [cursor] Continuation token from a previous page.
 * @property {boolean} [includeTotal] Include the total count in the response.
 */

/**
 * @typedef {ListSharedOptionsOwn & RequestCallbacks<SharePage>} ListSharedOptions
 */

/**
 * @typedef {Object} ListSharedByMeOptionsOwn
 * @property {string} [appUid] Narrow to the shares one app issued in your
 * name, or `'none'` for the ones you made yourself.
 */

/**
 * @typedef {ListSharedOptionsOwn & ListSharedByMeOptionsOwn &
 * RequestCallbacks<SharePage>} ListSharedByMeOptions
 */

/**
 * A page of shares. `cursor` is present only while more pages remain, so
 * iterate until it is absent rather than counting items.
 *
 * @typedef {Object} SharePage
 * @property {Share[]} items
 * @property {string} [cursor]
 * @property {number} [total]
 */

/**
 * @typedef {Object} GetSharesOptionsOwn
 * @property {string} [path] Item to inspect.
 * @property {string} [uid] Item to inspect, by UID.
 */

/**
 * @typedef {GetSharesOptionsOwn & RequestCallbacks<Share[]>} GetSharesOptions
 */

/**
 * @typedef {Object} GetShareLinkOptionsOwn
 * @property {string} [path] The file. Required when passing options as the only argument, unless
 * `uid` is given.
 * @property {string} [uid] The file, by UID. Can be used instead of `path`.
 * @property {string} [appName] Name of the app the link is for. Defaults to the app the code
 * runs in.
 */

/**
 * @typedef {GetShareLinkOptionsOwn & RequestCallbacks<string>} GetShareLinkOptions
 */

/** @typedef {string | number | boolean | string[]} MetadataValue */

/**
 * The fields to change, by name. `null` clears a field. An array field also
 * takes `{ add, remove }`, which edits the current list.
 *
 * @typedef {Record<string, MetadataValue | null | { add?: string[], remove?: string[] }>} MetadataChanges
 */

/**
 * @typedef {Object} FileMetadata
 * @property {Record<string, MetadataValue>} values Field values, by name.
 * @property {string[]} embedded Names of the values that come from the file itself.
 */

/**
 * What `setMetadata()` did to one item.
 *
 * @typedef {{ path: string, uid: string, values: Record<string, MetadataValue> }} SetMetadataResult
 */

/**
 * One item of a `setMetadata()` call on several.
 *
 * A failed item that couldn't be found or written to carries only the `path` or
 * `uid` it was named by. One whose change was refused carries both.
 *
 * @typedef {SetMetadataResult | { path?: string, uid?: string, error: { code: string, message: string } }} SetMetadataItem
 */

/**
 * @typedef {Object} SetMetadataOptionsOwn
 * @property {MetadataChanges} changes The fields to change.
 */

/**
 * One file, by `path` or `uid`.
 *
 * @typedef {SetMetadataOptionsOwn & ({ path: string } | { uid: string })
 *   & RequestCallbacks<SetMetadataResult>} SetMetadataOneOptions
 */

/**
 * Several files. `paths` and `uids` are aliases for an array `path` and `uid`.
 *
 * @typedef {SetMetadataOptionsOwn & ({ path: string[] } | { paths: string[] } | { uid: string[] } | { uids: string[] })
 *   & RequestCallbacks<SetMetadataItem[]>} SetMetadataManyOptions
 */

/** @typedef {SetMetadataOneOptions | SetMetadataManyOptions} SetMetadataOptions */

/**
 * @typedef {{ path?: string, uid?: string } & RequestCallbacks<FileMetadata>} GetMetadataOptions
 */

/**
 * @typedef {{ path?: string, uid?: string } & RequestCallbacks<{ queued: boolean }>} ScanMetadataOptions
 */

/** @typedef {string | number | boolean} SearchScalar */

/**
 * One `where` condition: a value to equal, an array for any of, `{ all }` for
 * every one of, or `{ from, to }` for an inclusive range of numbers or dates.
 *
 * @typedef {SearchScalar | SearchScalar[] | { all: SearchScalar[] } | { from?: number | string, to?: number | string }} SearchCondition
 */

/**
 * @typedef {Object} SearchOptionsOwn
 * @property {string} [query] Words that must all match. A word of three letters or more matches
 * anywhere inside a word, a shorter one at its start. Only the first 20 count.
 * @property {string} [path] Folder to search in, including its subfolders. Without it an app only
 * gets a name search of its own data folder.
 * @property {Record<string, SearchCondition>} [where] Conditions by metadata field, or `name`,
 * `kind`, `modified`, `size` or `isDir`.
 * @property {'modified' | 'name' | 'size'} [sortBy] Defaults to `modified`.
 * @property {'asc' | 'desc'} [sortOrder] Defaults to `asc` for `name`, else `desc`.
 * @property {number} [limit] Items per page. Defaults to 50, at most 200.
 * @property {string | null} [cursor] `cursor` of the previous page.
 * @property {boolean} [includeTotal] Include a `total` count of all matches.
 * @property {boolean} [customMetadata] Add `customMetadata` to each item.
 */

/**
 * @typedef {SearchOptionsOwn & RequestCallbacks<SearchPage>} SearchOptions
 */

/**
 * @typedef {Object} SearchPage
 * @property {FSItemInfo[]} items
 * @property {string} [cursor] Present while more pages remain.
 * @property {number} [total] Present when `includeTotal` was set and counting didn't take too long.
 * @property {boolean} [indexing] `true` while the index is still being built, so results may be
 * missing.
 * @property {boolean} [sharesOmitted] `true` when more is shared with the user than one search looks
 * in, so results may be missing.
 */

/**
 * @typedef {Object} SearchCountsOptionsOwn
 * @property {string} [query] As for `search()`.
 * @property {string} [path] As for `search()`. An app has to pass it.
 * @property {Record<string, SearchCondition>} [where] As for `search()`.
 * @property {string[]} [fields] Up to 10 metadata fields, or `kind`, to count the values of. Left
 * out, the ones worth filtering the matches by.
 */

/**
 * @typedef {SearchCountsOptionsOwn & RequestCallbacks<SearchCounts>} SearchCountsOptions
 */

/**
 * @typedef {Object} SearchFieldCounts
 * @property {string} name
 * @property {'number' | 'date' | 'boolean' | 'list' | 'text'} type
 * @property {{ value: string, count: number }[]} [values] The most common first, at most 50. Numbers
 * and dates come without.
 */

/**
 * @typedef {Object} SearchCounts
 * @property {number} [total] Number of matches. Left out when counting it took too long.
 * @property {SearchFieldCounts[]} fields A field is left out when counting it took too long.
 * @property {boolean} [indexing] `true` while the index is still being built, so counts may be low.
 * @property {boolean} [sharesOmitted] `true` when more is shared with the user than one search looks
 * in, so counts may be low.
 */

/**
 * @typedef {Object} FileVersion
 * @property {string} id Pass to `read()` or `restoreVersion()`.
 * @property {number} modified When this version was written, as a Unix time in seconds.
 * @property {number} size Size in bytes.
 * @property {boolean} isCurrent Whether this is the file's current content.
 * @property {{ username: string } | null} user Who wrote it, or `null` when unknown.
 * @property {boolean} archived Whether it's in archive storage, where it can't be read.
 */

/**
 * @typedef {Object} VersionPage
 * @property {FileVersion[]} items Newest first.
 * @property {string} [cursor] Present while more pages remain.
 */

/**
 * @typedef {Object} ListVersionsOptionsOwn
 * @property {string} [path] The file.
 * @property {string} [uid] The file, by UID.
 * @property {number} [limit] Versions per page. Defaults to 50, at most 200.
 * @property {string | null} [cursor] `cursor` of the previous page.
 */

/**
 * @typedef {ListVersionsOptionsOwn & RequestCallbacks<VersionPage>} ListVersionsOptions
 */

/**
 * @typedef {{ path?: string, uid?: string, version: string } & RequestCallbacks<FSItemInfo>} RestoreVersionOptions
 */

export {};
