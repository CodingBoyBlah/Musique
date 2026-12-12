import { useMemo, useState, type ReactNode } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { motion } from "framer-motion";
import { Pin, Pencil, Trash2, Heart, Radio, Sparkles, Folder, UserPlus } from "@/lib/icons";
import { CollaboratorsDialog } from "../components/ui/CollaboratorsDialog";
import { folderUi, parentFolderOf } from "../components/ui/FolderDialogs";
import { usePlaylistFolders } from "../hooks/usePlaylistFolders";
import { playStation } from "../utils/radio";
import { usePlaylist } from "../hooks/usePlaylist";
import { TrackRow, useTrackRowActions } from "../components/ui/TrackRow";
import { PlayActions } from "../components/ui/PlayActions";
import { PageHeader } from "../components/ui/PageHeader";
import { ExpandableDescription } from "../components/ui/ExpandableDescription";
import { Loader } from "../components/ui/Loader";
import { EmptyState } from "../components/ui/EmptyState";
import { useTrackTools } from "../components/ui/TrackToolbar";
import { playTrack } from "../api/playback";
import { usePlayerStore } from "../store/player.store";
import { useQueueStore } from "../store/queue.store";
import { usePinsStore } from "../store/pins.store";
import { useSpeedDialStore } from "../store/speedDial.store";
import { useAuthStore } from "../store/auth.store";
import { useSavedTrackIds, useToggleLike } from "../hooks/useLibrary";
import { useStagedList } from "../hooks/useStagedList";
import { cancelHoverPrefetch, prefetchProfile, scheduleHoverPrefetch } from "../lib/prefetch";
import { useContextMenu } from "../components/ui/ContextMenu";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  removeTrackFromPlaylist,
  addTrackToPlaylist,
  followPlaylist,
  unfollowPlaylist,
  isPlaylistFollowed,
  getHiddenTracks,
  setTrackHidden,
  getTasteExcluded,
  setTasteExcluded,
  movePlaylistTrack,
} from "../api/library";
import { useRowDrag, moveItem } from "../hooks/useRowDrag";
import { GripVertical } from "@/lib/icons";
import { EditPlaylistModal } from "../components/ui/EditPlaylistModal";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { Tooltip } from "../components/ui/Tooltip";
import { PRESS, PRESS_TRANSITION } from "../lib/motion";
import { toast } from "../store/toast.store";
import type { TrackItem } from "../types/spotify";
import { errMsg } from "../lib/err";
import { useReflowPulse } from "../hooks/useReflowPulse";
import { getBlendInfo, looksLikeBlend, type BlendMember } from "../api/blend";
import { BlendHeader, TrackFaces } from "../components/ui/BlendHeader";
import "../styles/blend-page.css";
import { useIsApple } from "../hooks/useProvider";
import { RecommendedSongs } from "../components/ui/RecommendedSongs";
import { AddSongsSearch } from "../components/ui/AddSongsSearch";

const REFLOW = { type: "spring" as const, stiffness: 340, damping: 37 };

