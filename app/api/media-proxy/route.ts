import { NextRequest, NextResponse } from "next/server";
import { get } from "@vercel/blob";
import { isVercelBlobUrl } from "@/lib/media/blobUrl";

export const runtime = "nodejs";

// Vercel Blob on this account only supports private stores (no public-access
// option exists in the dashboard for new stores). Private blobs require
// authentication to fetch - a plain <img src="..."> or <audio src="..."> tag
// can't attach our secret token, so it would just get a 401/403. This route
// is the fix: our server (which holds BLOB_READ_WRITE_TOKEN) fetches the blob
// authenticated, then streams the bytes back to the browser as a normal,
// unauthenticated response. The browser never needs to know the blob is private.
export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get("url");
  if (!url) {
    return NextResponse.json({ error: { message: "Missing url parameter" } }, { status: 400 });
  }
  // Basic safety check - only proxy actual Vercel Blob URLs, never act as an
  // open proxy for arbitrary URLs.
  if (!isVercelBlobUrl(url)) {
    return NextResponse.json({ error: { message: "Not a recognized media URL" } }, { status: 400 });
  }

  try {
    // iOS Safari will only play <audio>/<video> from a server that honours
    // byte-range requests and reports Content-Length. Forward the browser's
    // Range header to Blob and pass the partial-content response through.
    const range = req.headers.get("range");
    const result = await get(url, { access: "private", ...(range ? { headers: { range } } : {}) });
    if (!result || !result.stream) {
      return NextResponse.json({ error: { message: "Media not found" } }, { status: 404 });
    }
    const contentRange = result.headers.get("content-range");
    const contentLength = result.headers.get("content-length");
    const partial = !!contentRange;
    const headers: Record<string, string> = {
      "Content-Type": result.blob.contentType || "application/octet-stream",
      "Accept-Ranges": "bytes",
      // These are immutable, randomly-named uploaded assets - safe to cache
      // aggressively for instant repeat loads during a live show. Partial
      // responses are kept out of shared caches so a slice is never served
      // in place of the whole file.
      "Cache-Control": partial ? "private, max-age=2592000, immutable" : "public, max-age=2592000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    };
    if (contentLength) headers["Content-Length"] = contentLength;
    if (contentRange) headers["Content-Range"] = contentRange;
    return new NextResponse(result.stream as unknown as ReadableStream, {
      status: partial ? 206 : 200,
      headers,
    });
  } catch (e) {
    if (e instanceof Error && e.message.includes(" 416")) {
      return new NextResponse(null, { status: 416, headers: { "Accept-Ranges": "bytes" } });
    }
    console.error("Media proxy failed:", e);
    return NextResponse.json({ error: { message: "Media could not be loaded. Please try again." } }, { status: 502 });
  }
}
