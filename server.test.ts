import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin from "./server";

describe("the plugin's settings", () => {
  it("lists Animations, on by default, beside Web lookups", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);
    expect(host.harness.registrations.settingsDescriptors).toMatchObject({
      animations: { type: "boolean", label: "Animations", default: true },
      webLookups: { type: "boolean", label: "Web lookups", default: true },
    });
  });
});

describe("the instruction sections", () => {
  const context = (parentThreadId: string | null) => ({
    pluginMetadata: {},
    thread: { id: parentThreadId === null ? "thr_person" : "thr_worker", title: null, parentThreadId, sourceThreadId: null },
    project: { id: "proj", kind: "personal" as const, name: "Personal", gitRemoteUrl: null },
    environment: { id: "env", name: null, path: null, branchName: null, workspaceProvisionType: null },
    host: { id: "h", name: "mac" },
    provider: { id: "claude-code", model: "m", capabilities: { supportsNativeUserQuestion: false } },
    origin: { kind: null, pluginId: null },
  });

  it("go to a thread a person reads: render_ui's reference and the rules; ui_examples adds none", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);
    const resolved = await host.harness.resolveAgentConfiguration(context(null));
    expect(resolved.tools.map((tool) => [tool.name, tool.instructions === null ? null : tool.instructions.split("\n")[0]])).toEqual([
      ["render_ui", "# Inline UI reference"],
      ["ui_examples", null],
    ]);
    expect(resolved.instructions?.split("\n")[0]).toBe("# Inline UI");
    // The code-work lines live in the rules now, not in a contributed section.
    expect(host.harness.registrations.instructionProvider).toBeNull();
  });

  it("skip a thread another agent spawned", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);
    const resolved = await host.harness.resolveAgentConfiguration(context("thr_parent"));
    expect(resolved.tools).toEqual([]);
    expect(resolved.instructions).toBeNull();
  });
});

function unwrapToolResult(result: unknown): { text: string; isError: boolean } {
  if (typeof result === "string") return { text: result, isError: false };
  const obj = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  const first = obj.content?.[0];
  return { text: first?.type === "text" ? (first.text ?? "") : "", isError: Boolean(obj.isError) };
}

describe("render_ui", () => {
  it("validates, stores, and returns a ::ui directive that get_ui and render_markdown resolve", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);

    const spec = 'Card("Status", [Metric("Latency", "12ms", tone: "good")])';
    const { text, isError } = unwrapToolResult(await host.harness.callAgentTool("render_ui", { spec }, { threadId: "thr_test" }));
    expect(isError).toBe(false);
    const match = /^::ui\{id="([a-z0-9]{10})"\}/m.exec(text);
    expect(match).not.toBeNull();
    const id = match![1]!;

    const stored = await host.bb.storage.kv.get(`ui:${id}`);
    expect(stored).toEqual({ source: spec, language: "ui" });

    expect(await host.harness.callRpc("get_ui", { id })).toEqual({ source: spec, language: "ui" });

    const md = await host.harness.callRpc("render_markdown", {
      threadId: "thr_test",
      text: `Summary:\n\n::ui{id="${id}"}\n\nDone.`,
    }) as { markdown: string };
    expect(md.markdown).toContain("**Status**");
    expect(md.markdown).toContain("Latency **12ms**");
    expect(md.markdown).not.toContain("::ui{");
  });

  it("rejects broken specs in-turn without storing a directive", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);

    const { text, isError } = unwrapToolResult(
      await host.harness.callAgentTool("render_ui", { spec: 'Card("Broken", [Text($missing)])' }, { threadId: "thr_test" }),
    );
    expect(isError).toBe(true);
    expect(text).toContain("unknown state `$missing`");
  });

  it("publishes sandboxed HTML apps with language: app", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);

    const html = "<title>Demo</title><main>Hello</main>";
    const { text, isError } = unwrapToolResult(await host.harness.callAgentTool("render_ui", { spec: html }, { threadId: "thr_test" }));
    expect(isError).toBe(false);
    const id = /^::ui\{id="([a-z0-9]{10})"\}/m.exec(text)?.[1];
    expect(id).toBeDefined();

    expect(await host.harness.callRpc("get_ui", { id })).toEqual({ source: html, language: "app" });
  });
});
