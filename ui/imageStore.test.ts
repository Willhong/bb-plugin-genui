import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ImageStore from "./imageStore";

let store: typeof ImageStore;

/** The store as a newly opened page has it. */
async function newPage(): Promise<void> {
  vi.resetModules();
  store = await import("./imageStore");
  store.keepPictures();
}

/** Until what was started so far is written. */
const written = () => new Promise((resolve) => setTimeout(resolve, 30));

/** A picture taking `mb` of the limit, without holding that many characters in every test. */
const picture = (mb: number) => "x".repeat(Math.round(mb * 1024 * 1024));

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  await newPage();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the saved pictures", () => {
  it("are there on the next page, by key and hash", async () => {
    store.savePicture("a", "1", "data:a");
    await written();
    await newPage();
    expect(await store.savedHash("a")).toBe("1");
    expect(await store.savedPicture("a", "1")).toBe("data:a");
    expect(await store.savedPicture("a", "2")).toBeNull();
    expect(await store.savedHash("b")).toBeNull();
    store.dropPicture("a");
    expect(await store.savedHash("a")).toBeNull();
  });

  it("stay within the limit, the least recently shown dropped first", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    for (const [index, key] of ["a", "b", "c"].entries()) {
      clock.mockReturnValue(now + index);
      store.savePicture(key, "1", picture(3.3));
      await written();
    }
    // Shown again two hours later: "b" is now the one unused longest.
    clock.mockReturnValue(now + 2 * 60 * 60 * 1000);
    store.touchPicture("a");
    await written();
    store.savePicture("d", "1", picture(3.3));
    await written();
    expect(await Promise.all(["a", "b", "c", "d"].map((key) => store.savedHash(key)))).toEqual(["1", null, "1", "1"]);
    expect(await store.savedPicture("b", "1")).toBeNull();
  });

  it("go when they weren't shown for a day, also without saving another", async () => {
    store.savePicture("a", "1", "data:a");
    await written();
    const later = Date.now() + store.MAX_UNUSED_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    store.savePicture("b", "1", "data:b");
    await written();
    expect(await store.savedHash("a")).toBeNull();
    expect(await store.savedHash("b")).toBe("1");
    vi.spyOn(Date, "now").mockReturnValue(later + store.MAX_UNUSED_MS + 1);
    await store.savedThreads();
    expect(await store.savedHash("b")).toBeNull();
    expect(await store.savedPicture("b", "1")).toBeNull();
  });
});

describe("two tabs at once", () => {
  it("stay within the limit together, and neither shows a picture under another's hash", async () => {
    const first = store;
    await newPage();
    const second = store;
    for (const [index, key] of ["a", "b", "c", "d", "e", "f"].entries()) (index % 2 === 0 ? first : second).savePicture(key, "1", picture(3));
    first.savePicture("same", "1", "data:old");
    second.savePicture("same", "2", "data:new");
    await vi.waitFor(async () => expect(await first.savedHash("same")).toBe("2"));
    expect(await first.savedPicture("same", "1")).toBeNull();
    expect(await first.savedPicture("same", "2")).toBe("data:new");
    const left = (await Promise.all(["a", "b", "c", "d", "e", "f"].map((key) => first.savedHash(key)))).filter((hash) => hash !== null);
    expect(left).toHaveLength(3);
  });

  it("both go on after one of them, or the browser, deletes the database", async () => {
    const first = store;
    await newPage();
    first.savePicture("a", "1", "data:a");
    await written();
    expect(await store.savedHash("a")).toBe("1");
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("bb.genui.images");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    expect(await first.savedHash("a")).toBeNull();
    expect(await store.savedPicture("a", "1")).toBeNull();
    first.savePicture("b", "1", "data:b");
    await written();
    expect(await store.savedHash("b")).toBe("1");
  });
});

describe("without a usable database", () => {
  it("answers that nothing is saved when there is none or it refuses to open", async () => {
    vi.stubGlobal("indexedDB", undefined);
    store.savePicture("a", "1", "data:a");
    store.dropPicture("a");
    store.touchPicture("a");
    expect(await store.savedHash("a")).toBeNull();
    expect(await store.savedPicture("a", "1")).toBeNull();
  });

  it("asks a database that doesn't answer once, not for every picture", async () => {
    const open = vi.fn(() => ({}));
    vi.stubGlobal("indexedDB", { open });
    vi.useFakeTimers();
    const first = store.savedHash("a");
    await vi.advanceTimersByTimeAsync(store.ANSWER_MS);
    expect(await first).toBeNull();
    // Answered at once: no timer has to pass.
    expect(await store.savedHash("b")).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("doesn't wait longer than its limit for a slow one, and uses it again once it answers", async () => {
    store.savePicture("a", "1", "data:a");
    await written();
    await newPage();
    const { open } = IDBFactory.prototype;
    vi.spyOn(IDBFactory.prototype, "open").mockImplementation(function (this: IDBFactory, ...args) {
      const slow = {} as IDBOpenDBRequest;
      setTimeout(() => {
        const request = open.apply(this, args);
        request.onsuccess = (event) => {
          Object.defineProperty(slow, "result", { value: request.result });
          slow.onsuccess?.(event);
        };
      }, store.ANSWER_MS + 300);
      return slow;
    });
    const asked = performance.now();
    expect(await store.savedHash("a")).toBeNull();
    expect(performance.now() - asked).toBeLessThan(store.ANSWER_MS + 250);
    expect(store.savedHash("a")).toBeNull();
    await vi.waitFor(async () => expect(await store.savedHash("a")).toBe("1"), 2000);
  });

  it("gives back the space it took when the disk is full, and stops saving", async () => {
    store.savePicture("a", "1", "data:a");
    await written();
    const { put: write } = IDBObjectStore.prototype;
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value, key) {
      const request = write.call(this, value, key);
      // How a browser out of space ends a transaction.
      if (this.name === "pictures") {
        Object.defineProperty(this.transaction, "error", { value: new DOMException("full", "QuotaExceededError") });
        this.transaction.abort();
      }
      return request;
    });
    store.savePicture("b", "1", "data:b");
    await written();
    expect(await store.savedHash("a")).toBeNull();
    put.mockClear();
    store.savePicture("c", "1", "data:c");
    await written();
    expect(put).not.toHaveBeenCalled();
  });
});
