import { getStorageItem, setStorageItem, showSyncingIndicator, removeSyncingIndicator } from "./browser";
import { getConfiguration, isConfigurationComplete } from "./configuration";
import { LinkdingApi } from "./linkding";

const SERVER_METADATA_CACHE_KEY = "ld_server_metadata_cache";
const BOOKMARK_HASHSET_KEY = "ld_bookmark_hashset";
const BOOKMARK_SYNC_METADATA_KEY = "ld_bookmark_sync_metadata";
const LAST_FULL_SCAN_KEY = "ld_last_full_scan";
const FULL_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const BOOKMARK_PAGE_SIZE = 1000;

async function hashUrl(url) {
  const encoder = new TextEncoder();
  const data = encoder.encode(url);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function getBookmarkHashSet() {
  const json = await getStorageItem(BOOKMARK_HASHSET_KEY);
  return json ? new Set(JSON.parse(json)) : new Set();
}

async function saveBookmarkHashSet(hashSet) {
  const json = JSON.stringify(Array.from(hashSet));
  await setStorageItem(BOOKMARK_HASHSET_KEY, json);
}

async function getLastFullScanTime() {
  const timestamp = await getStorageItem(LAST_FULL_SCAN_KEY);
  return timestamp ? new Date(timestamp) : null;
}

async function saveLastFullScanTime(timestamp = new Date().toISOString()) {
  await setStorageItem(LAST_FULL_SCAN_KEY, timestamp);
}

async function performFullScan(configuration) {
  const api = new LinkdingApi(configuration);
  const hashSet = new Set();
  let nextQuery = { limit: BOOKMARK_PAGE_SIZE };
  let maxModified = null;
  let totalBookmarks = 0;
  let processedBookmarks = 0;
  const startTime = Date.now();

  try {
    // Fetch total count of bookmarks (if API supports it)
    const initialPage = await api.getBookmarks({ limit: 1 });
    totalBookmarks = initialPage?.count || 0;

    while (true) {
      const page = await api.getBookmarks(nextQuery);
      const results = Array.isArray(page)
        ? page
        : Array.isArray(page?.results)
          ? page.results
          : [];
      const next = page && typeof page === "object" ? page.next : null;

      for (const bookmark of results) {
        if (bookmark?.url) {
          const urlHash = await hashUrl(bookmark.url);
          hashSet.add(urlHash);
        }

        const modifiedAt = bookmark?.date_modified || bookmark?.date_added;
        if (modifiedAt && (!maxModified || modifiedAt > maxModified)) {
          maxModified = modifiedAt;
        }
      }

      processedBookmarks += results.length;
      const percentage = totalBookmarks
        ? Math.min(Math.round((processedBookmarks / totalBookmarks) * 100), 100)
        : 0;

      // Only show the badge if 1 seconds have passed since the start
      if (Date.now() - startTime > 1000) {
        showSyncingIndicator(percentage);
      }

      if (!next) {
        break;
      }

      nextQuery = { pageUrl: next };
    }

    await saveBookmarkHashSet(hashSet);
    const runTimestamp = new Date().toISOString();
    const syncTimestamp = maxModified ?? runTimestamp;
    await saveSyncMetadata({ modifiedSince: syncTimestamp });
    await saveLastFullScanTime(runTimestamp);
  } catch (error) {
    console.error("Error during full scan:", error);
  } finally {
    removeSyncingIndicator();
  }
}

async function ensureBookmarkIndexUpToDate(configuration) {
  const lastFullScan = await getLastFullScanTime();
  const now = Date.now();

  if (!lastFullScan || now - lastFullScan.getTime() > FULL_SCAN_INTERVAL_MS) {
    showSyncingIndicator();
    try {
      await performFullScan(configuration);
    } finally {
      removeSyncingIndicator();
    }
  } else {
    await syncBookmarks(configuration);
  }
}

export async function loadServerMetadata(url, precacheRequest = false) {
  const configuration = await getConfiguration();
  const hasCompleteConfiguration = isConfigurationComplete(configuration);

  if (!hasCompleteConfiguration || !url || !url.match(/^http(s)?:\/\//)) {
    return null;
  }

  await ensureBookmarkIndexUpToDate(configuration);

  const hashSet = await getBookmarkHashSet();
  const cachedMetadata = await getCachedServerMetadata();

  if (cachedMetadata && cachedMetadata.metadata?.url === url) {
    if (cachedMetadata.bookmark?.url) {
      const urlHash = await hashUrl(cachedMetadata.bookmark.url);
      if (!hashSet.has(urlHash)) {
        hashSet.add(urlHash);
        await saveBookmarkHashSet(hashSet);
      }
    }
    return cachedMetadata;
  }

  const shouldFetchMetadata = configuration.precacheEnabled || !precacheRequest;

  if (!shouldFetchMetadata) {
    const urlHash = await hashUrl(url);
    if (hashSet.has(urlHash)) {
      // Avoid hitting the API by answering from the locally synced hash set.
      return {
        bookmark: { url },
        metadata: { url },
      };
    }
    return null;
  }

  const api = new LinkdingApi(configuration);
  try {
    const tabMetadata = await api.check(url);
    // Linkding <v1.17 does not return full bookmark data from check API
    // In that case fetch the bookmark with a separate request
    if (tabMetadata.bookmark && !tabMetadata.bookmark.date_added) {
      tabMetadata.bookmark = await api.getBookmark(tabMetadata.bookmark.id);
    }

    if (tabMetadata.bookmark?.url) {
      const urlHash = await hashUrl(tabMetadata.bookmark.url);
      if (!hashSet.has(urlHash)) {
        hashSet.add(urlHash);
        await saveBookmarkHashSet(hashSet);
      }
    }

    await cacheServerMetadata(tabMetadata);
    return tabMetadata;
  } catch (e) {
    console.error(e);
    return null;
  }
}

export async function getCachedServerMetadata() {
  const json = await getStorageItem(SERVER_METADATA_CACHE_KEY);
  return json ? JSON.parse(json) : null;
}

export async function cacheServerMetadata(tabMetadata) {
  const json = JSON.stringify(tabMetadata);
  await setStorageItem(SERVER_METADATA_CACHE_KEY, json);
}

export async function clearCachedServerMetadata() {
  await cacheServerMetadata(null);
}

export async function removeBookmarkFromIndex(url) {
  if (!url) {
    return;
  }

  const hashSet = await getBookmarkHashSet();
  const urlHash = await hashUrl(url);
  if (hashSet.delete(urlHash)) {
    await saveBookmarkHashSet(hashSet);
  }
}

export async function getSyncMetadata() {
  const json = await getStorageItem(BOOKMARK_SYNC_METADATA_KEY);
  return json ? JSON.parse(json) : { modifiedSince: null };
}

export async function saveSyncMetadata(metadata) {
  const json = JSON.stringify(metadata);
  await setStorageItem(BOOKMARK_SYNC_METADATA_KEY, json);
}

export async function syncBookmarks(configuration) {
  const syncMetadata = await getSyncMetadata();
  const modifiedSince = syncMetadata.modifiedSince;

  if (!modifiedSince) {
    return;
  }

  const api = new LinkdingApi(configuration);
  const hashSet = await getBookmarkHashSet();
  let nextQuery = { modifiedSince, limit: BOOKMARK_PAGE_SIZE };
  let hasChanges = false;
  let maxModified = modifiedSince ?? null;

  try {
    while (true) {
      const page = await api.getBookmarks(nextQuery);
      const results = Array.isArray(page)
        ? page
        : Array.isArray(page?.results)
          ? page.results
          : [];
      const next = page && typeof page === "object" ? page.next : null;

      results.forEach((bookmark) => {
        if (bookmark?.url && !hashSet.has(bookmark.url)) {
          hashSet.add(bookmark.url);
          hasChanges = true;
        }

        const modifiedAt = bookmark?.date_modified || bookmark?.date_added;
        if (modifiedAt && (!maxModified || modifiedAt > maxModified)) {
          maxModified = modifiedAt;
        }
      });

      if (!next) {
        break;
      }

      nextQuery = { pageUrl: next };
    }

    if (hasChanges) {
      await saveBookmarkHashSet(hashSet);
    }

    const runTimestamp = new Date().toISOString();
    const nextModifiedSince = maxModified ?? runTimestamp;
    await saveSyncMetadata({ modifiedSince: nextModifiedSince });
  } catch (error) {
    console.error("Error syncing bookmarks:", error);
  }
}
