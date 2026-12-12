import { Minus, Plus } from "@/lib/icons";
import { stepZoom, resetZoom, zoomLabel, ZOOM_MIN, ZOOM_MAX } from "../../lib/zoom";
import { Tooltip } from "../../components/ui/Tooltip";
import { usePrefsStore, type ImmersiveArt, type PlayerStyle, type SidebarMode, type UiFont } from "../../store/prefs.store";
import { useUIStore } from "../../store/ui.store";
import { setWindowEffect as applyWindowEffect, type WindowEffect } from "../../api/window";
import { isWindows, isMac } from "../../lib/platform";
import { useThemeStore, type ThemeSource } from "../../store/theme.store";
import { Switch } from "../../components/ui/Switch";
import { RangeControl, SettingRow, Segmented, Card, Divider } from "./ui";

const VIBRANCY_OPTS: { value: WindowEffect; label: string }[] = [
  { value: "mica", label: "Mica" },
  { value: "acrylic", label: "Acrylic" },
  { value: "none", label: "None" },
];

// macOS: only Vibrancy / No material. "mica" is reused to mean "vibrancy on".
const MAC_MATERIAL_OPTS: { value: WindowEffect; label: string }[] = [
  { value: "mica", label: "Vibrancy" },
  { value: "none", label: "No material" },
];

// the accent-source choice (System colors only exists on macOS)
const THEME_OPTS: { value: ThemeSource; label: string }[] = [
  { value: "default", label: "Default" },
  { value: "wallpaper", label: "Wallpaper colors" },
  ...(isMac
    ? [{ value: "system" as ThemeSource, label: "System colors" }]
    : []),
];

const MOD_KEY = isMac ? "⌘" : "Ctrl";

/* − 100% + , the same steps as the keyboard. The percentage is the reset:
   clicking it goes back to 100%, the way a browser's zoom badge does. */
function ZoomStepper() {
  const zoom = usePrefsStore((s) => s.uiZoom);
  const btn: React.CSSProperties = {
    width: 32,
    height: 32,
    borderRadius: 8,
    border: "1px solid var(--color-border)",
    background: "var(--color-surface)",
  };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <Tooltip label={`Zoom out (${MOD_KEY} −)`}>
        <button
          type="button"
          className="btn-icon"
          aria-label="Zoom out"
          aria-disabled={zoom <= ZOOM_MIN || undefined}
          onClick={() => zoom > ZOOM_MIN && stepZoom(-1, { quiet: true })}
          style={btn}
        >
          <Minus size={15} strokeWidth={2.2} />
        </button>
      </Tooltip>
      <Tooltip label={zoom === 1 ? "Actual size" : `Reset to 100% (${MOD_KEY} 0)`}>
        <button
          type="button"
          className="btn-text tnum"
          aria-label={`Zoom ${zoomLabel(zoom)}. Reset to 100%`}
          onClick={() => resetZoom({ quiet: true })}
          style={{ minWidth: 56, height: 32, borderRadius: 8, fontSize: 13, fontWeight: 700, color: "var(--color-text-hi)" }}
        >
          {zoomLabel(zoom)}
        </button>
      </Tooltip>
      <Tooltip label={`Zoom in (${MOD_KEY} +)`}>
        <button
          type="button"
          className="btn-icon"
          aria-label="Zoom in"
          aria-disabled={zoom >= ZOOM_MAX || undefined}
          onClick={() => zoom < ZOOM_MAX && stepZoom(1, { quiet: true })}
          style={btn}
        >
          <Plus size={15} strokeWidth={2.2} />
        </button>
      </Tooltip>
    </div>
  );
}

