// @vitest-environment jsdom
// What a page opened later downloads of the pictures an earlier one showed,
// through the real load_image RPC over an in-memory workspace. The page's own
// cache is per block, so a block key not used before reads as a fresh page does.
import "fake-indexeddb/auto";
import { act, render, renderHook } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { savedThreads } from "./imageStore";
import { SavedImages } from "./SavedImages";
import { useImageLoader } from "./useLoadedData";

const { rpc, link } = vi.hoisted(() => ({
  rpc: { call: vi.fn() },
  /** The window's realtime link to BB. */
  link: { state: "connected", hear: null as ((payload: unknown) => void) | null },
}));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useRpc: () => rpc,
  useRealtimeConnectionState: () => link.state,
  useRealtime: (_channel: string, handler: (payload: unknown) => void) => {
    link.hear = handler;
  },
}));

const png = (fill: string) => Buffer.from(fill.repeat(30_000)).toString("base64");
const url = (content: string) => `data:image/png;base64,${content}`;

/** The workspace's files, by path. */
let files: Record<string, string> = {};
/** The files read and the characters sent back, per load_image call. */
let reads = 0;
let sent: number[] = [];
/** Threads BB deleted, and ones it leaves out of the list though they are there. */
let gone = new Set<string>();
let unlisted = new Set<string>();
/** Set, every question about threads fails with it. */
let unreachable: Error | null = null;
let questions: string[][] = [];
let host: ReturnType<typeof createFakePluginHost>;
let pages = 0;

/** Shows `src` of `threadId` on a page that has read nothing yet. */
async function show(src: string, threadId: string) {
  const { result } = renderHook(() => useImageLoader({ threadId }, `page ${++pages}`));
  const loader = result.current;
  const image = await act(() => loader(src));
  // Saving goes on after the picture shows.
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { image, loader };
}

const loads = () => rpc.call.mock.calls.filter(([method]) => method === "load_image");

let threads = 0;
let thread = "";

beforeEach(async () => {
  files = {};
  reads = 0;
  sent = [];
  gone = new Set();
  unlisted = new Set();
  unreachable = null;
  questions = [];
  thread = `thr_${++threads}`;
  host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        list: async ({ threadIds }: { threadIds: string[] }) => {
          questions.push(threadIds);
          if (unreachable !== null) throw unreachable;
          return threadIds.filter((id) => !gone.has(id) && !unlisted.has(id)).map((id) => ({ id }));
        },
        get: async ({ threadId }: { threadId: string }) => {
          if (gone.has(threadId)) throw Object.assign(new Error("thread not found"), { status: 404 });
          if (unreachable !== null) throw unreachable;
          return { id: threadId, deletedAt: null, environment: { id: "env", path: "/work", hostId: "host" } };
        },
        storageLocation: async () => ({ storageRootPath: "/storage", hostId: "host" }),
      },
      files: {
        read: async ({ path }: { path: string }) => {
          reads++;
          const content = files[path];
          if (content === undefined) throw Object.assign(new Error("missing"), { status: 404 });
          return { path, content, contentEncoding: "base64", sizeBytes: content.length, sha256: "x" };
        },
      },
    } as never,
  });
  await plugin(host.bb);
  rpc.call.mockReset();
  rpc.call.mockImplementation(async (method: string, input: unknown) => {
    const answer = await host.harness.callRpc(method, input);
    if (method === "load_image") sent.push(JSON.stringify(answer).length);
    return answer;
  });
  await openApp();
});

afterEach(() => closeApp());

let app: ReturnType<typeof render> | null = null;

/** Until what was started so far is answered and written. */
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 60)));

async function openApp(): Promise<void> {
  link.state = "connected";
  app = render(<SavedImages />);
  await settled();
}

function closeApp(): void {
  app?.unmount();
  app = null;
  link.hear = null;
}

async function connection(state: string): Promise<void> {
  link.state = state;
  app!.rerender(<SavedImages />);
  await settled();
}

/** Deletes a thread in BB; an open, connected window hears of it. */
async function deleteThread(id: string): Promise<void> {
  gone.add(id);
  const before = host.harness.realtimeSignals.length;
  await host.harness.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id }) });
  for (const { channel, payload } of host.harness.realtimeSignals.slice(before)) {
    expect(channel).toBe("thread-deleted");
    if (link.state === "connected") act(() => link.hear?.(payload));
  }
  await settled();
}

