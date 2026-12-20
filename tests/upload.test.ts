import { describe, expect, it } from "bun:test";
import { handleUploadApi } from "../src/routes/upload-api";
import { YouTubeClient } from "../src/lib/youtube";
import { findTool, TOOLS } from "../src/lib/tools";
import type { UploadSessionStore } from "../src/lib/types";

class MemoryStore implements UploadSessionStore {
  values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async put(key: string, value: string) { this.values.set(key, value); }
  async delete(key: string) { this.values.delete(key); }
}

const token = "a".repeat(48);
const session = (extra: Record<string, unknown> = {}) => ({
  metadata: { title: "Test video", description: "", categoryId: "22" },
  createdAt: Date.now(),
  ...extra,
});
const responseJson = (response: Response) => response.json() as Promise<any>;

describe("upload API safety and resumability", () => {
  it("rejects malformed upload tokens before reading storage", async () => {
    const store = new MemoryStore();
    const yt = {} as YouTubeClient;
    const response = await handleUploadApi(new Request("https://worker.test/upload-api/nope"), "nope", store, yt);
    expect(response.status).toBe(404);
  });

  it("returns gone for an expired or unknown upload session", async () => {
    const response = await handleUploadApi(new Request("https://worker.test/upload-api/" + token), token, new MemoryStore(), {} as YouTubeClient);
    expect(response.status).toBe(410);
  });

  it("rejects invalid content ranges without sending data to YouTube", async () => {
    const store = new MemoryStore();
    store.values.set("upload:" + token, JSON.stringify(session({ uploadUrl: "https://www.googleapis.com/upload/youtube/v3/session", totalBytes: 262144, contentType: "video/mp4", nextOffset: 0 })));
    let called = false;
    const yt = { uploadVideoChunk: async () => { called = true; return { complete: false, nextOffset: 0 }; } } as unknown as YouTubeClient;
    const response = await handleUploadApi(new Request("https://worker.test/upload-api/" + token, { method: "PUT", headers: { "Content-Range": "bad" }, body: new Uint8Array([1]) }), token, store, yt);
    expect(response.status).toBe(400);
    expect(called).toBe(false);
  });

  it("rejects chunks whose body length does not match Content-Range", async () => {
    const store = new MemoryStore();
    store.values.set("upload:" + token, JSON.stringify(session({ uploadUrl: "https://www.googleapis.com/upload/youtube/v3/session", totalBytes: 262144, contentType: "video/mp4", nextOffset: 0 })));
    const yt = { uploadVideoChunk: async () => { throw new Error("must not be called"); } } as unknown as YouTubeClient;
    const response = await handleUploadApi(new Request("https://worker.test/upload-api/" + token, { method: "PUT", headers: { "Content-Range": "bytes 0-262143/262144" }, body: new Uint8Array(10) }), token, store, yt);
    expect(response.status).toBe(400);
  });

  it("stores a resumable offset after an accepted chunk", async () => {
    const store = new MemoryStore();
    store.values.set("upload:" + token, JSON.stringify(session({ uploadUrl: "https://www.googleapis.com/upload/youtube/v3/session", totalBytes: 524288, contentType: "video/mp4", nextOffset: 0 })));
    const yt = { uploadVideoChunk: async () => ({ complete: false, nextOffset: 262144 }) } as unknown as YouTubeClient;
    const response = await handleUploadApi(new Request("https://worker.test/upload-api/" + token, { method: "PUT", headers: { "Content-Range": "bytes 0-262143/524288" }, body: new Uint8Array(262144) }), token, store, yt);
    expect(response.status).toBe(200);
    expect((await responseJson(response)).nextOffset).toBe(262144);
    expect(JSON.parse(store.values.get("upload:" + token)!).nextOffset).toBe(262144);
  });

  it("does not mark an upload complete when YouTube omits the video ID", async () => {
    const store = new MemoryStore();
    store.values.set("upload:" + token, JSON.stringify(session({ uploadUrl: "https://www.googleapis.com/upload/youtube/v3/session", totalBytes: 262144, contentType: "video/mp4", nextOffset: 0 })));
    const yt = { uploadVideoChunk: async () => ({ complete: true, nextOffset: 262144, video: {} }) } as unknown as YouTubeClient;
    await expect(handleUploadApi(new Request("https://worker.test/upload-api/" + token, { method: "PUT", headers: { "Content-Range": "bytes 0-262143/262144" }, body: new Uint8Array(262144) }), token, store, yt)).rejects.toThrow("did not return a video ID");
    expect(JSON.parse(store.values.get("upload:" + token)!).videoId).toBeUndefined();
  });

  it("does not mark a resumed upload complete when YouTube omits the video ID", async () => {
    const store = new MemoryStore();
    store.values.set("upload:" + token, JSON.stringify(session({ uploadUrl: "https://www.googleapis.com/upload/youtube/v3/session", totalBytes: 262144, contentType: "video/mp4", nextOffset: 0 })));
    const yt = { getVideoUploadOffset: async () => ({ complete: true, nextOffset: 262144, video: {} }) } as unknown as YouTubeClient;
    await expect(handleUploadApi(new Request("https://worker.test/upload-api/" + token), token, store, yt)).rejects.toThrow("without a video ID");
    expect(JSON.parse(store.values.get("upload:" + token)!).videoId).toBeUndefined();
  });
});

