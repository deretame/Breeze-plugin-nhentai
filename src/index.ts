import type {
  ActionItem,
  AdvancedSearchContract,
  CapabilitiesBundleContract,
  ChapterContentContract,
  ChapterPage,
  ChapterPayload,
  ChapterSummary,
  ChapterWithPages,
  ComicDetailContract,
  ComicDetailNormal,
  ComicDetailPayload,
  ComicListItem,
  ComicListSceneBundleContract,
  ComicPagedListContract,
  CommentFeedContract,
  CommentFeedPayload,
  CommentItem,
  FetchImageBytesPayload,
  FilterBundleContract,
  InfoContract,
  ListFavoriteFoldersResult,
  LoginBundleContract,
  LoginSubmitResult,
  MetadataListItem,
  MoveFavoriteToFolderPayload,
  PluginCloudFavoritePagesBundleContract,
  PluginHomePagesBundleContract,
  PluginHomeTab,
  PreviewContentContract,
  PreviewItem,
  PreviewPayload,
  ReadSnapshotContract,
  ReadSnapshotPayload,
  RecommendItem,
  SearchComicPayload,
  SearchResultContract,
  SettingsBundleContract,
  StringMap,
  ToggleFavoritePayload,
  ToggleFavoriteResult,
  UserInfoBundleContract,
} from "breeze-plugin-kit";
import {
  buildLoginBundle,
  buildUnauthorizedError,
  cache,
  flutterTools,
  pluginConfig,
  readLoginValues,
} from "breeze-plugin-kit";
import { unzip } from "fflate";
import {
  NOT_FOUND_IMAGE_URL,
  PLUGIN_ID,
  createActionItem,
  createImage,
  toStringMap,
} from "./common";
import { buildPluginInfo } from "./get-info";
import { translateTag } from "./utils/tag-translation";

const WEB_BASE = "https://nhentai.net";
const API_BASE = "https://nhentai.net/api/v2";
const DEFAULT_IMAGE_BASE = "https://i3.nhentai.net";
const DEFAULT_THUMB_BASE = "https://t3.nhentai.net";
const MAIN_CHAPTER_ID = "main";
const PREVIEW_PAGE_SIZE = 20;
const API_KEY_CONFIG_KEY = "apiKey";
const CDN_BASES_CONFIG_KEY = "cdnBases";

const cdnBases = {
  image: DEFAULT_IMAGE_BASE,
  thumb: DEFAULT_THUMB_BASE,
};

let blacklistTags: NhentaiBlacklistedTag[] = [];
let blacklistLoaded = false;

type JsonRecord = Record<string, unknown>;

type NhentaiTitle = {
  english?: string;
  japanese?: string;
  pretty?: string;
};

type NhentaiTag = {
  id?: number | string;
  type?: string;
  name?: string;
};

type NhentaiPage = {
  number?: number;
  path?: string;
  thumbnail?: string;
  width?: number;
  height?: number;
};

type NhentaiGallery = {
  id?: number | string;
  title?: string | NhentaiTitle;
  english_title?: string;
  japanese_title?: string;
  pretty_title?: string;
  tags?: NhentaiTag[];
  tag_ids?: Array<number | string>;
  pages?: NhentaiPage[];
  cover?: NhentaiPage;
  media_id?: string | number;
  related?: NhentaiGallery[];
  upload_date?: number | string;
  is_favorited?: boolean;
  num_favorites?: number | string;
  favorites?: number | string;
  num_pages?: number | string;
  page_count?: number | string;
  [key: string]: unknown;
};

type NhentaiSearchResponse = {
  result?: NhentaiGallery[];
  num_pages?: number | string;
  per_page?: number | string;
  total?: number | string;
};

type CdnConfig = {
  image_servers: string[];
  thumb_servers: string[];
};

type NhentaiComment = {
  id?: number | string;
  poster?: { username?: string; avatar_url?: string };
  body?: string;
  post_date?: number | string;
};

type NhentaiCommentResponse = {
  result?: NhentaiComment[];
  num_pages?: number | string;
  per_page?: number | string;
  total?: number | string;
};

type NhentaiBlacklistedTag = {
  id?: number | string;
  type?: string;
  name?: string;
  slug?: string;
};

