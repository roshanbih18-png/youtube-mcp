import { describe, expect, it } from "bun:test";
import { handleUploadApi } from "../src/routes/upload-api";
import { YouTubeClient } from "../src/lib/youtube";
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
    const response = await handleUploadApi(new Request("https://worker.test/upload-api/" + token, { method: "PUT", headers: { "Content-Range": "bytes 0-262143/262144" }, body: new Uint8Array(262144) }), token, store, yt);
    expect(response.status).toBe(500);
    expect(JSON.parse(store.values.get("upload:" + token)!).videoId).toBeUndefined();
  });

  it("does not mark a resumed upload complete when YouTube omits the video ID", async () => {
    const store = new MemoryStore();
    store.values.set("upload:" + token, JSON.stringify(session({ uploadUrl: "https://www.googleapis.com/upload/youtube/v3/session", totalBytes: 262144, contentType: "video/mp4", nextOffset: 0 })));
    const yt = { getVideoUploadOffset: async () => ({ complete: true, nextOffset: 262144, video: {} }) } as unknown as YouTubeClient;
    const response = await handleUploadApi(new Request("https://worker.test/upload-api/" + token), token, store, yt);
    expect(response.status).toBe(500);
    expect(JSON.parse(store.values.get("upload:" + token)!).videoId).toBeUndefined();
  });
});

describe("YouTube resumable upload initialization", () => {
  it("requests Private visibility when creating the upload session", async () => {
    const originalFetch = globalThis.fetch;
    let requestBody: any;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(null, { status: 200, headers: { Location: "https://www.googleapis.com/upload/youtube/v3/session/abc" } });
    }) as typeof fetch;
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