/** What the browser's database holds of a thread, in both of its stores. */
async function savedOf(id: string): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open("bb.genui.images", 1);
    request.onsuccess = () => resolve(request.result);
  });
  const found: string[] = [];
  for (const store of ["entries", "pictures"]) {
    const keys = await new Promise<IDBValidKey[]>((resolve) => {
      const request = db.transaction(store).objectStore(store).getAllKeys();
      request.onsuccess = () => resolve(request.result);
    });
    found.push(...keys.map(String).filter((key) => key.startsWith(`${id}|`)).map((key) => `${store}:${key.slice(id.length + 1)}`));
  }
  db.close();
  return found;
}

describe("a picture an earlier page showed", () => {
  it("is not downloaded again while its file is the same, and is still read by the backend", async () => {
    files["/work/shot.png"] = png("a");
    expect((await show("shot.png", thread)).image).toEqual({ ok: true, url: url(png("a")) });
    expect((await show("shot.png", thread)).image).toEqual({ ok: true, url: url(png("a")) });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBeGreaterThan(40_000);
    expect(sent[1]).toBeLessThan(100);
    expect(reads).toBe(2);
  });

  it("shows only once the backend has said it is unchanged", async () => {
    files["/work/shot.png"] = png("a");
    await show("shot.png", thread);
    rpc.call.mockImplementationOnce(() => new Promise(() => {}));
    const { result } = renderHook(() => useImageLoader({ threadId: thread }, `page ${++pages}`));
    const shown = vi.fn();
    void result.current("shot.png").then(shown);
    await vi.waitFor(() => expect(loads()).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shown).not.toHaveBeenCalled();
    expect(result.current.peek("shot.png")).toBeNull();
  });

  it("is the new one when its file was overwritten, then and on the page after", async () => {
    files["/work/shot.png"] = png("a");
    await show("shot.png", thread);
    files["/work/shot.png"] = png("b");
    expect((await show("shot.png", thread)).image).toEqual({ ok: true, url: url(png("b")) });
    expect((await show("shot.png", thread)).image).toEqual({ ok: true, url: url(png("b")) });
    expect(sent.map((chars) => chars > 40_000)).toEqual([true, true, false]);
  });

  it("is an error once its file is gone, and isn't kept", async () => {
    files["/work/shot.png"] = png("a");
    await show("shot.png", thread);
    delete files["/work/shot.png"];
    expect((await show("shot.png", thread)).image).toEqual({ ok: false, error: "file not found" });
    await show("shot.png", thread);
    expect(loads().map(([, input]) => (input as { known?: string }).known !== undefined)).toEqual([false, true, false]);
  });

  it("is an error once its thread is deleted", async () => {
    files["/work/shot.png"] = png("a");
    await show("shot.png", thread);
    gone.add(thread);
    // The backend remembers a thread's folders for 30 seconds.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
    expect((await show("shot.png", thread)).image).toEqual({ ok: false, error: "thread not found" });
    vi.restoreAllMocks();
  });

  it("is not used for another thread's file of the same name", async () => {
    files["/work/shot.png"] = png("a");
    await show("shot.png", thread);
    await show("shot.png", `${thread}_other`);
    expect(sent.every((chars) => chars > 40_000)).toBe(true);
  });

  it("is downloaded again after the browser couldn't decode it", async () => {
    files["/work/shot.png"] = png("a");
    const { loader } = await show("shot.png", thread);
    loader.forget("shot.png");
    await show("shot.png", thread);
    expect(sent.every((chars) => chars > 40_000)).toBe(true);
  });

  it("is downloaded after all when the saved copy went away while the backend checked", async () => {
    files["/work/shot.png"] = png("a");
    await show("shot.png", thread);
    const get = IDBObjectStore.prototype.get;
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, key) {
      return get.call(this, this.name === "pictures" ? "gone" : key);
    });
    expect((await show("shot.png", thread)).image).toEqual({ ok: true, url: url(png("a")) });
    expect(sent.map((chars) => chars > 40_000)).toEqual([true, false, true]);
    vi.restoreAllMocks();
  });
});