type NhentaiBlacklistResponse = {
  tags: NhentaiBlacklistedTag[];
  count: number;
};

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function toNumber(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toText(value: unknown): string {
  return String(value ?? "").trim();
}

function stripLeadingSlash(path: string): string {
  return path.replace(/^\/+/, "");
}

function absolutize(base: string, path: unknown): string {
  const value = toText(path);
  if (!value) return NOT_FOUND_IMAGE_URL;
  if (/^https?:\/\//i.test(value)) return value;
  return `${base}/${stripLeadingSlash(value)}`;
}

function formatDate(value: unknown): string {
  const seconds = toNumber(value);
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}

function selectTitle(galleryOrTitle: unknown): string {
  if (typeof galleryOrTitle === "string") return galleryOrTitle.trim();
  const gallery = asRecord(galleryOrTitle);
  const record = asRecord(gallery.title || galleryOrTitle);
  return (
    toText(gallery.pretty_title) ||
    toText(gallery.japanese_title) ||
    toText(gallery.english_title) ||
    toText(record.pretty) ||
    toText(record.english) ||
    toText(record.japanese) ||
    "Untitled"
  );
}

function secondaryTitle(galleryOrTitle: unknown): string {
  const gallery = asRecord(galleryOrTitle);
  const record = asRecord(gallery.title || galleryOrTitle);
  return (
    toText(gallery.japanese_title) ||
    toText(gallery.english_title) ||
    toText(record.japanese) ||
    toText(record.english) ||
    ""
  );
}

function tagsByType(tags: NhentaiTag[], type: string): string[] {
  return tags
    .filter((tag) => tag.type === type)
    .map((tag) => toText(tag.name))
    .filter(Boolean);
}

function createSearchAction(type: string, value: string, displayValue = value): ActionItem {
  return createActionItem(displayValue, {
    type: "openSearch",
    payload: {
      source: PLUGIN_ID,
      keyword: `${type}:"${value.replace(/"/g, '\\"')}"`,
    },
  });
}

function normalizeLanguageFilters(extern: unknown): string[] {
  const raw = toStringMap(extern).languages;
  const selected = [toText(raw)].filter(Boolean).slice(0, 1);
  if (selected.includes("all") || selected.length === 0) return [];
  return selected.map((lang) => `language:${lang}`);
}

function buildRangeFilter(extern: unknown, key: string): string {
  const value = toText(toStringMap(extern)[key]).trim();
  if (!value) return "";
  if (value.toLowerCase().startsWith(`${key}:`)) return value;
  return `${key}:${value}`;
}

function buildSearchQuery(keyword: string, extern: unknown): string {
  const filters = [
    ...normalizeLanguageFilters(extern),
    ...buildBlacklistFilters(),
    buildRangeFilter(extern, "pages"),
    buildRangeFilter(extern, "favorites"),
    buildRangeFilter(extern, "uploaded"),
  ].filter(Boolean);
  const base = keyword || "all";
  return [base, ...filters].join(" ").trim();
}

function buildSearchUrl(keyword: string, page: number, sort: string): string {
  const params = new URLSearchParams();
  params.set("query", keyword);
  params.set("page", String(page));
  params.set("sort", sort);
  return `${API_BASE}/search?${params.toString()}`;
}

async function fetchJson<T>(url: string, timeoutMs?: number): Promise<T>;

async function fetchJson<T>(url: string, extern?: unknown, timeoutMs?: number): Promise<T>;

async function fetchJson<T>(
  url: string,
  externOrTimeout: unknown = 30000,
  maybeTimeout?: number,
): Promise<T> {
  let extern: unknown = {};
  let timeoutMs = 30000;
  if (typeof externOrTimeout === "number") {
    timeoutMs = externOrTimeout;
  } else {
    extern = externOrTimeout;
    timeoutMs = typeof maybeTimeout === "number" ? maybeTimeout : 30000;
  }
  const apiKey = await loadApiKey(extern);
  const headers: Record<string, string> = {
    Accept: "application/json",
    Referer: `${WEB_BASE}/`,
    "User-Agent": "Breeze-plugin-nhentai/0.1.0",
  };
  if (apiKey) {
    headers.Authorization = `Key ${apiKey}`;
  }
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`nhentai 请求失败: HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

async function fetchGallery(comicId: string): Promise<NhentaiGallery> {
  const id = toText(comicId);
  if (!id) throw new Error("comicId 不能为空");
  return fetchJson<NhentaiGallery>(
    `${API_BASE}/galleries/${encodeURIComponent(id)}?include=related,favorite`,
  );
}

async function fetchCommentCount(comicId: string): Promise<number> {
  const id = toText(comicId);
  if (!id) return 0;
  try {
    const count = await fetchJson<number>(
      `${API_BASE}/galleries/${encodeURIComponent(id)}/comments/count`,
    );
    return toNumber(count, 0);
  } catch {
    return 0;
  }
}

async function fetchRandomGalleryId(): Promise<string> {
  const data = await fetchJson<{ id?: number | string }>(`${API_BASE}/galleries/random`);
  const id = toText(data.id);
  if (!id) throw new Error("nhentai 未返回随机漫画 ID");
  return id;
}

async function fetchPopularGalleries(): Promise<NhentaiGallery[]> {
  const data = await fetchJson<NhentaiGallery[]>(`${API_BASE}/galleries/popular`);
  return asArray<NhentaiGallery>(data);
}

async function loadBlacklist(): Promise<void> {
  if (blacklistLoaded) return;
  blacklistLoaded = true;
  const apiKey = await loadApiKey({});
  if (!apiKey) {
    blacklistTags = [];
    return;
  }
  try {
    const data = await fetchJson<NhentaiBlacklistResponse>(`${API_BASE}/blacklist`, {}, 10000);
    blacklistTags = asArray<NhentaiBlacklistedTag>(data.tags);
  } catch {
    blacklistTags = [];
  }
}

async function ensureBlacklistLoaded(): Promise<void> {
  if (!blacklistLoaded) {
    await loadBlacklist();
  }
}

function buildBlacklistFilters(): string[] {
  return blacklistTags
    .map((tag) => {
      const type = toText(tag.type);
      const name = toText(tag.name);
      if (!type || !name) return "";
      const escaped = name.replace(/"/g, '\\"');
      return `-${type}:"${escaped}"`;
    })
    .filter(Boolean);
}

async function loadApiKey(extern: unknown): Promise<string> {
  const fromExtern = toText(toStringMap(extern).apiKey);
  if (fromExtern) return fromExtern;

  const raw = await pluginConfig.load(API_KEY_CONFIG_KEY, "");
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as { value?: unknown };
    const value = toText(parsed.value);
    if (value) return value;
  } catch {
    // 某些情况下可能直接返回原值
  }
  return "";
}

async function validateApiKey(apiKey: string): Promise<boolean> {
  console.info(
    `[nhentai] validate key len=${apiKey.length} head=${apiKey.slice(0, 6)} tail=${apiKey.slice(-4)}`,
  );
  try {
    const res = await fetch(`${API_BASE}/user`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Key ${apiKey}`,
        Referer: `${WEB_BASE}/`,
        "User-Agent": "Breeze-plugin-nhentai/0.1.0",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 401 || res.status === 403) {
      console.warn(`[nhentai] validate api key invalid: HTTP ${res.status}`);
      return false;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(
        `[nhentai] validate api key unexpected: HTTP ${res.status} body=${body.slice(0, 200)}`,
      );
    }
    // 网络抖动或 5xx 时不贸然判定为失效
    return true;
  } catch (error) {
    console.warn(`[nhentai] validate api key network error`, error);
    return true;
  }
}

async function clearApiKey(): Promise<void> {
  await pluginConfig.save(API_KEY_CONFIG_KEY, "");
}

async function showInvalidApiKeyWarning(): Promise<void> {
  try {
    await flutterTools.showToast({
      title: "API Key 无效",
      message: "nhentai API Key 已失效，已被自动清空，请重新设置。",
      level: "warning",
      seconds: 5,
    });
  } catch {
    // 宿主不支持 toast 时静默失败
  }
}

async function validateApiKeyForInit(): Promise<void> {
  const apiKey = await loadApiKey({});
  if (!apiKey) {
    console.info("[nhentai.init] skip login: no api key");
    return;
  }
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      if (await validateApiKey(apiKey)) {
        console.info(`[nhentai.init] api key ok (attempt ${attempt})`);
        return;
      }
      throw new Error("API Key 无效");
    } catch (error) {
      lastError = error;
      console.warn(`[nhentai.init] api key check failed (attempt ${attempt}/3)`, error);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`API Key 校验失败，已重试 3 次: ${String(lastError)}`);
}

async function loadCdnBasesFromConfig(): Promise<{
  image: string;
  thumb: string;
} | null> {
  const raw = await pluginConfig.load(CDN_BASES_CONFIG_KEY, "");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { value?: unknown };
    const value = asRecord(parsed.value);
    const image = toText(value.image);
    const thumb = toText(value.thumb);
    if (image && thumb) return { image, thumb };
  } catch {
    // ignore malformed config
  }
  return null;
}

