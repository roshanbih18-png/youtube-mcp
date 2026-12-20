const DATA_BASE = "https://www.googleapis.com/youtube/v3";
const UPLOAD_BASE = "https://www.googleapis.com/upload/youtube/v3";
const ANALYTICS_BASE = "https://youtubeanalytics.googleapis.com/v2";

export type Query = Record<string, string | undefined>;

export class YouTubeError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class YouTubeClient {
  constructor(private readonly getToken: () => Promise<string>) {}

  data(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    opts: { query?: Query; body?: unknown } = {},
  ): Promise<any> {
    return this.request(
      method,
      buildUrl(DATA_BASE, path, opts.query),
      opts.body,
    );
  }

  analytics(query: Query): Promise<any> {
    return this.request("GET", buildUrl(ANALYTICS_BASE, "reports", query));
  }

  async beginVideoUpload(metadata: { title: string; description: string; tags?: string[]; categoryId: string }, totalBytes: number, contentType: string): Promise<string> {
    const url = buildUrl(UPLOAD_BASE, "videos", { uploadType: "resumable", part: "snippet,status", notifySubscribers: "false" });
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this.getToken()}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(totalBytes),
        "X-Upload-Content-Type": contentType,
      },
      body: JSON.stringify({
        snippet: { title: metadata.title, description: metadata.description, tags: metadata.tags ?? [], categoryId: metadata.categoryId },
        status: { privacyStatus: "private", selfDeclaredMadeForKids: false },
      }),
    });
    if (!res.ok) await parseResponse(res);
    const location = res.headers.get("Location");
    if (!location || !location.startsWith("https://www.googleapis.com/upload/youtube/v3/")) throw new Error("YouTube did not return a valid resumable upload URL.");
    return location;
  }

  async getVideoUploadOffset(uploadUrl: string, total: number): Promise<{ complete: boolean; nextOffset: number; video?: any }> {
    const res = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${await this.getToken()}`,
        "Content-Length": "0",
        "Content-Range": `bytes */${total}`,
      },
    });
    if (res.status === 308) {
      const range = res.headers.get("Range");
      const match = range?.match(/bytes=0-(\\d+)/);
      return { complete: false, nextOffset: match ? Number(match[1]) + 1 : 0 };
    }
    if (res.status === 200 || res.status === 201) return { complete: true, nextOffset: total, video: await res.json() };
    await parseResponse(res);
    throw new Error("Could not resume the YouTube upload session.");
  }

  async uploadVideoChunk(uploadUrl: string, bytes: Uint8Array, start: number, total: number, contentType: string): Promise<{ complete: boolean; nextOffset: number; video?: any }> {
    const end = start + bytes.byteLength - 1;
    const res = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${await this.getToken()}`,
        "Content-Type": contentType,
        "Content-Range": `bytes ${start}-${end}/${total}`,
      },
      body: bytes,
    });
    if (res.status === 308) {
      const range = res.headers.get("Range");
      const match = range?.match(/bytes=0-(\d+)/);
      return { complete: false, nextOffset: match ? Number(match[1]) + 1 : 0 };
    }
    if (res.status === 200 || res.status === 201) return { complete: true, nextOffset: total, video: await res.json() };
    await parseResponse(res);
    throw new Error("Unexpected response from YouTube during video upload.");
  }

  async setThumbnail(
    videoId: string,
    bytes: Uint8Array | ArrayBuffer,
    contentType: string,
  ): Promise<any> {
    const url = buildUrl(UPLOAD_BASE, "thumbnails/set", {
      videoId,
      uploadType: "media",
    });
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this.getToken()}`,
        "Content-Type": contentType,
      },
      body: bytes as any,
    });
    return parseResponse(res);
  }

  private async request(
    method: string,
    url: URL,
    body?: unknown,
  ): Promise<any> {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${await this.getToken()}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return parseResponse(res);
  }
}

function buildUrl(base: string, path: string, query: Query = {}): URL {
  const url = new URL(`${base}/${path}`);
  for (const [key, value] of Object.entries(query))
    if (value !== undefined) url.searchParams.set(key, value);
  return url;
}

async function parseResponse(res: Response): Promise<any> {
  if (res.status === 204) return undefined;
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok)
    throw new YouTubeError(
      res.status,
      data?.error?.message ?? `YouTube API error (${res.status})`,
    );
  return data;
}
