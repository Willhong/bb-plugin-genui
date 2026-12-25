import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ImageStore from "./imageStore";

let store: typeof ImageStore;

/** The store as a newly opened page has it. */
async function newPage(): Promise<void> {
  vi.resetModules();
  store = await import("./imageStore");
}

/** Until what was started so far is written. */
const written = () => new Promise((resolve) => setTimeout(resolve, 30));

/** A picture taking `mb` of the limit, without holding that many characters in every test. */
const picture = (mb: number) => "x".repeat(mb * 1024 * 1024);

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
      store.savePicture(key, "1", picture(33));
      await written();
    }
    // Shown again two hours later: "b" is now the one unused longest.
    clock.mockReturnValue(now + 2 * 60 * 60 * 1000);
    store.touchPicture("a");
    await written();
    store.savePicture("d", "1", picture(33));
    await written();
    expect(await Promise.all(["a", "b", "c", "d"].map((key) => store.savedHash(key)))).toEqual(["1", null, "1", "1"]);
    expect(await store.savedPicture("b", "1")).toBeNull();
  });

  it("go when they weren't shown for a month", async () => {
    store.savePicture("a", "1", "data:a");
    await written();
    const later = Date.now() + store.MAX_UNUSED_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    store.savePicture("b", "1", "data:b");
    await written();
    expect(await store.savedHash("a")).toBeNull();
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