async function saveCdnBasesToConfig(image: string, thumb: string): Promise<void> {
  await pluginConfig.save(CDN_BASES_CONFIG_KEY, JSON.stringify({ image, thumb }));
}

async function measureCdnLatency(url: string, timeoutMs = 5000): Promise<number | null> {
  const start = Date.now();
  try {
    // 用 /favicon.ico 做探测：图片 CDN 根路径会断开连接，固定路径可得到 HTTP 响应，
    // 即使 404 也说明网络可达，足以比较延迟。
    const res = await fetch(`${url}/favicon.ico`, {
      method: "HEAD",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 5xx 视为不可用；其它状态（包括 404）至少说明网络可达
    if (res.status >= 500) return null;
    return Date.now() - start;
  } catch {
    return null;
  }
}

async function selectFastestCdn(urls: string[], timeoutMs = 5000): Promise<string | null> {
  const results = await Promise.all(
    urls.map(async (url) => {
      const latency = await measureCdnLatency(url, timeoutMs);
      return { url, latency };
    }),
  );
  const valid = results.filter((r): r is { url: string; latency: number } => r.latency != null);
  if (valid.length === 0) return null;
  valid.sort((a, b) => a.latency - b.latency);
  return valid[0].url;
}

async function initCdnBases(): Promise<void> {
  const cached = await loadCdnBasesFromConfig();
  if (cached) {
    cdnBases.image = cached.image;
    cdnBases.thumb = cached.thumb;
  }

  const config = await fetchJson<CdnConfig>(`${API_BASE}/cdn`, 10000);
  const imageServers = asArray<string>(config.image_servers);
  const thumbServers = asArray<string>(config.thumb_servers);

  const [fastestImage, fastestThumb] = await Promise.all([
    imageServers.length > 0 ? selectFastestCdn(imageServers) : Promise.resolve(null),
    thumbServers.length > 0 ? selectFastestCdn(thumbServers) : Promise.resolve(null),
  ]);

  if (fastestImage) cdnBases.image = fastestImage;
  if (fastestThumb) cdnBases.thumb = fastestThumb;
  await saveCdnBasesToConfig(cdnBases.image, cdnBases.thumb);
}

async function fetchDownloadUrl(comicId: string, apiKey: string): Promise<string> {
  const res = await fetch(
    `${API_BASE}/galleries/${encodeURIComponent(comicId)}/download?format=zip`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Key ${apiKey}`,
        Referer: `${WEB_BASE}/`,
        "User-Agent": "Breeze-plugin-nhentai/0.1.0",
      },
      signal: AbortSignal.timeout(60000),
    },
  );
  if (!res.ok) {
    throw new Error(`nhentai 下载请求失败: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { url?: string; expires_at?: number };
  const url = toText(data.url);
  if (!url) throw new Error("nhentai 未返回下载链接");
  return url;
}

async function fetchBinary(url: string, timeoutMs = 120000): Promise<Uint8Array> {
  const targetUrl = toText(url);
  if (!targetUrl) throw new Error("下载链接不能为空");
  const res = await fetch(targetUrl, {
    headers: {
      Referer: `${WEB_BASE}/`,
      "User-Agent": "Breeze-plugin-nhentai/0.1.0",
      "x-rquickjs-host-offload-binary-v1": "1",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`压缩包下载失败: HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function unzipAsync(zip: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    unzip(zip, (err, data) => {
      if (err) reject(err);
      else resolve(data as Record<string, Uint8Array>);
    });
  });
}

function naturalCompare(a: string, b: string): number {
  // QuickJS 的 localeCompare 会忽略 { numeric: true }，只能手写自然排序，
  // 否则 "10.jpg" 会排在 "2.jpg" 前面导致下载章节乱序。
  const chunksA = a.split(/(\d+)/);
  const chunksB = b.split(/(\d+)/);
  const len = Math.min(chunksA.length, chunksB.length);
  for (let i = 0; i < len; i++) {
    const chunkA = chunksA[i];
    const chunkB = chunksB[i];
    if (chunkA === chunkB) continue;
    const aIsNum = /^\d+$/.test(chunkA);
    const bIsNum = /^\d+$/.test(chunkB);
    if (aIsNum && bIsNum) {
      // 去掉前导 0 后先比长度再按字典序比，避免超大数字转 Number 精度丢失；
      // 数值相等（如 "001" vs "01"）时前导 0 少的排前面，保证结果稳定。
      const strippedA = chunkA.replace(/^0+/, "") || "0";
      const strippedB = chunkB.replace(/^0+/, "") || "0";
      if (strippedA.length !== strippedB.length) {
        return strippedA.length - strippedB.length;
      }
      if (strippedA !== strippedB) return strippedA < strippedB ? -1 : 1;
      if (chunkA.length !== chunkB.length) return chunkA.length - chunkB.length;
      continue;
    }
    if (aIsNum !== bIsNum) return aIsNum ? -1 : 1;
    const lowerA = chunkA.toLowerCase();
    const lowerB = chunkB.toLowerCase();
    if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
    return chunkA < chunkB ? -1 : 1;
  }
  return chunksA.length - chunksB.length;
}

function isImageFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    !lower.endsWith("/") &&
    !lower.endsWith(".json") &&
    (lower.endsWith(".jpg") ||
      lower.endsWith(".jpeg") ||
      lower.endsWith(".png") ||
      lower.endsWith(".webp") ||
      lower.endsWith(".gif") ||
      lower.endsWith(".avif") ||
      lower.endsWith(".bmp"))
  );
}

function buildImageKey(comicId: string, imageName: string): string {
  return `${PLUGIN_ID}:${comicId}:${imageName}`;
}

async function storeZipImages(comicId: string, zipBytes: Uint8Array): Promise<ChapterPage[]> {
  const extracted = await unzipAsync(zipBytes);
  const entries = Object.entries(extracted)
    .filter(([name, data]) => isImageFile(name) && data.length > 0)
    .sort(([a], [b]) => naturalCompare(a, b));

  if (entries.length === 0) {
    throw new Error("压缩包中没有找到图片文件");
  }

  const pages: ChapterPage[] = [];
  for (let i = 0; i < entries.length; i++) {
    const [name, data] = entries[i];
    const pageNo = i + 1;
    const imageKey = buildImageKey(comicId, name);
    const nativeId = await native.put(data);
    await cache.set(imageKey, nativeId);
    pages.push({
      id: String(pageNo),
      name,
      path: name,
      url: "",
      extern: {
        comicId,
        imageName: name,
        imageKey,
      },
    });
  }
  return pages;
}

function mergeZipPagesWithGallery(zipPages: ChapterPage[], gallery: NhentaiGallery): ChapterPage[] {
  const galleryPages = asArray<NhentaiPage>(gallery.pages);
  return zipPages.map((page, index) => {
    const galleryPage = galleryPages[index];
    if (!galleryPage) return page;
    const path = toText(galleryPage.path);
    return {
      ...page,
      url: absolutize(cdnBases.image, path),
      extern: {
        ...page.extern,
        thumbnail: absolutize(cdnBases.thumb, galleryPage.thumbnail),
        width: galleryPage.width ?? null,
        height: galleryPage.height ?? null,
      },
    };
  });
}

function galleryId(gallery: NhentaiGallery): string {
  return toText(gallery.id);
}

function galleryPageCount(gallery: NhentaiGallery): number {
  const pages = asArray<NhentaiPage>(gallery.pages);
  return pages.length || toNumber(gallery.num_pages ?? gallery.page_count);
}

function buildCover(gallery: NhentaiGallery): ReturnType<typeof createImage> {
  const id = galleryId(gallery);
  const cover = asRecord(gallery.cover);
  const path =
    toText(cover.thumbnail) ||
    toText(cover.path) ||
    toText(gallery.thumbnail) ||
    toText(gallery.cover_url);
  return createImage({
    id,
    url: absolutize(cdnBases.thumb, path),
    name: `${id || "cover"}.jpg`,
    path: path || `gallery/${id}/cover.jpg`,
    extern: { path },
  });
}

function buildMetadata(gallery: NhentaiGallery): MetadataListItem[] {
  const tags = asArray<NhentaiTag>(gallery.tags);
  const metadata: MetadataListItem[] = [];
  const push = (type: string, name: string, values: unknown) => {
    const list = Array.isArray(values) ? values : values == null ? [] : [values];
    const item: MetadataListItem = {
      type,
      name,
      value: list
        .map((value) => String(value ?? "").trim())
        .filter(Boolean)
        .map((value) => createSearchAction(type, value, translateTag(type, value))),
    };
    if (item.value.length > 0) metadata.push(item);
  };

  push("language", "语言", tagsByType(tags, "language"));
  push("artist", "作者", tagsByType(tags, "artist"));
  push("group", "社团", tagsByType(tags, "group"));
  push("parody", "原作", tagsByType(tags, "parody"));
  push("character", "角色", tagsByType(tags, "character"));
  push("category", "分类", tagsByType(tags, "category"));
  push("tag", "标签", tagsByType(tags, "tag"));

  const id = galleryId(gallery);
  if (id) {
    metadata.push({
      type: "web",
      name: "网页",
      value: [
        createActionItem("在网页打开", {
          type: "openWeb",
          payload: {
            title: selectTitle(gallery),
            url: `${WEB_BASE}/g/${id}/`,
          },
        }),
      ],
    });
  }

  return metadata;
}

function buildListItem(gallery: NhentaiGallery): ComicListItem {
  const id = galleryId(gallery);
  const title = selectTitle(gallery);
  const pageCount = galleryPageCount(gallery);
  const uploaded = formatDate(gallery.upload_date);
  const subtitleParts = [pageCount ? `${pageCount} pages` : "", uploaded].filter(Boolean);

  return {
    source: PLUGIN_ID,
    id,
    title,
    subtitle: subtitleParts.join(" / "),
    finished: true,
    likesCount: toNumber(gallery.num_favorites ?? gallery.favorites),
    viewsCount: 0,
    updatedAt: uploaded,
    cover: buildCover(gallery),
    metadata: buildMetadata(gallery),
    raw: gallery as StringMap,
    extern: { webUrl: `${WEB_BASE}/g/${id}/` },
  };
}

function buildRecommendItem(gallery: NhentaiGallery): RecommendItem {
  return buildListItem(gallery);
}

function buildChapterSummary(gallery: NhentaiGallery): ChapterSummary {
  const id = galleryId(gallery);
  return {
    id: MAIN_CHAPTER_ID,
    requestId: MAIN_CHAPTER_ID,
    logicalKey: MAIN_CHAPTER_ID,
    storageChapterId: id || MAIN_CHAPTER_ID,
    name: "本篇",
    order: 1,
    extern: {},
  };
}

function buildPages(gallery: NhentaiGallery): ChapterPage[] {
  return asArray<NhentaiPage>(gallery.pages).map((page, index) => {
    const path = toText(page.path);
    const pageNo = toNumber(page.number, index + 1);
    const name = path.split("/").pop() || `${pageNo}.jpg`;
    return {
      id: String(pageNo),
      name,
      path,
      url: absolutize(cdnBases.image, path),
      extern: {
        thumbnail: absolutize(cdnBases.thumb, page.thumbnail),
        width: page.width ?? null,
        height: page.height ?? null,
      },
    };
  });
}

function buildPreviewItem(comicId: string, page: NhentaiPage, index: number): PreviewItem {
  const pageNo = toNumber(page.number, index + 1);
  const path = toText(page.path);
  const thumbnail = toText(page.thumbnail);
  const name = path.split("/").pop() || thumbnail.split("/").pop() || `${pageNo}.jpg`;
  return {
    id: String(pageNo),
    name,
    path: path || thumbnail || `galleries/${comicId}/${pageNo}.jpg`,
    url: absolutize(cdnBases.thumb, thumbnail || path),
    extern: {
      comicId,
      pageNumber: pageNo,
      thumbnail: absolutize(cdnBases.thumb, thumbnail),
      imageUrl: absolutize(cdnBases.image, path),
      width: page.width ?? null,
      height: page.height ?? null,
    },
  };
}

function buildChapterWithPages(gallery: NhentaiGallery): ChapterWithPages {
  return {
    ...buildChapterSummary(gallery),
    pages: buildPages(gallery),
  };
}

function buildNormalDetail(
  gallery: NhentaiGallery,
  apiKey: string,
  totalComments: number,
): ComicDetailNormal {
  const id = galleryId(gallery);
  const title = selectTitle(gallery);
  const japaneseTitle = toText(gallery.japanese_title) || secondaryTitle(gallery);
  const pageCount = galleryPageCount(gallery);
  const uploaded = formatDate(gallery.upload_date);
  const titleMeta = [
    japaneseTitle && japaneseTitle !== title
      ? createActionItem(`Japanese: ${japaneseTitle}`)
      : null,
    id ? createActionItem(`ID: ${id}`) : null,
    gallery.media_id != null ? createActionItem(`Media ID: ${toText(gallery.media_id)}`) : null,
    pageCount ? createActionItem(`${pageCount} pages`) : null,
    uploaded ? createActionItem(uploaded) : null,
  ].filter(Boolean) as ActionItem[];

  const normal: ComicDetailNormal = {
    comicInfo: {
      id,
      title,
      titleMeta,
      creator: {
        id: "",
        name: "",
        avatar: createImage({
          id: "",
          url: "",
          name: "",
          path: "",
          extern: {},
        }),
        extern: {},
      },
      description: secondaryTitle(gallery),
      cover: buildCover(gallery),
      metadata: buildMetadata(gallery),
      extern: { webUrl: `${WEB_BASE}/g/${id}/` },
    },
    eps: [buildChapterSummary(gallery)],
    recommend: asArray<NhentaiGallery>(gallery.related).map(buildRecommendItem),
    totalViews: 0,
    totalLikes: toNumber(gallery.num_favorites ?? gallery.favorites),
    totalComments,
    isFavourite: Boolean(gallery.is_favorited),
    isLiked: false,
    allowComments: true,
    allowLike: false,
    allowCollected: Boolean(apiKey),
    allowCollectedReason: "请先在设置中输入api key",
    allowDownload: Boolean(apiKey),
    allowDownloadReason: "请先在设置中输入api key",
    extern: {},
  };

  if (asArray<NhentaiPage>(gallery.pages).length > 0) {
    normal.preview = { enabled: true };
  }

  return normal;
}

function currentSort(extern: unknown): string {
  const value = toText(toStringMap(extern).sortBy);
  const allowed = new Set(["date", "popular", "popular-today", "popular-week", "popular-month"]);
  return allowed.has(value) ? value : "date";
}

async function init(): Promise<{ source: string; data: Record<string, unknown> }> {
  try {
    await initCdnBases();
  } catch (err) {
    // 初始化 CDN 失败时不阻塞插件启动，继续使用缓存或默认值
    console.error("[nhentai] CDN 初始化失败:", err);
  }
  try {
    await loadBlacklist();
  } catch (err) {
    // 黑名单加载失败不影响搜索，只是不过滤
    console.error("[nhentai] 黑名单加载失败:", err);
  }
  // 有 key 则校验（最多 3 次），失败抛错；无 key 直接通过。
  await validateApiKeyForInit();
  return {
    source: PLUGIN_ID,
    data: { ok: true },
  };
}

async function getInfo(): Promise<InfoContract> {
  return buildPluginInfo();
}

async function searchComic(payload: SearchComicPayload = {}): Promise<SearchResultContract> {
  await ensureBlacklistLoaded();
  const page = Math.max(1, toNumber(payload.page, 1));
  const rawKeyword = toText(payload.keyword);

  // 如果关键词是纯数字，伪装成普通搜索结果，直接打开该 ID 的漫画
  if (/^\d+$/.test(rawKeyword) && page === 1) {
    try {
      const gallery = await fetchGallery(rawKeyword);
      const item = buildListItem(gallery);
      const paging = {
        page: 1,
        pages: 1,
        total: 1,
        hasReachedMax: true,
      };
      return {
        source: PLUGIN_ID,
        extern: payload.extern ?? null,
        scheme: {
          version: "1.0.0",
          type: "searchResult",
          source: PLUGIN_ID,
          list: "comicGrid",
        },
        data: { paging, items: [item] },
        paging,
        items: [item],
      };
    } catch {
      // ID 不存在或请求失败，回退到普通搜索
    }
  }

  const keyword = buildSearchQuery(rawKeyword, payload.extern);
  const sort = currentSort(payload.extern);
  const data = await fetchJson<NhentaiSearchResponse>(buildSearchUrl(keyword, page, sort));
  const pages = Math.max(1, toNumber(data.num_pages, 1));
  const total = toNumber(data.total, asArray(data.result).length);
  const items = asArray<NhentaiGallery>(data.result).map(buildListItem);
  const paging = {
    page,
    pages,
    total,
    hasReachedMax: page >= pages,
  };

  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "searchResult",
      source: PLUGIN_ID,
      list: "comicGrid",
    },
    data: { paging, items },
    paging,
    items,
  };
}

async function getComicDetail(payload: ComicDetailPayload = {}): Promise<ComicDetailContract> {
  let comicId = toText(payload.comicId);
  if (comicId === "random") {
    comicId = await fetchRandomGalleryId();
  }
  const [apiKey, gallery, totalComments] = await Promise.all([
    loadApiKey(payload.extern ?? {}),
    fetchGallery(comicId),
    fetchCommentCount(comicId),
  ]);
  return {
    source: PLUGIN_ID,
    comicId,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "comicDetail",
      source: PLUGIN_ID,
    },
    data: {
      normal: buildNormalDetail(gallery, apiKey, totalComments),
      raw: gallery,
    },
  };
}

async function getPreview(payload: PreviewPayload = {}): Promise<PreviewContentContract> {
  const comicId = toText(payload.comicId);
  if (!comicId) throw new Error("comicId 不能为空");

  const gallery = await fetchGallery(comicId);
  const pages = asArray<NhentaiPage>(gallery.pages);
  const total = pages.length;
  const pageCount = Math.max(1, Math.ceil(total / PREVIEW_PAGE_SIZE));
  const page = Math.min(Math.max(1, toNumber(payload.page, 1)), pageCount);
  const start = (page - 1) * PREVIEW_PAGE_SIZE;
  const items = pages
    .slice(start, start + PREVIEW_PAGE_SIZE)
    .map((item, offset) => buildPreviewItem(comicId, item, start + offset));

  return {
    source: PLUGIN_ID,
    comicId,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "previewContent",
      source: PLUGIN_ID,
    },
    data: {
      preview: {
        items,
        paging: {
          page,
          pages: pageCount,
          total,
          hasReachedMax: page >= pageCount || items.length === 0,
        },
      },
    },
  };
}

async function getReadSnapshot(payload: ReadSnapshotPayload = {}): Promise<ReadSnapshotContract> {
  const comicId = toText(payload.comicId);
  const gallery = await fetchGallery(comicId);
  const chapter = buildChapterWithPages(gallery);
  const summary = buildChapterSummary(gallery);
  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    data: {
      comic: {
        id: galleryId(gallery),
        source: PLUGIN_ID,
        title: selectTitle(gallery),
        extern: { webUrl: `${WEB_BASE}/g/${galleryId(gallery)}/` },
      },
      chapter,
      chapters: [
        {
          id: summary.id,
          name: summary.name,
          order: summary.order,
          extern: summary.extern,
        },
      ],
    },
  };
}

async function getChapter(payload: ChapterPayload = {}): Promise<ChapterContentContract> {
  const comicId = toText(payload.comicId);
  if (!comicId) throw new Error("comicId 不能为空");

  const apiKey = await loadApiKey(payload.extern);
  if (!apiKey) throw await authError("请设置 nhentai API Key");

  const downloadUrl = await fetchDownloadUrl(comicId, apiKey);
  const zipBytes = await fetchBinary(downloadUrl);
  const zipPages = await storeZipImages(comicId, zipBytes);

  const gallery = await fetchGallery(comicId);
  const chapterSummary = buildChapterSummary(gallery);
  const pages = mergeZipPagesWithGallery(zipPages, gallery);
  const chapter: ChapterWithPages = { ...chapterSummary, pages };

  return {
    source: PLUGIN_ID,
    comicId,
    chapterId: MAIN_CHAPTER_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "chapterContent",
      source: PLUGIN_ID,
    },
    data: {
      comic: {
        id: galleryId(gallery),
        source: PLUGIN_ID,
        title: selectTitle(gallery),
        extern: { webUrl: `${WEB_BASE}/g/${galleryId(gallery)}/` },
      },
      chapter,
      chapters: [chapterSummary],
    },
  };
}

async function fetchImageBytes(
  payload: FetchImageBytesPayload = {},
): Promise<Uint8Array<ArrayBufferLike>> {
  const targetUrl = toText(payload.url);
  const imageKey = toText(toStringMap(payload.extern).imageKey);

  if (imageKey) {
    try {
      const nativeId = await cache.get<number | null>(imageKey, null);
      if (nativeId != null) {
        return await native.take(nativeId);
      }
    } catch {
      // nativeTake 失败或缓存未命中，继续回退到 URL 下载
    }
  }

  if (!targetUrl) throw new Error("url 不能为空");
  const res = await fetch(targetUrl, {
    headers: {
      Referer: `${WEB_BASE}/`,
      "User-Agent": "Breeze-plugin-nhentai/0.1.0",
      "x-rquickjs-host-offload-binary-v1": "1",
    },
    signal: AbortSignal.timeout(payload.timeoutMs || 30000),
  });
  if (!res.ok) {
    throw new Error(`图片请求失败: HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function getAdvancedSearchScheme(): Promise<AdvancedSearchContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "advancedSearch",
      title: "高级搜索",
      fields: [
        {
          key: "sortBy",
          kind: "choice",
          label: "排序",
          options: [
            { label: "最新", value: "date" },
            { label: "最热", value: "popular" },
            { label: "今日热门", value: "popular-today" },
            { label: "本周热门", value: "popular-week" },
            { label: "本月热门", value: "popular-month" },
          ],
        },
        {
          key: "languages",
          kind: "choice",
          label: "语言",
          options: [
            { label: "所有", value: "all" },
            { label: "仅中文", value: "chinese" },
            { label: "仅日文", value: "japanese" },
            { label: "仅英文", value: "english" },
          ],
        },
        {
          key: "pages",
          kind: "text",
          label: "页数（例：>20、<=50）",
        },
        {
          key: "favorites",
          kind: "text",
          label: "收藏数（例：>=100、<50）",
        },
        {
          key: "uploaded",
          kind: "text",
          label: "上传时间（例：<7d、>1m、<1y）",
        },
      ],
    },
    data: { values: { sortBy: "date", languages: "all" } },
  };
}

async function getComicListSceneBundle(): Promise<ComicListSceneBundleContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "comicListSceneBundle",
    },
    data: {
      scene: {
        title: "nhentai",
        source: PLUGIN_ID,
        body: {
          type: "pluginPagedComicList",
          request: {
            fnPath: "getRankingData",
            core: {},
            extern: { sortBy: "date" },
          },
        },
        filter: {
          fnPath: "getRankingFilterBundle",
          extern: {},
        },
      },
    },
  };
}

async function getRankingData(payload: SearchComicPayload = {}): Promise<ComicPagedListContract> {
  const result = await searchComic(payload);
  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "comicPagedList",
      source: PLUGIN_ID,
    },
    data: {
      items: result.items,
      hasReachedMax: result.paging.hasReachedMax,
    },
  };
}