describe("YouTube resumable upload initialization", () => {
  it("requests Private visibility when creating the upload session", async () => {
    const originalFetch = globalThis.fetch;
    let requestBody: any;
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(null, { status: 200, headers: { Location: "https://www.googleapis.com/upload/youtube/v3/session/abc" } });
    }) as unknown as typeof fetch;
    try {
      const client = new YouTubeClient(async () => "test-access-token");
      await client.beginVideoUpload({ title: "Test", description: "", categoryId: "22" }, 1000, "video/mp4");
      expect(requestBody.status.privacyStatus).toBe("private");
      expect(requestBody.status.selfDeclaredMadeForKids).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects resumable session URLs outside the Google upload host", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 200, headers: { Location: "https://evil.example/session" } })) as typeof fetch;
    try {
      const client = new YouTubeClient(async () => "test-access-token");
      await expect(client.beginVideoUpload({ title: "Test", description: "", categoryId: "22" }, 1000, "video/mp4")).rejects.toThrow("valid resumable upload URL");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


describe("publishing approval safeguards", () => {
  const video = (privacyStatus = "private") => ({
    id: "abcdefghijk",
    snippet: { title: "Test video", description: "", categoryId: "22" },
    status: { privacyStatus },
  });

  it("exposes publishing as a destructive MCP action", () => {
    const tool = findTool("approve_video_publish");
    expect(tool?.destructive).toBe(true);
    expect(tool?.readOnly).toBe(false);
    expect(tool?.description).toContain("explicitly said to publish this exact video");
  });

  it("blocks changing a video's privacy through the ordinary update tool", async () => {
    let putCalled = false;
    const ctx = {
      yt: { data: async (method: string) => {
        if (method === "GET") return { items: [video()] };
        putCalled = true;
        return {};
      } },
    } as any;
    const tool = findTool("update_video")!;
    await expect(tool.handler(ctx, { videoId: "abcdefghijk", privacy: "public" })).rejects.toThrow("Public or unlisted publishing is blocked");
    expect(putCalled).toBe(false);
  });

  it("refuses approval for a video that is not Private", async () => {
    const ctx = { yt: { data: async (method: string) => method === "GET" ? { items: [video("unlisted")] } : {} } } as any;
    await expect(findTool("approve_video_publish")!.handler(ctx, { videoId: "abcdefghijk" })).rejects.toThrow("Only a currently Private video");
  });

  it("requires scheduled publishing to be at least 15 minutes in the future", async () => {
    const ctx = { yt: { data: async () => ({ items: [video()] }) } } as any;
    await expect(findTool("approve_video_publish")!.handler(ctx, { videoId: "abcdefghijk", publishAt: new Date(Date.now() + 60_000).toISOString() })).rejects.toThrow("at least 15 minutes");
  });

  it("keeps scheduled videos Private until their scheduled time", async () => {
    let updateBody: any;
    const ctx = { yt: { data: async (method: string, _path: string, options?: any) => {
      if (method === "GET") return { items: [video()] };
      updateBody = options.body;
      return { snippet: { title: "Test video" }, status: updateBody.status };
    } } } as any;
    const publishAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const result: any = await findTool("approve_video_publish")!.handler(ctx, { videoId: "abcdefghijk", publishAt });
    expect(updateBody.status.privacyStatus).toBe("private");
    expect(result.approvedAction).toBe("scheduled");
    expect(result.privacy).toBe("private");
  });

  it("publishes only through the dedicated approval action", async () => {
    let updateBody: any;
    const ctx = { yt: { data: async (method: string, _path: string, options?: any) => {
      if (method === "GET") return { items: [video()] };
      updateBody = options.body;
      return { snippet: { title: "Test video" }, status: updateBody.status };
    } } } as any;
    const result: any = await findTool("approve_video_publish")!.handler(ctx, { videoId: "abcdefghijk" });
    expect(updateBody.status.privacyStatus).toBe("public");
    expect(result.approvedAction).toBe("published");
  });
});

describe("upload link metadata validation", () => {
  it("rejects oversized titles and descriptions before writing a session", async () => {
    let writes = 0;
    const ctx = {
      uploads: { put: async () => { writes++; }, get: async () => null, delete: async () => {} },
      uploadPageUrl: "https://worker.test",
      yt: {} as YouTubeClient,
    } as any;
    const tool = findTool("create_video_upload_link")!;
    await expect(tool.handler(ctx, { title: "x".repeat(101) })).rejects.toThrow("1–100 characters");
    await expect(tool.handler(ctx, { title: "Valid", description: "x".repeat(5001) })).rejects.toThrow("5000 characters");
    expect(writes).toBe(0);
  });

  it("creates a one-hour upload session with the requested metadata", async () => {
    let saved: any;
    const ctx = {
      uploads: { put: async (_key: string, value: string, options: any) => { saved = { value: JSON.parse(value), options }; }, get: async () => null, delete: async () => {} },
      uploadPageUrl: "https://worker.test",
      yt: {} as YouTubeClient,
    } as any;
    const result: any = await findTool("create_video_upload_link")!.handler(ctx, { title: "Valid", description: "desc", tags: ["one"], categoryId: "22" });
    expect(result.privacy).toBe("private");
    expect(saved.options.expirationTtl).toBe(3600);
    expect(saved.value.metadata.title).toBe("Valid");
    expect(result.uploadUrl.startsWith("https://worker.test/upload/")).toBe(true);
  });
});

describe("existing analytics tools", () => {
  it("keeps all analytics tools registered", () => {
    for (const name of ["video_stats", "top_videos", "channel_analytics"]) expect(findTool(name)).toBeDefined();
  });
});