const SIDEBAR_MODE_OPTS: { value: SidebarMode; label: string }[] = [
  { value: "pins", label: "Pins" },
  { value: "playlists", label: "Playlists" },
];
const PLAYER_STYLE_OPTS: { value: PlayerStyle; label: string }[] = [
  { value: "island", label: "Island" },
  { value: "dock", label: "Dock" },
];
const IMMERSIVE_ART_OPTS: { value: ImmersiveArt; label: string }[] = [
  { value: "edge", label: "Edge to edge" },
  { value: "classic", label: "Classic" },
];
const FONT_OPTS: { value: UiFont; label: string }[] = [
  { value: "musique", label: "Musique" },
  { value: "system", label: "System" },
];

/* Where the app's color comes from. */
function ThemeCard() {
  const source = useThemeStore((s) => s.source);
  const setSource = useThemeStore((s) => s.setSource);
  const albumColors = useThemeStore((s) => s.albumColors);
  const setAlbumColors = useThemeStore((s) => s.setAlbumColors);
  return (
    <Card title="Theme">
      <SettingRow
        label="Accent color"
        hint={
          isMac
            ? "Musique's blue, a color picked from your wallpaper, or your macOS accent color."
            : "Musique's blue, or a color picked from your wallpaper."
        }
        control={<Segmented value={source} options={THEME_OPTS} onChange={setSource} layoutId="settings-accent-color" />}
      />
      <Divider />
      <SettingRow
        label="Album colors"
        hint="Tint album and playlist pages with colors from their cover art."
        control={<Switch label="Album colors" checked={albumColors} onChange={setAlbumColors} />}
      />
    </Card>
  );
}

/* The window itself: its material, how large everything is drawn, the font. */
function WindowCard() {
  const windowEffect = useUIStore((s) => s.windowEffect);
  const setWindowEffect = useUIStore((s) => s.setWindowEffect);
  const transparency = useUIStore((s) => s.materialTransparency);
  const setTransparency = useUIStore((s) => s.setMaterialTransparency);
  const uiFont = usePrefsStore((s) => s.uiFont);
  const setUiFont = usePrefsStore((s) => s.setUiFont);

  function choose(e: WindowEffect) {
    setWindowEffect(e); // persist + drive the CSS scrim
    applyWindowEffect(e).catch(() => {}); // re-apply / clear native material
  }

  // on mac "acrylic" isn't a thing; coerce so the segmented has a valid selection
  const macValue: WindowEffect = windowEffect === "none" ? "none" : "mica";

  // the transparency slider only applies to adjustable materials:
  // Windows acrylic, or macOS vibrancy (which we model as "mica" on mac).
  const showTransparency =
    (isWindows && windowEffect === "acrylic") || (isMac && macValue === "mica");

  // guard: an old/partial persisted store can hand us a non-finite value, which
  // makes `--vol` compute to "NaN%" -> invalid -> track falls back to 0% (all grey).
  const tval = Number.isFinite(transparency) ? transparency : 0.4;
  const tpct = Math.round(tval * 100); // 10..70

  return (
    <Card title="Window">
      {(isWindows || isMac) && (
        <>
          <SettingRow
            label="Background material"
            hint={
              isWindows
                ? "Mica tints the window with your wallpaper. Acrylic blurs what's behind it. None is solid."
                : "Vibrancy lets the desktop show through the window. No material keeps it solid."
            }
            control={
              <Segmented
                value={isWindows ? windowEffect : macValue}
                options={isWindows ? VIBRANCY_OPTS : MAC_MATERIAL_OPTS}
                onChange={choose}
                layoutId="settings-bg-material"
              />
            }
          />
          {showTransparency && (
            <>
              <Divider />
              <SettingRow
                label="Transparency"
                hint="How much of the desktop shows through."
                control={
                  // capped at 10-70% so the window never turns invisible or pointlessly solid
                  <RangeControl
                    label="Transparency"
                    value={tpct}
                    min={10}
                    max={70}
                    step={1}
                    display={`${tpct}%`}
                    defaultValue={40}
                    defaultLabel="40%"
                    onChange={(v) => setTransparency(v / 100)}
                  />
                }
              />
            </>
          )}
          <Divider />
        </>
      )}
      <SettingRow
        label="Zoom"
        hint={`Make everything larger or smaller. ${MOD_KEY} + and ${MOD_KEY} − work anywhere, and ${MOD_KEY} 0 resets.`}
        control={<ZoomStepper />}
      />
      {!isMac && (
        <>
          <Divider />
          <SettingRow
            label="Font"
            hint={
              isWindows
                ? "Musique's own typeface, or Segoe UI Variable to match Windows."
                : "Musique's own typeface, or your desktop's interface font."
            }
            control={<Segmented value={uiFont} options={FONT_OPTS} onChange={setUiFont} layoutId="settings-ui-font" />}
          />
        </>
      )}
    </Card>
  );
}

