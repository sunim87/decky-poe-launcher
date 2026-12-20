import { expect, it, vi } from "vitest";

import { releaseIdleHeap } from "../game/idle-heap";

import type * as Inspector from "node:inspector/promises";

function localSession() {
  const post = vi.fn().mockResolvedValue({});
  const connect = vi.fn();
  const disconnect = vi.fn();
  const url = vi.fn<() => string | undefined>();
  const inspector = vi.fn(() => ({
    url,
    Session: class {
      connect = connect;
      post = post;
      disconnect = disconnect;
    },
  } as unknown as typeof Inspector));
  return { inspector, connect, post, disconnect, url };
}

it("only asks for one collection after window close, with no polling", async () => {
  const { inspector, connect, post, disconnect } = localSession();
  const job = releaseIdleHeap(() => true, inspector);
  expect(connect).not.toHaveBeenCalled();
  await job;
  expect(connect).toHaveBeenCalledOnce();
  expect(post.mock.calls).toEqual([["HeapProfiler.collectGarbage"]]);
  expect(disconnect).toHaveBeenCalledOnce();
});

it("skips collection when the UI is restored or a debugger is active", async () => {
  const { inspector, connect, url } = localSession();
  let sleeping = true;
  const job = releaseIdleHeap(() => sleeping, inspector);
  sleeping = false;
  await job;
  expect(inspector).not.toHaveBeenCalled();
  url.mockReturnValue("attached");
  await releaseIdleHeap(() => true, inspector);
  expect(connect).not.toHaveBeenCalled();
});

it("cleans up after rejected collection and tolerates missing V8 support", async () => {
  const { inspector, post, disconnect } = localSession();
  post.mockRejectedValueOnce(new Error("unsupported"));
  await releaseIdleHeap(() => true, inspector);
  expect(disconnect).toHaveBeenCalledOnce();
  await releaseIdleHeap(() => true, () => { throw new Error("missing"); });
});
