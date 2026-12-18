import { describe, it, expect } from "vitest";
import { fitTransform, viewportToSource, zoomAtPoint, clampSourceBox, boxFromPoints } from "../../apps/web/src/components/images/geometry.js";
import { OpenAiImagesAdapter } from "@noesis/providers";

describe("ImageWorkspace pure geometry transforms", () => {
  it("converts viewport coordinates through inverse view transform under zoom and pan", () => {
    const t = { scale: 2, offsetX: 40, offsetY: 20 };
    const stageRect = { left: 100, top: 50 };
    // Stage coords: (160 - 100 = 60, 110 - 50 = 60) -> source: ((60-40)/2 = 10, (60-20)/2 = 20)
    expect(viewportToSource(160, 110, stageRect, t)).toEqual({ x: 10, y: 20 });
  });

  it("zoomAtPoint keeps the source pixel under the pivot stationary", () => {
    const start = fitTransform(800, 600, 400, 300);
    const pivotX = 320;
    const pivotY = 240;
    const before = viewportToSource(pivotX, pivotY, { left: 0, top: 0 }, start);
    const zoomed = zoomAtPoint(start, 2.5, pivotX, pivotY);
    const after = viewportToSource(pivotX, pivotY, { left: 0, top: 0 }, zoomed);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("clamps boxes strictly inside image dimensions", () => {
    expect(clampSourceBox({ x: -10, y: -5, width: 500, height: 500 }, 100, 80)).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 80,
    });
    expect(boxFromPoints({ x: 30, y: 40 }, { x: 10, y: 15 }, 100, 80)).toEqual({
      x: 10,
      y: 15,
      width: 20,
      height: 25,
    });
  });
});

describe("OpenAiImagesAdapter (injected fetch, zero sockets)", () => {
  const sampleBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sampleB64 = Buffer.from(sampleBytes).toString("base64");

  it("generate sends JSON to /images/generations and parses b64_json", async () => {
    let seenUrl = "";
    let seenBody: Record<string, unknown> | null = null;
    const adapter = new OpenAiImagesAdapter({
      baseUrl: "http://fixture.invalid/v1/",
      apiKey: "secret-key",
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ data: [{ b64_json: sampleB64, revised_prompt: "refined" }] }),
          { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_123" } },
        );
      },
    });
    const out = await adapter.generate({ model: "img-1", prompt: "a red cube", size: "1024x1024" }, new AbortController().signal);
    expect(seenUrl).toBe("http://fixture.invalid/v1/images/generations");
    expect(seenBody).toMatchObject({ model: "img-1", prompt: "a red cube", size: "1024x1024", response_format: "b64_json" });
    expect(Array.from(out.bytes)).toEqual(Array.from(sampleBytes));
    expect(out.requestId).toBe("req_123");
    expect(out.revisedPrompt).toBe("refined");
  });

  it("rejects URL-only responses without fetching external URLs", async () => {
    let calls = 0;
    const adapter = new OpenAiImagesAdapter({
      baseUrl: "http://fixture.invalid/v1",
      fetchImpl: async () => {
        calls++;
        return new Response(JSON.stringify({ data: [{ url: "https://example.invalid/evil.png" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(adapter.generate({ model: "img-1", prompt: "test" }, new AbortController().signal)).rejects.toMatchObject({
      code: "malformed_response",
    });
    expect(calls).toBe(1);
  });

  it("edit sends multipart FormData with image and mask to /images/edits", async () => {
    let seenUrl = "";
    let seenForm: FormData | null = null;
    const adapter = new OpenAiImagesAdapter({
      baseUrl: "http://fixture.invalid/v1",
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenForm = init?.body as FormData;
        return new Response(JSON.stringify({ data: [{ b64_json: sampleB64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const out = await adapter.edit(
      { model: "img-1", prompt: "make sky blue", imagePng: sampleBytes, maskPng: sampleBytes },
      new AbortController().signal,
    );
    expect(seenUrl).toBe("http://fixture.invalid/v1/images/edits");
    expect(seenForm).toBeInstanceOf(FormData);
    expect(seenForm!.get("model")).toBe("img-1");
    expect(seenForm!.get("image")).toBeTruthy();
    expect(seenForm!.get("mask")).toBeTruthy();
    expect(Array.from(out.bytes)).toEqual(Array.from(sampleBytes));
  });
});
