// Pictures a thread's blocks showed, kept in the browser (IndexedDB) with the
// hash the backend gave them. A page opened later asks the backend whether
// the file still has that hash and downloads it only when it doesn't, so what
// shows is always the file as it is now: a saved picture is never shown
// before the backend, which checks the thread and the path as for any read,
// has said so. Without IndexedDB (private windows, a full disk, a database
// that doesn't answer) pictures are downloaded each time.
//
// A deleted thread's pictures go with it: ui/SavedImages.tsx, mounted while
// the app is open, hears of deletions and asks about the threads kept here
// whenever the app connects. Nothing is saved while it isn't mounted.

const DATABASE = "bb.genui.images";
/** `{ hash, chars, used }` by image key (`<thread id>|<path>`), apart from the pictures so they can be listed without reading them. */
const ENTRIES = "entries";
/** `{ hash, dataUrl }` by image key. */
const PICTURES = "pictures";

/**
 * The data URL characters kept (a byte each on disk); the least recently shown
 * go first. In three weeks of recorded app starts every picture opened again
 * was within 7 hours, and more room than this kept only 2 more of 22.
 */
export const MAX_SAVED_CHARS = 10 * 1024 * 1024;
/** Pictures not shown for this long go too. */
export const MAX_UNUSED_MS = 24 * 60 * 60 * 1000;
/** How stale a picture's `used` may get before showing it again writes a new one. */
const TOUCH_MS = 60 * 60 * 1000;
/** A database that hasn't answered by then is left aside until it does. */
export const ANSWER_MS = 1000;

interface Entry {
  readonly hash: string;
  readonly chars: number;
  readonly used: number;
}

interface Picture {
  readonly hash: string;
  readonly dataUrl: string;
}

let opened: Promise<IDBDatabase> | null = null;
/** A request took longer than ANSWER_MS and hasn't settled yet. */
let stalled = false;
/** The browser refused a write for lack of space: nothing more is saved in this page. */
let full = false;
/** Something is there to drop the pictures of deleted threads (`keepPictures`). */
let kept = false;
/** Threads whose pictures this page read, saved or still arriving. */
const shown = new Set<string>();
/** Threads known to be deleted: a picture of theirs still arriving isn't saved. */
const deleted = new Set<string>();

const threadOf = (key: string) => key.slice(0, key.indexOf("|"));
/** Every key of a thread: ids hold no "|". */
const keysOf = (threadId: string) => IDBKeyRange.bound(`${threadId}|`, `${threadId}|\uffff`);

function open(): Promise<IDBDatabase> {
  if (opened !== null) return opened;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(ENTRIES);
      request.result.createObjectStore(PICTURES);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const release = () => {
        if (opened === opening) opened = null;
      };
      // The browser closed it (its storage cleared, a phone's web view suspended): open it again next time.
      db.onclose = release;
      db.onversionchange = () => {
        db.close();
        release();
      };
      resolve(db);
    };
  });
  opened = opening;
  return opening;
}

/** Runs `work` in one transaction; resolves with what it `give`s once the transaction is complete. */
async function transact<T>(
  mode: IDBTransactionMode,
  stores: readonly string[],
  none: T,
  work: (transaction: IDBTransaction, give: (value: T) => void) => void,
): Promise<T> {
  const db = await open();
  let transaction: IDBTransaction;
  try {
    transaction = db.transaction([...stores], mode);
  } catch (cause) {
    // The connection was lost without a close event.
    opened = null;
    throw cause;
  }
  return new Promise<T>((resolve, reject) => {
    let given = none;
    transaction.oncomplete = () => resolve(given);
    transaction.onabort = () => reject(transaction.error);
    work(transaction, (value) => {
      given = value;
    });
  });
}

/** `none` when the database fails, or takes so long that downloading the picture is the better answer. */
async function answer<T>(none: T, ask: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const asked = ask().catch(() => none);
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      stalled = true;
      void asked.then(() => {
        stalled = false;
      });
      resolve(none);
    }, ANSWER_MS);
  });
  const value = await Promise.race([asked, late]);
  clearTimeout(timer);
  return value;
}

function available(): boolean {
  try {
    return !stalled && typeof indexedDB !== "undefined";
  } catch {
    // Refused to this page (cookies and site data blocked).
    return false;
  }
}

/** The hash of the picture saved as `key`, null when there is none; null at once, not a promise, without a usable database. */
export function savedHash(key: string): Promise<string | null> | null {
  if (!kept || !available()) return null;
  shown.add(threadOf(key));
  return answer<string | null>(null, () =>
    transact<string | null>("readonly", [ENTRIES], null, (transaction, give) => {
      const request: IDBRequest<Entry | undefined> = transaction.objectStore(ENTRIES).get(key);
      request.onsuccess = () => give(request.result?.hash ?? null);
    }),
  );
}

