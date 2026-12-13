require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const axios = require('axios');
const { exec } = require('child_process');
const { WebSocketServer } = require('ws');
const store = require('./store'); // runs JSON→sqlite migration at require time
const { decodeHtmlEntities, loadLibrary: loadLibraryUtil, detectComposerFromSongs, getBestImage, fetchFromMusicServiceOfficial, fetchWithFallback, generateJioSaavnAuthToken, generateJioSaavnAuthUrls } = require('./utils');
const { PRIMARY_API, FALLBACK_API } = require('./constants');
const { createClerkClient, verifyToken } = require('@clerk/backend');
const Fuse = require('fuse.js');

// Clerk client for session verification — sync endpoints require a valid
// session token; the stream/search proxy stays open for guests (Spotify-style
// browse-without-account, authenticated sync for your library).
let clerkClient = null;
if (process.env.CLERK_SECRET_KEY) {
  clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
}

const app = express();
app.set('trust proxy', 1); // honor X-Forwarded-For on Render so req.ip is the real client
const PORT = process.env.PORT || 3001;
const MUSIC_DIR = process.env.MUSIC_DIR || '/Volumes/media/music';
const LIBRARY_FILE = path.join(__dirname, '../data/music-library.json');

// Check if we're in production mode
const isProduction = process.env.NODE_ENV === 'production';

// Music Service API Configuration
const MUSIC_API_BASE = PRIMARY_API;

// YouTube Data API Configuration
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
const YOUTUBE_PLAYLIST_ID = 'PL4fGSI1pDJn4WX22qg1Po7qKOwOb4H6Sk'; // YouTube Music Global Charts - Tamil

// Cache for music directory availability and library data
let musicDirAvailable = null;
let libraryCache = null;
let libraryCacheTime = null;

// Indexes for O(1) lookups
let songIdIndex = null; // Map<songId, { song, album }>
let albumIdIndex = null; // Map<albumId, album>

// Download progress tracking
const downloadProgress = new Map(); // { downloadId: { progress, current, total, status, error } }

// Check if MUSIC_DIR is available
function isMusicDirAvailable() {
  if (musicDirAvailable !== null) {
    return musicDirAvailable;
  }
  musicDirAvailable = fs.existsSync(MUSIC_DIR);
  return musicDirAvailable;
}

// Build indexes for O(1) lookups
function buildIndexes() {
  // Clear cache to ensure fresh data
  libraryCache = null;
  libraryCacheTime = 0;
  const library = loadLibrary();
  songIdIndex = new Map();
  albumIdIndex = new Map();
  
  library.albums?.forEach(album => {
    albumIdIndex.set(album.id, album);
    album.songs?.forEach(song => {
      songIdIndex.set(song.id, { song, album });
    });
  });
}

// Load library data with caching
function loadLibrary() {
  const now = Date.now();
  // Cache for 5 seconds (reduced from 30 for faster local status updates)
  if (libraryCache && libraryCacheTime && (now - libraryCacheTime) < 5000) {
    return libraryCache;
  }
  
  // In production, library file may not exist - return empty library
  if (!fs.existsSync(LIBRARY_FILE)) {
    libraryCache = { albums: [] };
    libraryCacheTime = now;
    return libraryCache;
  }
  
  libraryCache = loadLibraryUtil(LIBRARY_FILE);
  libraryCacheTime = now;
  return libraryCache;
}

// Invalidate library cache (call after downloads)
function invalidateLibraryCache() {
  libraryCache = null;
  libraryCacheTime = null;
  songIdIndex = null;
  albumIdIndex = null;
}

// Check if a song is local (exists in library and file exists on disk)
function isSongLocal(songId) {
  if (!isMusicDirAvailable()) return false;
  
  // Build indexes if not available
  if (!songIdIndex || !albumIdIndex) {
    buildIndexes();
  }
  
  const indexed = songIdIndex.get(songId);
  if (indexed && indexed.song && indexed.song.audioPath && fs.existsSync(indexed.song.audioPath)) {
    return true;
  }
  return false;
}

// Check if an album is local (exists in library and at least one song file exists)
function isAlbumLocal(albumId) {
  if (!isMusicDirAvailable()) return false;
  
  // Build indexes if not available
  if (!songIdIndex || !albumIdIndex) {
    buildIndexes();
  }
  
  const album = albumIdIndex.get(albumId);
  if (album && album.songs && album.songs.length > 0) {
    // Check if at least one song file exists
    return album.songs.some(s => s.audioPath && fs.existsSync(s.audioPath));
  }
  return false;
}

// Get local metadata for an album (isLocal, songCount, totalTracks)
function getAlbumLocalDetails(albumId) {
  if (!isMusicDirAvailable()) return { isLocal: false, totalTracks: null, songCount: 0 };
  
  // Build indexes if not available
  if (!songIdIndex || !albumIdIndex) {
    buildIndexes();
  }
  
  const album = albumIdIndex.get(albumId);
  const isLocal = !!(album && album.songs && album.songs.length > 0 && album.songs.some(s => s.audioPath && fs.existsSync(s.audioPath)));
  
  return {
    isLocal,
    totalTracks: isLocal ? (album.totalTracks || null) : null,
    songCount: isLocal ? (album.songs.length || 0) : 0
  };
}

// Configure CORS
const corsOptions = {
  origin: isProduction 
    ? process.env.VITE_APP_URL || 'https://your-vercel-app.vercel.app'
    : true, // Allow all origins in development
  credentials: true
};
app.use(cors(corsOptions));
app.use(express.json({ limit: '2mb' })); // full library snapshots (playlists+history+collections) can exceed the 100KB default

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now(), backend: store.name })
});

// ─── Auth + per-user library sync ───────────────────────────────────────────
// Sessions are verified against Clerk (stateless, no cookie storage). User
// data persists to data/users/<userId>.json — on Render's free tier that disk
// is ephemeral across redeploys, so treat this as a best-effort cache; the
// client keeps localStorage as the always-on copy and re-uploads on login.

const USER_DATA_DIR = path.join(__dirname, '../data/users');

async function requireUser(req, res, next) {
  if (!clerkClient) return res.status(503).json({ success: false, error: 'Auth not configured' });
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ success: false, error: 'Missing session token' });
    const payload = await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY });
    if (!payload?.sub) return res.status(401).json({ success: false, error: 'Invalid session' });
    req.userId = payload.sub;
    next();
  } catch (e) {
    return res.status(401).json({ success: false, error: 'Invalid session token' });
  }
}

// Storage delegates — sqlite primary, JSON fallback (see src/store.js).
function loadUserData(userId) { return store.load(userId); }
function saveUserData(userId, data) { store.save(userId, data); }

// Pull the user's library (liked songs + playlists + history + collections)
app.get('/api/me/library', requireUser, (req, res) => {
  const data = loadUserData(req.userId);
  res.json({ success: true, data: data || { v: 1, ts: 0, likedSongs: [], playlists: {} } });
});

const slimLibrarySong = (s) => ({
  id: String(s?.id || '').slice(0, 200),
  name: String(s?.name || '').slice(0, 500),
  artist: String(s?.artist || '').slice(0, 500),
  album: String(s?.album || '').slice(0, 500),
  albumId: String(s?.albumId || ''),
  duration: Number(s?.duration) || 0,
  image: String(s?.image || '').slice(0, 1000),
  isLocal: !!s?.isLocal,
  ...(s?.addedAt ? { addedAt: Number(s.addedAt) } : {})
});

// Push the user's library — size-capped to keep the JSON store sane.
// history/savedAlbums/followedArtists are optional additive fields so older
// clients keep working.
app.put('/api/me/library', requireUser, (req, res) => {
  const { v, ts, likedSongs, playlists, folders, history, savedAlbums, followedArtists, removedAlbums, removedArtists, historyClearedAt, likedMeta, hiddenSongs, hiddenArtists, explicitFilter, dataSaver, normalizeVolume, shareActivity, shareActivityAt, displayName } = req.body || {};
  if (!Array.isArray(likedSongs) || typeof playlists !== 'object' || playlists === null) {
    return res.status(400).json({ success: false, error: 'Bad payload' });
  }
  const safePlaylists = {};
  for (const [id, p] of Object.entries(playlists).slice(0, 200)) {
    if (!p || typeof p !== 'object') continue;
    safePlaylists[id] = {
      id: p.id || id,
      name: typeof p.name === 'string' ? p.name.slice(0, 200) : 'Untitled Playlist',
      createdAt: Number(p.createdAt) || Date.now(),
      updatedAt: Number(p.updatedAt) || Number(p.createdAt) || Date.now(),
      pinned: !!p.pinned,
      // folderId MUST round-trip — stripping it here would wipe the
      // client's folder assignment on that same device's next pull.
      ...(p.folderId ? { folderId: String(p.folderId).slice(0, 200) } : {}),
      // weekly-mix markers must round-trip or fresh devices regenerate dupes
      ...(p.weeklyMix ? { weeklyMix: true } : {}),
      ...(p.weeklyMixWeek ? { weeklyMixWeek: String(p.weeklyMixWeek).slice(0, 20) } : {}),
      removed: p.removed && typeof p.removed === 'object' ? p.removed : {},
      songs: Array.isArray(p.songs) ? p.songs.slice(0, 2000).map(slimLibrarySong).filter(s => s.id) : []
    };
  }
  const safeFolders = {};
  if (folders && typeof folders === 'object') {
    for (const [id, f] of Object.entries(folders).slice(0, 200)) {
      if (!f || typeof f !== 'object') continue;
      safeFolders[id] = {
        id: f.id || id,
        name: typeof f.name === 'string' ? f.name.slice(0, 200) : 'Folder',
        createdAt: Number(f.createdAt) || Date.now(),
        updatedAt: Number(f.updatedAt) || Number(f.createdAt) || Date.now()
      };
    }
  }
  const data = { v: v || 1, ts: Number(ts) || Date.now() };
  const existingDoc = loadUserData(req.userId) || {};
  // Tombstones — deletes propagate through the union merges below, else an
  // un-save / unlike / clear-history silently resurrects on the next pull.
  const unionTombstones = (existing, incoming) => {
    const m = new Map();
    for (const t of [...(existing || []), ...(incoming || [])]) {
      if (!t?.id) continue;
      const pts = m.get(t.id) || 0;
      if ((t.ts || 0) > pts) { m.delete(t.id); m.set(t.id, Number(t.ts)); } // re-insert keeps eviction order
    }
    return [...m.entries()].map(([id, ts]) => ({ id, ts })).slice(-500);
  };
  data.tombstones = {
    albums: unionTombstones(existingDoc.tombstones?.albums, Array.isArray(removedAlbums) ? removedAlbums : []),
    artists: unionTombstones(existingDoc.tombstones?.artists, Array.isArray(removedArtists) ? removedArtists : []),
    songs: unionTombstones(existingDoc.tombstones?.songs, Array.isArray(req.body?.removedSongs) ? req.body.removedSongs : []),
    playlists: unionTombstones(existingDoc.tombstones?.playlists, Array.isArray(req.body?.removedPlaylists) ? req.body.removedPlaylists : []),
    folders: unionTombstones(existingDoc.tombstones?.folders, Array.isArray(req.body?.removedFolders) ? req.body.removedFolders : []),
    hiddenSongs: unionTombstones(existingDoc.tombstones?.hiddenSongs, Array.isArray(req.body?.removedHiddenSongs) ? req.body.removedHiddenSongs : []),
    hiddenArtists: unionTombstones(existingDoc.tombstones?.hiddenArtists, Array.isArray(req.body?.removedHiddenArtists) ? req.body.removedHiddenArtists : [])
  };
  data.historyClearedAt = Math.max(
    Number(existingDoc.historyClearedAt) || 0,
    Number(historyClearedAt) || 0
  );

  if (Array.isArray(history)) {
    // History is append-only — union by id+ts with the existing doc so two
    // devices pushing different sessions don't clobber each other, and
    // repeat plays (count stats, "On Repeat") survive the merge.
    const existing = existingDoc.history || [];
    const byKey = new Map();
    for (const s of [...existing, ...history.slice(0, 200)]) {
      const slim = { ...slimLibrarySong(s), ts: Number(s?.ts) || 0 };
      if (slim.id) byKey.set(`${slim.id}:${slim.ts}`, slim);
    }
    data.history = [...byKey.values()]
      .filter(s => s.ts > data.historyClearedAt) // cleared history stays cleared
      .sort((a, b) => b.ts - a.ts).slice(0, 200);
  }
  const slimCollection = (item, tsKey) => item && typeof item === 'object' ? {
    id: String(item.id || '').slice(0, 200),
    name: String(item.name || '').slice(0, 300),
    artist: String(item.artist || '').slice(0, 300),
    image: String(item.image || '').slice(0, 1000),
    [tsKey]: Number(item[tsKey]) || 0
  } : null;
  // Collections are additive — union by id with the existing doc (newest
  // per-item ts wins), then tombstones remove anything un-saved after
  // their save timestamp so un-saves propagate instead of resurrecting.
  const mergeCollection = (key, incoming, tsKey, tombs) => {
    const tombMap = new Map((tombs || []).map(t => [t.id, t.ts]));
    const byId = new Map();
    for (const item of [...(existingDoc[key] || []), ...incoming]) {
      if (!item?.id) continue;
      const prev = byId.get(item.id);
      if (!prev || (item[tsKey] || 0) > (prev[tsKey] || 0)) byId.set(item.id, item);
    }
    data[key] = [...byId.values()].filter(i => (tombMap.get(i.id) || 0) <= (i[tsKey] || 0));
  };
  if (Array.isArray(savedAlbums)) {
    mergeCollection('savedAlbums', savedAlbums.slice(0, 2000).map(a => slimCollection(a, 'savedAt')).filter(Boolean), 'savedAt', data.tombstones.albums);
  }
  if (Array.isArray(followedArtists)) {
    mergeCollection('followedArtists', followedArtists.slice(0, 2000).map(a => slimCollection(a, 'followedAt')).filter(Boolean), 'followedAt', data.tombstones.artists);
  }
  // likedMeta — display metadata keyed by song id so local-collection or
  // delisted songs still render on other devices; union by likedAt
  const mergedMeta = { ...(existingDoc.likedMeta || {}) };
  if (likedMeta && typeof likedMeta === 'object') {
    for (const [id, m] of Object.entries(likedMeta).slice(0, 5000)) {
      if (!m || typeof m !== 'object') continue;
      const prev = mergedMeta[id];
      if (!prev || (m.likedAt || 0) > (prev.likedAt || 0)) {
        mergedMeta[id] = { ...slimLibrarySong(m), likedAt: Number(m.likedAt) || 0 };
      }
    }
  }
  // Likes are additive like the other collections — a stale device's list
  // must merge, not replace — and song tombstones propagate unlikes.
  // A tombstone newer than the song's likedAt kills it; a re-like
  // (fresh likedAt) survives.
  const songTombs = new Map(data.tombstones.songs.map(t => [t.id, t.ts]));
  const mergedLikes = new Set([...(existingDoc.likedSongs || []), ...likedSongs.map(String).filter(Boolean)]);
  data.likedSongs = [...mergedLikes]
    .filter(id => (songTombs.get(id) || 0) <= (mergedMeta[id]?.likedAt || 0))
    .slice(0, 5000);
  // Drop meta for songs no longer liked
  const likeSet = new Set(data.likedSongs);
  for (const id of Object.keys(mergedMeta)) if (!likeSet.has(id)) delete mergedMeta[id];
  data.likedMeta = mergedMeta;

  // Hidden lists — per-entry hiddenAt LWW + dedicated tomb filter (mirrors
  // the client mergeHiddenMap). Tombstones are the DEDICATED hidden kinds —
  // reusing removedSongs would unlike liked songs (tomb > likedAt kills).
  const mergeHidden = (key, incoming, tombs) => {
    const tombMap = new Map((tombs || []).map(t => [t.id, t.ts]));
    const merged = { ...(existingDoc[key] || {}) };
    for (const [id, e] of Object.entries(incoming || {}).slice(0, 5000)) {
      if (!e || typeof e !== 'object') continue;
      const prev = merged[id];
      if (!prev || (e.hiddenAt || 0) > (prev.hiddenAt || 0)) {
        merged[id] = { ...slimLibrarySong(e), hiddenAt: Number(e.hiddenAt) || 0 };
      }
    }
    data[key] = Object.fromEntries(
      Object.entries(merged).filter(([id, e]) => (tombMap.get(id) || 0) <= (e.hiddenAt || 0))
    );
  };
  if (hiddenSongs && typeof hiddenSongs === 'object') mergeHidden('hiddenSongs', hiddenSongs, data.tombstones.hiddenSongs);
  else if (existingDoc.hiddenSongs) {
    const tombMap = new Map((data.tombstones.hiddenSongs || []).map(t => [t.id, t.ts]));
    data.hiddenSongs = Object.fromEntries(Object.entries(existingDoc.hiddenSongs).filter(([id, e]) => (tombMap.get(id) || 0) <= (e.hiddenAt || 0)));
  }
  if (hiddenArtists && typeof hiddenArtists === 'object') mergeHidden('hiddenArtists', hiddenArtists, data.tombstones.hiddenArtists);
  else if (existingDoc.hiddenArtists) {
    const tombMap = new Map((data.tombstones.hiddenArtists || []).map(t => [t.id, t.ts]));
    data.hiddenArtists = Object.fromEntries(Object.entries(existingDoc.hiddenArtists).filter(([id, e]) => (tombMap.get(id) || 0) <= (e.hiddenAt || 0)));
  }

  // Sharing/quality scalars — shareActivity resolves by shareActivityAt so
  // a stale device's push can't re-enable sharing after an opt-out.
  const prevShareAt = Number(existingDoc.shareActivityAt) || 0;
  const nextShareAt = Number(shareActivityAt) || 0;
  data.shareActivity = nextShareAt >= prevShareAt ? !!shareActivity : !!existingDoc.shareActivity;
  data.shareActivityAt = Math.max(nextShareAt, prevShareAt);
  if (explicitFilter !== undefined) data.explicitFilter = !!explicitFilter;
  else if (existingDoc.explicitFilter !== undefined) data.explicitFilter = existingDoc.explicitFilter;
  if (dataSaver !== undefined) data.dataSaver = !!dataSaver;
  else if (existingDoc.dataSaver !== undefined) data.dataSaver = existingDoc.dataSaver;
  if (normalizeVolume !== undefined) data.normalizeVolume = !!normalizeVolume;
  else if (existingDoc.normalizeVolume !== undefined) data.normalizeVolume = existingDoc.normalizeVolume;
  if (typeof displayName === 'string' && displayName.trim()) {
    data.displayName = displayName.trim().slice(0, 100);
  } else if (existingDoc.displayName) {
    data.displayName = existingDoc.displayName;
  }

  // Playlists: union by id (a stale device's copy must merge, not replace),
  // per-playlist updatedAt wins scalars — and song lists union with
  // per-song removal tombstones so concurrent edits on two devices don't
  // drop each other's changes (mirrors the client merge).
  const plTombs = new Map(data.tombstones.playlists.map(t => [t.id, t.ts]));
  const mergedPls = { ...(existingDoc.playlists || {}) };
  for (const [id, p] of Object.entries(safePlaylists)) {
    const prev = mergedPls[id];
    if (!prev) { mergedPls[id] = p; continue; }
    // Weekly-mix playlists REPLACE songs by week, never union — else
    // week-2 refills grow the mix past its cap (mirrors client merge).
    if (p.weeklyMix || prev.weeklyMix) {
      const pw = prev.weeklyMixWeek || '', cw = p.weeklyMixWeek || '';
      const mixWinner = cw > pw ? p : pw > cw ? prev
        : ((p.updatedAt || 0) >= (prev.updatedAt || 0) ? p : prev);
      mergedPls[id] = { ...(mixWinner === p ? prev : p), ...mixWinner, songs: mixWinner.songs || [] };
      continue;
    }
    const winner = (p.updatedAt || p.createdAt || 0) >= (prev.updatedAt || prev.createdAt || 0) ? p : prev;
    const loser = winner === p ? prev : p;
    const removed = {};
    for (const src of [loser.removed, winner.removed]) {
      for (const [sid, ts] of Object.entries(src || {})) {
        removed[sid] = Math.max(removed[sid] || 0, Number(ts) || 0);
      }
    }
    const seen = new Map();
    const songs = [];
    for (const s of [...(winner.songs || []), ...(loser.songs || [])]) {
      if (!s?.id) continue;
      const before = seen.get(s.id);
      if (before) {
        if ((s.addedAt || 0) > (before.addedAt || 0)) { songs[songs.indexOf(before)] = s; seen.set(s.id, s); }
        continue;
      }
      seen.set(s.id, s);
      songs.push(s);
    }
    mergedPls[id] = {
      ...loser, ...winner,
      songs: songs.filter(x => (removed[x.id] || 0) <= (x.addedAt || 0)).slice(0, 2000),
      removed
    };
  }
  data.playlists = Object.fromEntries(
    Object.entries(mergedPls).filter(([id, p]) => (plTombs.get(id) || 0) <= (p.createdAt || 0))
  );

  // Folders: union by id (newest updatedAt wins), tombstone filter — then
  // un-file member playlists ONLY for folders the tomb filter killed in
  // this merge. An unconditional clear would strip membership from restored
  // folders: server tombstones persist forever while a restamped folder
  // legitimately survives the filter.
  const flTombs = new Map(data.tombstones.folders.map(t => [t.id, t.ts]));
  const mergedFolders = { ...(existingDoc.folders || {}) };
  for (const [id, f] of Object.entries(safeFolders)) {
    const prev = mergedFolders[id];
    mergedFolders[id] = !prev || (f.updatedAt || 0) >= (prev.updatedAt || 0) ? f : prev;
  }
  data.folders = Object.fromEntries(
    Object.entries(mergedFolders).filter(([id, f]) => (flTombs.get(id) || 0) <= (f.createdAt || 0))
  );
  for (const [id, p] of Object.entries(data.playlists)) {
    if (!p.folderId) continue;
    if (data.folders[p.folderId]) continue; // survived the tomb filter (or was restored)
    data.playlists[id] = { ...p, folderId: undefined };
  }

  // playCounts — durable per-song totals stored as { ...slimSong, count, ts };
  // max-merge undercounts split-device sessions but never regresses, which
  // is the right trade for stats.
  if (req.body?.playCounts && typeof req.body.playCounts === 'object') {
    const mergedCounts = { ...(existingDoc.playCounts || {}) };
    for (const [id, c] of Object.entries(req.body.playCounts).slice(0, 20000)) {
      const n = Math.min(Number(c?.count ?? c) || 0, 1000000);
      if (n <= 0) continue;
      const prev = mergedCounts[id];
      if (n > (Number(prev?.count ?? prev) || 0)) {
        mergedCounts[id] = c && typeof c === 'object'
          ? { ...slimLibrarySong(c), count: n, ts: Number(c?.ts) || 0 }
          : { id, count: n, ts: 0 };
      }
    }
    data.playCounts = mergedCounts;
  }
  saveUserData(req.userId, data);
  res.json({ success: true, ts: data.ts });
});

