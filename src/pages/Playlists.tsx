import { useCallback, useEffect, useId, useMemo, useRef, useState, memo } from "react";
import { collectMixes } from "../lib/mixes";
import { coverUrl } from "../lib/coverUrl";
import { Link, useSearchParams } from "react-router-dom";
import { motion, LayoutGroup } from "framer-motion";
import { ListMusic, Pin, PinOff, Folder, ChevronRight, Plus, Pencil, Trash2 } from "@/lib/icons";
import { folderUi, parentFolderOf } from "../components/ui/FolderDialogs";
import { openCreatePlaylist } from "../components/ui/CreatePlaylistDialog";
import { usePlaylistFolders } from "../hooks/usePlaylistFolders";
import { findFolder, countPlaylists, type FolderItem } from "../lib/rootlist";
import { getHomeFeed, type HomeItem, type RootItem } from "../api/internal";
import { Shelf } from "../components/ui/Shelf";
import { MediaTile } from "../components/ui/MediaTile";
import { SectionTitle } from "../components/ui/SectionTitle";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cancelHoverPrefetch, prefetchPlaylist, prefetchPlaylistsIndex, scheduleHoverPrefetch } from "../lib/prefetch";
import { useAuthStore } from "../store/auth.store";
import { EmptyState } from "../components/ui/EmptyState";
import { SignInPrompt } from "../components/ui/SignInPrompt";
import { SyncButton } from "../components/ui/SyncButton";
import { CardGridSkeleton } from "../components/ui/Skeletons";
import { useMyPlaylists, useSyncLibrary } from "../hooks/useLibrary";
import { useStagedList } from "../hooks/useStagedList";
import { usePinsStore } from "../store/pins.store";
import { useContextMenu } from "../components/ui/ContextMenu";
import type { PlaylistSummary } from "../types/library";
import { useReflowPulse } from "../hooks/useReflowPulse";
import { getGridItemTransition, FX_DEFAULT } from "../lib/motion";
import { TILE_GRID, TILE_PAD } from "../lib/layout";
import { TilePresence } from "../components/ui/TilePresence";
import { BlendAvatars, BlendCover, namesFromBlendTitle } from "../components/ui/BlendCover";
import { getBlendInfo, looksLikeBlend } from "../api/blend";

const REFLOW = { type: "spring" as const, stiffness: 340, damping: 37 };
const MotionLink = motion.create(Link);

const PlaylistCard = memo(function PlaylistCard({
  playlist, onCardMenu, index = 0,
}: {
  playlist: PlaylistSummary;
  onCardMenu: (playlist: PlaylistSummary, e: React.MouseEvent) => void;
  index?: number;
}) {
  useReflowPulse();
  const [hover, setHover] = useState(false);
  const qc = useQueryClient();

  const handleMouseEnter = () => {
    setHover(true);
    scheduleHoverPrefetch(() => prefetchPlaylist(qc, playlist.id), 40);
  };

  const handleMouseLeave = () => {
    setHover(false);
    cancelHoverPrefetch();
  };

  return (
    <MotionLink
      to={`/playlist/${playlist.id}`}
      className="fx-lift"
      layout="position"
      transition={getGridItemTransition(index)}
      onContextMenu={(e) => onCardMenu(playlist, e)}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={() => { setHover(true); prefetchPlaylist(qc, playlist.id); }}
      onBlur={() => setHover(false)}
      onPointerDown={() => { cancelHoverPrefetch(); prefetchPlaylist(qc, playlist.id); }}
      style={{
        display:        "flex",
        flexDirection:  "column",
        gap:            10,
        padding:        TILE_PAD,
        borderRadius:   12,
        width:          "100%",
        boxSizing:      "border-box",
        textDecoration: "none",
        color:          "inherit",
        background:     hover ? "var(--color-surface-hover)" : "transparent",
        transition:     `background 0.18s ease, ${FX_DEFAULT}`,
        position:       "relative",
        cursor:         "pointer",
        minWidth:       0,
        overflow:       "hidden",
      }}
    >
      <div style={{ width: "100%", aspectRatio: "1 / 1", borderRadius: 8, overflow: "hidden", position: "relative", flexShrink: 0 }}>
        {playlist.image_url ? (
          <img
            src={coverUrl(playlist.image_url, 200) ?? playlist.image_url}
            alt={playlist.name}
            loading="lazy"
            decoding="async"
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              display: "block",
              outline: "1px solid rgba(255, 255, 255, 0.08)",
              outlineOffset: -1,
            }}
          />
        ) : (
          <div
            style={{
              width: "100%",
              height: "100%",
              background: "rgba(124,111,255,0.14)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              outline: "1px solid rgba(124,111,255,0.22)",
              outlineOffset: -1,
            }}
          >
            <ListMusic size={38} strokeWidth={1.5} style={{ color: "rgba(124,111,255,0.6)" }} />
          </div>
        )}
      </div>
      <p
        style={{
          margin: 0,
          fontSize: "clamp(13px, 0.9vw, 14px)",
          fontWeight: 600,
          color: "var(--color-text-hi)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          lineHeight: "18px",
          height: 18,
          width: "100%",
          minWidth: 0,
          maxWidth: "100%",
          flexShrink: 0,
        }}
      >
        {playlist.name}
      </p>
      <p
        className="t-caption tnum"
        style={{
          margin: 0,
          fontSize: 12,
          color: "var(--color-text-dim)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          lineHeight: "15px",
          height: 15,
          width: "100%",
          minWidth: 0,
          maxWidth: "100%",
          flexShrink: 0,
        }}
      >
        {playlist.total_tracks} {playlist.total_tracks === 1 ? "song" : "songs"}
      </p>
    </MotionLink>
  );
});