describe("the saved pictures of a deleted thread", () => {
  const both = (...paths: string[]) => [...paths.map((path) => `entries:${path}`), ...paths.map((path) => `pictures:${path}`)];
  let other = "";

  beforeEach(async () => {
    // Its id starts with the first one's, and it shows the same file.
    other = `${thread}2`;
    files["/work/shot.png"] = png("a");
    files["/work/more.png"] = png("b");
    await show("shot.png", thread);
    await show("more.png", thread);
    await show("shot.png", other);
    expect(await savedOf(thread)).toEqual(both("more.png", "shot.png"));
  });

  it("go at once while the app is open; another thread's stay, also of the same file", async () => {
    await deleteThread(thread);
    expect(await savedOf(thread)).toEqual([]);
    expect(await savedOf(other)).toEqual(both("shot.png"));
    sent = [];
    expect((await show("shot.png", other)).image).toEqual({ ok: true, url: url(png("a")) });
    expect(sent[0]).toBeLessThan(100);
  });

  it("go when the app opens next, without opening the thread, when it was deleted while the app was closed", async () => {
    closeApp();
    await deleteThread(thread);
    expect(await savedOf(thread)).toHaveLength(4);
    const calls = loads().length;
    questions = [];
    await openApp();
    expect(await savedOf(thread)).toEqual([]);
    expect(await savedOf(other)).toEqual(both("shot.png"));
    expect(loads()).toHaveLength(calls);
    // One question, about the threads with pictures here.
    expect(questions).toHaveLength(1);
    expect(questions[0]).toEqual(expect.arrayContaining([thread, other]));
  });

  it("go when the app connects again, when another device deleted it meanwhile", async () => {
    await connection("reconnecting");
    await deleteThread(thread);
    expect(await savedOf(thread)).toHaveLength(4);
    await connection("connected");
    expect(await savedOf(thread)).toEqual([]);
    expect(await savedOf(other)).toEqual(both("shot.png"));
  });

  it("stay while BB can't be asked, and go once it can", async () => {
    closeApp();
    gone.add(thread);
    unreachable = new Error("offline");
    await openApp();
    expect(await savedOf(thread)).toHaveLength(4);
    expect(await savedOf(other)).toHaveLength(2);
    unreachable = null;
    await connection("reconnecting");
    await connection("connected");
    expect(await savedOf(thread)).toEqual([]);
    expect(await savedOf(other)).toHaveLength(2);
  });

  it("stay when the server itself can't be reached", async () => {
    closeApp();
    rpc.call.mockRejectedValue(new TypeError("Failed to fetch"));
    await openApp();
    expect(await savedOf(thread)).toHaveLength(4);
  });

  it("stay when the thread is only archived or hidden, even if a list leaves it out", async () => {
    unlisted.add(thread);
    await connection("reconnecting");
    await connection("connected");
    expect(await savedOf(thread)).toHaveLength(4);
    unlisted.clear();
    unreachable = null;
    await host.harness.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: thread, archivedAt: 1 }) });
    await settled();
    expect(await savedOf(thread)).toHaveLength(4);
  });

  it("stay when a thread the list leaves out can't be asked about", async () => {
    unlisted.add(thread);
    host.harness.sdk.stub("threads.get", async () => {
      throw Object.assign(new Error("busy"), { status: 503 });
    });
    await connection("reconnecting");
    await connection("connected");
    expect(await savedOf(thread)).toHaveLength(4);
  });

  for (const heard of [true, false]) {
    it(`aren't saved again by a picture still arriving when it was deleted, ${heard ? "heard at once" : "heard of on reconnecting"}`, async () => {
      const late = `${thread}_late`;
      const answer = await host.harness.callRpc("load_image", { threadId: late, path: "shot.png" });
      let arrive = (_: unknown) => {};
      rpc.call.mockImplementationOnce(() => new Promise((resolve) => (arrive = resolve)));
      const { result } = renderHook(() => useImageLoader({ threadId: late }, `page ${++pages}`));
      const image = result.current("shot.png");
      await vi.waitFor(() => expect(rpc.call).toHaveBeenLastCalledWith("load_image", expect.objectContaining({ threadId: late })));
      if (!heard) await connection("reconnecting");
      await deleteThread(late);
      if (!heard) await connection("connected");
      arrive(answer);
      expect(await image).toEqual({ ok: true, url: url(png("a")) });
      await settled();
      expect(await savedOf(late)).toEqual([]);
      closeApp();
      await openApp();
      expect(await savedOf(late)).toEqual([]);
    });
  }

  it("aren't kept at all where nothing would drop them", async () => {
    closeApp();
    const later = `${thread}_later`;
    await show("shot.png", later);
    expect(await savedOf(later)).toEqual([]);
    expect(await savedThreads()).not.toContain(later);
  });
});