// Family activity — opted-in members' recent plays (friends & family social
// layer). One deployment = one household. Only docs with shareActivity===true
// contribute; never emits fields for non-opted members.
app.get('/api/family/activity', requireUser, async (req, res) => {
  try {
    const docs = [];
    store.all((uid, doc) => docs.push({ uid, doc }));
    const rows = [];
    for (const { uid, doc } of docs) {
      // Other members only — a "family" feed of your own rows is noise
      // (the requester already knows what they played).
      if (uid === req.userId || !doc?.shareActivity || !Array.isArray(doc.history)) continue;
      let name = doc.displayName;
      if (!name) {
        try {
          const u = await clerkClient.users.getUser(uid);
          name = u?.firstName || u?.username || 'Member';
          doc.displayName = name;
          saveUserData(uid, doc); // cache back — avoids repeat lookups
        } catch { name = 'Member'; }
      }
      for (const s of doc.history.slice(0, 10)) {
        if (!s?.id) continue;
        rows.push({ memberName: name, songId: s.id, song: s.name, artist: s.artist, image: s.image, ts: s.ts || 0 });
      }
    }
    rows.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    res.json({ success: true, data: rows.slice(0, 50) });
  } catch (e) {
    console.error('family activity error:', e.message);
    res.json({ success: true, data: [] });
  }
});

// Serve artist configuration
app.get('/api/artist-config', (req, res) => {
  try {
    const configPath = path.join(__dirname, '../config/artist-config.json');
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      res.json(config);
    } else {
      res.json({ customAlbums: {} });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to read artist config' });
  }
});

// Serve music files statically (only in development)
if (!isProduction) {
  app.use('/music', express.static(MUSIC_DIR));
}

// Get full library (only in development)
if (!isProduction) {
  app.get('/api/library', (req, res) => {
  try {
    const data = fs.readFileSync(LIBRARY_FILE, 'utf8');
    const library = JSON.parse(data);
    // Decode HTML entities in album and song names
    library.albums?.forEach(album => {
      if (album.name) album.name = decodeHtmlEntities(album.name);
      album.songs?.forEach(song => {
        if (song.name) song.name = decodeHtmlEntities(song.name);
      });
    });
    res.json(library);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read library' });
  }
  });
}

// Get all albums (only in development)
if (!isProduction) {
app.get('/api/albums', (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
    const albums = data.albums || [];
    // Decode HTML entities in album and song names
    albums.forEach(album => {
      if (album.name) album.name = decodeHtmlEntities(album.name);
      album.songs?.forEach(song => {
        if (song.name) song.name = decodeHtmlEntities(song.name);
      });
    });
    res.json(albums);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read albums' });
  }
  });
}

// Get composer albums metadata
app.get('/api/composer-albums/:composerId', (req, res) => {
  try {
    const { composerId } = req.params;
    
    // Load artist configuration
    const configPath = path.join(__dirname, '../config/artist-config.json');
    let artistConfig;
    
    if (fs.existsSync(configPath)) {
      artistConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } else {
      artistConfig = { customAlbums: {} };
    }
    
    const artistInfo = artistConfig.customAlbums[composerId];
    if (!artistInfo) {
      return res.status(404).json({ error: 'Composer metadata not found' });
    }
    
    const filename = artistInfo.metadataFile;
    const metadataFile = path.join(__dirname, '../data/meta', filename);
    
    if (!fs.existsSync(metadataFile)) {
      return res.status(404).json({ error: 'Composer metadata file not found' });
    }
    
    const data = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
    
    // Check which albums are in the local library
    const albums = data.albums || [];
    
    // Build indexes (this now clears cache internally)
    buildIndexes();
    
    albums.forEach(album => {
      if (album.id && albumIdIndex && albumIdIndex.has(album.id)) {
        album.isLocal = true;
        const localAlbum = albumIdIndex.get(album.id);
        album.totalTracks = localAlbum?.totalTracks || null;
        album.songCount = localAlbum?.songs?.length || 0;
      } else {
        album.isLocal = false;
        album.totalTracks = null;
        album.songCount = 0;
      }
    });
    
    res.json(data);
  } catch (error) {
    console.error('Error reading composer metadata:', error);
    res.status(500).json({ error: 'Failed to read composer metadata' });
  }
});

// Get songs from an album (only in development)
if (!isProduction) {
app.get('/api/albums/:albumId/songs', (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
    const album = data.albums?.find(a => a.id === req.params.albumId);
    if (!album) {
      return res.status(404).json({ error: 'Album not found' });
    }
    // Decode HTML entities in song names
    const songs = (album.songs || []).map(song => ({
      ...song,
      name: song.name ? decodeHtmlEntities(song.name) : song.name
    }));
    res.json(songs);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read songs' });
  }
  });
}

// Scan music library endpoint (only in development)
if (!isProduction) {
app.post('/api/scan', (req, res) => {
  
  exec('node scripts/scan-library.js', { cwd: path.join(__dirname, '..') }, (error, stdout, stderr) => {
    if (error) {
      console.error('Scan error:', error);
      return res.status(500).json({ 
        success: false, 
        error: error.message 
      });
    }
    
    invalidateLibraryCache();
    
    // Parse the output to get album/song counts
    // Primary: match the explicit "Remaining:" line
    // Fallback: match any line like "- 45 albums with 268 songs" (when no removals)
    const remainingMatch = stdout.match(/Remaining: (\d+) albums with (\d+) songs/)
      || stdout.match(/\b(\d+)\s+albums\s+with\s+(\d+)\s+songs\b/);
    const removedAlbumsMatch = stdout.match(/Removed (\d+) albums/);
    const removedSongsMatch = stdout.match(/Removed (\d+) songs/);
    
    const albums = remainingMatch ? parseInt(remainingMatch[1], 10) : 0;
    const songs = remainingMatch ? parseInt(remainingMatch[2], 10) : 0;
    const removedAlbums = removedAlbumsMatch ? parseInt(removedAlbumsMatch[1], 10) : 0;
    const removedSongs = removedSongsMatch ? parseInt(removedSongsMatch[1], 10) : 0;
    
    // Check file size
    let fileSizeMB = 0;
    let sizeWarning = false;
    if (fs.existsSync(LIBRARY_FILE)) {
      const stats = fs.statSync(LIBRARY_FILE);
      fileSizeMB = stats.size / (1024 * 1024); // Convert to MB
      sizeWarning = fileSizeMB > 5; // 5MB threshold
    }
    
    
    res.json({
      success: true,
      message: stdout.trim(),
      albums: albums,
      songs: songs,
      removedAlbums: removedAlbums,
      removedSongs: removedSongs,
      fileSizeMB: parseFloat(fileSizeMB.toFixed(2)),
      sizeWarning: sizeWarning
    });
  });
  });
}

// Stream a song with range support (local or proxied)
// In production, require authentication
const streamHandler = async (req, res, bitrate = '320') => {
  try {
    // Build indexes if not available
    if (!songIdIndex || !albumIdIndex) {
      buildIndexes();
    }
    
    const indexed = songIdIndex.get(req.params.songId);
    const song = indexed?.song;
    
    // Check if song is local AND music directory is available
    if (song && song.audioPath && isMusicDirAvailable() && fs.existsSync(song.audioPath)) {
      const filePath = song.audioPath;
      const stat = fs.statSync(filePath);
      const fileSize = stat.size;
      const range = req.headers.range;

      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
        const chunksize = (end - start) + 1;
        const file = fs.createReadStream(filePath, { start, end });
        
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunksize,
          'Content-Type': 'audio/mpeg',
          'Access-Control-Allow-Origin': '*', // WebAudio graph capture
          // SW cache plugins can't read Content-Range without this (CORS filtering)
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        });
        
        file.pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Length': fileSize,
          'Content-Type': 'audio/mpeg',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        });
        fs.createReadStream(filePath).pipe(res);
      }
      return;
    }
    
    // If not local, try to proxy from external stream URL
    try {
      let streamUrl;
      const requestedQuality = `${bitrate}kbps`;

      const pickUrl = (urls) => (urls || []).find(u => u.quality === requestedQuality)?.url ||
        urls?.find(u => u.quality === '320kbps')?.url ||
        urls?.find(u => u.quality === '160kbps')?.url ||
        urls?.find(u => u.quality === '96kbps')?.url || null;

      // Primary API
      try {
        const response = await axios.get(`${MUSIC_API_BASE}/songs`, {
          params: { ids: req.params.songId }, timeout: 10000
        });
        const songsData = response.data?.data;
        if (songsData?.length > 0) streamUrl = pickUrl(songsData[0].downloadUrl);
      } catch (primaryError) {
        console.log('Primary API failed for stream, trying fallback API');
      }

      // Fallback API — runs when the primary errored OR returned no usable URL
      if (!streamUrl) {
        try {
          const fallbackResponse = await axios.get(`${FALLBACK_API}/songs?ids=${req.params.songId}`, { timeout: 10000 });
          const fallbackData = fallbackResponse.data?.data;
          if (fallbackData?.length > 0) streamUrl = pickUrl(fallbackData[0].downloadUrl);
        } catch (fallbackError) {
          console.error('Fallback API also failed for stream:', fallbackError.message);
        }
      }

      // Official JioSaavn API — last resort
      if (!streamUrl) {
        try {
          const officialResponse = await axios.get('https://www.jiosaavn.com/api.php', {
            params: {
              __call: 'song.getDetails',
              _format: 'json',
              _marker: 0,
              api_version: 4,
              ctx: 'web6dot0',
              pids: req.params.songId
            },
            headers: { 'User-Agent': 'Mozilla/5.0' },
            timeout: 10000
          });
          const officialData = officialResponse.data;

          // Handle different response structures
          let officialSong = null;
          if (Array.isArray(officialData) && officialData.length > 0) {
            officialSong = officialData[0];
          } else if (officialData.songs && Array.isArray(officialData.songs) && officialData.songs.length > 0) {
            officialSong = officialData.songs[0];
          } else if (officialData?.id) {
            officialSong = officialData;
          }

          if (officialSong?.more_info?.encrypted_media_url) {
            // Generate auth token to get authenticated streaming URL with requested bitrate
            const authUrl = await generateJioSaavnAuthToken(officialSong.more_info.encrypted_media_url, parseInt(bitrate));
            streamUrl = authUrl;
          }
        } catch (officialError) {
          console.error('Official API also failed for stream:', officialError.message);
        }
      }
      
      if (!streamUrl) {
        return res.status(404).json({ error: 'Stream URL not available' });
      }
      
      // Support HTTP Range requests for adaptive streaming
      const range = req.headers.range;
      const headers = { 
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
        'Referer': 'https://www.jiosaavn.com/',
        'Origin': 'https://www.jiosaavn.com'
      };
      
      if (range) {
        headers['Range'] = range;
      }
      
      // The stream URL comes from third-party upstream APIs — only fetch
      // known JioSaavn CDN hosts, never an arbitrary upstream-supplied URL.
      if (!/^https?:\/\/[a-z0-9.-]*\.(saavncdn\.com|jiosaavn\.com)(\/|:|$)/i.test(streamUrl)) {
        return res.status(404).json({ error: 'Stream unavailable' });
      }
      // Proxy the stream from external URL — timeout covers the upstream
      // response start; once headers arrive piping continues unbounded
      const streamResponse = await axios.get(streamUrl, {
        responseType: 'stream',
        headers,
        timeout: 15000
      });
      
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      // SW cache plugins can't read Content-Range without this (CORS filtering)
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
      
      // Forward range response headers
      if (streamResponse.status === 206) {
        res.status(206);
        if (streamResponse.headers['content-range']) {
          res.setHeader('Content-Range', streamResponse.headers['content-range']);
        }
      }
      
      if (streamResponse.headers['content-length']) {
        res.setHeader('Content-Length', streamResponse.headers['content-length']);
      }
      
      streamResponse.data.pipe(res);
    } catch (error) {
      console.error('Stream proxy error:', error.message);
      res.status(500).json({ error: 'Failed to stream song' });
    }
  } catch (error) {
    console.error('Stream error:', error);
    res.status(500).json({ error: 'Failed to stream song' });
  }
};

// Register stream endpoint — open so guests can listen, but rate-limited
// per IP (seeks = range requests, so the cap is generous) to stop the
// deployed URL becoming a free public proxy.
app.get('/api/stream/:songId', async (req, res) => {
  if (rateLimited(`stream:${req.ip}`, 300)) {
    return res.status(429).json({ error: 'Too many requests — try again in a minute' });
  }
  const { songId } = req.params;
  const bitrate = req.query.bitrate || '320'; // Default to 320kbps
  
  // Call streamHandler with bitrate
  await streamHandler(req, res, bitrate);
});

// Get artwork (only in development)
if (!isProduction) {
  app.get('/api/artwork/:albumId', (req, res) => {
    try {
      // Build indexes if not available
      if (!songIdIndex || !albumIdIndex) {
        buildIndexes();
      }

      const album = albumIdIndex.get(req.params.albumId);
      if (!album || !album.localArtworkPath) {
        return res.status(404).json({ error: 'Artwork not found' });
      }
      res.sendFile(album.localArtworkPath);
    } catch (error) {
      res.status(500).json({ error: 'Failed to get artwork' });
    }
  });
}