async function getFavoritesData(payload: SearchComicPayload = {}): Promise<ComicPagedListContract> {
  const apiKey = await loadApiKey(payload.extern ?? {});
  if (!apiKey) {
    throw await authError("请设置 nhentai API Key");
  }

  const page = Math.max(1, toNumber(payload.page, 1));
  const keyword = toText(payload.keyword);
  const params = new URLSearchParams();
  params.set("page", String(page));
  if (keyword) params.set("q", keyword);

  const data = await fetchJson<NhentaiSearchResponse>(
    `${API_BASE}/favorites?${params.toString()}`,
    payload.extern,
  );
  const pages = Math.max(1, toNumber(data.num_pages, 1));
  const hasReachedMax = page >= pages;
  const items = asArray<NhentaiGallery>(data.result).map(buildListItem);

  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "comicPagedList",
      source: PLUGIN_ID,
    },
    data: { items, hasReachedMax },
  };
}

async function getPopularData(payload: SearchComicPayload = {}): Promise<ComicPagedListContract> {
  const galleries = await fetchPopularGalleries();
  const items = galleries.map(buildListItem);
  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "comicPagedList",
      source: PLUGIN_ID,
    },
    data: { items, hasReachedMax: true },
  };
}

async function getRandomData(payload: SearchComicPayload = {}): Promise<ComicPagedListContract> {
  const page = Math.max(1, toNumber(payload.page, 1));
  if (page > 1) {
    return {
      source: PLUGIN_ID,
      extern: payload.extern ?? null,
      scheme: {
        version: "1.0.0",
        type: "comicPagedList",
        source: PLUGIN_ID,
      },
      data: { items: [], hasReachedMax: true },
    };
  }
  const randomId = await fetchRandomGalleryId();
  const gallery = await fetchGallery(randomId);
  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "comicPagedList",
      source: PLUGIN_ID,
    },
    data: { items: [buildListItem(gallery)], hasReachedMax: true },
  };
}