/* What sits around the page: the sidebar's list and the player bar. */
function LayoutCard() {
  const sidebarMode = usePrefsStore((s) => s.sidebarMode);
  const setSidebarMode = usePrefsStore((s) => s.setSidebarMode);
  const playerStyle = usePrefsStore((s) => s.playerStyle);
  const setPlayerStyle = usePrefsStore((s) => s.setPlayerStyle);
  return (
    <Card title="Layout">
      <SettingRow
        label="Sidebar"
        hint="Pins shows only what you've pinned. Playlists lists every playlist in your library."
        control={<Segmented value={sidebarMode} options={SIDEBAR_MODE_OPTS} onChange={setSidebarMode} layoutId="settings-sidebar-mode" />}
      />
      <Divider />
      <SettingRow
        label="Player bar"
        hint="Island floats above the page. Dock spans the bottom of the window."
        control={<Segmented value={playerStyle} options={PLAYER_STYLE_OPTS} onChange={setPlayerStyle} layoutId="settings-player-style" />}
      />
    </Card>
  );
}

/* The full-screen player and the lyrics beside the music. */
function NowPlayingCard() {
  const immersiveArt = usePrefsStore((s) => s.immersiveArt);
  const setImmersiveArt = usePrefsStore((s) => s.setImmersiveArt);
  const ambientMotion = usePrefsStore((s) => s.ambientMotion);
  const setAmbientMotion = usePrefsStore((s) => s.setAmbientMotion);
  const showCanvas = usePrefsStore((s) => s.showCanvas);
  const setShowCanvas = usePrefsStore((s) => s.setShowCanvas);
  const autoHideSublyrics = usePrefsStore((s) => s.autoHideSublyrics);
  const setAutoHideSublyrics = usePrefsStore((s) => s.setAutoHideSublyrics);
  return (
    <Card title="Now playing">
      <SettingRow
        label="Full-screen artwork"
        hint="Edge to edge fills the left side with the cover. Classic shows it framed."
        control={<Segmented value={immersiveArt} options={IMMERSIVE_ART_OPTS} onChange={setImmersiveArt} layoutId="settings-immersive-art" />}
      />
      <Divider />
      <SettingRow
        label="Animated background"
        hint="Slowly move the blurred cover art behind the full-screen player."
        control={<Switch label="Animated background" checked={ambientMotion} onChange={setAmbientMotion} />}
      />
      <Divider />
      <SettingRow
        label="Animated artwork"
        hint="Play the looping video some artists add to their songs (Spotify Canvas) in the full-screen player."
        control={<Switch label="Animated artwork" checked={showCanvas} onChange={setShowCanvas} />}
      />
      <Divider />
      <SettingRow
        label="Hide backing vocals until sung"
        hint="In synced lyrics, backing vocal lines stay folded away until they're being sung."
        control={<Switch label="Hide backing vocals until sung" checked={autoHideSublyrics} onChange={setAutoHideSublyrics} />}
      />
    </Card>
  );
}

export function AppearanceSettings() {
  return (
    <>
      <ThemeCard />
      <WindowCard />
      <LayoutCard />
      <NowPlayingCard />
    </>
  );
}
