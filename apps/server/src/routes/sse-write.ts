/**
 * Shared SSE frame writer (audit H-2): backpressure-safe, leak-free.
 *
 * - Refuses writes to destroyed/ended sockets.
 * - When the kernel buffer is full, awaits drain; on resolution BOTH the
 *   drain listener and the close/error escape listeners are removed, so
 *   every backpressured frame leaves `request.raw` listener counts
 *   unchanged (the leak the audit caught: `close` listeners accumulating
 *   one per slow frame).
 */

type WritableLike = import("node:http").ServerResponse & {
  destroyed?: boolean;
  writableEnded?: boolean;
  write(chunk: string): boolean;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
};

type CloseSource = import("node:http").IncomingMessage & {
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
};

export async function writeSseFrame(
  replyRaw: WritableLike,
  requestRaw: CloseSource,
  closed: () => boolean,
  seq: number,
  type: string,
  at: string,
  payload: unknown,
): Promise<void> {
  if (closed() || replyRaw.destroyed || replyRaw.writableEnded) return;
  const frame = `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, at, payload })}\n\n`;
  if (replyRaw.write(frame)) return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      replyRaw.off("drain", done);
      requestRaw.off("close", done);
      replyRaw.off("error", done);
      resolve();
    };
    replyRaw.once("drain", done);
    requestRaw.once("close", done);
    replyRaw.once("error", done);
  });
}

/** SSE keepalive lifetime cap (audit H-2): 30 min at a 5 s tick. */
export const MAX_SSE_TICKS = 360;