async function toggleFavorite(payload: ToggleFavoritePayload = {}): Promise<ToggleFavoriteResult> {
  const apiKey = await loadApiKey(payload.extern ?? {});
  if (!apiKey) {
    throw await authError("请设置 nhentai API Key");
  }

  const comicId = toText(payload.comicId);
  if (!comicId) {
    throw new Error("comicId 不能为空");
  }

  const currentFavorite = Boolean(payload.currentFavorite);
  const method = currentFavorite ? "DELETE" : "POST";
  const res = await fetch(`${API_BASE}/galleries/${encodeURIComponent(comicId)}/favorite`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `Key ${apiKey}`,
      Referer: `${WEB_BASE}/`,
      "User-Agent": "Breeze-plugin-nhentai/0.1.0",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`nhentai 收藏操作失败: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { favorited?: boolean };
  return { favorited: Boolean(data.favorited), nextStep: "none" };
}

async function listFavoriteFolders(): Promise<ListFavoriteFoldersResult> {
  return { items: [{ id: "default", name: "默认收藏夹" }] };
}

async function moveFavoriteToFolder(
  payload: MoveFavoriteToFolderPayload = {},
): Promise<{ ok: boolean }> {
  void payload;
  return { ok: true };
}

async function getRankingFilterBundle(): Promise<FilterBundleContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      title: "筛选",
      fields: [
        {
          key: "sortBy",
          kind: "choice",
          label: "排序",
          options: [
            {
              label: "最新",
              value: "date",
              result: { extern: { sortBy: "date" } },
            },
            {
              label: "最热",
              value: "popular",
              result: { extern: { sortBy: "popular" } },
            },
            {
              label: "今日热门",
              value: "popular-today",
              result: { extern: { sortBy: "popular-today" } },
            },
            {
              label: "本周热门",
              value: "popular-week",
              result: { extern: { sortBy: "popular-week" } },
            },
            {
              label: "本月热门",
              value: "popular-month",
              result: { extern: { sortBy: "popular-month" } },
            },
          ],
        },
        {
          key: "languages",
          kind: "choice",
          label: "语言",
          options: [
            {
              label: "所有",
              value: "all",
              result: { extern: { languages: "all" } },
            },
            {
              label: "仅中文",
              value: "chinese",
              result: { extern: { languages: "chinese" } },
            },
            {
              label: "仅日文",
              value: "japanese",
              result: { extern: { languages: "japanese" } },
            },
            {
              label: "仅英文",
              value: "english",
              result: { extern: { languages: "english" } },
            },
          ],
        },
      ],
    },
    data: { values: { sortBy: "date", languages: "all" } },
  };
}

async function getCommentFeed(payload: CommentFeedPayload = {}): Promise<CommentFeedContract> {
  const comicId = toText(payload.comicId);
  if (!comicId) throw new Error("comicId 不能为空");

  const page = Math.max(1, toNumber(payload.page, 1));
  const params = new URLSearchParams();
  params.set("page", String(page));
  params.set("per_page", "50");

  const data = await fetchJson<NhentaiCommentResponse>(
    `${API_BASE}/galleries/${encodeURIComponent(comicId)}/comments?${params.toString()}`,
    payload.extern,
  );
  const pages = Math.max(1, toNumber(data.num_pages, 1));
  const hasReachedMax = page >= pages;
  const items: CommentItem[] = asArray<NhentaiComment>(data.result).map((comment, index) => {
    const author = asRecord(comment.poster);
    const avatarPath = toText(author.avatar_url);
    const avatarUrl = avatarPath ? absolutize(cdnBases.image, avatarPath) : "";
    return {
      id: toText(comment.id) || `comment-${index + 1}`,
      author: {
        name: toText(author.username) || "anonymous",
        avatar: {
          url: avatarUrl || NOT_FOUND_IMAGE_URL,
          path: avatarPath,
        },
      },
      content: toText(comment.body),
      createdAt: formatDate(comment.post_date),
      replyCount: 0,
      replies: [],
      extern: {},
    };
  });

  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: { version: "1.0.0", type: "commentFeed" },
    data: {
      topItems: [],
      items,
      paging: { hasReachedMax },
      replyMode: "embedded",
      canComment: { comic: false, reply: false },
    },
  };
}

async function onApiKeyChanged(payload: Record<string, unknown> = {}): Promise<{
  ok: boolean;
  message: string;
  raw: unknown;
}> {
  const apiKey = toText(payload.value);
  console.log("API Key changed:", apiKey);
  if (!apiKey) {
    return {
      ok: false,
      message: "API Key 不能为空",
      raw: "",
    };
  }

  // 新 key 服务端可能有同步延迟：401/403 连判 3 次（间隔 3s）都失败才判无效；
  // 网络异常/5xx 不判无效（validateApiKey 已放行），存下来后面 init 再验。
  let invalidCount = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (await validateApiKey(apiKey)) {
      invalidCount = 0;
      break;
    }
    invalidCount += 1;
    console.warn(`[nhentai] api key check ${attempt}/3 invalid`);
    if (attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  if (invalidCount >= 3) {
    await clearApiKey();
    await showInvalidApiKeyWarning();
    return {
      ok: false,
      message: "API Key 已失效请重新设置 nhentai API Key",
      raw: "",
    };
  }

  // 存裸字符串：Dart 侧 jsonDecode 失败存原串，load 读 parsed.value 即原 key。
  // 之前包了一层 {value} 导致 Dart 解一层后 value 还是对象，读出来变 "[object Object]"。
  await pluginConfig.save(API_KEY_CONFIG_KEY, apiKey);
  return {
    ok: true,
    message: "API Key 已保存",
    raw: apiKey,
  };
}

async function getLoginBundle(): Promise<LoginBundleContract> {
  const apiKey = await loadApiKey({});
  return buildLoginBundle(PLUGIN_ID, {
    title: "nhentai 登录",
    fields: [
      {
        key: API_KEY_CONFIG_KEY,
        kind: "text",
        label: "nhentai API Key",
        help: "在 nhentai 设置页获取 API Key 后粘贴到此处",
        required: true,
      },
    ],
    submitFnPath: "submitApiKeyLogin",
    submitText: "保存",
    values: { [API_KEY_CONFIG_KEY]: apiKey },
  });
}

async function submitApiKeyLogin(
  payload: Record<string, unknown> = {},
): Promise<LoginSubmitResult> {
  const record = payload as Record<string, unknown>;
  const core = (record.core ?? {}) as Record<string, unknown>;
  const apiKey =
    record.values !== undefined || core.values !== undefined
      ? toText(readLoginValues(payload)[API_KEY_CONFIG_KEY])
      : toText(record.value ?? record[API_KEY_CONFIG_KEY]);
  const result = await onApiKeyChanged({ ...payload, value: apiKey });
  if (!result.ok) {
    throw new Error(result.message || "API Key 无效");
  }
  return {
    source: PLUGIN_ID,
    message: result.message || "API Key 已保存",
    data: { message: result.message || "API Key 已保存", ok: true },
  };
}

/**
 * 旧宿主（< 3.0.34，不懂 getLoginBundle）才显示 settings apiKey 区。
 * 三段比较：缺段按 0 补齐。
 */
function compareVersions(a: string, b: string): number {
  // dart.getAppVersion 返回 JSON 编码串（首尾带引号），先剥掉。
  const clean = (v: string) =>
    String(v ?? "")
      .trim()
      .replace(/^"+|"+$/g, "");
  const pa = clean(a)
    .split(".")
    .map((x) => Number(x) || 0);
  const pb = clean(b)
    .split(".")
    .map((x) => Number(x) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function isLegacyHost(): Promise<boolean> {
  const version = await flutterTools.getAppVersion();
  return compareVersions(version, "3.0.34") < 0;
}

/**
 * 新宿主抛 unauthorized（跳登录页），旧宿主抛老格式普通 Error
 *（旧登录页是账号密码表单，nhentai 用不上；toast 指引去设置页）。
 */
async function authError(message: string): Promise<Error> {
  if (await isLegacyHost()) return new Error(message);
  return buildUnauthorizedError(PLUGIN_ID, message);
}

async function getSettingsBundle(): Promise<SettingsBundleContract> {
  const apiKey = await loadApiKey({});
  const legacyHost = await isLegacyHost();
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "settings",
      sections: legacyHost
        ? [
            {
              id: "account",
              title: "账户",
              fields: [
                {
                  key: API_KEY_CONFIG_KEY,
                  kind: "text",
                  label: "nhentai API Key",
                  persist: true,
                  fnPath: "onApiKeyChanged",
                },
              ],
            },
          ]
        : [],
    },
    data: {
      canShowUserInfo: true,
      canLogin: true,
      values: legacyHost ? { [API_KEY_CONFIG_KEY]: apiKey } : {},
    },
  };
}

export async function getCapabilitiesBundle(): Promise<CapabilitiesBundleContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0" as const,
      type: "capabilities" as const,
      actions: [],
    },
    data: {},
  };
}

async function getUserInfoBundle(): Promise<UserInfoBundleContract> {
  const apiKey = await loadApiKey({});
  if (!apiKey) {
    return {
      source: PLUGIN_ID,
      scheme: { version: "1.0.0", type: "userInfo" },
      data: {
        title: "未登录",
        avatar: createImage({
          id: "",
          url: "",
          name: "avatar",
          path: "",
          extern: {},
        }),
        lines: ["请设置 nhentai API Key"],
      },
    };
  }

  if (!(await validateApiKey(apiKey))) {
    await clearApiKey();
    await showInvalidApiKeyWarning();
    return {
      source: PLUGIN_ID,
      scheme: { version: "1.0.0", type: "userInfo" },
      data: {
        title: "未登录",
        avatar: createImage({
          id: "",
          url: "",
          name: "avatar",
          path: "",
          extern: {},
        }),
        lines: ["API Key 已失效，请重新设置 nhentai API Key"],
      },
    };
  }

  try {
    const user = await fetchJson<{
      id?: number | string;
      username?: string;
      slug?: string;
      avatar_url?: string;
      about?: string;
      favorite_tags?: string;
    }>(`${API_BASE}/user`, {}, 10000);
    const username = toText(user.username) || "User";
    const avatarPath = toText(user.avatar_url);
    const avatarUrl = avatarPath ? absolutize(cdnBases.image, avatarPath) : "";
    const lines = [`ID: ${toText(user.id) || ""}`, `Slug: ${toText(user.slug) || ""}`];
    const about = toText(user.about);
    if (about) lines.push(`简介: ${about}`);
    const favoriteTags = toText(user.favorite_tags);
    if (favoriteTags) lines.push(`偏好标签: ${favoriteTags}`);

    return {
      source: PLUGIN_ID,
      scheme: { version: "1.0.0", type: "userInfo" },
      data: {
        title: username,
        avatar: createImage({
          id: String(user.id ?? ""),
          url: avatarUrl,
          name: "avatar",
          path: avatarPath,
          extern: {},
        }),
        lines,
      },
    };
  } catch {
    return {
      source: PLUGIN_ID,
      scheme: { version: "1.0.0", type: "userInfo" },
      data: {
        title: "获取失败",
        avatar: createImage({
          id: "",
          url: "",
          name: "avatar",
          path: "",
          extern: {},
        }),
        lines: ["请检查 API Key 是否有效"],
      },
    };
  }
}

async function getPluginHomePagesBundle(): Promise<PluginHomePagesBundleContract> {
  const latestTab: PluginHomeTab = {
    id: "latest",
    title: "最新",
    scene: {
      title: "nhentai",
      source: PLUGIN_ID,
      body: {
        type: "pluginPagedComicList",
        request: {
          fnPath: "getRankingData",
          core: {},
          extern: { sortBy: "date" },
        },
      },
      filter: {
        fnPath: "getRankingFilterBundle",
        extern: {},
      },
    },
  };
  const popularTab: PluginHomeTab = {
    id: "popular",
    title: "热门",
    scene: {
      title: "今日热门",
      source: PLUGIN_ID,
      body: {
        type: "pluginPagedComicList",
        request: {
          fnPath: "getPopularData",
          core: {},
          extern: {},
        },
      },
    },
  };
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "homePagesBundle",
    },
    data: {
      tabs: [latestTab, popularTab],
    },
  };
}

async function getPluginCloudFavoritePagesBundle(): Promise<PluginCloudFavoritePagesBundleContract> {
  const favoritesTab: PluginHomeTab = {
    id: "favorites",
    title: "收藏",
    scene: {
      title: "我的收藏",
      source: PLUGIN_ID,
      body: {
        type: "pluginPagedComicList",
        request: {
          fnPath: "getFavoritesData",
          core: {},
          extern: {},
        },
      },
    },
  };
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "cloudFavoritePagesBundle",
    },
    data: {
      tabs: [favoritesTab],
    },
  };
}

export default {
  init,
  getInfo,
  getLoginBundle,
  submitApiKeyLogin,
  searchComic,
  getComicDetail,
  getPreview,
  getReadSnapshot,
  getChapter,
  fetchImageBytes,
  getAdvancedSearchScheme,
  getComicListSceneBundle,
  getRankingData,
  getFavoritesData,
  getPopularData,
  getRandomData,
  getRankingFilterBundle,
  getCommentFeed,
  getSettingsBundle,
  getCapabilitiesBundle,
  onApiKeyChanged,
  getUserInfoBundle,
  toggleFavorite,
  listFavoriteFolders,
  moveFavoriteToFolder,
  getPluginHomePagesBundle,
  getPluginCloudFavoritePagesBundle,
};
