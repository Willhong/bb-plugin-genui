// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiDirective } from "./UiDirective";

/** What render_ui stored, as get_ui returns it. */
const stored = vi.hoisted(() => new Map<string, { source: string; language: "ui" | "app" }>());
const rpc = vi.hoisted(() => ({
  call: async (_method: string, { id }: { id: string }) => {
    const found = stored.get(id);
    if (found === undefined) throw new Error(`UI ${id} not found`);
    return found;
  },
}));

// Only BB's runtime is replaced; compilation, Fence and the components are real.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposers: () => [],
  useSdk: () => ({}),
  useBbNavigate: () => ({}),
  useRpc: () => rpc,
  // jsdom has no element.animate.
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  Markdown: ({ content }: { content: string }) => <p>{content}</p>,
  experimental_Icon: () => <span aria-hidden="true" />,
}));
vi.mock("./useSuperseded", () => ({ useSuperseded: () => false, useReplyIndex: () => null }));

let container: HTMLDivElement;
let root: Root;
const message = { id: "orbit:assistant:1", threadId: "orbit", turnId: "turn", projectId: "project" };

async function render(...ids: string[]): Promise<void> {
  await act(async () => {
    root.render(ids.map((id) => <UiDirective key={id} attributes={{ id }} source={`::ui{id="${id}"}`} message={message} openWorkspaceFile={null} />));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  stored.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("a ::ui line in a reply", () => {
  it("draws each stored spec of the reply as its card", async () => {
    stored.set("aaaaaaaaaa", { source: 'Card("Latency", [Metric("p95", "12ms")])', language: "ui" });
    stored.set("bbbbbbbbbb", { source: 'Card("Errors", [Metric("Rate", "0.1%")])', language: "ui" });
    await render("aaaaaaaaaa", "bbbbbbbbbb");
    for (const text of ["Latency", "12ms", "Errors", "0.1%"]) expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain("::ui{");
  });

  it("runs a stored app in the sandboxed frame", async () => {
    stored.set("cccccccccc", { source: "<button>Start</button>", language: "app" });
    await render("cccccccccc");
    expect(container.querySelector('iframe[title="App"]')?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  });

  it("says so when nothing is stored under the id", async () => {
    await render("dddddddddd");
    expect(container.textContent).toContain("UI unavailable (UI dddddddddd not found)");
  });
});