// ─── Local-library search (fuse.js over the music-library index) ───────────
// The local archive (rare albums, regional releases JioSaavn lacks) is where
// a private server beats Spotify — it must be findable by name.
let libraryFuse = null;
let libraryFuseBuiltAt = 0;

function buildLibraryFuse() {
  const lib = loadLibrary();
  const docs = [];
  (lib.albums || []).forEach(album => {
    const folderParts = (album.localPath || '').split('/').filter(Boolean);
    const artist = folderParts[folderParts.length - 2] || '';
    docs.push({
      kind: 'album', id: album.id, name: album.name, year: album.year,
      image: album.songs?.find(s => s.imageUrl)?.imageUrl || '', artist
    });
    (album.songs || []).forEach(song => {
      docs.push({
        kind: 'song', id: song.id, name: song.name, albumName: album.name,
        albumId: album.id, image: song.imageUrl || '', artist
      });
    });
  });
  return new Fuse(docs, {
    keys: ['name', 'albumName', 'artist'],
    threshold: 0.4,
    ignoreLocation: true,
    minMatchCharLength: 2
  });
}

function searchLocalLibrary(query, limit = 8) {
  if (!query || !query.trim()) return { albums: [], songs: [] };
  try {
    const lib = loadLibrary();
    if (!lib.albums?.length) return { albums: [], songs: [] };
    if (!libraryFuse || Date.now() - libraryFuseBuiltAt > 60 * 1000) {
      libraryFuse = buildLibraryFuse();
      libraryFuseBuiltAt = Date.now();
    }
    const hits = libraryFuse.search(query.trim(), { limit });
    const albums = [];
    const songs = [];
    for (const hit of hits) {
      const item = hit.item;
      if (item.kind === 'album' && albums.length < 4) {
        albums.push({ id: item.id, name: item.name, year: item.year, artist: item.artist, image: item.image, isLocal: true });
      } else if (item.kind === 'song' && songs.length < limit) {
        songs.push({ id: item.id, name: item.name, artist: item.artist, album: item.albumName, albumId: item.albumId, image: item.image, isLocal: true });
      }
    }
    return { albums, songs };
  } catch (e) {
    console.error('Local search error:', e.message);
    return { albums: [], songs: [] };
  }
}

// Helper: Fetch from music service API (for discover endpoints) using 3-tier fallback
async function fetchFromMusicService(endpoint, params = {}) {
  // Extract endpoint type from URL
  const endpointPath = endpoint.replace('/api/', '');
  const type = endpointPath.includes('songs') ? 'songs' : 
               endpointPath.includes('albums') ? 'albums' : 
               endpointPath.includes('playlists') ? 'playlists' : 'songs';
  
  return await fetchWithFallback(endpointPath, params, type);
}

// Helper: Fetch YouTube playlist items
async function fetchYouTubePlaylist(playlistId, maxResults = 50) {
  try {
    const response = await axios.get('https://www.googleapis.com/youtube/v3/playlistItems', {
      params: {
        part: 'snippet,contentDetails',
        playlistId: playlistId,
        key: YOUTUBE_API_KEY,
        maxResults: maxResults
      }
    });

    const items = response.data?.items || [];
    return items.map(item => {
      const snippet = item.snippet;
      // Extract song name from title (remove common suffixes and special characters)
      let title = snippet.title
        .replace(/Music Video/gi, '')
        .replace(/Official Video/gi, '')
        .replace(/Video Song/gi, '')
        .replace(/Lyric Video/gi, '')
        .replace(/\|.*$/, '') // Remove anything after |
        .replace(/@/g, '') // Remove @ symbols
        .replace(/\(\)/g, '') // Remove empty parentheses
        .replace(/\s+/g, ' ') // Normalize spaces
        .trim();

      // Try to extract artist from title if it's in format "Song Name | Artist"
      let artist = snippet.videoOwnerChannelTitle || snippet.channelTitle;
      const titleParts = snippet.title.split('|');
      if (titleParts.length > 1) {
        const potentialArtist = titleParts[titleParts.length - 1].trim();
        if (potentialArtist.length < 50) { // Reasonable artist name length
          artist = potentialArtist;
        }
      }

      return {
        youtubeVideoId: snippet.resourceId?.videoId,
        title: title,
        originalTitle: snippet.title,
        artist: artist,
        thumbnail: snippet.thumbnails?.maxres?.url || snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url,
        publishedAt: snippet.publishedAt,
        playlistId: snippet.playlistId
      };
    });
  } catch (error) {
    console.error('Error fetching YouTube playlist:', error.message);
    return [];
  }
}

