async function fetchWithTimeout(url, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} (${resp.statusText}) for ${url}`);
    }
    return resp;
  } finally {
    clearTimeout(timer);
  }
}

function parseBestVariantUrl(masterText, baseUrl) {
  const lines = masterText.split(/\r?\n/).map((l) => l.trim());
  const candidates = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;

    // Next non-empty, non-comment line is the variant playlist URI
    let uri = "";
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j] || lines[j].startsWith("#")) continue;
      uri = lines[j];
      break;
    }
    if (uri) {
      candidates.push({ bandwidth, url: new URL(uri, baseUrl).toString() });
    }
  }

  if (candidates.length === 0) return "";
  candidates.sort((a, b) => b.bandwidth - a.bandwidth);
  return candidates[0].url;
}

function parseMediaPlaylist(playlistText, baseUrl) {
  const lines = playlistText.split(/\r?\n/).map((l) => l.trim());
  let initSegmentUrl = "";
  let isFmp4 = false;
  const segmentUrls = [];

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXT-X-MAP:")) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch && uriMatch[1]) {
        initSegmentUrl = new URL(uriMatch[1], baseUrl).toString();
        isFmp4 = true;
      }
      continue;
    }
    if (line.startsWith("#")) continue;
    const resolved = new URL(line, baseUrl).toString();
    if (/\.m4s(?:$|\?)|\.mp4(?:$|\?)/i.test(resolved)) {
      isFmp4 = true;
    }
    segmentUrls.push(resolved);
  }

  return { initSegmentUrl, segmentUrls, isFmp4 };
}

/**
 * Downloads an HLS (.m3u8) master or media playlist into ordered Uint8Array chunks.
 */
export async function fetchHlsVideoChunks(masterOrMediaUrl, { timeoutMs = 45000, concurrency = 4 } = {}) {
  const initialResp = await fetchWithTimeout(masterOrMediaUrl, timeoutMs);
  let playlistText = await initialResp.text();
  let playlistUrl = initialResp.url || masterOrMediaUrl;

  if (playlistText.includes("#EXT-X-STREAM-INF")) {
    const bestVariantUrl = parseBestVariantUrl(playlistText, playlistUrl);
    if (!bestVariantUrl) {
      throw new Error("HLS 마스터 플레이리스트에서 유효한 스트림을 찾지 못했습니다.");
    }
    const mediaResp = await fetchWithTimeout(bestVariantUrl, timeoutMs);
    playlistText = await mediaResp.text();
    playlistUrl = mediaResp.url || bestVariantUrl;
  }

  const { initSegmentUrl, segmentUrls, isFmp4 } = parseMediaPlaylist(playlistText, playlistUrl);
  const allUrls = initSegmentUrl ? [initSegmentUrl, ...segmentUrls] : segmentUrls;

  if (allUrls.length === 0) {
    throw new Error("HLS 플레이리스트에 다운로드할 세그먼트가 없습니다.");
  }

  const chunks = new Array(allUrls.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= allUrls.length) return;
      const segResp = await fetchWithTimeout(allUrls[idx], timeoutMs);
      chunks[idx] = new Uint8Array(await segResp.arrayBuffer());
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), allUrls.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const totalBytes = chunks.reduce((sum, c) => sum + (c?.byteLength || 0), 0);
  return {
    chunks,
    mimeType: isFmp4 ? "video/mp4" : "video/mp2t",
    extension: isFmp4 ? "mp4" : "ts",
    totalBytes,
  };
}
