import type { YouTubeClient } from "./youtube";

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
}

export interface TokenStore {
  load(): Promise<TokenSet | null>;
  save(tokens: TokenSet): Promise<void>;
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  loginHint: string;
}

export interface LocalFile {
  bytes: Uint8Array;
  contentType: string;
}

export interface UploadSession {
  uploadUrl?: string;
  metadata: { title: string; description: string; tags?: string[]; categoryId: string };
  totalBytes?: number;
  contentType?: string;
  nextOffset?: number;
  createdAt: number;
  videoId?: string;
  videoUrl?: string;
  completedAt?: number;
}
export interface UploadSessionStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}
export interface ToolContext {
  yt: YouTubeClient;
  uploads?: UploadSessionStore;
  uploadPageUrl?: string;
  readLocalFile?: (path: string) => Promise<LocalFile>;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ContentResult {
  __content: ContentBlock[];
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  destructive: boolean;
  handler: (ctx: ToolContext, args: any) => Promise<unknown>;
}

export function isContentResult(value: unknown): value is ContentResult {
  return typeof value === "object" && value !== null && "__content" in value;
}