// Helper: Match YouTube song with music service
async function matchWithMusicService(songName, artist) {
  try {
    // Clean up song name and artist for search
    const cleanSongName = songName.replace(/\s+/g, ' ').trim();
    const cleanArtist = artist.replace(/\s+/g, ' ').trim();

    // Try multiple search strategies
    const searchStrategies = [
      `${cleanSongName} ${cleanArtist} tamil`,
      `${cleanSongName} tamil`,
      cleanSongName
    ];

    for (const searchQuery of searchStrategies) {
      let response;
      try {
        response = await axios.get(`${MUSIC_API_BASE}/search`, {
          params: {
            query: searchQuery,
            limit: 10
          },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
      } catch (primaryError) {
        // If rate limited (429), try fallback API
        if (primaryError.response?.status === 429) {
          console.log('Primary API rate limited, trying fallback API for search');
          try {
            response = await axios.get(`${FALLBACK_API}/search`, {
              params: {
                query: searchQuery,
                limit: 10
              },
              headers: { 'User-Agent': 'Mozilla/5.0' }
            });
          } catch (fallbackError) {
            console.error('Fallback API also failed:', fallbackError.message);
            continue;
          }
        } else {
          throw primaryError;
        }
      }

      const songs = response.data?.data?.songs?.results || response.data?.data?.songs;
      if (!songs || songs.length === 0) {
        continue;
      }

      // Find best match with more flexible logic
      const bestMatch = songs.find(song => {
        const songTitle = (song.title || '').toLowerCase();
        const songArtist = (song.primaryArtists || '').toLowerCase();
        const searchTitle = cleanSongName.toLowerCase();
        const searchArtist = cleanArtist.toLowerCase();

        // Remove common suffixes from song title for comparison
        const cleanSongTitle = songTitle
          .replace(/from ".*?"/gi, '')
          .replace(/from \".*?\"/gi, '')
          .replace(/\(.*?\)/g, '')
          .replace(/\s+/g, ' ')
          .trim();

        const cleanSearchTitle = searchTitle
          .replace(/from ".*?"/gi, '')
          .replace(/from \".*?\"/gi, '')
          .replace(/\(.*?\)/g, '')
          .replace(/\s+/g, ' ')
          .trim();

        // More flexible matching: title should contain search title or vice versa
        const titleMatch = cleanSongTitle.includes(cleanSearchTitle) || cleanSearchTitle.includes(cleanSongTitle);
        
        // If title matches very well (contains the search title), accept it even if artist doesn't match
        // YouTube artist field is unreliable (often channel/label name)
        return titleMatch;
      });

      if (bestMatch) {
        // Fetch song details with download URLs
        const songId = bestMatch.id;
        const songDetailsResponse = await axios.get(`${MUSIC_API_BASE}/songs`, {
          params: { ids: songId },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });

        const songDetails = songDetailsResponse.data?.data?.[0];
        if (!songDetails) {
          continue;
        }

        // Helper to get best image URL
        const getBestImage = (imageObj) => {
          if (!imageObj || !Array.isArray(imageObj)) return null;
          const best = imageObj.find(img => img.quality === '500x500') || imageObj.find(img => img.quality === '150x150');
          let url = best ? best.url : null;
          
          // Replace JioSaavn brand logo with local logo
          if (url && url.includes('share-image-2.png')) {
            return '/logo_512x512.png';
          }
          
          return url;
        };

        return {
          id: songDetails.id,
          name: songDetails.name || songDetails.title,
          artists: songDetails.artists,
          album: songDetails.album?.name,
          year: songDetails.year,
          image: getBestImage(songDetails.image) ? [{ quality: '500x500', url: getBestImage(songDetails.image) }] : [],
          downloadUrl: songDetails.downloadUrl || [],
          duration: songDetails.duration,
          availableOnService: true
        };
      }
    }

    return null;
  } catch (error) {
    console.error('Error matching with music service:', error.message);
    return null;
  }
}

// Helper to parse duration string (e.g., "4:29") to seconds
function parseDuration(duration) {
  if (typeof duration === 'number') return duration;
  if (typeof duration !== 'string') return 0;
  const parts = duration.split(':');
  if (parts.length === 2) {
    return parseInt(parts[0]) * 60 + parseInt(parts[1]);
  }
  return 0;
}

// Get album details by ID using unofficial API (same as jio-saavn-downloader.js)
app.get('/api/album/:id', async (req, res) => {
  const albumId = req.params.id;
  let albumName = req.query.name; // Get album name from query parameter
  
  // If album name not provided, try to fetch it from primary API
  if (!albumName) {
    try {
      console.log('Album name not provided, fetching from primary API');
      const searchResponse = await axios.get(`${PRIMARY_API}/search`, {
        params: { query: albumId, type: 'album' },
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      
      const searchAlbum = searchResponse.data?.data?.results?.albums?.[0];
      if (searchAlbum && searchAlbum.id === albumId && searchAlbum.name) {
        albumName = searchAlbum.name;
      }
    } catch (nameFetchError) {
      console.error('Failed to fetch album name from primary API:', nameFetchError.message);
    }
  }
  
  // Primary method: Use official JioSaavn search API to get album token
  try {
    console.log('Using official JioSaavn search API as primary method');
    // Search by album name (if available) or ID to get the token
    const searchQuery = albumName || albumId;
    const officialSearchResponse = await axios.get('https://www.jiosaavn.com/api.php', {
      params: {
        __call: 'search.getAlbumResults',
        q: searchQuery,
        p: 1,
        n: 10,
        _format: 'json',
        _marker: 0,
        ctx: 'web6dot0'
      },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    
    const searchData = officialSearchResponse.data;
    if (searchData && searchData.results && Array.isArray(searchData.results)) {
      const albumDoc = searchData.results.find(a => a.albumid === albumId);
      if (albumDoc && albumDoc.perma_url) {
        // Extract token from perma_url
        const tokenMatch = albumDoc.perma_url.match(/\/([^\/]+)$/);
        const token = tokenMatch ? tokenMatch[1] : null;
        
        if (token) {
          // Fetch album details using the token
          const tokenResponse = await axios.get('https://www.jiosaavn.com/api.php', {
            params: {
              __call: 'webapi.get',
              type: 'album',
              id: albumId,
              token: token,
              includeMetaTags: 0,
              ctx: 'web6dot0',
              api_version: 4,
              _format: 'json',
              _marker: 0
            },
            headers: { 'User-Agent': 'Mozilla/5.0' }
          });
          
          const tokenData = tokenResponse.data;
          const songs = tokenData?.list || [];
          
          if (songs.length > 0) {
            const totalDuration = songs.reduce((sum, s) => sum + (parseInt(s.more_info?.duration) || 0), 0);
            const primaryArtists = tokenData.more_info?.artistMap?.primary_artists || [];
            
            // Build indexes before checking local status
            if (!songIdIndex || !albumIdIndex) {
              buildIndexes();
            }
            
            // Get local album data to check totalTracks
            const localAlbum = albumIdIndex.get(albumId);
            const totalTracks = localAlbum?.totalTracks || null;
            
            const album = {
              id: albumId,
              name: decodeHtmlEntities(tokenData.title || tokenData.name),
              year: tokenData.year || tokenData.more_info?.release_date?.substring(0, 4) || 0,
              language: tokenData.language,
              artists: primaryArtists.map(a => ({ id: a.id, name: a.name, image: a.image })),
              composers: [],
              copyright: tokenData.copyright_text || '',
              playCount: tokenData.play_count || 0,
              songCount: songs.length,
              totalDuration: totalDuration,
              image: tokenData.image ? [{ quality: '500x500', url: tokenData.image }] : [],
              isLocal: isAlbumLocal(albumId),
              totalTracks: totalTracks,
              songs: songs.map(song => ({
                id: song.id,
                name: decodeHtmlEntities(song.title || song.song),
                artists: { primary: song.more_info?.artistMap?.primary_artists?.map(a => ({ id: a.id, name: a.name })) || [] },
                composers: [],
                album: decodeHtmlEntities(tokenData.title || tokenData.name),
                albumId: albumId,
                duration: parseInt(song.more_info?.duration) || 0,
                playCount: song.play_count || 0,
                year: tokenData.year || 0,
                image: song.image ? [{ quality: '500x500', url: song.image }] : [],
                imageUrl: song.image || null,
                downloadUrl: song.more_info?.encrypted_media_url ? [{ quality: '320kbps', url: song.more_info.encrypted_media_url }] : [],
                isLocal: isSongLocal(song.id)
              }))
            };
            
            return res.json({ success: true, data: album });
          }
        }
      }
    }
  } catch (primaryError) {
    console.error('Official search API failed:', primaryError.message);
  }

  // Fallback: Try primary API
  try {
    const response = await axios.get(`${PRIMARY_API}/albums`, {
      params: { id: albumId },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });

    const data = response.data?.data;
    if (!data) {
      return res.status(404).json({ error: 'Album not found' });
    }

    // Fetch song details with download URLs using 3-tier fallback
    const songIds = data.songs ? data.songs.map(s => s.id) : [];
    let songDetailsMap = {};
    if (songIds.length > 0) {
      const songsResponse = await fetchWithFallback('songs', { ids: songIds.join(',') }, 'songs');
      const songsData = songsResponse?.data || [];
      songDetailsMap = songsData.reduce((acc, song) => {
        acc[song.id] = song;
        return acc;
      }, {});
    }

    // Calculate total duration and play count
    const totalDuration = data.songs ? data.songs.reduce((sum, song) => sum + (song.duration || 0), 0) : 0;
    const totalPlayCount = data.songs ? data.songs.reduce((sum, song) => sum + (song.playCount || song.play_count || 0), 0) : 0;

    // Extract composers from songs (artists with role "music")
    const composersMap = new Map();
    if (data.songs) {
      data.songs.forEach(song => {
        if (song.artists && song.artists.all) {
          song.artists.all.forEach(artist => {
            if (artist.role === 'music' || artist.role === 'music_director') {
              if (!composersMap.has(artist.name)) {
                composersMap.set(artist.name, { id: artist.id, name: artist.name, image: artist.image });
              }
            }
          });
        }
      });
    }
    let composers = Array.from(composersMap.values());
    
    // If no composers found from API, try to detect from song analysis
    if (composers.length === 0) {
      const detectedComposer = detectComposerFromSongs(data.songs);
      if (detectedComposer) {
        composers = [{ id: null, name: detectedComposer, image: null }];
      }
    }

    // Extract primary artists from songs (artists with role "primary_artists" or "singer")
    const primaryArtistsMap = new Map();
    if (data.songs) {
      data.songs.forEach(song => {
        if (song.artists && song.artists.primary) {
          song.artists.primary.forEach(artist => {
            if (!primaryArtistsMap.has(artist.name)) {
              primaryArtistsMap.set(artist.name, { id: artist.id, name: artist.name, image: artist.image });
            }
          });
        }
      });
    }
    const primaryArtists = Array.from(primaryArtistsMap.values());

    // Build indexes before checking local status
    if (!songIdIndex || !albumIdIndex) {
      buildIndexes();
    }
    
    // Get local album data to check totalTracks
    const localAlbum = albumIdIndex.get(data.id);
    const totalTracks = localAlbum?.totalTracks || null;
    
    // Normalize the response format
    const album = {
      id: data.id,
      name: decodeHtmlEntities(data.name || data.title),
      year: data.year,
      language: data.language,
      artists: data.artists || data.primaryArtists || primaryArtists,
      composers: data.composers || data.music_director || composers,
      copyright: data.copyright || data.copyright_text || '',
      playCount: data.playCount || totalPlayCount,
      songCount: data.songCount || data.songs?.length || 0,
      totalDuration: totalDuration,
      image: getBestImage(data.image) ? [{ quality: '500x500', url: getBestImage(data.image) }] : [],
      isLocal: isAlbumLocal(data.id),
      totalTracks: totalTracks,
      songs: data.songs ? data.songs.map(song => {
        const songDetails = songDetailsMap[song.id] || {};
        const imageUrl = getBestImage(song.image);
        return {
          id: song.id,
          name: decodeHtmlEntities(song.name || song.title),
          artists: song.artists,
          composers: song.composers || song.music_director || [],
          album: decodeHtmlEntities(data.name || data.title),
          albumId: data.id,
          duration: song.duration,
          playCount: song.playCount || song.play_count || 0,
          year: song.year || data.year,
          image: imageUrl ? [{ quality: '500x500', url: imageUrl }] : [],
          imageUrl: imageUrl,
          downloadUrl: songDetails.downloadUrl || [],
          isLocal: isSongLocal(song.id)
        };
      }) : []
    };

    res.json({ success: true, data: album });
  } catch (primaryError) {
    console.error('Primary API failed, trying fallback:', primaryError.message);
    
    // Fallback to alternative music service API
    try {
      const fallbackResponse = await axios.get(`${FALLBACK_API}/albums?id=${albumId}`);
      const fallbackData = fallbackResponse.data?.data;
      
      if (!fallbackData || !fallbackData.songs) {
        return res.status(404).json({ error: 'Album not found' });
      }

      // Normalize fallback API response to match our format
      const totalDuration = fallbackData.songs.reduce((sum, song) => sum + parseDuration(song.duration), 0);
      
      // Extract composers from primary artists
      const primaryArtists = fallbackData.artists?.primary || [];
      const composers = primaryArtists.map(artist => ({ id: artist.id, name: artist.name, image: artist.image?.[0]?.url || null }));

      const album = {
        id: albumId,
        name: decodeHtmlEntities(fallbackData.name),
        year: fallbackData.year || 0,
        language: fallbackData.language,
        artists: primaryArtists.map(artist => ({ id: artist.id, name: artist.name, image: artist.image?.[0]?.url || null })),
        composers: composers,
        copyright: fallbackData.songs?.[0]?.copyright || '',
        playCount: 0,
        songCount: fallbackData.songs?.length || 0,
        totalDuration: totalDuration,
        image: fallbackData.image || [],
        isLocal: isAlbumLocal(albumId),
        songs: fallbackData.songs.map(song => ({
          id: song.id,
          name: decodeHtmlEntities(song.name),
          artists: { primary: song.artists?.primary?.map(artist => ({ id: artist.id, name: artist.name })) || [] },
          composers: [],
          album: decodeHtmlEntities(fallbackData.name),
          albumId: albumId,
          duration: parseDuration(song.duration),
          playCount: 0,
          year: fallbackData.year || 0,
          image: song.image || [],
          imageUrl: song.image?.[0]?.url || null,
          downloadUrl: song.downloadUrl || [],
          isLocal: isSongLocal(song.id)
        }))
      };

      res.json({ success: true, data: album });
    } catch (fallbackError) {
      console.error('Fallback API also failed:', fallbackError.message);
      
      // Try search API as third fallback (doesn't require album token)
      try {
        console.log('Trying search API for album');
        const searchResponse = await axios.get(`${PRIMARY_API}/search`, {
          params: { query: albumId, type: 'album' },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        
        const searchAlbum = searchResponse.data?.data?.results?.albums?.[0];
        if (searchAlbum && searchAlbum.id === albumId) {
          return res.json({ success: true, data: searchAlbum });
        }
      } catch (searchError) {
        console.error('Search API failed:', searchError.message);
        
        // Try official JioSaavn search API as additional fallback
        try {
          console.log('Trying official JioSaavn search API');
          const officialSearchData = await fetchFromMusicServiceOfficial('search.getResults', { 
            q: albumId, 
            p: 1, 
            n: 1,
            ctx: 'web6dot0',
            _format: 'json',
            _marker: 0
          });
          
          if (officialSearchData && officialSearchData.albums && officialSearchData.albums.response && officialSearchData.albums.response.docs) {
            const searchAlbum = officialSearchData.albums.response.docs[0];
            if (searchAlbum && searchAlbum.id === albumId) {
              // Normalize official search response to match our format
              const album = {
                id: searchAlbum.id,
                name: decodeHtmlEntities(searchAlbum.title || searchAlbum.album),
                year: searchAlbum.year || searchAlbum.more_info?.year || 0,
                language: searchAlbum.language,
                artists: searchAlbum.artistMap?.primary_artists?.map(a => ({ id: a.id, name: a.name, image: a.image })) || [],
                composers: [],
                copyright: searchAlbum.copyright_text || '',
                playCount: searchAlbum.play_count || 0,
                songCount: searchAlbum.more_info?.song_count || 0,
                totalDuration: 0,
                image: searchAlbum.image ? [{ quality: '500x500', url: searchAlbum.image }] : [],
                isLocal: isAlbumLocal(albumId),
                songs: []
              };
              return res.json({ success: true, data: album });
            }
          }
        } catch (officialSearchError) {
          console.error('Official search API also failed:', officialSearchError.message);
        }
      }
      
      // Try official JioSaavn API as fourth fallback
      console.log('Trying official JioSaavn API for album');
      try {
        // Use webapi.get with album token instead of album.getDetails
        const officialParams = {
          __call: 'webapi.get',
          type: 'album',
          id: albumId,
          includeMetaTags: 0,
          ctx: 'web6dot0',
          api_version: 4,
          _format: 'json',
          _marker: 0
        };
        const officialData = await fetchFromMusicServiceOfficial(officialParams.__call, officialParams);
        
        // Official API returns songs in 'list' array
        const songs = officialData?.list || [];
        
        if (songs.length > 0) {
          // Normalize official API response
          const totalDuration = songs.reduce((sum, song) => sum + (parseInt(song.more_info?.duration) || 0), 0);
          
          const primaryArtists = officialData.more_info?.artistMap?.primary_artists || [];
          const composers = primaryArtists.map(artist => ({ id: artist.id, name: artist.name, image: artist.image }));

          const album = {
            id: albumId,
            name: decodeHtmlEntities(officialData.title || officialData.name),
            year: officialData.year || officialData.more_info?.release_date?.substring(0, 4) || 0,
            language: officialData.language,
            artists: primaryArtists.map(artist => ({ id: artist.id, name: artist.name, image: artist.image })),
            composers: composers,
            copyright: officialData.copyright_text || '',
            playCount: officialData.play_count || 0,
            songCount: songs.length,
            totalDuration: totalDuration,
            image: officialData.image ? [{ quality: '500x500', url: officialData.image }] : [],
            isLocal: isAlbumLocal(albumId),
            songs: songs.map(song => ({
              id: song.id,
              name: decodeHtmlEntities(song.title || song.song),
              artists: { primary: song.more_info?.artistMap?.primary_artists?.map(a => ({ id: a.id, name: a.name })) || [] },
              composers: [],
              album: decodeHtmlEntities(officialData.title || officialData.name),
              albumId: albumId,
              duration: parseInt(song.more_info?.duration) || 0,
              playCount: song.play_count || 0,
              year: officialData.year || 0,
              image: song.image ? [{ quality: '500x500', url: song.image }] : [],
              imageUrl: song.image || null,
              downloadUrl: song.more_info?.encrypted_media_url ? [{ quality: '320kbps', url: song.more_info.encrypted_media_url }] : [],
              isLocal: isSongLocal(song.id)
            }))
          };

          return res.json({ success: true, data: album });
        }
      } catch (officialError) {
        console.error('Official JioSaavn API also failed:', officialError.message);
      }
      
      // Final fallback: Get album token from artist API, then fetch with token
      try {
        console.log('Trying to get album token from artist API');
        // Search for the album to find which artist it belongs to
        const searchResponse = await axios.get(`${PRIMARY_API}/search`, {
          params: { query: albumId, type: 'album' },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        
        const searchAlbum = searchResponse.data?.data?.results?.albums?.[0];
        if (searchAlbum && searchAlbum.id === albumId && searchAlbum.artists && searchAlbum.artists.length > 0) {
          const artistId = searchAlbum.artists[0].id;
          
          // Get artist details to get the album with perma_url
          const artistResponse = await axios.get(`${PRIMARY_API}/artist/${artistId}`, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
          });
          
          const artistData = artistResponse.data?.data;
          if (artistData && artistData.albums) {
            const albumWithToken = artistData.albums.find(a => a.id === albumId);
            if (albumWithToken && albumWithToken.perma_url) {
              // Extract token from perma_url
              const tokenMatch = albumWithToken.perma_url.match(/\/([^\/]+)$/);
              const token = tokenMatch ? tokenMatch[1] : null;
              
              if (token) {
                // Fetch album details using the token
                const tokenResponse = await axios.get('https://www.jiosaavn.com/api.php', {
                  params: {
                    __call: 'webapi.get',
                    type: 'album',
                    id: albumId,
                    token: token,
                    includeMetaTags: 0,
                    ctx: 'web6dot0',
                    api_version: 4,
                    _format: 'json',
                    _marker: 0
                  },
                  headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                
                const tokenData = tokenResponse.data;
                const songs = tokenData?.list || [];
                
                if (songs.length > 0) {
                  const totalDuration = songs.reduce((sum, s) => sum + (parseInt(s.more_info?.duration) || 0), 0);
                  const primaryArtists = tokenData.more_info?.artistMap?.primary_artists || [];
                  
                  const album = {
                    id: albumId,
                    name: decodeHtmlEntities(tokenData.title || tokenData.name),
                    year: tokenData.year || tokenData.more_info?.release_date?.substring(0, 4) || 0,
                    language: tokenData.language,
                    artists: primaryArtists.map(a => ({ id: a.id, name: a.name, image: a.image })),
                    composers: [],
                    copyright: tokenData.copyright_text || '',
                    playCount: tokenData.play_count || 0,
                    songCount: songs.length,
                    totalDuration: totalDuration,
                    image: tokenData.image ? [{ quality: '500x500', url: tokenData.image }] : [],
                    isLocal: isAlbumLocal(albumId),
                    songs: songs.map(song => ({
                      id: song.id,
                      name: decodeHtmlEntities(song.title || song.song),
                      artists: { primary: song.more_info?.artistMap?.primary_artists?.map(a => ({ id: a.id, name: a.name })) || [] },
                      composers: [],
                      album: decodeHtmlEntities(tokenData.title || tokenData.name),
                      duration: parseInt(song.more_info?.duration) || 0,
                      playCount: song.play_count || 0,
                      year: tokenData.year || 0,
                      image: song.image ? [{ quality: '500x500', url: song.image }] : [],
                      downloadUrl: song.more_info?.encrypted_media_url ? [{ quality: '320kbps', url: song.more_info.encrypted_media_url }] : [],
                      isLocal: isSongLocal(song.id)
                    }))
                  };
                  
                  return res.json({ success: true, data: album });
                }
              }
            }
          }
        }
      } catch (tokenError) {
        console.error('Token-based fetch also failed:', tokenError.message);
      }
      
      res.status(503).json({ 
        error: 'Album details temporarily unavailable',
        message: 'External JioSaavn APIs are currently rate-limited. Please try again in a few minutes or browse songs from the artist page.',
        retryable: true
      });
    }
  }
});

// Batch song lookup by ids (for liked-songs / playlist resolution)
// Prod-safe: proxies the external fallback chain, decorates isLocal
app.get('/api/songs', async (req, res) => {
  try {
    const ids = (req.query.ids || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    if (ids.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const result = await fetchWithFallback('songs', { ids: ids.join(',') }, 'songs');
    // Normalize the three return shapes: {success,data} | {data} | null
    const rawSongs = Array.isArray(result?.data) ? result.data
      : Array.isArray(result) ? result
      : [];

    const validSongs = rawSongs.filter(s => s && s.id);
    const resolvedIds = new Set(validSongs.map(s => s.id));
    const songs = validSongs.map(song => ({
      ...song,
      isLocal: isSongLocal(song.id)
    }));

    // Ids the upstream couldn't resolve (e.g. local-only tracks) — fall back
    // to the local library so they don't silently vanish from collections
    const missing = ids.filter(id => !resolvedIds.has(id));
    if (missing.length > 0 && isMusicDirAvailable()) {
      if (!songIdIndex || !albumIdIndex) buildIndexes();
      for (const id of missing) {
        const indexed = songIdIndex.get(id);
        if (indexed?.song && indexed.song.audioPath && fs.existsSync(indexed.song.audioPath)) {
          songs.push({ ...indexed.song, isLocal: true });
        }
      }
    }

    res.json({ success: true, data: songs });
  } catch (error) {
    console.error('Batch songs error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch songs' });
  }
});

// Similar-song suggestions for a seed song (autoplay / radio)
// Prod-safe. No official-API tier — that API has no suggestions equivalent.
app.get('/api/songs/:id/suggestions', async (req, res) => {
  try {
    const { id } = req.params;
    let rawSongs = null;

    for (const base of [PRIMARY_API, FALLBACK_API]) {
      try {
        const response = await axios.get(`${base}/songs/${id}/suggestions`, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          timeout: 6000
        });
        const list = Array.isArray(response.data?.data)
          ? response.data.data
          : Array.isArray(response.data) ? response.data : null;
        if (list && list.length > 0) {
          rawSongs = list;
          break;
        }
      } catch (e) {
        console.log(`suggestions via ${base} failed:`, e.message);
      }
    }

    const songs = (rawSongs || [])
      .filter(s => s && s.id)
      .slice(0, 50)
      .map(song => ({
        ...song,
        isLocal: isSongLocal(song.id),
        explicitContent: !!(song.explicitContent || song.more_info?.explicit_content === '1' || song.more_info?.explicit_content === 1 || song.explicit_content === '1')
      }));

    res.json({ success: true, data: songs });
  } catch (error) {
    console.error('Suggestions error:', error.message);
    res.json({ success: true, data: [] }); // autoplay degrades to stop — never 500
  }
});

// Lyrics for a song — JioSaavn official first, LRCLIB (open-source) fallback
app.get('/api/lyrics/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // 1) Official JioSaavn lyrics endpoint — plain text only, held while we
    // check LRCLIB for a synced (karaoke) match to attach
    let jioLyrics = null;
    try {
      const official = await fetchFromMusicServiceOfficial('lyrics.getLyricsById', { lyrics_id: id });
      const lyrics = official?.lyrics || official?.data?.lyrics;
      if (lyrics && typeof lyrics === 'string' && lyrics.trim()) {
        // Official API returns <br>-delimited, entity-encoded text
        jioLyrics = decodeHtmlEntities(lyrics.replace(/<br\s*\/?>/gi, '\n'));
      }
    } catch (e) {
      console.log('Official lyrics failed:', e.message);
    }

    // 2) LRCLIB — needs title/artist/duration, so resolve the song
    const songResult = await fetchWithFallback('songs', { ids: id }, 'songs');
    const song = Array.isArray(songResult?.data) ? songResult.data[0] : null;
    // JioSaavn metadata is entity-encoded — LRCLIB matches on clean strings
    const trackName = decodeHtmlEntities(song?.name || song?.title || '');
    const artistName = decodeHtmlEntities(song?.artists?.primary?.[0]?.name || song?.primaryArtists || '');
    const duration = parseInt(song?.duration) || 0;

    if (trackName) {
      try {
        const headers = { 'User-Agent': 'Torsongs/1.0 (https://torsongs.vercel.app)' };
        // /api/search returns every submission — /api/get picks one and
        // often lands on a plain-only entry even when synced versions exist
        // (verified on "Jai Balayya": get → plain-only, search → 3 synced).
        // Artist filtering is a second pass: JioSaavn's primary artist is
        // frequently a singer while LRCLIB files the song under the composer
        // ("Geetha Madhuri" = plain-only; "Thaman S" = synced), so an
        // artist-scoped query would hide every synced submission.
        const durDiff = (e) => duration && e.duration ? Math.abs(e.duration - duration) : 0;
        const fetchResults = async (withArtist) => {
          const params = { track_name: trackName };
          if (withArtist && artistName) params.artist_name = artistName;
          const r = await axios.get('https://lrclib.net/api/search', {
            params, headers, timeout: 8000
          });
          return (Array.isArray(r.data) ? r.data : [])
            .filter(e => e?.syncedLyrics || e?.plainLyrics);
        };
        let results = await fetchResults(true);
        let synced = results.filter(e => e.syncedLyrics && durDiff(e) <= 10)
          .sort((a, b) => durDiff(a) - durDiff(b));
        if (!synced.length) {
          const wide = await fetchResults(false);
          synced = wide.filter(e => e.syncedLyrics && durDiff(e) <= 10)
            .sort((a, b) => durDiff(a) - durDiff(b));
          if (wide.length > results.length) results = wide;
        }
        const plain = results.filter(e => e.plainLyrics)
          .sort((a, b) => durDiff(a) - durDiff(b));
        const pick = synced[0] || null;
        const syncedLyrics = pick?.syncedLyrics || null;
        const lrcPlain = (pick || plain[0])?.plainLyrics
          || syncedLyrics?.split('\n').map(l => l.replace(/\[[^\]]*\]/g, '').trim()).filter(Boolean).join('\n');
        if (syncedLyrics || lrcPlain || jioLyrics) {
          return res.json({
            success: true,
            data: {
              lyrics: lrcPlain || jioLyrics,
              syncedLyrics,
              source: syncedLyrics ? 'lrclib' : (jioLyrics && !lrcPlain ? 'jiosaavn' : 'lrclib')
            }
          });
        }
      } catch (e) {
        console.log('LRCLIB failed:', e.message);
      }
    }

    if (jioLyrics) {
      return res.json({ success: true, data: { lyrics: jioLyrics, source: 'jiosaavn' } });
    }

    res.json({ success: true, data: null });
  } catch (error) {
    console.error('Lyrics error:', error.message);
    res.json({ success: true, data: null }); // lyrics are optional — never 500
  }
});

// ─── Lyrics translation (free tiers — no API key) ──────────────────────────
// Google's gtx endpoint first (reliable, fast), MyMemory as fallback. Results
// cached in-memory keyed by content hash so re-translation is instant.

const translateCache = new Map(); // key -> { ts, text }
const TRANSLATE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days
const TRANSLATE_CACHE_MAX = 5000;

// Per-IP token bucket — /api/translate calls out to free services; without a
// cap it is an open abuse proxy (spam → upstream rate-limits → feature dies).
const rateBuckets = new Map(); // ip -> { tokens, ts }
function rateLimited(ip, limit = 60, windowMs = 60 * 1000) {
  const now = Date.now();
  const b = rateBuckets.get(ip) || { tokens: limit, ts: now };
  if (now - b.ts > windowMs) { b.tokens = limit; b.ts = now; }
  if (b.tokens <= 0) { rateBuckets.set(ip, b); return true; }
  b.tokens--;
  rateBuckets.set(ip, b);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) if (now - b.ts > 10 * 60 * 1000) rateBuckets.delete(k);
}, 60 * 60 * 1000).unref();

function cacheSet(key, value) {
  if (translateCache.size >= TRANSLATE_CACHE_MAX) {
    // Drop the oldest ~10% — Map preserves insertion order
    const drop = Math.ceil(TRANSLATE_CACHE_MAX * 0.1);
    let n = 0;
    for (const k of translateCache.keys()) { translateCache.delete(k); if (++n >= drop) break; }
  }
  translateCache.set(key, value);
}

async function translateText(text, to = 'en') {
  if (!text || !text.trim()) return '';
  const key = `${to}:${text.slice(0, 4000)}`;
  const hit = translateCache.get(key);
  if (hit && Date.now() - hit.ts < TRANSLATE_TTL) return hit.text;

  // Romanize mode — "Tanglish": Tamil/Telugu/Hindi script → Latin phonetics
  // (ஒருவன் → oruvan). gtx `dt=rm` returns romanization in segment[3].
  if (to === 'rm') {
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&dt=rm&q=${encodeURIComponent(text.slice(0, 4500))}`;
      const res = await axios.get(url, { timeout: 8000 });
      const segments = res.data?.[0];
      if (Array.isArray(segments)) {
        const out = segments.map(s => (typeof s?.[3] === 'string' ? s[3] : '')).join('');
        if (out.trim()) {
          cacheSet(key, { ts: Date.now(), text: out });
          return out;
        }
      }
    } catch (e) { /* fall through */ }
    return null; // no fallback for romanize — degrades to original script
  }

  // 1) Google Translate gtx (no key)
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${to}&dt=t&q=${encodeURIComponent(text.slice(0, 4500))}`;
    const res = await axios.get(url, { timeout: 8000 });
    const segments = res.data?.[0];
    if (Array.isArray(segments)) {
      const out = segments.map(s => s?.[0] || '').join('');
      if (out.trim()) {
        cacheSet(key, { ts: Date.now(), text: out });
        return out;
      }
    }
  } catch (e) { /* fall through */ }

  // 2) MyMemory fallback
  try {
    const res = await axios.get('https://api.mymemory.translated.net/get', {
      params: { q: text.slice(0, 500), langpair: `auto|${to}` },
      timeout: 8000
    });
    const out = res.data?.responseData?.translatedText;
    if (out && out.trim()) {
      cacheSet(key, { ts: Date.now(), text: out });
      return out;
    }
  } catch (e) { /* fall through */ }

  return null;
}

// POST /api/translate — { lines: [...] } keeps karaoke line sync; { text } for
// plain lyrics. Always 200 with data:null on failure (lyrics are optional).
app.post('/api/translate', async (req, res) => {
  try {
    if (rateLimited(req.ip)) {
      return res.status(429).json({ success: false, error: 'Rate limited — try again shortly' });
    }
    const { text, lines } = req.body || {};
    const langRaw = typeof req.query.lang === 'string' ? req.query.lang : '';
    const to = /^[a-z]{2}(-[a-z]{2})?$/i.test(langRaw) ? langRaw.toLowerCase() : 'en';
    if (Array.isArray(lines)) {
      const chunk = lines.slice(0, 200).map(l => String(l || '').slice(0, 1000));
      // Fast path: one upstream call for the whole song — join on \n (gtx
      // preserves line breaks), then re-split 1:1 to keep karaoke sync.
      const joined = await translateText(chunk.join('\n'), to);
      let out = joined ? joined.split('\n').map(s => s.trim()) : null;
      if (!out || out.length !== chunk.length) {
        // Provider merged/split lines — fall back to parallel per-line calls
        out = new Array(chunk.length);
        const POOL = 8;
        for (let i = 0; i < chunk.length; i += POOL) {
          const batch = await Promise.all(
            chunk.slice(i, i + POOL).map(l => translateText(l, to))
          );
          batch.forEach((t, j) => { out[i + j] = t });
        }
      }
      return res.json({ success: true, data: { lines: out } });
    }
    const out = await translateText(String(text || '').slice(0, 4500), to);
    return res.json({ success: true, data: out ? { text: out } : null });
  } catch (e) {
    console.error('Translate error:', e.message);
    res.json({ success: true, data: null });
  }
});

// Get song details with playable URL
app.get('/api/song/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { albumId } = req.query;
    
    // Check if song is local first
    let localAudioPath = null;
    if (isMusicDirAvailable()) {
      const library = loadLibrary();
      for (const album of library.albums || []) {
        const song = album.songs?.find(s => s.id === id);
        if (song && song.audioPath && fs.existsSync(song.audioPath)) {
          localAudioPath = song.audioPath;
          break;
        }
      }
    }
    
    // If song is local, return local stream URL
    if (localAudioPath) {
      const song = {
        id: id,
        name: path.basename(localAudioPath, '.mp3').replace(/^\d+\.\s+/, ''),
        streamUrl: `/api/stream/${id}`,
        isLocal: true
      };
      return res.json({ success: true, data: song });
    }
    
    // If albumId provided, try to get song from album data first (avoids separate API call)
    if (albumId) {
      try {
        const albumResponse = await axios.get(`${MUSIC_API_BASE}/albums`, {
          params: { id: albumId },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        
        const albumData = albumResponse.data?.data;
        if (albumData && albumData.songs) {
          const songInAlbum = albumData.songs.find(s => s.id === id);
          if (songInAlbum) {
            const downloadUrls = songInAlbum.downloadUrl || [];
            const externalStreamUrl = downloadUrls.find(u => u.quality === '320kbps')?.url || 
                                      downloadUrls.find(u => u.quality === '160kbps')?.url || null;
            
            const song = {
              id: songInAlbum.id,
              name: songInAlbum.name,
              album: albumData.name,
              albumId: albumData.id,
              year: albumData.year,
              duration: songInAlbum.duration,
              image: songInAlbum.image || albumData.image || [],
              imageUrl: getBestImage(songInAlbum.image || albumData.image),
              artists: songInAlbum.artists?.primary || [],
              streamUrl: externalStreamUrl || null,
              downloadUrl: downloadUrls,
              isLocal: false
            };
            
            return res.json({ success: true, data: song });
          }
        }
      } catch (albumError) {
        console.log(`Failed to fetch song from album ${albumId}, falling back to song API:`, albumError.message);
      }
    }
    
    // Otherwise, fetch from music service API with fallback
    let songData;
    let externalStreamUrl;
    
    try {
      const response = await axios.get(`${MUSIC_API_BASE}/songs`, { params: { ids: id } });
      const songsData = response.data?.data;
      
      if (songsData && songsData.length > 0) {
        songData = songsData[0];
        // Add imageUrl if not present
        if (!songData.imageUrl && songData.image) {
          songData.imageUrl = getBestImage(songData.image);
        }
        const downloadUrls = songData.downloadUrl || [];
        externalStreamUrl = downloadUrls.find(u => u.quality === '320kbps')?.url || 
                            downloadUrls.find(u => u.quality === '160kbps')?.url || null;
      }
    } catch (primaryError) {
      console.log('Primary API failed for song, trying fallback API');
      try {
        const fallbackResponse = await axios.get(`${FALLBACK_API}/songs?ids=${id}`);
        const fallbackData = fallbackResponse.data?.data;
        const fallbackSong = fallbackData?.[0];
        
        if (fallbackSong) {
          songData = {
            id: fallbackSong.id,
            name: fallbackSong.name,
            album: fallbackSong.album,
            year: fallbackSong.year,
            duration: fallbackSong.duration,
            image: fallbackSong.image || [],
            imageUrl: getBestImage(fallbackSong.image),
            artists: fallbackSong.artists?.primary || [],
            downloadUrl: fallbackSong.downloadUrl || []
          };
          const downloadUrls = fallbackSong.downloadUrl || [];
          externalStreamUrl = downloadUrls.find(u => u.quality === '320kbps')?.url || 
                              downloadUrls.find(u => u.quality === '160kbps')?.url || null;
        }
      } catch (fallbackError) {
        console.error('Fallback API also failed for song:', fallbackError.message);
        
        // Try official JioSaavn API as third fallback
        console.log('Trying official JioSaavn API for song');
        try {
          const officialResponse = await axios.get('https://www.jiosaavn.com/api.php', {
            params: {
              __call: 'song.getDetails',
              _format: 'json',
              _marker: 0,
              api_version: 4,
              ctx: 'web6dot0',
              pids: id
            },
            headers: { 'User-Agent': 'Mozilla/5.0' }
          });
          const officialData = officialResponse.data;
          
          // Handle different response structures
          let officialSong = null;
          if (Array.isArray(officialData) && officialData.length > 0) {
            officialSong = officialData[0];
          } else if (officialData.songs && Array.isArray(officialData.songs) && officialData.songs.length > 0) {
            officialSong = officialData.songs[0];
          } else if (officialData.id) {
            officialSong = officialData;
          }
          
          if (officialSong) {
            songData = {
              id: officialSong.id,
              name: officialSong.title || officialSong.song || officialSong.name,
              album: officialSong.more_info?.album,
              albumId: officialSong.more_info?.album_id || null,
              year: officialSong.year || officialSong.more_info?.release_date?.substring(0, 4),
              duration: parseInt(officialSong.more_info?.duration) || 0,
              image: officialSong.image ? [{ quality: '500x500', url: officialSong.image }] : [],
              imageUrl: officialSong.image || null,
              artists: {
                primary: officialSong.more_info?.artistMap?.primary_artists?.map(a => ({
                  id: a.id,
                  name: a.name,
                  image: a.image
                })) || []
              },
              downloadUrl: officialSong.more_info?.encrypted_media_url ? [{
                quality: '320kbps',
                url: officialSong.more_info.encrypted_media_url
              }] : []
            };
            const downloadUrls = songData.downloadUrl || [];
            externalStreamUrl = downloadUrls.find(u => u.quality === '320kbps')?.url || 
                                downloadUrls.find(u => u.quality === '160kbps')?.url || null;
          }
        } catch (officialError) {
          console.error('Official API also failed for song:', officialError.message);
        }
      }
    }
    
    if (!songData) {
      return res.status(404).json({ error: 'Song not found or unavailable' });
    }
    
    // Return the song data with proxied stream URL
    const song = {
      id: songData.id,
      name: songData.name,
      album: songData.album?.name || songData.album,
      albumId: songData.albumId || songData.album?.id,
      year: songData.year,
      duration: songData.duration,
      image: songData.image || [],
      imageUrl: songData.imageUrl || getBestImage(songData.image),
      artists: songData.artists,
      streamUrl: externalStreamUrl || null,
      previewUrl: songData.url, // Provide the service page URL as fallback
      downloadUrl: songData.downloadUrl || [],
      isLocal: false
    };
    
    res.json({ success: true, data: song });
  } catch (error) {
    console.error('Song details error:', error);
    res.status(500).json({ error: 'Failed to fetch song details' });
  }
});

// Integrate downloader (only in development)
if (!isProduction) {
  const downloader = require('./downloader');

  // SSE endpoint for download progress
  app.get('/api/download-progress/:downloadId', (req, res) => {
  const { downloadId } = req.params;
  
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const sendProgress = () => {
    const progress = downloadProgress.get(downloadId);
    if (progress) {
      res.write(`data: ${JSON.stringify(progress)}\n\n`);
    }
  };

  // Send initial progress
  sendProgress();

  // Send progress updates every 100ms
  const interval = setInterval(sendProgress, 100);

  // Clean up on client disconnect
  req.on('close', () => {
    clearInterval(interval);
  });
});

// Helper to generate unique download ID
function generateDownloadId() {
  return `dl_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

app.post('/api/download-song', async (req, res) => {
  try {
    const { songId } = req.body;
    if (!songId) {
      return res.status(400).json({ error: 'Song ID is required' });
    }

    const downloadId = generateDownloadId();
    
    // Initialize progress
    downloadProgress.set(downloadId, {
      progress: 0,
      current: 'Starting download...',
      status: 'downloading',
      error: null
    });

    // Start download in background
    downloader.downloadSingleSong(songId, (progress) => {
      downloadProgress.set(downloadId, progress);
    }).then(result => {
      if (result.success) {
        // Invalidate cache so isSongLocal returns true for the downloaded song
        invalidateLibraryCache();
        downloadProgress.set(downloadId, {
          progress: 100,
          current: 'Complete',
          status: 'complete',
          error: null,
          albumName: result.albumName
        });
      } else {
        downloadProgress.set(downloadId, {
          progress: 0,
          current: 'Failed',
          status: 'error',
          error: result.error || 'Unknown error'
        });
      }
    }).catch(error => {
      downloadProgress.set(downloadId, {
        progress: 0,
        current: 'Failed',
        status: 'error',
        error: error.message
      });
    });

    res.json({ success: true, downloadId, albumName: 'Loading...' });
  } catch (error) {
    console.error('Download error:', error);
    res.status(500).json({ error: 'Failed to start download' });
  }
});

app.post('/api/download-album', async (req, res) => {
  try {
    const { albumId } = req.body;
    if (!albumId) {
      return res.status(400).json({ error: 'Album ID is required' });
    }

    const downloadId = generateDownloadId();
    
    // Initialize progress
    downloadProgress.set(downloadId, {
      progress: 0,
      current: 'Starting album download...',
      currentSong: 0,
      totalSongs: 0,
      status: 'downloading',
      error: null
    });

    // Start download in background
    downloader.downloadAlbum(albumId, (progress) => {
      downloadProgress.set(downloadId, progress);
    }).then(result => {
      if (result.success) {
        // Invalidate cache so isSongLocal returns true for downloaded songs
        invalidateLibraryCache();
        downloadProgress.set(downloadId, {
          progress: 100,
          current: result.alreadyDownloaded ? 'Album already downloaded' : 'Complete',
          status: 'complete',
          error: null
        });
      } else {
        downloadProgress.set(downloadId, {
          progress: 0,
          current: 'Failed',
          status: 'error',
          error: result.error || 'Unknown error'
        });
      }
    }).catch(error => {
      downloadProgress.set(downloadId, {
        progress: 0,
        current: 'Failed',
        status: 'error',
        error: error.message
      });
    });

    res.json({ success: true, downloadId });
  } catch (error) {
    console.error('Album download error:', error);
    res.status(500).json({ error: 'Failed to start album download' });
  }
  });
}

// Get trending songs using official API
app.get('/api/trending', async (req, res) => {
  try {
    const language = 'tamil';
    const limit = parseInt(req.query.limit) || 20;

    // Distinct query from /api/new-releases ('tamil' + year sort) so the two
    // Discover rows don't surface the same album set
    const response = await axios.get('https://www.jiosaavn.com/api.php', {
      params: {
        __call: 'search.getAlbumResults',
        _format: 'json',
        _marker: 0,
        api_version: 4,
        ctx: 'web6dot0',
        q: 'tamil hits',
        p: 1,
        n: limit * 2
      },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });

    const results = response.data?.results;
    if (!results) {
      return res.json({ success: true, data: [] });
    }

    // Extract songs from albums (get first song from each album)
    const songs = [];
    Object.values(results).forEach(album => {
      if (album.language && album.language.toLowerCase() === language.toLowerCase() && songs.length < limit) {
        songs.push({
          id: album.id,
          name: album.title,
          artists: album.more_info?.artistMap?.artists || [],
          album: album.title,
          year: album.year,
          image: album.image ? [{ quality: '500x500', url: album.image }] : [],
          isLocal: isSongLocal(album.id)
        });
      }
    });

    res.json({ success: true, data: songs });
  } catch (error) {
    console.error('Trending error:', error);
    res.json({ success: true, data: [] });
  }
});

// Get new releases (albums) using official API
app.get('/api/new-releases', async (req, res) => {
  try {
    const language = 'tamil';
    const limit = parseInt(req.query.limit) || 20;

    // Use official API to search for albums
    const response = await axios.get('https://www.jiosaavn.com/api.php', {
      params: {
        __call: 'search.getAlbumResults',
        _format: 'json',
        _marker: 0,
        api_version: 4,
        ctx: 'web6dot0',
        q: language,
        p: 1,
        n: limit * 3
      },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });

    const results = response.data?.results;
    if (!results) {
      return res.json({ success: true, data: [] });
    }

    // Filter by language and sort by year
    const albums = Object.values(results)
      .filter(album => album.language && album.language.toLowerCase() === language.toLowerCase())
      .sort((a, b) => (b.year || 0) - (a.year || 0))
      .slice(0, limit)
      .map(album => ({
        id: album.id,
        name: album.title,
        year: album.year,
        language: album.language,
        image: album.image ? [{ quality: '500x500', url: album.image }] : [],
        isLocal: isAlbumLocal(album.id)
      }));

    res.json({ success: true, data: albums });
  } catch (error) {
    console.error('New releases error:', error);
    res.json({ success: true, data: [] });
  }
});

// Get featured playlists using official API
app.get('/api/featured-playlists', async (req, res) => {
  try {
    const language = 'tamil';
    const limit = parseInt(req.query.limit) || 20;

    // Use official API to search for playlists
    const response = await axios.get('https://www.jiosaavn.com/api.php', {
      params: {
        __call: 'search.getPlaylistResults',
        _format: 'json',
        _marker: 0,
        api_version: 4,
        ctx: 'web6dot0',
        q: language,
        p: 1,
        n: limit * 2
      },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });

    const results = response.data?.results;
    if (!results) {
      return res.json({ success: true, data: [] });
    }

    // Filter by language
    const playlists = Object.values(results)
      .filter(playlist => playlist.language && playlist.language.toLowerCase() === language.toLowerCase())
      .slice(0, limit)
      .map(playlist => ({
        id: playlist.id,
        name: playlist.title,
        language: playlist.language,
        image: playlist.image ? [{ quality: '500x500', url: playlist.image }] : []
      }));

    res.json({ success: true, data: playlists });
  } catch (error) {
    console.error('Featured playlists error:', error);
    res.json({ success: true, data: [] });
  }
});

// Get charts (return specific editorial playlists)
app.get('/api/charts', async (req, res) => {
  try {
    const language = 'tamil';
    const limit = parseInt(req.query.limit) || 10;

    // Specific playlist IDs for charts
    const chartPlaylistIds = {
      tamil: [
        '1134651042', // Tamil: India Superhits Top 50
        '1026391929', // Most Searched Songs - Tamil
        '1139646951', // Most Streamed Love Songs: Tamil
        '109815423',  // Top Kuthu - Tamil
        '1133105280', // Tamil Hit Songs
        '823779394',  // Most Searched Hits 2020 - Tamil
        '809058495',  // 2000s Top Kuthu
        '6722204',    // Ilaiyaraaja - Love Songs - Tamil
      ]
    };

    const ids = chartPlaylistIds[language.toLowerCase()] || chartPlaylistIds.tamil;

    // Fetch details for each playlist using unofficial API
    const playlistPromises = ids.slice(0, limit).map(id =>
      fetchFromMusicService('/api/playlists', { id, limit: 50 })
    );

    const results = await Promise.all(playlistPromises);
    const charts = results
      .filter(result => result && result.success)
      .map(result => ({
        id: result.data.id,
        name: result.data.name,
        type: 'playlist',
        image: result.data.image || [],
        url: result.data.url || '',
        songCount: result.data.songCount || result.data.songs?.length || 0,
        language: result.data.language || language,
        explicitContent: result.data.explicitContent || false
      }));

    res.json({ success: true, data: charts });
  } catch (error) {
    console.error('Charts error:', error);
    res.status(500).json({ error: 'Failed to fetch charts' });
  }
});

// Get songs from a playlist
app.get('/api/playlist/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const limit = parseInt(req.query.limit) || 200;
    let data = await fetchFromMusicService('/api/playlists', { id, limit });

    // If primary API fails, try fallback API
    if (!data || !data.success) {
      console.log('Primary API failed for playlist, trying fallback API');
      try {
        const fallbackResponse = await axios.get(`${FALLBACK_API}/playlists`, {
          params: { id, limit },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        data = fallbackResponse.data;
      } catch (fallbackError) {
        console.error('Fallback API also failed for playlist:', fallbackError.message);
        
        // Try official JioSaavn API as third fallback
        console.log('Trying official JioSaavn API for playlist');
        try {
          const allParams = {
            __call: 'playlist.getDetails',
            _format: 'json',
            _marker: 0,
            api_version: 4,
            ctx: 'web6dot0',
            listid: id
          };
          const response = await axios.get('https://www.jiosaavn.com/api.php', {
            params: allParams,
            headers: { 'User-Agent': 'Mozilla/5.0' }
          });
          const officialData = response.data;
          
          if (officialData) {
            // Normalize official API response to match our format
            // Official API returns an object with more_info containing songs
            
            // Songs are in more_info.contents as comma-separated IDs
            const songIds = officialData.more_info?.contents?.split(',') || [];
            
            // Fetch songs by IDs
            let songsArray = [];
            if (songIds.length > 0) {
              try {
                // Try with different parameter names
                const songsResponse = await axios.get('https://www.jiosaavn.com/api.php', {
                  params: {
                    __call: 'song.getDetails',
                    _format: 'json',
                    _marker: 0,
                    api_version: 4,
                    ctx: 'web6dot0',
                    ids: songIds.join(',')
                  },
                  headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                const songsData = songsResponse.data;
                songsArray = Array.isArray(songsData) ? songsData : [];
                
                // If still empty, try fetching songs one by one
                if (songsArray.length === 0 && songIds.length > 0) {
                  const individualSongs = await Promise.all(
                    songIds.slice(0, 50).map(async (songId) => {
                      try {
                        const singleResponse = await axios.get('https://www.jiosaavn.com/api.php', {
                          params: {
                            __call: 'song.getDetails',
                            _format: 'json',
                            _marker: 0,
                            api_version: 4,
                            ctx: 'web6dot0',
                            pids: songId
                          },
                          headers: { 'User-Agent': 'Mozilla/5.0' }
                        });
                        const songData = singleResponse.data;
                        if (Array.isArray(songData) && songData.length > 0) {
                          return songData[0]; // Return first element if array
                        }
                        // If response has songs array, extract the first song
                        if (songData.songs && Array.isArray(songData.songs) && songData.songs.length > 0) {
                          return songData.songs[0];
                        }
                        return songData;
                      } catch (e) {
                        return null;
                      }
                    })
                  );
                  songsArray = individualSongs.filter(s => s !== null);
                }
              } catch (songsError) {
                console.error('Failed to fetch songs:', songsError.message);
              }
            }
            
            data = {
              success: true,
              data: {
                id: id,
                name: officialData.title || officialData.more_info?.subtitle_desc?.[1] || 'Playlist',
                image: officialData.image ? [{ quality: '500x500', url: officialData.image }] : [],
                songCount: songsArray.length,
                songs: songsArray.map(song => ({
                  id: song.id,
                  name: song.title || song.song || song.name,
                  album: song.more_info?.album,
                  year: song.year || song.more_info?.release_date?.substring(0, 4),
                  duration: parseInt(song.more_info?.duration) || 0,
                  image: song.image ? [{ quality: '500x500', url: song.image }] : [],
                  artists: {
                    primary: song.more_info?.artistMap?.primary_artists?.map(a => ({
                      id: a.id,
                      name: a.name,
                      image: a.image
                    })) || []
                  },
                  downloadUrl: song.more_info?.encrypted_media_url ? [{
                    quality: '320kbps',
                    url: song.more_info.encrypted_media_url
                  }] : []
                }))
              }
            };
          }
        } catch (officialError) {
          console.error('Official API also failed for playlist:', officialError.message);
          return res.status(500).json({ error: 'Failed to fetch playlist' });
        }
      }
    }

    if (!data || !data.success) {
      return res.status(500).json({ error: 'Failed to fetch playlist' });
    }

    // Add isLocal flag to songs and decode HTML entities
    if (data.data && data.data.songs) {
      data.data.songs = data.data.songs.map(song => ({
        ...song,
        name: decodeHtmlEntities(song.name || song.title),
        album: song.album ? decodeHtmlEntities(song.album) : song.album,
        isLocal: isSongLocal(song.id)
      }));
    }

    res.json({ success: true, data: data.data });
  } catch (error) {
    console.error('Playlist error:', error);
    res.status(500).json({ error: 'Failed to fetch playlist' });
  }
});

// Test endpoint for artist albums with pagination and language filtering
app.get('/api/artist/:id/albums-test', async (req, res) => {
  const { id } = req.params;
  const page = parseInt(req.query.page) || 1;
  const totalPages = Math.min(parseInt(req.query.totalPages) || 5, 10); // Max 10 pages
  const language = req.query.language || 'tamil';
  const limit = parseInt(req.query.limit) || 50;

  console.log(`Fetching albums for artist ${id}: page=${page}, totalPages=${totalPages}, language=${language}, limit=${limit}`);

  try {
    // Fetch multiple pages in parallel
    const pagePromises = [];
    for (let i = 1; i <= totalPages; i++) {
      pagePromises.push(
        fetchFromMusicServiceOfficial('artist.getArtistPageDetails', {
          artistId: id,
          p: i,
          n_song: 0, // Don't fetch songs, only albums
          n_album: limit,
          sort_order: 'latest',
          more: true,
          includeMetaTags: 0
        })
      );
    }

    const allPagesData = await Promise.all(pagePromises);

    // Aggregate all albums from all pages
    let allAlbums = [];
    allPagesData.forEach((pageData, index) => {
      if (pageData?.topAlbums) {
        allAlbums = allAlbums.concat(pageData.topAlbums);
      }
    });


    // Filter by language (client-side filtering)
    const filteredAlbums = language === 'all' 
      ? allAlbums 
      : allAlbums.filter(album => {
          const albumLanguage = album.language?.toLowerCase() || '';
          return albumLanguage === language.toLowerCase();
        });


    // Normalize albums
    const normalizedAlbums = filteredAlbums.map(album => {
      let albumId = album.id;
      let imageUrl = album.image;
      if (imageUrl && typeof imageUrl === 'string') {
        imageUrl = imageUrl.replace('-150x150.jpg', '-500x500.jpg');
      }

      return {
        id: albumId,
        name: album.title || album.name,
        year: album.year,
        language: album.language,
        image: imageUrl ? [{ quality: '500x500', url: imageUrl }] : [],
        playCount: album.play_count || 0,
        isLocal: false
      };
    });

    // Apply pagination to filtered results
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const paginatedAlbums = normalizedAlbums.slice(startIndex, endIndex);
    
    const totalFilteredPages = Math.ceil(normalizedAlbums.length / limit);

    const response = {
      success: true,
      data: {
        totalAlbums: allAlbums.length,
        filteredAlbums: normalizedAlbums.length,
        totalPages: totalFilteredPages,
        currentPage: page,
        albums: paginatedAlbums
      }
    };


    res.json(response);

  } catch (error) {
    console.error('Artist albums test error:', error);
    res.status(500).json({ error: 'Failed to fetch artist albums' });
  }
});

// Get artist details and top songs
app.get('/api/artist/:id', async (req, res) => {
  let { id } = req.params;
  const limit = parseInt(req.query.limit) || 50;
  const language = 'all';
  const sort = req.query.sort || 'popular';

  // Decode the ID if it's an encoded artist name (from fallback API)
  const decodedId = decodeURIComponent(id);
  const isEncodedName = isNaN(id) && id !== decodedId;
  const isArtistName = isNaN(id) && !id.match(/^\d+$/);

  // Non-numeric ids (artist names or perma slugs like "sid-sriram") —
  // resolve to the canonical numeric artist id via ARTIST search first.
  // The fallback below guesses a profile from the first matching song's
  // singer list, which lands on combo/featured-artist entities — wrong page.
  if (isEncodedName || isArtistName) {
    try {
      // Perma-token path first — webapi.get resolves the token to the
      // canonical entity with zero name ambiguity
      const byToken = await fetchFromMusicServiceOfficial('webapi.get', { token: id, type: 'artist', p: 1, n_song: 1, n_album: 1 }).catch(() => null);
      const tokenId = byToken?.artistId || byToken?.id;
      if (tokenId && /^\d+$/.test(String(tokenId))) id = String(tokenId);
    } catch {}
    try {
      const cleanName = decodedId.replace(/[-_+]/g, ' ').trim();
      const data = /^\d+$/.test(id) ? null
        : await fetchFromMusicServiceOfficial('search.getArtistResults', { q: cleanName, p: 1, n: 10 });
      const results = data?.results ? (Array.isArray(data.results) ? data.results : Object.values(data.results)) : [];
      const norm = s => String(s || '').toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9]/g, '');
      const target = norm(cleanName);
      const numeric = r => /^\d+$/.test(String(r?.id || ''));
      const hit = results.find(r => numeric(r) && norm(r.name || r.title) === target)
               || results.find(r => numeric(r) && (norm(r.name || r.title).startsWith(target) || target.startsWith(norm(r.name || r.title))))
               || results.find(numeric);
      if (hit) id = String(hit.id);
    } catch (e) {
      console.error('artist name→id resolve failed:', e.message);
    }
  }

  // Still non-numeric — build a basic profile from song search (last resort)
  if (!/^\d+$/.test(id)) {
    try {
      // Search for the artist using the fallback API
      const searchResponse = await axios.get(`${FALLBACK_API}/search?query=${encodeURIComponent(decodedId)}`);
      const searchResults = searchResponse.data;
      
      // The fallback API returns data in a different structure
      const songs = searchResults?.response?.songs || searchResults?.results || searchResults?.songs || [];
      
      if (songs.length > 0) {
        // Extract artist info from the first song
        const firstSong = songs[0];
        const artistName = firstSong.more_info?.singers?.split(',')[0]?.trim() || 
                          firstSong.description?.split('·')[0]?.trim() || 
                          decodedId;
        
        // Return a basic artist profile using the fallback API data
        const artistData = {
          id: id,
          name: artistName,
          followerCount: 0,
          isVerified: false,
          dominantLanguage: firstSong.more_info?.language || 'Unknown',
          bio: '',
          image: firstSong.image ? [{ quality: '500x500', url: firstSong.image }] : [],
          similarArtists: [],
          topSongs: songs.slice(0, limit).map(song => ({
            id: song.id,
            name: song.title || song.song,
            album: { name: song.album },
            year: song.year || 0,
            duration: 0,
            image: song.image ? [{ quality: '500x500', url: song.image }] : [],
            artists: { primary: song.more_info?.singers ? song.more_info.singers.split(', ').map(name => ({ id: encodeURIComponent(name.trim()), name: name.trim() })) : [] },
            downloadUrl: song.api_url?.song ? [{ quality: 'api', url: song.api_url.song }] : [],
            playCount: 0,
            isLocal: isSongLocal(song.id)
          })),
          topAlbums: []
        };
        
        return res.json({ success: true, data: artistData });
      } else {
        return res.status(404).json({ error: 'Artist not found' });
      }
    } catch (searchError) {
      console.error('Artist search failed:', searchError.message);
      return res.status(500).json({ error: 'Failed to fetch artist' });
    }
  }

  // Original logic for numeric IDs
  try {
    // Map sort to official API format
    let sort_order = '';
    if (sort === 'date') sort_order = 'latest';
    else if (sort === 'name') sort_order = 'alphabetical';
    else if (sort === 'popular') sort_order = 'popularity';

    // Map language to official API format
    let category = language === 'all' ? '' : language;

    // Fetch all pages of songs
    let allTopSongs = [];
    let songIdSet = new Set(); // Track unique song IDs for deduplication
    let page = 1;
    let hasMoreSongs = true;
    const maxPages = 20; // Safety limit to prevent infinite loops

    while (hasMoreSongs && page <= maxPages) {
      const officialData = await fetchFromMusicServiceOfficial('artist.getArtistPageDetails', {
        artistId: id,
        p: page,
        n_song: limit,
        n_album: limit,
        category: category,
        sort_order: sort_order,
        more: true,
        includeMetaTags: 0
      });

      if (!officialData) {
        break;
      }

      const pageSongs = Array.isArray(officialData.topSongs) ? officialData.topSongs : [];
      
      if (pageSongs.length === 0) {
        hasMoreSongs = false;
      } else {
        // Add only unique songs by ID
        let newSongsAdded = 0;
        for (const song of pageSongs) {
          if (!songIdSet.has(song.id)) {
            songIdSet.add(song.id);
            allTopSongs.push(song);
            newSongsAdded++;
          }
        }
        
        // If no new songs were added, we've reached the end
        if (newSongsAdded === 0) {
          hasMoreSongs = false;
        } else {
          page++;
        }
      }

      // Store the first page's artist data (bio, similar artists, etc.)
      if (page === 1) {
        var artistData = officialData;
      }
    }

    // Fetch all pages of albums using PRIMARY_API
    let allTopAlbums = [];
    let albumIdSet = new Set(); // Track unique album IDs for deduplication
    let albumPage = 0;
    let hasMoreAlbums = true;
    const albumLimit = 50;

    while (hasMoreAlbums && albumPage < maxPages) {
      try {
        const response = await axios.get(`${PRIMARY_API}/artists/${id}/albums`, {
          params: {
            page: albumPage,
            limit: albumLimit,
            sortBy: sort === 'date' ? 'latest' : sort === 'name' ? 'alphabetical' : 'popularity',
            sortOrder: 'desc'
          },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });

        const albumsData = response.data?.data;
        const pageAlbums = albumsData?.albums || [];
        
        if (pageAlbums.length === 0) {
          hasMoreAlbums = false;
        } else {
          // Add only unique albums by ID
          let newAlbumsAdded = 0;
          for (const album of pageAlbums) {
            if (!albumIdSet.has(album.id)) {
              albumIdSet.add(album.id);
              allTopAlbums.push(album);
              newAlbumsAdded++;
            }
          }
          
          // If no new albums were added, we've reached the end
          if (newAlbumsAdded === 0) {
            hasMoreAlbums = false;
          } else {
            albumPage++;
          }
        }
      } catch (primaryError) {
        console.log('PRIMARY_API albums failed, falling back to official API');
        // Fallback to official API if PRIMARY_API fails
        break;
      }
    }

    // If PRIMARY_API didn't work or returned no albums, try official API
    if (allTopAlbums.length === 0) {
      let albumPage = 1;
      hasMoreAlbums = true;

      while (hasMoreAlbums && albumPage <= maxPages) {
        const officialData = await fetchFromMusicServiceOfficial('artist.getArtistPageDetails', {
          artistId: id,
          p: albumPage,
          n_song: limit,
          n_album: limit,
          category: category,
          sort_order: sort_order,
          more: true,
          includeMetaTags: 0
        });

        if (!officialData) {
          break;
        }

        const pageAlbums = Array.isArray(officialData.topAlbums) ? officialData.topAlbums : [];
        
        if (pageAlbums.length === 0) {
          hasMoreAlbums = false;
        } else {
          // Add only unique albums by ID
          let newAlbumsAdded = 0;
          for (const album of pageAlbums) {
            if (!albumIdSet.has(album.id)) {
              albumIdSet.add(album.id);
              allTopAlbums.push(album);
              newAlbumsAdded++;
            }
          }
          
          // If no new albums were added, we've reached the end
          if (newAlbumsAdded === 0) {
            hasMoreAlbums = false;
          } else {
            albumPage++;
          }
        }
      }
    }

    // If no songs were fetched, use the first page data anyway
    if (!artistData) {
      const officialData = await fetchFromMusicServiceOfficial('artist.getArtistPageDetails', {
        artistId: id,
        p: 1,
        n_song: limit,
        n_album: limit,
        category: category,
        sort_order: sort_order,
        more: true,
        includeMetaTags: 0
      });

      if (!officialData) {
        console.error(`Failed to fetch artist ${id} from official API: No data returned`);
        return res.status(500).json({ error: 'Failed to fetch artist from official API' });
      }

      artistData = officialData;
      allTopSongs = Array.isArray(artistData.topSongs) ? artistData.topSongs : [];
    }
    

    // Helper for images
    const getBestImage = (imageObj) => {
      if (typeof imageObj === 'string') {
        // Replace JioSaavn brand logo with local logo for string URLs
        if (imageObj.includes('share-image-2.png')) {
          return '/logo_512x512.png';
        }
        return imageObj;
      }
      if (!imageObj || !Array.isArray(imageObj)) return null;
      const best = imageObj.find(img => img.quality === '500x500') || imageObj.find(img => img.quality === '150x150') || imageObj[imageObj.length - 1];
      let url = best ? best.url : null;
      
      // Replace JioSaavn brand logo with local logo
      if (url && url.includes('share-image-2.png')) {
        return '/logo_512x512.png';
      }
      
      return url;
    };

    // Normalize Bio
    let bioText = '';
    if (artistData.bio) {
      try {
        const parsedBio = typeof artistData.bio === 'string' ? JSON.parse(artistData.bio) : artistData.bio;
        if (Array.isArray(parsedBio) && parsedBio.length > 0) {
          bioText = parsedBio[0]?.text || parsedBio[0]?.title || '';
        }
      } catch(e) {
        bioText = typeof artistData.bio === 'string' && artistData.bio !== '[]' ? artistData.bio : '';
      }
    }

    // Normalize Similar Artists
    // Prefer numeric id — slug ids route to the degraded search-fallback
    // branch which returns no bio/similarArtists/topAlbums (dead-end nav)
    let similarArtists = [];
    if (artistData.similarArtists && Array.isArray(artistData.similarArtists)) {
      similarArtists = artistData.similarArtists.map(a => ({
        id: a.id || (a.perma_url ? a.perma_url.split('/').filter(Boolean).pop() : null),
        name: a.name,
        image: [{ quality: '500x500', url: a.image_url || a.image }]
      })).filter(a => a.id);
    }

    const normalizedArtist = {
      id: artistData.artistId || id,
      name: artistData.name,
      followerCount: artistData.follower_count,
      isVerified: artistData.isVerified,
      dominantLanguage: artistData.dominantLanguage,
      bio: bioText,
      image: [{ quality: '500x500', url: typeof artistData.image === 'string' ? artistData.image : getBestImage(artistData.image) }],
      similarArtists: similarArtists
    };

    // Normalize Top Songs
    let topSongs = allTopSongs.length > 0 ? allTopSongs : (Array.isArray(artistData.topSongs) ? artistData.topSongs : []);
    
    if (topSongs.length > 0) {
      const songIds = topSongs.map(s => s.id);
      try {
        // Fetch rich metadata for songs to get downloadUrl using 3-tier fallback
        const songsResponse = await fetchWithFallback('songs', { ids: songIds.join(',') }, 'songs');
        const richSongsData = songsResponse?.data || [];
        const songDetailsMap = richSongsData.reduce((acc, song) => {
          acc[song.id] = song;
          return acc;
        }, {});

        normalizedArtist.topSongs = topSongs.map(song => {
          const rich = songDetailsMap[song.id] || {};
          return {
            id: song.id,
            name: song.title || song.name,
            album: { name: rich.album?.name || song.more_info?.album },
            year: rich.year || song.year,
            duration: rich.duration || song.more_info?.duration,
            image: rich.image || (song.image ? [{ quality: '500x500', url: song.image }] : []),
            artists: rich.artists || { primary: [{ name: artistData.name }] },
            downloadUrl: rich.downloadUrl || [],
            playCount: rich.playCount || song.play_count || 0,
            language: song.language,
            isLocal: isSongLocal(song.id)
          };
        });
      } catch (err) {
        console.error('Failed to fetch rich song data:', err.message);
        // Fallback if rich data fails
        normalizedArtist.topSongs = topSongs.map(song => ({
          id: song.id,
          name: song.title || song.name,
          album: { name: song.more_info?.album },
          year: song.year,
          duration: song.more_info?.duration,
          image: song.image ? [{ quality: '500x500', url: song.image }] : [],
          downloadUrl: [],
          playCount: song.play_count || 0,
          language: song.language,
          isLocal: isSongLocal(song.id)
        }));
      }
    } else {
      // Fallback: Search for songs by artist name if topSongs is empty
      try {
        const searchResponse = await fetchFromMusicServiceOfficial('search.getSongResults', {
          q: artistData.name,
          p: 1,
          n: limit,
          language: language
        });
        
        if (searchResponse && searchResponse.results) {
          const searchSongs = Object.values(searchResponse.results);
          const songIds = searchSongs.map(s => s.id || s.tokenid).filter(Boolean);
          
          if (songIds.length > 0) {
            // Fetch rich song data using 3-tier fallback
            const songsResponse = await fetchWithFallback('songs', { ids: songIds.join(',') }, 'songs');
            const richSongsData = songsResponse?.data || [];
            normalizedArtist.topSongs = richSongsData.map(song => ({
              id: song.id,
              name: song.name || song.title,
              album: { name: song.album?.name },
              year: song.year,
              duration: song.duration,
              image: song.image ? [{ quality: '500x500', url: song.image.find(img => img.quality === '500x500')?.url || song.image[0]?.url }] : [],
              artists: song.artists || { primary: [{ name: artistData.name }] },
              downloadUrl: song.downloadUrl || [],
              playCount: song.playCount || 0,
              isLocal: isSongLocal(song.id)
            }));
          } else {
            normalizedArtist.topSongs = [];
          }
        } else {
          normalizedArtist.topSongs = [];
        }
      } catch (fallbackError) {
        console.error('Fallback song search failed:', fallbackError.message);
        normalizedArtist.topSongs = [];
      }
    }

    // Normalize Top Albums
    let topAlbums = allTopAlbums.length > 0 ? allTopAlbums : (Array.isArray(artistData.topAlbums) ? artistData.topAlbums : []);
    normalizedArtist.topAlbums = topAlbums.map(album => {
      // Use the direct album.id field which contains the numeric ID
      let albumId = album.id;

      // Handle image - PRIMARY_API returns array, official API returns string
      let imageArray = [];
      if (Array.isArray(album.image)) {
        // PRIMARY_API format: array of {quality, url} objects
        // Use 150x150 for better performance
        const image150 = album.image.find(img => img.quality === '150x150');
        const image500 = album.image.find(img => img.quality === '500x500');
        imageArray = image150 ? [image150] : (image500 ? [image500] : album.image);
      } else if (typeof album.image === 'string') {
        // Official API format: string URL
        let imageUrl = album.image;
        // Keep 150x150 or convert 500x500 to 150x150
        if (imageUrl && imageUrl.includes('-500x500.jpg')) {
          imageUrl = imageUrl.replace('-500x500.jpg', '-150x150.jpg');
        }
        imageArray = [{ quality: '150x150', url: imageUrl }];
      }

      return {
        id: albumId,
        name: album.title || album.name,
        year: album.year,
        language: album.language,
        image: imageArray,
        playCount: album.play_count || album.playCount || 0,
        ...getAlbumLocalDetails(albumId)
      };
    });

    res.json({ success: true, data: normalizedArtist });
  } catch (error) {
    console.error('Artist error:', error);
    res.status(500).json({ error: 'Failed to fetch artist' });
  }
});

// Comprehensive search endpoint (online music search)
app.get('/api/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) {
      return res.status(400).json({ error: 'Query parameter is required' });
    }

    // Get limit and page from query params, with defaults
    const limit = parseInt(req.query.n) || 20;
    const page = parseInt(req.query.p) || 1;

    // Search across multiple types in parallel using official API
    // Use search.getResults for songs (it works), separate endpoints for other types
    const [songsData, albumsData, artistsData, playlistsData] = await Promise.all([
      fetchFromMusicServiceOfficial('search.getResults', { q: query, p: page, n: limit }),
      fetchFromMusicServiceOfficial('search.getAlbumResults', { q: query, p: page, n: limit }),
      fetchFromMusicServiceOfficial('search.getArtistResults', { q: query, p: page, n: limit }),
      fetchFromMusicServiceOfficial('search.getPlaylistResults', { q: query, p: page, n: limit })
    ]);

    // Helper to normalize API response format
    const normalizeResults = (data, type) => {
      if (!data || !data.results) return [];
      // Official API returns results as a list (not object with numeric keys)
      const results = Array.isArray(data.results) ? data.results : Object.values(data.results);
      return results.map(item => {
        // Normalize artist data structure
        let artists = { primary: [] };
        if (item.more_info?.artistMap?.primary_artists) {
          artists.primary = item.more_info.artistMap.primary_artists.map(a => ({
            id: a.id,
            name: a.name,
            image: a.image,
            role: a.role || 'primary_artists'
          }));
        } else if (item.primary_artists) {
          // Handle string format: "Artist1, Artist2"
          if (typeof item.primary_artists === 'string') {
            artists.primary = item.primary_artists.split(',').map(name => ({
              id: encodeURIComponent(name.trim()),
              name: name.trim(),
              image: null,
              role: 'primary_artists'
            }));
          } else if (Array.isArray(item.primary_artists)) {
            artists.primary = item.primary_artists.map(a => ({
              id: a.id || encodeURIComponent(a.name),
              name: a.name,
              image: a.image || null,
              role: a.role || 'primary_artists'
            }));
          }
        } else if (item.artists) {
          // Use artists field if primary_artists not available
          if (typeof item.artists === 'string') {
            artists.primary = item.artists.split(',').map(name => ({
              id: encodeURIComponent(name.trim()),
              name: name.trim(),
              image: null,
              role: 'primary_artists'
            }));
          } else if (Array.isArray(item.artists)) {
            artists.primary = item.artists.map(a => ({
              id: a.id || encodeURIComponent(a.name),
              name: a.name,
              image: a.image || null,
              role: a.role || 'primary_artists'
            }));
          }
        }

        // Convert 50x50 to 150x150 for better resolution on artist images
        // Handle both string URLs and image arrays
        let imageUrl = null;
        if (item.image) {
          if (typeof item.image === 'string') {
            imageUrl = item.image.replace('50x50', '150x150');
          } else if (Array.isArray(item.image) && item.image.length > 0) {
            imageUrl = item.image[0].url || null;
          }
        }

        // Handle album field - could be string or object
        let album = null;
        let albumId = item.more_info?.album_id || null;
        if (item.more_info?.album) {
          if (typeof item.more_info.album === 'string') {
            album = item.more_info.album;
          } else if (typeof item.more_info.album === 'object') {
            album = item.more_info.album.name || item.more_info.album;
            if (!albumId) {
              albumId = item.more_info.album.id || null;
            }
          }
        }

        // Get song name from multiple possible fields
        const songName = item.song || item.title || item.name || item.more_info?.song || item.more_info?.title || '';

        // Try to extract album name from album_url if album field is null
        if (!album && item.album_url) {
          const albumMatch = item.album_url.match(/\/album\/([^\/]+)/);
          if (albumMatch) {
            album = { name: decodeHtmlEntities(albumMatch[1].replace(/-/g, ' ')) };
          }
        }

        return {
          ...item,
          id: item.id || item.tokenid || item.albumid,
          name: songName,
          artists: artists,
          album: album,
          albumId: albumId,
          year: item.year || item.more_info?.year || null,
          image: imageUrl ? [{ quality: '150x150', url: imageUrl }] : [],
          imageUrl: imageUrl || null,
          // Normalize the explicit flag to top-level — upstream ships both
          // explicitContent (bool) and more_info.explicit_content ('1') shapes.
          explicitContent: !!(item.explicitContent || item.more_info?.explicit_content === '1' || item.more_info?.explicit_content === 1 || item.explicit_content === '1'),
          isLocal: type === 'song' ? isSongLocal(item.id || item.tokenid) :
                   type === 'album' ? isAlbumLocal(item.albumid || item.id || item.tokenid) : false
        };
      });
    };

    // Fetch artist images for search results
    let artistsWithImages = normalizeResults(artistsData, 'artist');
    if (artistsWithImages.length > 0) {
      artistsWithImages = await Promise.all(artistsWithImages.map(async (artist) => {
        try {
          const artistDetail = await fetchFromMusicServiceOfficial('artist.getArtistPageDetails', {
            artistId: artist.id,
            p: 1,
            n_song: 1,
            n_album: 1
          });
          if (artistDetail && artistDetail.image) {
            const imageUrl = artistDetail.image ? artistDetail.image.replace('50x50', '150x150') : '';
            return {
              ...artist,
              image: imageUrl ? [{ quality: '150x150', url: imageUrl }] : []
            };
          }
        } catch (e) {
          // If detail fetch fails, keep original artist data
        }
        return artist;
      }));
    }

    const response = {
      success: true,
      data: {
        topResult: null, // Will be set from the most relevant result
        songs: normalizeResults(songsData, 'song'),
        albums: normalizeResults(albumsData, 'album'),
        artists: artistsWithImages,
        playlists: normalizeResults(playlistsData, 'playlist'),
        // Local collection hits ride along — the client shows them in a
        // "From your library" section above the online results
        localAlbums: [],
        localSongs: []
      }
    };

    // Local-library matches (dev/LAN only — prod has no index to search)
    if (!isProduction) {
      const local = searchLocalLibrary(query, 10);
      response.data.localAlbums = local.albums;
      response.data.localSongs = local.songs;
    }

    // Set top result - prioritize songs, then albums
    if (response.data.songs.length > 0) {
      const { type, ...topSong } = response.data.songs[0];
      response.data.topResult = { ...topSong, type: 'song' };
    } else if (response.data.albums.length > 0) {
      const { type, ...topAlbum } = response.data.albums[0];
      response.data.topResult = { ...topAlbum, type: 'album' };
    }

    res.json(response);
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Failed to perform search' });
  }
});

// Typeahead suggestions — compact grouped results for the header search
// dropdown. Upstream /search/suggestions is not on every saavn.dev host
// (the fallback 404s it) → degrade to a quick song search; always 200 so
// the UI just hides the dropdown instead of erroring.
app.get('/api/search/suggestions', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const empty = { songs: [], albums: [], artists: [], playlists: [] };
  if (q.length < 2) return res.json({ success: true, data: empty });
  const img = (it) => Array.isArray(it?.image) ? (it.image[it.image.length - 1]?.url || it.image[0]?.url || '') : (typeof it?.image === 'string' ? it.image : '');
  const isExplicit = (s) => !!(s?.explicitContent || s?.more_info?.explicit_content === '1' || s?.more_info?.explicit_content === 1 || s?.explicit_content === '1');
  const artistOf = (s) => s?.artists?.primary?.[0]?.name || s?.primaryArtists || s?.more_info?.artistMap?.primary_artists?.[0]?.name || s?.more_info?.music || '';
  const songItem = (s) => s?.id ? { id: s.id, name: s.name || s.title || s.song || '', type: 'song', image: img(s), primaryArtist: artistOf(s), explicitContent: isExplicit(s) } : null;
  const entityItem = (it, type) => it?.id ? { id: it.id, name: it.name || it.title || '', type, image: img(it) } : null;
  const resultsOf = (g) => (Array.isArray(g) ? g : (g?.results || []));
  for (const base of [PRIMARY_API, FALLBACK_API]) {
    try {
      const r = await axios.get(`${base}/search/suggestions`, { params: { query: q }, timeout: 4000, headers: { 'User-Agent': 'Mozilla/5.0' } });
      const d = r.data?.data;
      if (d && typeof d === 'object') {
        const out = {
          songs: resultsOf(d.songs).map(songItem).filter(Boolean).slice(0, 5),
          albums: resultsOf(d.albums).map(a => entityItem(a, 'album')).filter(Boolean).slice(0, 3),
          artists: resultsOf(d.artists).map(a => entityItem(a, 'artist')).filter(Boolean).slice(0, 3),
          playlists: resultsOf(d.playlists).map(p => entityItem(p, 'playlist')).filter(Boolean).slice(0, 3)
        };
        if (out.songs.length || out.albums.length || out.artists.length || out.playlists.length) {
          return res.json({ success: true, data: out });
        }
      }
    } catch { /* try song-search fallback on this base */ }
    try {
      const r = await axios.get(`${base}/search/songs`, { params: { query: q, limit: 5 }, timeout: 4000, headers: { 'User-Agent': 'Mozilla/5.0' } });
      const list = r.data?.data?.results || r.data?.data || [];
      if (Array.isArray(list) && list.length) {
        return res.json({ success: true, data: { ...empty, songs: list.slice(0, 5).map(songItem).filter(Boolean) } });
      }
    } catch { /* next base */ }
  }
  res.json({ success: true, data: empty });
});

// Get trending songs from YouTube playlist matched with music service
app.get('/api/trending-youtube', async (req, res) => {
  try {
    const playlistId = req.query.playlistId || YOUTUBE_PLAYLIST_ID;
    const limit = parseInt(req.query.limit) || 20;

    const youtubeSongs = await fetchYouTubePlaylist(playlistId, limit);

    // Match each YouTube song with music service
    const matchedSongs = [];
    for (const youtubeSong of youtubeSongs.slice(0, limit)) {
      const serviceMatch = await matchWithMusicService(youtubeSong.title, youtubeSong.artist);

      if (serviceMatch) {
        matchedSongs.push({
          ...serviceMatch,
          youtubeVideoId: youtubeSong.youtubeVideoId,
          youtubeThumbnail: youtubeSong.thumbnail,
          youtubeArtist: youtubeSong.artist,
          youtubeTitle: youtubeSong.title,
          availableOnService: true,
          isLocal: isSongLocal(serviceMatch.id)
        });
      } else {
        matchedSongs.push({
          id: youtubeSong.youtubeVideoId,
          name: youtubeSong.title,
          artists: { primary: [{ name: youtubeSong.artist }] },
          album: null,
          year: null,
          image: youtubeSong.thumbnail ? [{ quality: '500x500', url: youtubeSong.thumbnail }] : [],
          downloadUrl: [],
          duration: null,
          youtubeVideoId: youtubeSong.youtubeVideoId,
          youtubeThumbnail: youtubeSong.thumbnail,
          youtubeArtist: youtubeSong.artist,
          youtubeTitle: youtubeSong.title,
          availableOnService: false,
          isLocal: false
        });
      }
    }

    res.json({ success: true, data: matchedSongs });
  } catch (error) {
    console.error('YouTube trending error:', error);
    res.status(500).json({ error: 'Failed to fetch YouTube trending songs' });
  }
});

// JioSaavn API Proxy Endpoints

// Get footer details (Top Artists, Top Playlists)
app.get('/api/jio/footer-details', async (req, res) => {
  try {
    const response = await axios.get('https://www.jiosaavn.com/api.php', {
      params: {
        __call: 'webapi.getFooterDetails',
        language: 'tamil',
        api_version: 4,
        _format: 'json',
        _marker: 0
      },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });

    const data = response.data;
    
    // Fetch artist images using search
    const artistsWithImages = await Promise.all((data.artist || []).map(async (artist) => {
      try {
        const searchRes = await axios.get('https://www.jiosaavn.com/api.php', {
          params: {
            __call: 'search.getArtistResults',
            q: artist.title,
            api_version: 4,
            _format: 'json',
            _marker: 0,
            n: 1,
            p: 1
          },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const results = searchRes.data?.results || [];
        const foundArtist = results.find(r => r.id === artist.id);
        const imageUrl = foundArtist?.image || '';
        // Convert 50x50 to 150x150
        const highResImage = imageUrl.replace('50x50', '150x150');
        return {
          ...artist,
          image: highResImage
        };
      } catch (err) {
        return artist;
      }
    }));

    // Fetch playlist images using search
    const playlistsWithImages = await Promise.all((data.playlist || []).map(async (playlist) => {
      try {
        const searchRes = await axios.get('https://www.jiosaavn.com/api.php', {
          params: {
            __call: 'search.getPlaylistResults',
            q: playlist.title,
            api_version: 4,
            _format: 'json',
            _marker: 0,
            n: 1,
            p: 1
          },
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const results = searchRes.data?.results || [];
        const foundPlaylist = results.find(r => r.id === playlist.id);
        return {
          ...playlist,
          image: foundPlaylist?.image || ''
        };
      } catch (err) {
        return playlist;
      }
    }));

    res.json({ success: true, data: { artist: artistsWithImages, playlist: playlistsWithImages } });
  } catch (error) {
    console.error('Footer details error:', error.message);
    res.json({ success: false, data: { artist: [], playlist: [] } });
  }
});

// Get featured playlists
app.get('/api/jio/featured-playlists', async (req, res) => {
  try {
    const response = await axios.get('https://www.jiosaavn.com/api.php', {
      params: {
        __call: 'content.getFeaturedPlaylists',
        fetch_from_serialized_files: true,
        p: 1,
        n: 50,
        api_version: 4,
        _format: 'json',
        _marker: 0,
        ctx: 'web6dot0',
        languages: 'tamil'
      },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });

    res.json({ success: true, data: response.data?.data || [] });
  } catch (error) {
    console.error('Featured playlists error:', error.message);
    res.json({ success: false, data: [] });
  }
});

// Get new releases (songs)
app.get('/api/jio/new-releases', async (req, res) => {
  try {
    const response = await axios.get('https://www.jiosaavn.com/api.php', {
      params: {
        __call: 'content.getAlbums',
        api_version: 4,
        _format: 'json',
        _marker: 0,
        n: 50,
        p: 1,
        ctx: 'web6dot0',
        languages: 'tamil'
      },
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });

    const songs = (response.data?.data || []).filter(item => item.type === 'song');
    res.json({ success: true, data: songs });
  } catch (error) {
    console.error('New releases error:', error.message);
    res.json({ success: false, data: [] });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', musicDir: MUSIC_DIR });
});

// LAN origin for Chromecast — the receiver fetches stream URLs itself, so a
// localhost API is useless to it. Dev-only: requires auth + a local Host;
// returns null on public deployments (container IPs are unreachable anyway).
app.get('/api/lan', requireUser, (req, res) => {
  try {
    if (rateLimited(req.ip)) return res.status(429).json({ success: false, error: 'Rate limited' });
    const host = (req.headers.host || '').split(':')[0];
    const localHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' ||
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
    if (!localHost) return res.json({ success: true, origin: null });
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const n of list || []) {
        if (n.family === 'IPv4' && !n.internal) {
          return res.json({ success: true, origin: `http://${n.address}:${PORT}` });
        }
      }
    }
    res.json({ success: true, origin: null });
  } catch (e) {
    res.json({ success: true, origin: null });
  }
});

// Build indexes on startup
buildIndexes();

// ─── Presence WebSocket — live "Listening now" for opted-in members ─────────
// One HTTP server hosts Express + the ws server. Auth via first-message
// Clerk token. Presence is per-CONNECTION (userId#connId) so a member's
// second tab/device can't evict their first; broadcasts dedupe by userId.
// shareActivity is enforced server-side from the stored doc — a crafted
// client cannot self-promote. Nothing is persisted; restarts clear it.
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/presence', maxPayload: 64 * 1024 });
const presence = new Map(); // key `${userId}#${connId}` -> { userId, name, song, ts }
let nextConnId = 1;
let lastPresenceView = '';

async function memberDisplayName(userId) {
  const doc = loadUserData(userId) || {};
  if (doc.displayName) return doc.displayName;
  try {
    const u = await clerkClient.users.getUser(userId);
    const name = u?.firstName || u?.username || 'Member';
    doc.displayName = name;
    saveUserData(userId, doc); // cache back — avoids repeat lookups
    return name;
  } catch { return 'Member'; }
}

function broadcastPresence() {
  const byUser = new Map();
  for (const e of presence.values()) {
    const cur = byUser.get(e.userId);
    if (!cur || (e.ts || 0) > (cur.ts || 0)) byUser.set(e.userId, e);
  }
  const members = [...byUser.values()].map(e => ({ userId: e.userId, name: e.name, song: e.song || null, ts: e.ts }));
  const view = JSON.stringify(members);
  if (view === lastPresenceView) return; // heartbeat that changed nothing → no broadcast
  lastPresenceView = view;
  const frame = JSON.stringify({ type: 'presence', members });
  for (const c of wss.clients) if (c.readyState === 1 && c.authed) c.send(frame);
}

wss.on('connection', (ws) => {
  ws.authed = false;
  ws.connId = nextConnId++;
  ws.lastNowAt = 0;
  ws.lastSongId = null;
  const authTimeout = setTimeout(() => { if (!ws.authed) ws.close(4001, 'auth timeout') }, 10000);

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString().slice(0, 8000)) } catch { return }
    if (!ws.authed) {
      if (msg?.type !== 'auth' || !msg?.token || !clerkClient) return ws.close(4001, 'auth required');
      try {
        const payload = await verifyToken(msg.token, { secretKey: process.env.CLERK_SECRET_KEY });
        if (!payload?.sub) throw new Error('no sub');
        ws.authed = true;
        ws.userId = payload.sub;
        clearTimeout(authTimeout);
        ws.send(JSON.stringify({ type: 'auth:ok' }));
        broadcastPresence(); // bring the new member up to date
      } catch {
        ws.close(4002, 'invalid session');
      }
      return;
    }
    const key = `${ws.userId}#${ws.connId}`;
    if (msg?.type === 'now' && msg?.song?.id) {
      // Server-side throttle: ≥5s between 'now' frames — except a different
      // song id (a fast skip must update immediately).
      const diffSong = msg.song.id !== ws.lastSongId;
      if (!diffSong && Date.now() - ws.lastNowAt < 5000) return;
      ws.lastNowAt = Date.now();
      ws.lastSongId = msg.song.id;
      const doc = loadUserData(ws.userId) || {};
      if (doc.shareActivity !== true) return; // opted out — never relay
      const name = await memberDisplayName(ws.userId);
      presence.set(key, {
        userId: ws.userId, name,
        song: { id: String(msg.song.id).slice(0, 200), name: String(msg.song.name || '').slice(0, 500), artist: String(msg.song.artist || '').slice(0, 500), image: String(msg.song.image || '').slice(0, 1000) },
        ts: Date.now() // server-stamped — client clocks are never trusted
      });
      broadcastPresence();
    } else if (msg?.type === 'idle') {
      if (presence.delete(key)) broadcastPresence();
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimeout);
    if (ws.authed && presence.delete(`${ws.userId}#${ws.connId}`)) broadcastPresence();
  });
});

