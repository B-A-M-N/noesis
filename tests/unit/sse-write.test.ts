import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { writeSseFrame } from "../../apps/server/src/routes/sse-write.js";

type Fake = {
  reply: {
    writeCalls: number;
    destroyed: boolean;
    writableEnded: boolean;
    write(chunk: string): boolean;
    once(event: string, listener: () => void): unknown;
    off(event: string, listener: () => void): unknown;
    emit(event: string): boolean;
    listenerCount(event: string): number;
  };
  req: {
    once(event: string, listener: () => void): unknown;
    off(event: string, listener: () => void): unknown;
    emit(event: string): boolean;
    listenerCount(event: string): number;
  };
};

/** Minimal reply/request stand-ins with controllable write() results. */
function fakes(writeReturns: boolean[]): Fake {
  const replyEmitter = new EventEmitter();
  const reqEmitter = new EventEmitter();
  let calls = 0;
  const reply = {
    writeCalls: 0,
    destroyed: false,
    writableEnded: false,
    write(_chunk: string): boolean {
      reply.writeCalls += 1;
      return writeReturns[calls++] ?? true;
    },
    once: (e: string, l: () => void) => replyEmitter.once(e, l),
    off: (e: string, l: () => void) => replyEmitter.off(e, l),
    emit: (e: string) => replyEmitter.emit(e),
    listenerCount: (e: string) => replyEmitter.listenerCount(e),
  };
  const req = {
    once: (e: string, l: () => void) => reqEmitter.once(e, l),
    off: (e: string, l: () => void) => reqEmitter.off(e, l),
    emit: (e: string) => reqEmitter.emit(e),
    listenerCount: (e: string) => reqEmitter.listenerCount(e),
  };
  return { reply: reply as Fake["reply"], req: req as Fake["req"] };
}

describe("writeSseFrame (H-2 regression)", () => {
  it("refuses to write to destroyed sockets", async () => {
    const { reply, req } = fakes([]);
    reply.destroyed = true;
    await writeSseFrame(reply as never, req as never, () => false, 1, "test", "now", {});
    expect(reply.writeCalls).toBe(0);
  });

  it("refuses to write to ended sockets", async () => {
    const { reply, req } = fakes([]);
    reply.writableEnded = true;
    await writeSseFrame(reply as never, req as never, () => false, 1, "test", "now", {});
    expect(reply.writeCalls).toBe(0);
  });

  it("backpressured frames do not leak listeners after drain", async () => {
    const { reply, req } = fakes(Array.from({ length: 25 }, () => false));
    // 25 consecutive backpressured frames; each awaits drain. Emit drain
    // after registering: queue each frame, then release them in order.
    const pending: Array<Promise<void>> = [];
    for (let i = 1; i <= 25; i++) {
      const p = writeSseFrame(reply as never, req as never, () => false, i, "test", "now", { i });
      // A microtask gap lets the frame register its listeners first.
      void Promise.resolve().then(() => reply.emit("drain"));
      pending.push(p);
    }
    await Promise.all(pending);
    expect(req.listenerCount("close")).toBe(0);
    expect(reply.listenerCount("drain")).toBe(0);
    expect(reply.listenerCount("error")).toBe(0);
  });

  it("resolves a hung frame when the request closes mid-backpressure", async () => {
    const { reply, req } = fakes([false]);
    const p = writeSseFrame(reply as never, req as never, () => false, 1, "test", "now", {});
    void Promise.resolve().then(() => req.emit("close"));
    await expect(p).resolves.toBeUndefined();
    expect(req.listenerCount("close")).toBe(0);
  });

  it("skips frames once closed() reports true", async () => {
    const { reply, req } = fakes([]);
    await writeSseFrame(reply as never, req as never, () => true, 1, "test", "now", {});
    expect(reply.listenerCount("drain")).toBe(0);
    expect(reply.writeCalls).toBe(0);
  });
});