/** The picture saved as `key`, if it is still the one with `hash` (another tab may have saved a newer one). */
export function savedPicture(key: string, hash: string): Promise<string | null> {
  return answer<string | null>(null, () =>
    transact<string | null>("readonly", [PICTURES], null, (transaction, give) => {
      const request: IDBRequest<Picture | undefined> = transaction.objectStore(PICTURES).get(key);
      request.onsuccess = () => give(request.result?.hash === hash ? request.result.dataUrl : null);
    }),
  );
}

/** Notes that the picture saved as `key` was shown, so it is kept longer than ones that weren't. */
export function touchPicture(key: string): void {
  void transact<void>("readwrite", [ENTRIES], undefined, (transaction) => {
    const entries = transaction.objectStore(ENTRIES);
    const request: IDBRequest<Entry | undefined> = entries.get(key);
    request.onsuccess = () => {
      const entry = request.result;
      if (entry !== undefined && Date.now() - entry.used > TOUCH_MS) entries.put({ ...entry, used: Date.now() }, key);
    };
  }).catch(() => {});
}

/** Saves a picture as `key`, dropping the least recently shown ones over the limit. */
export function savePicture(key: string, hash: string, dataUrl: string): void {
  if (!kept || full || dataUrl.length > MAX_SAVED_CHARS || deleted.has(threadOf(key))) return;
  void transact<void>("readwrite", [ENTRIES, PICTURES], undefined, (transaction) => {
    const entries = transaction.objectStore(ENTRIES);
    const pictures = transaction.objectStore(PICTURES);
    const keys = entries.getAllKeys();
    const values: IDBRequest<Entry[]> = entries.getAll();
    values.onsuccess = () => {
      const now = Date.now();
      const others = values.result
        .map((entry, index) => ({ key: keys.result[index]!, entry }))
        .filter((other) => other.key !== key)
        .sort((a, b) => a.entry.used - b.entry.used);
      let chars = others.reduce((sum, { entry }) => sum + entry.chars, dataUrl.length);
      for (const other of others) {
        if (chars <= MAX_SAVED_CHARS && now - other.entry.used <= MAX_UNUSED_MS) break;
        entries.delete(other.key);
        pictures.delete(other.key);
        chars -= other.entry.chars;
      }
      entries.put({ hash, chars: dataUrl.length, used: now } satisfies Entry, key);
      pictures.put({ hash, dataUrl } satisfies Picture, key);
    };
  }).catch((cause: unknown) => {
    // Out of space, which BB's own storage shares: give back what this took.
    if (!(cause instanceof DOMException) || cause.name !== "QuotaExceededError") return;
    full = true;
    return transact<void>("readwrite", [ENTRIES, PICTURES], undefined, (transaction) => {
      transaction.objectStore(ENTRIES).clear();
      transaction.objectStore(PICTURES).clear();
    }).catch(() => {});
  });
}

/** Drops the picture saved as `key`: its file can't be read any more, or the browser couldn't decode it. */
export function dropPicture(key: string): void {
  void transact<void>("readwrite", [ENTRIES, PICTURES], undefined, (transaction) => {
    transaction.objectStore(ENTRIES).delete(key);
    transaction.objectStore(PICTURES).delete(key);
  }).catch(() => {});
}

/** Saves pictures from now on, until the returned release: whoever calls it drops those of deleted threads. */
export function keepPictures(): () => void {
  kept = true;
  return () => {
    kept = false;
  };
}

/** The threads with a saved picture or one that may be saved yet; drops the pictures not shown for too long. */
export async function savedThreads(): Promise<string[]> {
  if (!available()) return [];
  const saved = await transact<string[]>("readwrite", [ENTRIES, PICTURES], [], (transaction, give) => {
    const entries = transaction.objectStore(ENTRIES);
    const keys = entries.getAllKeys();
    const values: IDBRequest<Entry[]> = entries.getAll();
    values.onsuccess = () => {
      const now = Date.now();
      const current: string[] = [];
      for (const [index, entry] of values.result.entries()) {
        const key = keys.result[index]!;
        if (now - entry.used > MAX_UNUSED_MS) {
          entries.delete(key);
          transaction.objectStore(PICTURES).delete(key);
        } else current.push(threadOf(String(key)));
      }
      give(current);
    };
  }).catch(() => []);
  return [...new Set([...saved, ...shown])];
}

/** Drops every picture of a deleted thread, and doesn't save the ones still arriving. */
export async function dropThread(threadId: string): Promise<void> {
  deleted.add(threadId);
  shown.delete(threadId);
  try {
    if (typeof indexedDB === "undefined") return;
    await transact<void>("readwrite", [ENTRIES, PICTURES], undefined, (transaction) => {
      transaction.objectStore(ENTRIES).delete(keysOf(threadId));
      transaction.objectStore(PICTURES).delete(keysOf(threadId));
    });
  } catch {
    // Still listed, so dropped, the next time the app connects.
  }
}
