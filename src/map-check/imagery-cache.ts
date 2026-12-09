// SPDX-License-Identifier: GPL-3.0-or-later
// The MapLibre protocol and IndexedDB design follow SloppyLogExplorer's
// sloppy_log_explorer/imagery_tiles.py at f6e0f0f5a1a7cb477f4464cac534fa49d49b9808.
import type { AddProtocolAction } from "maplibre-gl";
import tileUrl from "./imagery.jpg?url";
import { imageryTile } from "./fixture";

const storeName = "tiles";
const tileKey = `${imageryTile.z}/${imageryTile.x}/${imageryTile.y}`;
export const imageryTiles = "rle-fixture-imagery://tile/{z}/{x}/{y}";
export const imageryProtocol = "rle-fixture-imagery";

export interface ImageryStats {
  providerRequests: number;
  cacheWrites: number;
  cacheHits: number;
  cacheMisses: number;
}

function openCache(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("rusty-log-explorer-map-check-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readTile(database: IDBDatabase): Promise<Blob | undefined> {
  return new Promise((resolve, reject) => {
    const request = database.transaction(storeName).objectStore(storeName).get(tileKey);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function writeTile(database: IDBDatabase, tile: Blob): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, "readwrite");
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.objectStore(storeName).put(tile, tileKey);
  });
}

export function makeImageryCache(providerOffline: () => boolean, updateStats: (stats: ImageryStats) => void) {
  let database: Promise<IDBDatabase> | undefined;
  const stats = { providerRequests: 0, cacheWrites: 0, cacheHits: 0, cacheMisses: 0 };

  const load: AddProtocolAction = async (request, controller) => {
    const tile = new URL(request.url).pathname.slice(1);
    if (tile !== tileKey) throw Object.assign(new Error("Outside the synthetic imagery tile"), { status: 404 });
    const { signal } = controller;
    const offline = providerOffline();
    database ??= openCache();
    const db = await database;
    signal.throwIfAborted();
    const cached = await readTile(db);
    signal.throwIfAborted();
    if (cached) {
      const data = await cached.arrayBuffer();
      signal.throwIfAborted();
      stats.cacheHits += 1;
      updateStats(stats);
      return { data };
    }
    if (offline) {
      stats.cacheMisses += 1;
      updateStats(stats);
      throw Object.assign(new Error("Synthetic tile has not been cached"), { status: 404 });
    }
    stats.providerRequests += 1;
    updateStats(stats);
    // Vite packages this controlled provider with the application. Bypass the HTTP
    // cache so a fresh MapLibre imagery request demonstrates the IndexedDB path.
    const response = await fetch(tileUrl, { signal, cache: "no-store" });
    if (!response.ok) throw new Error(`Synthetic imagery returned HTTP ${response.status}`);
    const blob = await response.blob();
    signal.throwIfAborted();
    await writeTile(db, blob);
    stats.cacheWrites += 1;
    updateStats(stats);
    const data = await blob.arrayBuffer();
    signal.throwIfAborted();
    return { data };
  };

  return {
    load,
    close: () => { void database?.then(db => db.close(), () => undefined); },
  };
}
