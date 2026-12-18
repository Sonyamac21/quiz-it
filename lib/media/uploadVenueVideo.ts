import { upload } from "@vercel/blob/client";

// Vercel rejects request bodies over 4.5 MB, so only larger files need the
// direct browser-to-Blob upload, which depends on BLOB_READ_WRITE_TOKEN.
const SERVER_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

export async function uploadVenueVideo(file: File): Promise<{ url: string; pathname: string }> {
  if (file.size <= SERVER_UPLOAD_MAX_BYTES) {
    const body = new FormData();
    body.append("file", file);
    const response = await fetch("/api/upload-video", { method: "POST", body });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.url) throw new Error(result?.error?.message || "Upload failed - please try again.");
    return { url: result.url, pathname: result.fileName };
  }
  const extension = /\.mov$/i.test(file.name) ? "mov"
    : /\.webm$/i.test(file.name) ? "webm" : "mp4";
  const contentType = { mov: "video/quicktime", webm: "video/webm", mp4: "video/mp4" }[extension];
  return upload(`venue-video/${Date.now()}.${extension}`, file, {
    access: "private",
    handleUploadUrl: "/api/upload-video",
    contentType,
    multipart: true,
  });
}
