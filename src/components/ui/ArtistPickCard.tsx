import { Link } from "react-router-dom";
import { CoverArt } from "./CoverArt";
import type { ArtistOverview } from "../../api/internal";

const ROUTE: Record<string, string> = { playlist: "playlist", album: "album", artist: "artist", show: "show", track: "track" };
const KIND: Record<string, string> = { playlist: "Playlist", album: "Album", artist: "Artist", show: "Podcast", track: "Song", episode: "Episode" };

/* "Artist pick", as at the top of a Spotify artist page: what the artist
   pinned, with their note on it. */
export function ArtistPickCard({ pick, artistName }: { pick: NonNullable<ArtistOverview["pick"]>; artistName: string }) {
  const route = ROUTE[pick.item.kind];
  const body = (
    <div className="artist-pick">
      <div className="artist-pick__art">
        <CoverArt url={pick.image_url ?? pick.item.image_url} alt="" size={88} />
      </div>
      <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
        {pick.comment && (
          <p className="artist-pick__comment">
            <span className="artist-pick__by">{artistName}</span> {pick.comment}
          </p>
        )}
        <p className="artist-pick__title">{pick.item.name}</p>
        <p className="artist-pick__sub">{pick.subtitle || KIND[pick.item.kind] || ""}</p>
      </div>
    </div>
  );
  return route ? (
    <Link to={`/${route}/${pick.item.id}`} className="artist-pick-link focus-ring">
      {body}
    </Link>
  ) : (
    body
  );
}
