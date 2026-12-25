// Drops the pictures of deleted threads that the browser keeps
// (ui/imageStore.ts). Mounted once per window for as long as the app is open;
// draws nothing.
import { useCallback, useEffect, useRef } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { dropThread, keepPictures, savedThreads } from "./imageStore";

/** Thread ids BB takes in one question. */
const MAX_THREADS = 200;

export function SavedImages(): null {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const checking = useRef(false);
  const again = useRef(false);

  // Asks only about the threads with pictures here, not for BB's thread list.
  const check = useCallback(async () => {
    again.current = true;
    if (checking.current) return;
    checking.current = true;
    try {
      while (again.current) {
        again.current = false;
        const threadIds = await savedThreads();
        for (let index = 0; index < threadIds.length; index += MAX_THREADS) {
          const { deleted } = await rpc.call("deleted_threads", { threadIds: threadIds.slice(index, index + MAX_THREADS) });
          await Promise.all(deleted.map(dropThread));
        }
      }
    } catch {
      // BB couldn't say: nothing is taken for deleted, and the next connection asks again.
    } finally {
      checking.current = false;
    }
  }, [rpc]);

  useEffect(() => keepPictures(), []);
  // Deletions made while the app was closed or disconnected, here or on another device, were not heard.
  useEffect(() => {
    if (connection === "connected") void check();
  }, [connection, check]);
  useRealtime("thread-deleted", (payload) => {
    const threadId = (payload as { threadId?: unknown } | null)?.threadId;
    if (typeof threadId === "string") void dropThread(threadId);
    // Threads deleted along with it.
    void check();
  });
  return null;
}