/* a Blend in the mobile style: gradient + faces cover, "Blend · Alex + Sam".
members come from get_blend_info when it answers, else from the list name */
const BlendCard = memo(function BlendCard({
  playlist, onCardMenu, index = 0,
}: {
  playlist: PlaylistSummary;
  onCardMenu: (playlist: PlaylistSummary, e: React.MouseEvent) => void;
  index?: number;
}) {
  const qc = useQueryClient();
  const { data: info } = useQuery({
    queryKey: ["blend", playlist.id],
    queryFn: () => getBlendInfo(playlist.id).catch(() => null),
    staleTime: 10 * 60_000,
    retry: false,
  });
  const members = info?.members?.length ? info.members : null;
  const me = useAuthStore((s) => s.userId);
  const displayName = useAuthStore((s) => s.displayName);
  // the other people in it ("Blend · with tharun"), like the mobile library
  const others = members
    ? members.filter((m) => m.username !== me).map((m) => m.name || m.username)
    : namesFromBlendTitle(playlist.name).filter((n) => n !== displayName);
  const who = others.length > 2 ? `${others[0]} + ${others.length - 1} more` : others.join(" & ");
  return (
    <MotionLink
      to={`/playlist/${playlist.id}`}
      className="card-link fx-lift blend-card"
      layout="position"
      transition={getGridItemTransition(index)}
      onContextMenu={(e) => onCardMenu(playlist, e)}
      onMouseEnter={() => scheduleHoverPrefetch(() => prefetchPlaylist(qc, playlist.id), 40)}
      onMouseLeave={cancelHoverPrefetch}
      onFocus={() => prefetchPlaylist(qc, playlist.id)}
      onPointerDown={() => { cancelHoverPrefetch(); prefetchPlaylist(qc, playlist.id); }}
    >
      <BlendCover id={playlist.id} name={playlist.name} imageUrl={playlist.image_url} members={members} size={175} />
      <p className="blend-card__title">{playlist.name}</p>
      <p className="t-caption blend-card__sub">
        {members && <BlendAvatars members={members} size={16} className="blend-card__faces" />}
        <span>{who ? `Blend · with ${who}` : "Blend"}</span>
      </p>
    </MotionLink>
  );
});

// covers of the first playlists anywhere inside a folder, for its mosaic
function folderCovers(items: RootItem[], out: string[] = []): string[] {
  for (const it of items) {
    if (out.length >= 4) break;
    if (it.kind === "playlist") {
      if (it.image_url) out.push(it.image_url);
    } else folderCovers(it.children, out);
  }
  return out;
}