// ─── batch-4: share links, play events, client errors ───────────────────────

const crypto = require('crypto');

const escHtml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// SSRF guard — the only hosts the public art proxy may ever fetch.
function isAllowedArtHost(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    const h = url.hostname.toLowerCase();
    return h === 'saavncdn.com' || h.endsWith('.saavncdn.com') ||
           h === 'gaanacdn.com' || h.endsWith('.gaanacdn.com');
  } catch { return false }
}
const SHARE_PAYLOAD_CAP = 40 * 1024; // ~40KB — a full 100-song share measures ~26KB

function validateSharePayload(p) {
  if (!p || p.v !== 1 || typeof p.n !== 'string' || !p.n.trim() || p.n.length > 200) return 'bad playlist';
  if (!Array.isArray(p.s) || !p.s.length || p.s.length > 100) return 'bad song list';
  if (JSON.stringify(p).length > SHARE_PAYLOAD_CAP) return 'playlist too large';
  for (const s of p.s) {
    if (!s || typeof s.i === 'undefined') return 'bad song entry';
  }
  // First song's `m` is the only URL the art proxy fetches — validate it
  // here (empty/relative → default card; absolute → allowlist or reject).
  const m = p.s[0]?.m;
  if (m && typeof m === 'string' && !m.startsWith('/') && !isAllowedArtHost(m)) return 'bad image url';
  return null;
}

