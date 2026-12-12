import { useSearchParams } from "react-router-dom";
import { motion } from "framer-motion";
import { HardDrive, Link2, Play, Settings as Cog, Sparkles, Volume2, type LucideIcon } from "@/lib/icons";
import { SPRING } from "../lib/motion";
import { useReflowPulse } from "../hooks/useReflowPulse";
import { GeneralSettings } from "./settings/GeneralSettings";
import { PlaybackSettings } from "./settings/PlaybackSettings";
import { SoundSettings } from "./settings/SoundSettings";
import { AppearanceSettings } from "./settings/AppearanceSettings";
import { StorageSettings } from "./settings/StorageSettings";
import { IntegrationsSettings } from "./settings/IntegrationsSettings";
import "../styles/ui.css";
import "./settings/settings.css";

/* Each category is its own file under ./settings. The one shown is in the URL
   (`/settings?s=sound`), so anything in the app can link straight to it. */
const SECTIONS = [
  { id: "general", label: "General", icon: Cog, Body: GeneralSettings },
  { id: "playback", label: "Playback", icon: Play, Body: PlaybackSettings },
  { id: "sound", label: "Sound", icon: Volume2, Body: SoundSettings },
  { id: "appearance", label: "Appearance", icon: Sparkles, Body: AppearanceSettings },
  { id: "storage", label: "Storage", icon: HardDrive, Body: StorageSettings },
  { id: "integrations", label: "Integrations", icon: Link2, Body: IntegrationsSettings },
] as const;

export type SettingsSection = (typeof SECTIONS)[number]["id"];

// categories that were folded into others; old links still land in the right place
const MOVED: Record<string, SettingsSection> = {
  account: "playback",
  lyrics: "appearance",
  advanced: "integrations",
};

function NavIcon({ icon: Icon, active }: { icon: LucideIcon; active: boolean }) {
  // Volume2 has no filled glyph of its own: filling the horn is its "on" look
  return Icon === Volume2 ? (
    <Icon size={18} strokeWidth={1.7} fill={active ? "currentColor" : "none"} />
  ) : (
    <Icon size={18} strokeWidth={1.7} active={active} />
  );
}

export default function Settings() {
  useReflowPulse();
  const [params, setParams] = useSearchParams();
  const asked = params.get("s") ?? "";
  const id = MOVED[asked] ?? asked;
  const current = SECTIONS.find((s) => s.id === id) ?? SECTIONS[0];
  const { Body } = current;

  return (
    <div className="settings-page">
      <h1 className="t-title">Settings</h1>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings categories">
          {SECTIONS.map(({ id, label, icon }) => {
            const active = id === current.id;
            return (
              <button
                key={id}
                type="button"
                className="settings-nav-item focus-ring"
                aria-current={active ? "page" : undefined}
                onClick={() => setParams({ s: id }, { replace: true })}
              >
                {active && (
                  <motion.span
                    layoutId="settings-nav-pill"
                    className="settings-nav-pill"
                    transition={SPRING}
                    aria-hidden="true"
                  />
                )}
                <span className="settings-nav-icon" aria-hidden="true">
                  <NavIcon icon={icon} active={active} />
                </span>
                <span className="settings-nav-label">{label}</span>
              </button>
            );
          })}
        </nav>
        <section className="settings-section" aria-label={current.label} key={current.id}>
          <Body />
        </section>
      </div>
    </div>
  );
}
