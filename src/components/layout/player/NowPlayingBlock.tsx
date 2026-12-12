import { memo, useCallback, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { motion, AnimatePresence } from "framer-motion";
import { Maximize2, MoreHorizontal, ListPlus, Radio, Info, User, Disc3, Link2, Globe, Heart, Music } from "@/lib/icons";
import { useCurrentLike, useLikeShortcut } from "../../../hooks/useCurrentLike";
import { usePlayerStore } from "../../../store/player.store";
import { useAddToPlaylistStore } from "../../../store/addToPlaylist.store";
import { useCreditsStore } from "../../../store/credits.store";
import { usePlayerControls } from "../../../hooks/usePlayerControls";
import { isApple } from "../../../hooks/useProvider";
import { prefetchAlbum, prefetchArtist } from "../../../lib/prefetch";
import { serviceLinkLabel, shareSpotifyLink, shareUniversalLink } from "../../../lib/share";
import { playTrackRadio } from "../../../utils/radio";
import { isEpisodeId } from "../../../utils/episode";
import { EASE_OUT } from "../../../lib/motion";
import { fmtMs } from "../../../utils/fmt";
import { CoverArt } from "../../ui/CoverArt";
import { Tooltip } from "../../ui/Tooltip";
import { useContextMenu, type MenuEntry } from "../../ui/ContextMenu";
import { Marquee } from "./Marquee";
import { Scrubber } from "./Scrubber";
import { PlayerButton } from "./PlayerButton";

const ART = 36;

/* The ⋯ menu's entries for whatever is playing. Shared with the immersive
   view's classic deck, so both menus stay one list. */
export function useNowPlayingMore(): () => MenuEntry[] {
  const navigate = useNavigate();
  const t = usePlayerStore((s) => s.currentTrack);
  const setImmersiveOpen = usePlayerStore((s) => s.setImmersiveOpen);
  const openAddToPlaylist = useAddToPlaylistStore((s) => s.open);
  const { id: likeId, liked, toggle: toggleLike } = useCurrentLike();
  return () => {
    if (!t) return [];
    const album = t.album;
    const entries: MenuEntry[] = [];
    if (likeId) {
      entries.push({
        label: liked ? "Remove from Liked Songs" : "Save to Liked Songs",
        icon: <Heart size={14} active={liked} />,
        onSelect: toggleLike,
      });
    }
    entries.push({ label: "Add to playlist…", icon: <ListPlus size={14} />, onSelect: () => openAddToPlaylist(t) });
    if (!t.id.startsWith("spotify:")) {
      entries.push({ label: "Start radio", icon: <Radio size={14} />, onSelect: () => { playTrackRadio(t); } });
      if (!isApple()) entries.push({ label: "Show credits", icon: <Info size={14} />, onSelect: () => useCreditsStore.getState().open(t) });
    }
    if (!isApple() && !t.id.includes(":")) {
      entries.push({ label: "Go to song", icon: <Music size={14} />, onSelect: () => { setImmersiveOpen(false); navigate(`/track/${t.id}`); } });
    }
    if (t.artists[0]?.id) entries.push({ label: "Go to artist", icon: <User size={14} />, onSelect: () => { setImmersiveOpen(false); navigate(`/artist/${t.artists[0].id}`); } });
    if (album?.id) entries.push({ label: "Go to album", icon: <Disc3 size={14} />, onSelect: () => { setImmersiveOpen(false); navigate(`/album/${album.id}`); } });
    entries.push({ label: serviceLinkLabel(), icon: <Link2 size={14} />, onSelect: () => shareSpotifyLink("track", t.id) });
    entries.push({ label: "Copy universal link", icon: <Globe size={14} />, onSelect: () => shareUniversalLink("track", t.id) });
    return entries;
  };
}

/* The "LCD": the centre of the bar, modelled on the Music app's now-playing
   block. Sleeve on the left, title over the artists, a ⋯ menu at the
   right end, and the progress line along the foot of all of it - from the
   sleeve's left edge to the block's right, as on Tahoe. No box around it: the
   block is set apart by the space either side, not a border.

   Choreography on a track change, all on one beat (it happens tens of times a
   day while skipping, so nothing waits on anything):
   - sleeve: the old one fades out while the new one fades in over it, with a
     4px blur bridging the two so it reads as one picture changing (220ms,
     strong ease-out). No scale: it doesn't travel anywhere.
   - text: the new lines fade up in place (.np-swap, 200ms, same curve), at
     the same moment as the sleeve. No stagger between title and artist.
   - the line: snaps back to the start. Static otherwise. */
export const NowPlayingBlock = memo(function NowPlayingBlock({
  immersive,
  showMore,
}: {
  immersive: boolean;
  showMore: boolean;
}) {
  const qc = useQueryClient();
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const durationMs = usePlayerStore((s) => s.durationMs);
  const setImmersiveOpen = usePlayerStore((s) => s.setImmersiveOpen);
  const isEpisode = usePlayerStore((s) => isEpisodeId(s.currentId));
  const { seek } = usePlayerControls();
  const { open: openMenu, element: menuEl } = useContextMenu();
  // hovering the block scrolls any name too long to show
  const [hovered, setHovered] = useState(false);
  const [scrub, setScrub] = useState<{ active: boolean; frac: number | null }>({ active: false, frac: null });
  const onScrubState = useCallback((active: boolean, frac: number | null) => {
    setScrub((p) => (p.active === active && p.frac === frac ? p : { active, frac }));
  }, []);

  const t = currentTrack;
  const album = t?.album;
  const artKey = album?.image_url ?? t?.id ?? "none";

  const moreEntries = useNowPlayingMore();
  const like = useCurrentLike();
  useLikeShortcut(like.toggle, !immersive && !!like.id);

  return (
    <div
      className="np-block"
      data-immersive={immersive || undefined}
      data-scrubbing={scrub.active || undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <div className="np-row">
        {/* The sleeve. Clicking it opens the full-screen player, as clicking
            the artwork does on the Mac; the arrows on hover say so. Immersive
            hides it: the sleeve already fills the screen behind the bar. */}
        {!immersive && (
          <div
            className="np-art group pressable"
            role={t ? "button" : undefined}
            tabIndex={t ? 0 : undefined}
            aria-label={t ? "Open full-screen player" : undefined}
            onClick={() => { if (t) setImmersiveOpen(true); }}
            onKeyDown={(e) => {
              if (t && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                setImmersiveOpen(true);
              }
            }}
            style={{ cursor: t ? "pointer" : "default" }}
          >
            <AnimatePresence initial={false}>
              <motion.div
                key={artKey}
                initial={{ opacity: 0, filter: "blur(4px)" }}
                animate={{ opacity: 1, filter: "blur(0px)" }}
                exit={{ opacity: 0, filter: "blur(4px)" }}
                transition={{ duration: 0.22, ease: EASE_OUT }}
                style={{ position: "absolute", inset: 0 }}
              >
                <CoverArt url={album?.image_url ?? null} alt={t?.name ?? ""} size={ART} style={{ borderRadius: 0 }} />
              </motion.div>
            </AnimatePresence>
            {t && (
              <div className="np-art-hover queue-btn" aria-hidden>
                <Maximize2 size={14} strokeWidth={2} />
              </div>
            )}
          </div>
        )}

        <div className="np-text">
          <div key={t?.id ?? "none"} className="np-swap">
            <Marquee active={hovered} className="np-title">
              {album?.id && t ? (
                <Link
                  to={`/album/${album.id}`}
                  onClick={() => setImmersiveOpen(false)}
                  className="pb-link"
                  onPointerEnter={() => prefetchAlbum(qc, album.id)}
                >
                  {t.name}
                </Link>
              ) : (
                t?.name ?? "Not playing"
              )}
            </Marquee>
            <Marquee active={hovered} className="np-sub">
              {t?.artists.map((a, i) => (
                <span key={a.id || i}>
                  {i > 0 && ", "}
                  {a.id ? (
                    <Link
                      to={`/artist/${a.id}`}
                      onClick={() => setImmersiveOpen(false)}
                      className="pb-link"
                      onPointerEnter={() => prefetchArtist(qc, a.id)}
                    >
                      {a.name}
                    </Link>
                  ) : (
                    a.name
                  )}
                </span>
              ))}
            </Marquee>
          </div>
          <ScrubTimes dragFrac={scrub.frac} />
        </div>

        {t && like.id && (
          <Tooltip label={like.liked ? "Remove from Liked Songs" : "Save to Liked Songs"}>
            <PlayerButton
              label={like.liked ? "Remove from Liked Songs" : "Save to Liked Songs"}
              toggle
              on={false}
              size={32}
              onClick={like.toggle}
              className="np-like"
              data-liked={like.liked || undefined}
              style={{ color: like.liked ? "var(--color-accent)" : undefined }}
            >
              <Heart size={18} strokeWidth={2.1} active={like.liked} />
            </PlayerButton>
          </Tooltip>
        )}
        {showMore && t && !isEpisode && (
          <Tooltip label="More">
            <PlayerButton label="More" size={32} onClick={openMenu(moreEntries)} className="np-more">
              <MoreHorizontal size={20} strokeWidth={2.2} />
            </PlayerButton>
          </Tooltip>
        )}
      </div>

      <Scrubber durationMs={durationMs} doSeek={seek} onState={onScrubState} />
      {menuEl}
    </div>
  );
});

/* Elapsed / remaining, over the subtitle row. Always mounted so it can fade
   both ways; shown while the line is hovered or dragged (data-scrubbing on
   the block). A leaf of its own, so the once-a-second tick re-renders two
   spans and not the block. */
const ScrubTimes = memo(function ScrubTimes({ dragFrac }: { dragFrac: number | null }) {
  const positionMs = usePlayerStore((s) => s.positionMs);
  const durationMs = usePlayerStore((s) => s.durationMs);
  if (!durationMs) return null;
  const shown = dragFrac !== null ? Math.floor(dragFrac * durationMs) : Math.min(positionMs, durationMs);
  return (
    <div className="np-times tnum" aria-hidden>
      <span>{fmtMs(shown)}</span>
      <span>-{fmtMs(Math.max(0, durationMs - shown))}</span>
    </div>
  );
});
