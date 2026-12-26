import { describe, expect, it } from "vitest";
import { AnthropicAdapter, OpenAIAdapter } from "./adapters.js";
import { IMAGE_MAX_BYTES, inspectImage } from "./images.js";
import { PricingCatalog } from "./pricing.js";

const png = (width: number, height: number) => {
  const bytes = Buffer.alloc(24);
  bytes.write("89504e470d0a1a0a0000000d49484452", "hex");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};
const usage = { input_tokens: 50, output_tokens: 1056, total_tokens: 1106, input_tokens_details: { text_tokens: 50, image_tokens: 0 } };

/** Records what would be sent; no network. */
function fake(body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("image bytes", () => {
  it("reads type and dimensions from the header and refuses the rest", () => {
    expect(inspectImage(png(3, 2))).toEqual({ mime: "image/png", width: 3, height: 2 });
    const jpeg = Buffer.from("ffd8ffe000040000ffc0000b080002000301011100ffd9", "hex");
    expect(inspectImage(jpeg)).toEqual({ mime: "image/jpeg", width: 3, height: 2 });
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0); webp.write("WEBPVP8X", 8); webp.writeUIntLE(2, 24, 3); webp.writeUIntLE(1, 27, 3);
    expect(inspectImage(webp)).toEqual({ mime: "image/webp", width: 3, height: 2 });
    for (const hostile of [png(0, 1), png(5000, 1), Buffer.from("<svg/>"), Buffer.from("GIF89a"), Buffer.from("ffd8ffd9", "hex"),
      Buffer.concat([png(1, 1), Buffer.alloc(IMAGE_MAX_BYTES)])]) expect(inspectImage(hostile)).toBeUndefined();
  });

  it("validates the per-image token bound of a price", () => {
    const rate = { inputPerMillionChf: 1, outputPerMillionChf: 1, cacheReadPerMillionChf: 1 };
    expect(() => new PricingCatalog({ "openai:m": { ...rate, imageInputTokens: 10 } })).toThrow();
    expect(new PricingCatalog({ "openai:m": { ...rate, imageInputTokens: 5000 } }).imageInputTokens("openai", "m")).toBe(5000);
  });
});

describe("adapters with pictures", () => {
  const input = { model: "img", prompt: "a lamp", timeoutMs: 1000, imageOutput: { size: "1024x1024" as const, format: "png" as const } };

  it("generates with JSON and edits with multipart, returning the raw bytes", async () => {
    const { calls, fetchImpl } = fake({ data: [{ b64_json: png(1, 1).toString("base64") }], usage });
    const adapter = new OpenAIAdapter(fetchImpl, "https://provider.test/v1");
    const made = await adapter.execute("k", input);
    expect(made.image).toEqual(png(1, 1));
    expect(made.usage).toMatchObject({ inputTokens: 50, outputTokens: 1056 });
    await adapter.execute("k", { ...input, images: [{ label: "source", mimeType: "image/png", data: png(1, 1) }] });
    expect(calls.map((call) => call.url)).toEqual(
      ["https://provider.test/v1/images/generations", "https://provider.test/v1/images/edits"]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(
      { model: "img", prompt: "a lamp", n: 1, size: "1024x1024", quality: "medium", output_format: "png" });
    const form = calls[1]!.init.body as FormData;
    expect((form.get("image") as Blob).type).toBe("image/png");
    expect(form.get("prompt")).toBe("a lamp");
  });

  it("refuses a response without an image, without usage or past the size limit", async () => {
    for (const body of [{ usage }, { data: [{ b64_json: "AAAA" }] }, "x".repeat(IMAGE_MAX_BYTES * 2)]) {
      await expect(new OpenAIAdapter(fake(body).fetchImpl).execute("k", input)).rejects.toMatchObject({ name: "ModelGatewayError" });
    }
  });

  it("sends pictures with their label next to the text, on both providers", async () => {
    const images = [{ label: "STYLE_REFERENCE", mimeType: "image/png", data: png(1, 1) }];
    const openai = fake({ output_text: "ok", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    await new OpenAIAdapter(openai.fetchImpl).execute("k", { model: "m", prompt: "p", timeoutMs: 1000, images });
    const content = JSON.parse(openai.calls[0]!.init.body as string).input[0].content;
    expect(content.map((part: { type: string }) => part.type)).toEqual(["input_text", "input_text", "input_image"]);
    expect(content[2].image_url).toBe(`data:image/png;base64,${png(1, 1).toString("base64")}`);

    const anthropic = fake({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } });
    await new AnthropicAdapter(anthropic.fetchImpl).execute("k", { model: "m", prompt: "p", timeoutMs: 1000, images });
    expect(JSON.parse(anthropic.calls[0]!.init.body as string).messages[0].content.map((part: { type: string }) => part.type))
      .toEqual(["text", "text", "image"]);
  });
});
