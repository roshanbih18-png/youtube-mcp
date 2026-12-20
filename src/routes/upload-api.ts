import type { UploadSession, UploadSessionStore } from "../lib/types";
import type { YouTubeClient } from "../lib/youtube";
const PREFIX = "upload:";
const MAX_CHUNK = 8 * 1024 * 1024;
export async function handleUploadApi(request: Request, token: string, store: UploadSessionStore, yt: YouTubeClient): Promise<Response> {
  if (!/^[a-f0-9]{48}$/.test(token)) return json({ error: "Invalid upload link." }, 404);
  const key = PREFIX + token;
  const raw = await store.get(key);
  if (!raw) return json({ error: "This upload link has expired or was already used. Create a new one in Claude." }, 410);
  let session = JSON.parse(raw) as UploadSession;
  const sessionLifetime = (session.completedAt || session.uploadUrl) ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  if (Date.now() - session.createdAt > sessionLifetime) { await store.delete(key); return json({ error: "Upload link expired." }, 410); }
  if (session.videoId && request.method === "PUT") return json({ complete: true, nextOffset: session.totalBytes, videoId: session.videoId, url: session.videoUrl });
  if (request.method === "GET") {
    if (session.uploadUrl && !session.videoId && session.totalBytes) {
      const remote = await yt.getVideoUploadOffset(session.uploadUrl, session.totalBytes);
      session.nextOffset = remote.nextOffset;
      if (remote.complete) {
        if (!remote.video?.id) throw new Error("YouTube reported a completed upload without a video ID. The session was not marked complete.");
        session.videoId = remote.video.id;
        session.videoUrl = "https://youtu.be/" + remote.video.id;
        session.completedAt = Date.now();
      }
      await store.put(key, JSON.stringify(session), { expirationTtl: 86400 });
    }
    return json({ started: Boolean(session.uploadUrl), nextOffset: session.nextOffset ?? 0, totalBytes: session.totalBytes, complete: Boolean(session.videoId), videoId: session.videoId, url: session.videoUrl });
  }
  if (request.method === "POST" && new URL(request.url).pathname.endsWith("/start")) {
    if (session.uploadUrl) return json({ error: "Upload has already started." }, 409);
    let input: any;
    try { input = await request.json(); } catch { return json({ error: "Invalid upload details." }, 400); }
    const totalBytes = Number(input?.totalBytes);
    const contentType = String(input?.contentType ?? "");
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 1 || totalBytes > 20 * 1024 * 1024 * 1024) return json({ error: "Video size must be between 1 byte and 20 GB." }, 400);
    if (!/^video\/[a-zA-Z0-9.+-]+$/.test(contentType)) return json({ error: "A valid video MIME type is required." }, 400);
    const uploadUrl = await yt.beginVideoUpload(session.metadata, totalBytes, contentType);
    session = { ...session, uploadUrl, totalBytes, contentType, nextOffset: 0 };
    await store.put(key, JSON.stringify(session), { expirationTtl: 86400 });
    return json({ started: true, nextOffset: 0, totalBytes });
  }
  if (request.method !== "PUT" || !session.uploadUrl || !session.totalBytes || !session.contentType) return json({ error: "Upload is not ready." }, 400);
  const range = request.headers.get("Content-Range") ?? "";
  const match = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (!match) return json({ error: "Invalid Content-Range." }, 400);
  const start = Number(match[1]), end = Number(match[2]), total = Number(match[3]);
  if (total !== session.totalBytes || start !== (session.nextOffset ?? 0) || end < start || end - start + 1 > MAX_CHUNK) return json({ error: "Chunk range is invalid or out of order." }, 409);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength !== end - start + 1) return json({ error: "Chunk size does not match Content-Range." }, 400);
  if (end + 1 < total && bytes.byteLength % (256 * 1024) !== 0) return json({ error: "Non-final chunks must be multiples of 256 KB." }, 400);
  const result = await yt.uploadVideoChunk(session.uploadUrl, bytes, start, total, session.contentType);
  if (result.complete) {
    if (!result.video?.id) throw new Error("YouTube completed the upload but did not return a video ID. The session was not marked complete.");
    session.videoId = result.video.id;
    session.videoUrl = "https://youtu.be/" + result.video.id;
    session.completedAt = Date.now();
    session.nextOffset = total;
    await store.put(key, JSON.stringify(session), { expirationTtl: 86400 });
    return json({ complete: true, nextOffset: total, videoId: session.videoId, title: result.video?.snippet?.title, privacy: result.video?.status?.privacyStatus ?? "private", url: session.videoUrl });
  }
  session.nextOffset = result.nextOffset;
  await store.put(key, JSON.stringify(session), { expirationTtl: 86400 });
  return json({ complete: false, nextOffset: result.nextOffset });
}
function json(value: unknown, status = 200): Response { return Response.json(value, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } }); }
