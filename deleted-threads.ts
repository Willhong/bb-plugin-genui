// Which threads are gone, for the pages that keep pictures of them
// (ui/SavedImages.tsx). Says so only of a thread BB itself says is deleted or
// unknown: an archived or hidden one is there, and a failed question throws.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export async function deletedThreads(bb: BbPluginApi, threadIds: readonly string[]): Promise<string[]> {
  if (threadIds.length === 0) return [];
  const listed = await bb.sdk.threads.list({ threadIds, includeHidden: true, limit: threadIds.length });
  const there = new Set(listed.map((thread) => thread.id));
  const missing = [...new Set(threadIds)].filter((threadId) => !there.has(threadId));
  // Few: asked one by one, so nothing the list leaves out for another reason counts as deleted.
  const gone = await Promise.all(missing.map((threadId) => isDeleted(bb, threadId)));
  return missing.filter((_, index) => gone[index]);
}

async function isDeleted(bb: BbPluginApi, threadId: string): Promise<boolean> {
  try {
    return (await bb.sdk.threads.get({ threadId })).deletedAt !== null;
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && "status" in cause && cause.status === 404) return true;
    throw cause;
  }
}
