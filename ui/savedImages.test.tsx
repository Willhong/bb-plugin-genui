// @vitest-environment jsdom
// What a page opened later downloads of the pictures an earlier one showed,
// through the real load_image RPC over an in-memory workspace. The page's own
// cache is per block, so a block key not used before reads as a fresh page does.
import "fake-indexeddb/auto";
import { act, renderHook } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { useImageLoader } from "./useLoadedData";

const { rpc } = vi.hoisted(() => ({ rpc: { call: vi.fn() } }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useRpc: () => rpc,
}));

const png = (fill: string) => Buffer.from(fill.repeat(30_000)).toString("base64");
const url = (content: string) => `data:image/png;base64,${content}`;

/** The workspace's files, by path. */
let files: Record<string, string> = {};
/** The files read and the characters sent back, per load_image call. */
let reads = 0;
let sent: number[] = [];
let threadDeleted = false;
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

let threads = 0;
let thread = "";

beforeEach(async () => {
  files = {};
  reads = 0;
  sent = [];
  threadDeleted = false;
  thread = `thr_${++threads}`;
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async () => {
          if (threadDeleted) throw new Error("thread not found");
          return { id: thread, environment: { id: "env", path: "/work", hostId: "host" } };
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
    sent.push(JSON.stringify(answer).length);
    return answer;
  });
});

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
    await vi.waitFor(() => expect(rpc.call).toHaveBeenCalledTimes(2));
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
    expect(rpc.call.mock.calls.map(([, input]) => (input as { known?: string }).known !== undefined)).toEqual([false, true, false]);
  });

  it("is an error once its thread is deleted", async () => {
    files["/work/shot.png"] = png("a");
    await show("shot.png", thread);
    threadDeleted = true;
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