const shareCode = () => crypto.randomBytes(9).toString('base64url'); // 72 bits, unguessable

app.post('/api/shares', requireUser, async (req, res) => {
  try {
    const payload = req.body?.payload;
    const err = validateSharePayload(payload);
    if (err) return res.status(400).json({ success: false, error: err });
    const code = shareCode();
    let ownerName = null;
    try { ownerName = await memberDisplayName(req.userId) } catch {}
    await store.createShare({ code, payload: JSON.stringify(payload), ownerId: req.userId, ownerName });
    res.json({ success: true, code });
  } catch (e) {
    const status = e.message === 'storage unavailable' ? 503 : 500;
    res.status(status).json({ success: false, error: e.message });
  }
});

app.delete('/api/shares/:code', requireUser, async (req, res) => {
  try {
    const ok = await store.deleteShare(String(req.params.code), req.userId);
    res.json({ success: ok });
  } catch { res.status(503).json({ success: false, error: 'storage unavailable' }) }
});

function publicOrigin(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

const shareNotFoundHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Torsongs</title></head>
<body style="font-family:system-ui;background:#121212;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center">
<div><h1>Playlist not found</h1><p>This shared playlist expired or was removed.</p></div></body></html>`;

app.get('/s/:code', (req, res) => {
  let share = null;
  try { share = store.getShare(String(req.params.code)) } catch { share = null }
  // no-store on misses — a cached 404 would outlive the row's existence
  if (!share) return res.status(404).set('Cache-Control', 'no-store').send(shareNotFoundHtml);
  let payload;
  try { payload = JSON.parse(share.payload) } catch { return res.status(404).set('Cache-Control', 'no-store').send(shareNotFoundHtml) }
  const origin = publicOrigin(req);
  const name = escHtml(payload.n);
  const desc = escHtml(`${payload.s.length} songs · shared by ${share.owner_name || 'a member'} · Torsongs`);
  const artUrl = `${origin}/s/${encodeURIComponent(req.params.code)}/art`;
  const b64 = Buffer.from(share.payload, 'utf8').toString('base64url');
  const target = `${origin}/shared/${b64}`;
  res.set('Cache-Control', 'public, max-age=300');
  res.send(`<!doctype html><html><head><meta charset="utf-8">
<title>${name} — Torsongs</title>
<meta property="og:title" content="${name}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${artUrl}">
<meta property="og:type" content="music.playlist">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${name}">
<meta name="twitter:description" content="${desc}">
<meta name="twitter:image" content="${artUrl}">
<script>location.replace(${JSON.stringify(target)})</script>
</head><body style="font-family:system-ui;background:#121212;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center">
<noscript><div><h1>${name}</h1><p>${desc}</p><p><a style="color:#1db954" href="${escHtml(target)}">Open playlist</a> (requires JavaScript)</p></div></noscript>
<div><h1>${name}</h1><p>${desc}</p></div>
</body></html>`);
});

const DEFAULT_CARD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><rect width="1200" height="630" fill="#121212"/><circle cx="600" cy="270" r="110" fill="#1db954"/><text x="600" y="530" font-family="system-ui" font-size="72" fill="#ffffff" text-anchor="middle">Torsongs</text></svg>`;

app.get('/s/:code/art', async (req, res) => {
  if (rateLimited(`art:${req.ip}`, 30)) {
    return res.status(429).set('Content-Type', 'image/svg+xml').send(DEFAULT_CARD_SVG);
  }
  const sendDefault = () => res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' }).send(DEFAULT_CARD_SVG);
  let share = null;
  try { share = store.getShare(String(req.params.code)) } catch { return sendDefault() }
  if (!share) return sendDefault();
  let m;
  try { m = JSON.parse(share.payload).s?.[0]?.m } catch { return sendDefault() }
  if (!m || typeof m !== 'string' || !isAllowedArtHost(m)) return sendDefault();
  try {
    const r = await axios.get(m, {
      responseType: 'arraybuffer', timeout: 6000,
      maxRedirects: 0, // never chase redirects off the allowlisted host
      maxContentLength: 2 * 1024 * 1024,
      validateStatus: s => s === 200
    });
    const ct = String(r.headers['content-type'] || '');
    if (!ct.startsWith('image/')) return sendDefault();
    res.set({ 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' }).send(Buffer.from(r.data));
  } catch { sendDefault() }
});

// Play events — threshold-qualified listens. `shared` is server-derived from
// the member's own doc (privacy flags are never client-declared).
app.post('/api/play-events', requireUser, (req, res) => {
  try {
    const body = req.body || {};
    const events = Array.isArray(body.events) ? body.events.slice(0, 50) : [body];
    const doc = loadUserData(req.userId) || {};
    const shared = doc.shareActivity === true;
    let wrote = 0;
    for (const ev of events) {
      const songId = String(ev?.songId || ev?.id || '').slice(0, 200);
      if (!songId) continue;
      store.addPlayEvent({
        userId: req.userId, songId,
        artistKey: String(ev?.artist || '').slice(0, 200).toLowerCase() || null,
        sessionId: String(ev?.sessionId || '').slice(0, 100) || null,
        shared, buffered: ev?.buffered === true
      });
      wrote++;
    }
    res.json({ success: true, wrote });
  } catch (e) {
    const status = e.message === 'storage unavailable' ? 503 : 500;
    res.status(status).json({ success: false, error: e.message });
  }
});

// Client error reporting — unauthenticated (crash loops can't sign in) but
// tightly rate-limited; allowlisted fields only; dedup by signature.
app.post('/api/log-error', async (req, res) => {
  try {
    if (rateLimited(`err:${req.ip}`, 10)) {
      return res.status(429).json({ success: false, error: 'Rate limited' });
    }
    const b = req.body || {};
    const message = String(b.message || '').slice(0, 1000);
    if (!message) return res.status(400).json({ success: false, error: 'empty' });
    const stack = String(b.stack || '').slice(0, 4000);
    const signature = crypto.createHash('sha256')
      .update(message + '|' + stack.split('\n')[1]?.trim().slice(0, 300))
      .digest('hex').slice(0, 32);
    let userId = null;
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ') && clerkClient) {
      try { userId = (await verifyToken(header.slice(7), { secretKey: process.env.CLERK_SECRET_KEY }))?.sub || null } catch {}
    }
    store.addClientError({
      signature, userId, message, stack,
      route: String(b.route || '').slice(0, 200),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
      appVersion: String(b.appVersion || '').slice(0, 50)
    });
    res.json({ success: true });
  } catch (e) {
    const status = e.message === 'storage unavailable' ? 503 : 500;
    res.status(status).json({ success: false, error: e.message });
  }
});

// Editorial mood channels — upstream moods endpoint with failover, curated
// Tamil-weighted fallback when unreachable. Each mood carries a search
// `query` — channels have no playable-songs endpoint on the mirrors, so
// mood content resolves through the existing search funnel.
const CURATED_MOODS = [
  { id: 'melody',     name: 'Melody',     query: 'tamil melody songs' },
  { id: 'kuthu',      name: 'Kuthu',      query: 'kuthu songs tamil' },
  { id: 'romance',    name: 'Romance',    query: 'tamil love songs' },
  { id: 'sad',        name: 'Sad',        query: 'tamil sad songs' },
  { id: 'retro',      name: 'Retro',      query: 'ilayaraja hits' },
  { id: 'devotional', name: 'Devotional', query: 'tamil devotional songs' },
  { id: 'workout',    name: 'Workout',    query: 'tamil dance hits' },
  { id: 'chill',      name: 'Chill',      query: 'tamil chill songs' }
];
let moodsCache = { at: 0, data: null };
app.get('/api/moods', async (req, res) => {
  if (moodsCache.data && Date.now() - moodsCache.at < 24 * 60 * 60 * 1000) {
    return res.json({ success: true, data: moodsCache.data });
  }
  for (const base of [PRIMARY_API, FALLBACK_API]) {
    try {
      const r = await axios.get(`${base}/moods`, {
        params: { limit: 15 }, timeout: 6000, headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      const results = r.data?.data?.results;
      if (Array.isArray(results) && results.length) {
        const data = results.map(m => ({
          id: String(m.id),
          name: decodeHtmlEntities(String(m.name || '')),
          image: m.image?.[m.image.length - 1]?.url || null,
          query: String(m.name || '')
        })).filter(m => m.name);
        moodsCache = { at: Date.now(), data };
        return res.json({ success: true, data });
      }
    } catch (e) {
      console.log(`moods via ${base} failed:`, e.message);
    }
  }
  res.json({ success: true, data: CURATED_MOODS, fallback: true });
});

const ADMIN_USER_IDS = new Set((process.env.ADMIN_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
app.get('/api/admin/errors', requireUser, (req, res) => {
  if (!ADMIN_USER_IDS.has(req.userId)) {
    return res.status(403).json({ success: false, error: 'Not an admin' });
  }
  const appVersion = req.query.appVersion === 'playback-trace-v1' ? 'playback-trace-v1' : null;
  try { res.json({ success: true, data: store.listClientErrors(100, appVersion) }) }
  catch { res.status(503).json({ success: false, error: 'storage unavailable' }) }
});

// Drop entries idle >90s — heartbeat cadence is 45s so a mid-song member is
// never dropped mid-track.
setInterval(() => {
  const cutoff = Date.now() - 90000;
  let changed = false;
  for (const [k, e] of presence) {
    if ((e.ts || 0) < cutoff) { presence.delete(k); changed = true; }
  }
  if (changed) broadcastPresence();
}, 30000).unref();

// Hydrate/finalize storage before accepting requests — pg backend serves
// from memory, so listen must wait on init() (no-op for sqlite/json).
store.init().then(() => {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
});