/* a folder from your library, opens in place (?folder=<id>). drawn as a
little stack: a mosaic of what's inside on top of two sheets peeking out
behind, so it reads as "a collection" next to single playlists. */
const FolderCard = memo(function FolderCard({ folder, index = 0, onMenu }: { folder: FolderItem; index?: number; onMenu?: (f: FolderItem, e: React.MouseEvent) => void }) {
  const [hover, setHover] = useState(false);
  const n = useMemo(() => countPlaylists(folder.children), [folder.children]);
  const covers = useMemo(() => folderCovers(folder.children), [folder.children]);
  const sheet = (inset: number, top: number, alpha: number): React.CSSProperties => ({
    position: "absolute", left: inset, right: inset, top, height: 12, borderRadius: 8,
    background: `rgba(255,255,255,${alpha})`,
  });
  return (
    <MotionLink
      to={`/playlists?folder=${encodeURIComponent(folder.id)}`}
      className="fx-lift"
      onContextMenu={onMenu ? (e) => onMenu(folder, e) : undefined}
      layout="position"
      transition={getGridItemTransition(index)}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: "flex", flexDirection: "column", gap: 10, padding: TILE_PAD, borderRadius: 12,
        width: "100%", boxSizing: "border-box", textDecoration: "none", color: "inherit",
        background: hover ? "var(--color-surface-hover)" : "transparent", transition: `background 0.18s ease, ${FX_DEFAULT}`, minWidth: 0,
      }}
    >
      <div style={{ position: "relative", width: "100%", aspectRatio: "1 / 1" }}>
        <div aria-hidden style={sheet(14, -8, 0.06)} />
        <div aria-hidden style={sheet(7, -4, 0.1)} />
        <div
          style={{
            position: "absolute", inset: 0, borderRadius: 8, overflow: "hidden",
            display: "grid", gridTemplateColumns: covers.length >= 4 ? "1fr 1fr" : "1fr", gridTemplateRows: covers.length >= 4 ? "1fr 1fr" : "1fr",
            background: "var(--color-surface-2)", outline: "1px solid rgba(255,255,255,0.08)", outlineOffset: -1,
            boxShadow: hover ? "0 12px 28px rgba(0,0,0,0.5)" : "0 4px 14px rgba(0,0,0,0.3)", transition: "box-shadow 0.25s ease",
          }}
        >
          {covers.length === 0 ? (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
              <Folder size={44} strokeWidth={1.4} style={{ color: "var(--color-text-dim)" }} />
            </div>
          ) : (
            (covers.length >= 4 ? covers.slice(0, 4) : covers.slice(0, 1)).map((c, i) => (
              <img key={i} src={coverUrl(c, covers.length >= 4 ? 100 : 200) ?? c} alt="" loading="lazy" decoding="async" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
            ))
          )}
          <span
            aria-hidden
            style={{
              position: "absolute", left: 8, bottom: 8, height: 26, padding: "0 9px 0 7px", borderRadius: 99,
              display: "flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 700, color: "#fff",
              background: "rgba(10,10,14,0.66)", backdropFilter: "blur(8px)", WebkitBackdropFilter: "blur(8px)",
            }}
          >
            <Folder size={13} strokeWidth={2} /> {n}
          </span>
        </div>
      </div>
      <p style={{ margin: 0, fontSize: "clamp(13px, 0.9vw, 14px)", fontWeight: 600, color: "var(--color-text-hi)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: "18px" }}>
        {folder.name}
      </p>
      <p className="t-caption tnum" style={{ margin: 0, fontSize: 12, color: "var(--color-text-dim)", lineHeight: "15px" }}>
        Folder · {n} {n === 1 ? "playlist" : "playlists"}
      </p>
    </MotionLink>
  );
});