export default function PlaylistPage() {
  // same as every other page: re-render on panel/resize so rows glide
  useReflowPulse();
  const { id }                     = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = usePlaylist(id);
  const setCurrentTrack = usePlayerStore((s) => s.setCurrentTrack);
  const enqueue         = useQueueStore((s) => s.enqueue);
  const playContext     = useQueueStore((s) => s.playContext);
  const pinned = usePinsStore((s) => Boolean(data?.id && s.pins.some((p) => p.id === data.id)));
  const togglePin = usePinsStore((s) => s.togglePin);
  const toggleLike = useToggleLike();
  const displayName = useAuthStore((s) => s.displayName);
  const userId = useAuthStore((s) => s.userId);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [collabOpen, setCollabOpen] = useState(false);

  // owner id when we have it (live fetch), display name as the offline fallback.
  // Apple Music marks the listener's own playlists with the "library" owner, and
  // has no user pages to link a curator to
  const isAppleAccount = useIsApple();
  const isOwner = !!data && (isAppleAccount
    ? data.owner_id === "library"
    : data.owner_id
    ? data.owner_id === userId
    : !!displayName && data.owner_name === displayName);
  const { data: following = false } = useQuery({
    queryKey: ["library", "playlist-followed", id],
    queryFn: () => isPlaylistFollowed(id!),
    enabled: !!id && !!data && !isOwner,
  });

  async function toggleFollow() {
    const pid = id!;
    const key = ["library", "playlist-followed", pid];
    qc.setQueryData(key, !following);
    try {
      await (following ? unfollowPlaylist(pid) : followPlaylist(pid));
      qc.invalidateQueries({ queryKey: ["library", "playlists"] });
      toast(following ? "Removed from your library" : "Added to your library");
    } catch (e) {
      qc.setQueryData(key, following);
      toast.error(`Couldn't update your library: ${errMsg(e)}`);
    }
  }

  async function deletePlaylist() {
    setDeleting(true);
    try {
      await unfollowPlaylist(id!);
      qc.invalidateQueries({ queryKey: ["library", "playlists"] });
      toast(`Deleted ${data?.name ?? "playlist"}`);
      setDeleteOpen(false);
      navigate("/playlists");
    } catch (e) {
      toast.error(`Couldn't delete playlist: ${errMsg(e)}`);
    } finally {
      setDeleting(false);
    }
  }
  const { open: openMenu, element: menuEl } = useContextMenu();

  /* Blends: spotify-owned "A + B" lists. read members/picks off playlist4;
  until that lands (or if it fails) the name alone still gets the Blend look */
  const blendGuess = !!data && looksLikeBlend(data.name, data.description, data.owner_id);
  const { data: blend } = useQuery({
    queryKey: ["blend", id],
    queryFn: () => getBlendInfo(id!),
    enabled: !!id && !!data && (blendGuess || data.owner_id === "spotify" || !data.owner_id),
    staleTime: 10 * 60_000,
    retry: false,
  });
  const isBlend = !!blend?.isBlend || blendGuess;
  const blendMembers = useMemo<BlendMember[]>(() => {
    if (blend?.members?.length) return blend.members;
    if (!isBlend || !data) return [];
    // "Alex + Sam" -> faces with initials until the real profiles arrive
    return data.name.split(/\s\+\s|,\s/).map((n) => n.trim()).filter((n) => n && !/more$|blend/i.test(n))
      .map((n) => ({ username: n, name: n, imageUrl: null }));
  }, [blend, isBlend, data]);
  const contributors = blend?.contributors;
  const faceByTrack = useMemo(() => {
    const out = new Map<string, ReactNode>();
    if (!contributors) return out;
    const byName = new Map(blendMembers.map((m) => [m.username, m]));
    for (const [tid, users] of Object.entries(contributors)) {
      const ms = users.map((u) => byName.get(u)).filter((m): m is BlendMember => !!m);
      if (ms.length) out.set(tid, <TrackFaces members={ms} />);
    }
    return out;
  }, [contributors, blendMembers]);

  const tracks = data?.tracks ?? [];
  const trackIds = useMemo(() => tracks.map((t) => t.id), [tracks]);
  const { data: savedIds = [] } = useSavedTrackIds(trackIds);
  const likedSet = useMemo(() => new Set(savedIds), [savedIds]);

  // songs hidden in this playlist (Spotify's "Hide song"), and whether the
  // playlist is left out of the taste profile
  const contextUri = id ? `spotify:playlist:${id}` : "";
  const { data: hiddenList = [] } = useQuery({
    queryKey: ["hidden-tracks", id],
    queryFn: () => getHiddenTracks(contextUri),
    enabled: !!id && !isAppleAccount,
    staleTime: 2 * 60_000,
    retry: false,
  });
  const hiddenSet = useMemo(() => new Set(hiddenList), [hiddenList]);
  const { data: tasteExcluded = [] } = useQuery({
    queryKey: ["taste-excluded"],
    queryFn: getTasteExcluded,
    enabled: !!id && !isAppleAccount,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const excludedFromTaste = tasteExcluded.includes(contextUri);
  const { data: rootTree } = usePlaylistFolders(!isAppleAccount);

  const { view, keys, toolbar, natural } = useTrackTools(tracks, "Playlist order");

  // drag to reorder (your playlists, in playlist order): moves the song at
  // once, then tells Spotify; a refusal reloads the real order
  const { drag, start: startDrag } = useRowDrag((from, to) => {
    const list = tracks;
    const moving = list[from];
    if (!moving || !id) return;
    const nth = (upTo: number, tid: string) => list.slice(0, upTo).filter((t) => t.id === tid).length;
    const before = to < list.length ? list[to] : null;
    const key = ["playlist", id];
    qc.setQueryData(key, (old: typeof data) => (old ? { ...old, tracks: moveItem(old.tracks, from, to) } : old));
    movePlaylistTrack(id, moving.id, nth(from, moving.id), before?.id ?? null, before ? nth(to, before.id) : 0).catch((e) => {
      void qc.invalidateQueries({ queryKey: key });
      toast.error(`Couldn't move the song: ${errMsg(e)}`);
    });
  });
  const shown = useStagedList(view);
  const trackActions = useTrackRowActions(likedSet, toggleLike);

  if (isLoading) {
    return <Loader label="Loading playlist" />;
  }
  if (error && !data) {
    return (
      <EmptyState
        title="Couldn't load this playlist"
        description={errMsg(error)}
        action={
          <button type="button" className="btn-pill" onClick={() => refetch()}>
            Try again
          </button>
        }
      />
    );
  }
  if (!data) return null;

  const pinItem = { id: data.id, name: data.name, image_url: data.image_url, type: "playlist" as const };

  // the owner - or anyone, on a collaborative playlist - can remove tracks
  const canEdit = isOwner || !!data.collaborative;
  /* a slip here is easy (it sits in a row menu next to harmless actions), so
  the toast carries an Undo that puts the track back at its old position,
  rather than a confirm dialog in front of every removal. */
  function removeFromPlaylist(track: TrackItem) {
    const playlistId = data!.id;
    const playlistName = data!.name;
    // Spotify removes every occurrence of the uri, so remember them all.
    // re-inserting in ascending order puts each copy back at its old index.
    const positions = data!.tracks.flatMap((t, i) => (t.id === track.id ? [i] : []));
    const refresh = () => qc.invalidateQueries({ queryKey: ["playlist", playlistId] });
    removeTrackFromPlaylist(playlistId, track.id)
      .then(() => {
        refresh();
        toast(`Removed from ${playlistName}`, {
          action: {
            label: "Undo",
            onClick: () => {
              const restore = positions.length
                ? positions.reduce<Promise<void>>(
                    (p, pos) => p.then(() => addTrackToPlaylist(playlistId, track.id, pos)),
                    Promise.resolve(),
                  )
                : addTrackToPlaylist(playlistId, track.id);
              restore
                .then(() => {
                  refresh();
                  toast(`Restored to ${playlistName}`);
                })
                .catch((e) => toast.error(`Couldn't restore track: ${errMsg(e)}`));
            },
          },
        });
      })
      .catch((e) => toast.error(`Couldn't remove track: ${errMsg(e)}`));
  }

  function toggleHidden(track: TrackItem) {
    const uri = `spotify:track:${track.id}`;
    const hide = !hiddenSet.has(uri);
    const key = ["hidden-tracks", id];
    qc.setQueryData<string[]>(key, (old = []) => (hide ? [...old, uri] : old.filter((u) => u !== uri)));
    setTrackHidden(uri, contextUri, hide)
      .then(() => toast(hide ? "Hidden in this playlist" : "Unhidden in this playlist"))
      .catch((e) => {
        qc.invalidateQueries({ queryKey: key });
        toast.error(`Couldn't update: ${errMsg(e)}`);
      });
  }

  async function toggleTaste() {
    const key = ["taste-excluded"];
    const exclude = !excludedFromTaste;
    qc.setQueryData<string[]>(key, (old = []) => (exclude ? [...old, contextUri] : old.filter((u) => u !== contextUri)));
    try {
      await setTasteExcluded(contextUri, exclude);
      toast(exclude ? "Excluded from your taste profile" : "Included in your taste profile");
    } catch (e) {
      qc.invalidateQueries({ queryKey: key });
      toast.error(`Couldn't update: ${errMsg(e)}`);
    }
  }

  // play within whatever order's on screen right now (filtered/sorted view),
  // leaving out the songs hidden in this playlist
  function startAt(index: number) {
    const clicked = view[index];
    const playable = hiddenSet.size ? view.filter((t) => t === clicked || !hiddenSet.has(`spotify:track:${t.id}`)) : view;
    const start = playContext(playable, Math.max(0, playable.indexOf(clicked)), data!.id, `spotify:playlist:${data!.id}`);
    if (start) {
      setCurrentTrack(start);
      playTrack(start.id).catch(console.error);
      if (data) {
        useSpeedDialStore.getState().recordPlaylist({ id: data.id, name: data.name, image_url: data.image_url });
      }
    }
  }
  trackActions.setHandlers(startAt, canEdit ? removeFromPlaylist : undefined, isAppleAccount ? undefined : toggleHidden);
  // the whole list must be on screen in its own order for a drag to mean anything
  const canReorder = canEdit && !isAppleAccount && natural && shown.length === tracks.length && tracks.length > 1;
  const parentFolder = parentFolderOf(rootTree, data.id);

  return (
    <div
      className="flex flex-col"
      onContextMenu={openMenu([
        { label: pinned ? "Unpin from sidebar" : "Pin to sidebar", icon: <Pin size={14} active={pinned} />, onSelect: () => togglePin(pinItem) },
        { label: "Playlist radio", icon: <Radio size={14} />, onSelect: () => { playStation(`spotify:playlist:${data.id}`, data.name); } },
        ...(!isAppleAccount
          ? [{
              label: excludedFromTaste ? "Include in your taste profile" : "Exclude from your taste profile",
              icon: <Sparkles size={14} />,
              onSelect: toggleTaste,
            }]
          : []),
        ...(parentFolder !== undefined
          ? [{ label: "Move to folder…", icon: <Folder size={14} />, onSelect: () => folderUi.move(`spotify:playlist:${data.id}`, data.name, parentFolder) }]
          : []),
        ...(!isAppleAccount && (isOwner || data.collaborative)
          ? [{ label: isOwner ? "Invite collaborators" : "Collaborators", icon: <UserPlus size={14} />, onSelect: () => setCollabOpen(true) }]
          : []),
        ...(isOwner
          ? [
              { label: "Edit details", icon: <Pencil size={14} />, onSelect: () => setEditOpen(true) },
              { label: "Delete playlist", icon: <Trash2 size={14} />, onSelect: () => setDeleteOpen(true) },
            ]
          : [
              {
                label: following ? "Remove from your library" : "Save to your library",
                icon: <Heart size={14} active={following} />,
                onSelect: toggleFollow,
              },
            ]),
      ])}
    >
      <PageHeader imageUrl={data.image_url} eyebrow={isBlend ? "Blend" : "Playlist"} title={data.name}>
        {isBlend && (
          <BlendHeader
            members={blendMembers}
            tasteMatch={blend?.tasteMatch ?? null}
            trackCount={data.total_tracks}
          />
        )}
        {data.description && !isBlend && (
          <ExpandableDescription text={data.description} />
        )}
        {!isBlend && <p className="text-sm" style={{ color: "var(--color-text-dim)" }}>
          {data.owner_name && (data.owner_id && !isAppleAccount
            ? <><Link
                to={`/user/${data.owner_id}`}
                onMouseEnter={() => scheduleHoverPrefetch(() => prefetchProfile(qc, data.owner_id!))}
                onMouseLeave={cancelHoverPrefetch}
                onFocus={() => prefetchProfile(qc, data.owner_id!)}
                onPointerDown={() => { cancelHoverPrefetch(); prefetchProfile(qc, data.owner_id!); }}
                style={{ color: "var(--color-text-hi)", fontWeight: 600, textDecoration: "none" }}
              >{data.owner_name}</Link> · </>
            : <>{data.owner_name} · </>)}
          {data.collaborative && (
            <>
              <button type="button" className="link-inline" onClick={() => setCollabOpen(true)} style={{ border: "none", background: "none", padding: 0, font: "inherit", color: "inherit", cursor: "pointer" }}>
                Collaborative
              </button>
              {" · "}
            </>
          )}
          {data.public === false && !data.collaborative && isOwner && <>Private · </>}
          {data.followers != null && data.followers > 0 && (
            <span className="tnum">{data.followers.toLocaleString()} {data.followers === 1 ? "save" : "saves"} · </span>
          )}
          <span className="tnum" style={{ textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 600 }}>
            {data.total_tracks} {data.total_tracks === 1 ? "track" : "tracks"}
          </span>
        </p>}
        <PlayActions
          tracks={tracks}
          contextId={data.id}
          pinItem={pinItem}
          accessory={
            <Tooltip
              label={isOwner ? "Edit details" : following ? "Remove from your library" : "Save to your library"}
              side="top"
            >
              <motion.button
                type="button"
                onClick={isOwner ? () => setEditOpen(true) : toggleFollow}
                aria-pressed={isOwner ? undefined : following}
                className="ghost-pill focus-ring"
                data-on={!isOwner && following}
                whileTap={PRESS}
                transition={PRESS_TRANSITION}
                style={{
                  height: 36, padding: "0 16px", borderRadius: 99, color: "#ffffff", fontSize: 13,
                  fontWeight: 600, display: "flex", alignItems: "center", gap: 6, cursor: "pointer", flexShrink: 0,
                }}
              >
                {isOwner ? <Pencil size={14} strokeWidth={2.2} /> : <Heart size={14} strokeWidth={2.2} active={following} />}
                <span>{isOwner ? "Edit" : following ? "Saved" : "Save"}</span>
              </motion.button>
            </Tooltip>
          }
        />
      </PageHeader>
      <EditPlaylistModal
        playlist={data}
        open={editOpen}
        onClose={() => setEditOpen(false)}
        onSaved={() => {
          qc.invalidateQueries({ queryKey: ["playlist", data.id] });
          qc.invalidateQueries({ queryKey: ["library", "playlists"] });
        }}
      />
      <CollaboratorsDialog
        open={collabOpen}
        onClose={() => setCollabOpen(false)}
        playlistId={data.id}
        playlistName={data.name}
        canInvite={isOwner}
      />
      <ConfirmDialog
        open={deleteOpen}
        title="Delete playlist?"
        body={<>This removes <b>{data.name}</b> from your library. Anyone who saved it keeps a copy until they remove it.</>}
        confirmLabel={deleting ? "Deleting..." : "Delete"}
        danger
        busy={deleting}
        onConfirm={deletePlaylist}
        onClose={() => setDeleteOpen(false)}
      />

      <section>
        {toolbar}
        <motion.div
          layout="position"
          transition={{ layout: REFLOW }}
          className="flex flex-col"
          data-drag-list
        >
          {shown.map((t, i) => {
            const row = (
              <TrackRow
                key={keys[i]}
                track={t}
                index={i}
                showAlbum
                liked={likedSet.has(t.id)}
                onPlay={trackActions.onPlay}
                onQueue={enqueue}
                onToggleLike={trackActions.onToggleLike}
                onRemoveFromPlaylist={canEdit ? trackActions.onRemove : undefined}
                hidden={hiddenSet.has(`spotify:track:${t.id}`)}
                onToggleHidden={isAppleAccount ? undefined : trackActions.onToggleHidden}
                trailing={faceByTrack.get(t.id)}
              />
            );
            if (!canReorder) return row;
            return (
              <div
                key={keys[i]}
                data-drag-row
                className="pl-drag-row"
                data-dragging={drag?.from === i || undefined}
                data-drop-before={drag && drag.to === i && drag.to !== drag.from && drag.to !== drag.from + 1 ? true : undefined}
                data-drop-after={drag && i === shown.length - 1 && drag.to === shown.length && drag.from !== shown.length - 1 ? true : undefined}
              >
                <span
                  className="pl-grip"
                  role="button"
                  tabIndex={-1}
                  aria-label={`Drag to move ${t.name}`}
                  onPointerDown={startDrag(i)}
                >
                  <GripVertical size={14} strokeWidth={2} />
                </span>
                {row}
              </div>
            );
          })}
          {view.length === 0 && tracks.length > 0 && (
            <p className="text-sm" style={{ color: "var(--color-text-dim)", padding: "8px 2px" }}>
              No tracks match your filter.
            </p>
          )}
        </motion.div>
      </section>
      {canEdit && !isBlend && <AddSongsSearch playlistId={data.id} trackIds={trackIds} empty={tracks.length === 0} />}
      {canEdit && !isAppleAccount && !isBlend && tracks.length > 0 && <RecommendedSongs playlistId={data.id} trackIds={trackIds} />}
      {menuEl}
    </div>
  );
}