export default function Playlists() {
  useReflowPulse();
  const qc = useQueryClient();
  const layoutGroupId = useId();
  const loggedIn = useAuthStore((s) => s.loggedIn);
  const { data: synced = [], isLoading } = useMyPlaylists();
  const { data: tree } = usePlaylistFolders();
  /* spotify-made playlists (daily mixes, discover weekly, daylist, radars)
  aren't in your library unless you save them, so they'd never show up here.
  pull them from the home feed - same cache Home uses */
  const { data: feed } = useQuery({
    queryKey: ["library", "home-feed"],
    queryFn: () => getHomeFeed(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
    staleTime: 30 * 60_000,
    retry: false,
  });
  // the account's own mixes first, then the rest Spotify made for it
  const mixes = useMemo(() => collectMixes(feed), [feed]);
  const madeForYou = useMemo(() => {
    const out: HomeItem[] = [];
    const seen = new Set<string>(mixes.map((m) => m.id));
    for (const sec of feed?.sections ?? []) {
      for (const it of sec.items) {
        if (it.kind === "playlist" && it.id.startsWith("37i9dQZ") && !seen.has(it.id)) {
          seen.add(it.id);
          out.push(it);
        }
      }
    }
    return out;
  }, [feed, mixes]);
  const [params] = useSearchParams();
  const folderId = params.get("folder");

  /* with the rootlist we show your library the way spotify arranges it:
  folders first-class, order kept, and only playlists you actually have (the
  local table also holds ones you merely opened). without it, the flat list */
  const openFolder = useMemo(() => (tree && folderId ? findFolder(tree, folderId) : null), [tree, folderId]);
  const level = tree ? (openFolder ? openFolder.folder.children : tree) : null;
  const folders = useMemo(
    () => (level ?? []).filter((it): it is FolderItem => it.kind === "folder"),
    [level],
  );
  const byId = useMemo(() => new Map(synced.map((p) => [p.id, p])), [synced]);
  const playlists: PlaylistSummary[] = useMemo(
    () =>
      level
        ? level.flatMap((it) => {
            if (it.kind !== "playlist") return [];
            const known = byId.get(it.id);
            return [known ?? {
              id: it.id,
              name: it.name ?? "Playlist",
              description: null,
              image_url: it.image_url,
              total_tracks: it.length ?? 0,
              snapshot_id: null,
            }];
          })
        : synced,
    [level, byId, synced],
  );
  const shownPlaylists = useStagedList(playlists, 36);
  const blends = useMemo(
    () => (openFolder ? [] : playlists.filter((p) => looksLikeBlend(p.name, p.description, null))),
    [openFolder, playlists],
  );
  const { mutate: sync, isPending } = useSyncLibrary();
  const isPinned  = usePinsStore((s) => s.isPinned);
  const togglePin = usePinsStore((s) => s.togglePin);
  const { open: openMenu, element: menuEl } = useContextMenu();
  const autoSynced = useRef(false);

  // first visit with an empty cache: pull the library from spotify once
  useEffect(() => {
    if (loggedIn && !isLoading && synced.length === 0 && !isPending && !autoSynced.current) {
      autoSynced.current = true;
      sync();
    }
  }, [loggedIn, isLoading, synced.length, isPending, sync]);

  const handleCardMenu = useCallback(
    (p: PlaylistSummary, e: React.MouseEvent) => {
      openMenu(() => {
        const pinned = isPinned(p.id);
        const entries = [{
          label:  pinned ? "Unpin from sidebar" : "Pin to sidebar",
          icon:   pinned ? <PinOff size={14} /> : <Pin size={14} />,
          onSelect: () => togglePin({ id: p.id, name: p.name, image_url: p.image_url, type: "playlist" }),
        }];
        // folders are Spotify's rootlist; only playlists in it can move
        const parent = parentFolderOf(tree, p.id);
        if (parent !== undefined) {
          entries.push({
            label: "Move to folder…",
            icon: <Folder size={14} />,
            onSelect: () => folderUi.move(`spotify:playlist:${p.id}`, p.name, parent),
          });
        }
        return entries;
      })(e);
    },
    [openMenu, isPinned, togglePin, tree],
  );

  const handleFolderMenu = useCallback(
    (f: FolderItem, e: React.MouseEvent) => {
      openMenu(() => [
        { label: "Rename folder", icon: <Pencil size={14} />, onSelect: () => folderUi.rename(f.id, f.name) },
        {
          label: "Move to folder…",
          icon: <Folder size={14} />,
          onSelect: () => folderUi.move(`folder:${f.id}`, f.name, openFolder?.folder.id ?? null),
        },
        { label: "Delete folder", icon: <Trash2 size={14} />, danger: true, onSelect: () => folderUi.remove(f.id, f.name) },
      ])(e);
    },
    [openMenu, openFolder],
  );

  if (!loggedIn) {
    return (
      <SignInPrompt
        heading="Playlists"
        title="Sign in to view your playlists"
        description="Log in with Spotify or Apple Music to access and play your saved playlists."
      />
    );
  }

  return (
    <motion.div layout="position" style={{ display: "flex", flexDirection: "column", gap: "clamp(20px, 2.5vw, 28px)" }}>
      <motion.div layout="position" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <h1 className="t-title" style={{ margin: 0, color: "var(--color-text-hi)", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
          {openFolder ? (
            <>
              <Link to="/playlists" onPointerDown={() => prefetchPlaylistsIndex(qc)} style={{ color: "var(--color-text-dim)", textDecoration: "none" }}>Playlists</Link>
              {openFolder.trail.map((f) => (
                <span key={f.id} style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <ChevronRight size={18} style={{ color: "var(--color-text-dim)" }} />
                  <Link to={`/playlists?folder=${encodeURIComponent(f.id)}`} style={{ color: "var(--color-text-dim)", textDecoration: "none" }}>{f.name}</Link>
                </span>
              ))}
              <ChevronRight size={18} style={{ color: "var(--color-text-dim)" }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{openFolder.folder.name}</span>
            </>
          ) : "Playlists"}
        </h1>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <button
            type="button"
            className="btn-primary"
            onClick={() => openCreatePlaylist({ folderId: openFolder?.folder.id ?? null })}
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <Plus size={14} strokeWidth={2.4} /> New playlist
          </button>
          {tree && (
            <button type="button" className="btn-pill" onClick={() => folderUi.create()} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Folder size={14} strokeWidth={2.2} /> New folder
            </button>
          )}
          <SyncButton showStatus={false} />
        </div>
      </motion.div>

      {/* also covers the first-visit auto sync: nothing to show yet, but
          something is on its way */}
      {(isLoading || (isPending && playlists.length === 0)) && (
        <div role="status" aria-label="Loading playlists">
          <CardGridSkeleton minCol="clamp(130px, 14vw, 170px)" />
        </div>
      )}

      {!isLoading && !isPending && playlists.length === 0 && folders.length === 0 && !openFolder && (
        <EmptyState
          icon={<ListMusic size={44} strokeWidth={1.5} style={{ color: "rgba(255,255,255,0.18)" }} />}
          title="No playlists yet"
          description="Make your first playlist, or pull in the ones you've made or saved."
          action={
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
              <button type="button" className="btn-primary" onClick={() => openCreatePlaylist()}>Create playlist</button>
              <SyncButton showStatus={false} prominent />
            </div>
          }
        />
      )}

      {openFolder && playlists.length === 0 && folders.length === 0 && (
        <p className="t-caption" style={{ color: "var(--color-text-dim)" }}>This folder is empty.</p>
      )}

      {!openFolder && mixes.length > 0 && (
        <Shelf
          id="playlists-mixes"
          title="Your mixes"
          items={mixes}
          getKey={(it) => it.id}
          renderItem={(it, i) => <MediaTile to={`/playlist/${it.id}`} imageUrl={it.image_url} title={it.name} subtitle={it.subtitle} index={i} />}
        />
      )}

      {!openFolder && madeForYou.length > 0 && (
        <Shelf
          id="playlists-made-for-you"
          title="Made for you"
          items={madeForYou}
          getKey={(it) => it.id}
          renderItem={(it, i) => <MediaTile to={`/playlist/${it.id}`} imageUrl={it.image_url} title={it.name} subtitle={it.subtitle ?? "Spotify"} index={i} />}
        />
      )}

      {blends.length > 0 && (
        <Shelf
          id="playlists-blends"
          title="Blends"
          items={blends}
          getKey={(p) => p.id}
          renderItem={(p, i) => <BlendCard playlist={p} index={i} onCardMenu={handleCardMenu} />}
        />
      )}

      {!openFolder && (mixes.length > 0 || madeForYou.length > 0 || blends.length > 0) && (playlists.length > 0 || folders.length > 0) && (
        <SectionTitle id="playlists-yours">Your playlists</SectionTitle>
      )}

      {(playlists.length > 0 || folders.length > 0) && (
        <LayoutGroup id={layoutGroupId}>
          <motion.div
            layout="position"
            transition={{ layout: REFLOW }}
            data-rail-lock="flip"
            style={{ ...TILE_GRID, position: "relative" }}
          >
            <TilePresence>
              {folders.map((f, i) => (
                <FolderCard key={`folder-${f.id}`} folder={f} index={i} onMenu={handleFolderMenu} />
              ))}
              {shownPlaylists.map((p: PlaylistSummary, i: number) => (
                <PlaylistCard key={p.id} playlist={p} index={i} onCardMenu={handleCardMenu} />
              ))}
            </TilePresence>
          </motion.div>
        </LayoutGroup>
      )}
      {menuEl}
    </motion.div>
  );
}
