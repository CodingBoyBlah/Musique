import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getAudioNormalisation,
  getEqualizer,
  getVolumeCurve,
  setAudioNormalisation,
  setEqualizer,
  setVolumeCurve,
  type EqualizerState,
  type VolumeCurve,
} from "../../api/playback";
import { usePlaybackBackend } from "../../hooks/usePlaybackBackend";
import { useIsApple } from "../../hooks/useProvider";
import { Switch } from "../../components/ui/Switch";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";
import { EQ_PRESETS, bandLabel, matchPreset } from "../../lib/eqPresets";
import { Card, Divider, Segmented, SettingRow } from "./ui";
import "./settings.css";

const EQ_KEY = ["equalizer"];
const CURVE_OPTS: { value: VolumeCurve; label: string }[] = [
  { value: "linear", label: "Linear" },
  { value: "cubic", label: "Fine at low volume" },
];

/* One band: a vertical slider the pointer drags and the arrow keys step.
   Built from divs because a vertical <input type=range> renders differently
   in each platform's webview. */
function BandSlider({
  hz,
  value,
  max,
  dim,
  onChange,
  onCommit,
}: {
  hz: number;
  value: number;
  max: number;
  dim: boolean;
  onChange: (db: number) => void;
  onCommit: () => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const frac = (value + max) / (2 * max); // 0 at -max, 1 at +max
  const fromPointer = (clientY: number) => {
    const r = trackRef.current!.getBoundingClientRect();
    const f = 1 - Math.min(1, Math.max(0, (clientY - r.top) / r.height));
    return Math.round((f * 2 * max - max) * 2) / 2; // half-dB steps
  };
  const label = `${bandLabel(hz)} Hz`;
  return (
    <div className="eq-band" data-dim={dim || undefined}>
      <span className="eq-band-db tnum">{value > 0 ? `+${value}` : value}</span>
      <div
        ref={trackRef}
        className="eq-band-track focus-ring"
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-orientation="vertical"
        aria-valuemin={-max}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={`${value > 0 ? "+" : ""}${value} dB`}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          onChange(fromPointer(e.clientY));
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) onChange(fromPointer(e.clientY));
        }}
        onPointerUp={onCommit}
        onPointerCancel={onCommit}
        onDoubleClick={() => {
          onChange(0);
          onCommit();
        }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 3 : 0.5;
          let next: number | null = null;
          if (e.key === "ArrowUp" || e.key === "ArrowRight") next = value + step;
          else if (e.key === "ArrowDown" || e.key === "ArrowLeft") next = value - step;
          else if (e.key === "Home") next = -max;
          else if (e.key === "End") next = max;
          else if (e.key === "0" || e.key === "Delete") next = 0;
          if (next === null) return;
          e.preventDefault();
          onChange(Math.min(max, Math.max(-max, next)));
          onCommit();
        }}
      >
        <span className="eq-band-zero" aria-hidden="true" />
        <span
          className="eq-band-fill"
          aria-hidden="true"
          style={{
            bottom: `${Math.min(frac, 0.5) * 100}%`,
            height: `${Math.abs(frac - 0.5) * 100}%`,
          }}
        />
        <span className="eq-band-thumb" aria-hidden="true" style={{ bottom: `calc(${frac * 100}% - 7px)` }} />
      </div>
      <span className="eq-band-hz">{bandLabel(hz)}</span>
    </div>
  );
}

function EqualizerCard({ blocked }: { blocked: string | null }) {
  const qc = useQueryClient();
  const { data: eq } = useQuery({ queryKey: EQ_KEY, queryFn: getEqualizer, staleTime: Infinity });
  // what the sliders show while dragging; sent at most every 60ms
  const [draft, setDraft] = useState<number[] | null>(null);
  const pending = useRef<{ enabled: boolean; gains: number[] } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const send = () => {
    timer.current = null;
    const next = pending.current;
    if (!next) return;
    pending.current = null;
    setEqualizer(next.enabled, next.gains)
      .then((state) => qc.setQueryData(EQ_KEY, state))
      .catch((e) => {
        toast.error(`Couldn't change the equalizer: ${errMsg(e)}`);
        qc.invalidateQueries({ queryKey: EQ_KEY });
      });
  };
  const apply = (enabled: boolean, gains: number[], now = false) => {
    qc.setQueryData<EqualizerState>(EQ_KEY, (old) => (old ? { ...old, enabled, gains } : old));
    pending.current = { enabled, gains };
    if (now) {
      if (timer.current) clearTimeout(timer.current);
      send();
    } else if (!timer.current) {
      timer.current = setTimeout(send, 60);
    }
  };

  if (!eq) return null;
  const gains = draft ?? eq.gains;
  const preset = matchPreset(gains);
  const disabled = blocked !== null;

  return (
    <Card
      title="Equalizer"
      hint={blocked ?? "Shape the sound of every song. Changes are heard right away, and boosts are kept from clipping."}
      disabled={disabled}
      action={<Switch label="Equalizer" checked={eq.enabled} disabled={disabled} onChange={(v) => apply(v, gains, true)} />}
    >
      <div
        className="eq-presets"
        role="group"
        aria-label="Equalizer presets"
        data-off={!eq.enabled || undefined}
      >
        {EQ_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className="eq-preset focus-ring"
            aria-pressed={preset === p.id}
            disabled={disabled}
            onClick={() => apply(true, [...p.gains], true)}
          >
            {p.label}
          </button>
        ))}
        <span className="eq-preset" data-custom data-hidden={preset !== null || undefined} aria-hidden={preset !== null}>
          Custom
        </span>
      </div>
      <div className="eq-bands" aria-disabled={disabled || undefined} style={disabled ? { pointerEvents: "none" } : undefined}>
        {eq.bands.map((hz, i) => (
          <BandSlider
            key={hz}
            hz={hz}
            value={gains[i] ?? 0}
            max={eq.max_gain_db}
            dim={!eq.enabled || disabled}
            onChange={(db) => {
              const next = [...gains];
              next[i] = db;
              setDraft(next);
              apply(true, next);
            }}
            onCommit={() => {
              if (pending.current) apply(pending.current.enabled, pending.current.gains, true);
              setDraft(null);
            }}
          />
        ))}
      </div>
    </Card>
  );
}

function LevelsCard({ onSoloist }: { onSoloist: boolean }) {
  const qc = useQueryClient();
  const isApple = useIsApple();
  const { data: normalise } = useQuery({ queryKey: ["audio-normalisation"], queryFn: getAudioNormalisation });
  const { data: curve } = useQuery({ queryKey: ["volume-curve"], queryFn: getVolumeCurve });

  const changeNormalise = (v: boolean) => {
    qc.setQueryData(["audio-normalisation"], v);
    setAudioNormalisation(v).catch((e) => {
      toast.error(errMsg(e));
      qc.invalidateQueries({ queryKey: ["audio-normalisation"] });
    });
  };
  const changeCurve = (c: VolumeCurve) => {
    qc.setQueryData(["volume-curve"], c);
    setVolumeCurve(c).catch((e) => {
      toast.error(errMsg(e));
      qc.invalidateQueries({ queryKey: ["volume-curve"] });
    });
  };

  return (
    <Card title="Volume">
      <SettingRow
        label="Volume curve"
        hint="How the volume slider maps to loudness. Fine at low volume gives quiet listening more of the slider."
        control={
          <Segmented value={curve ?? "linear"} options={CURVE_OPTS} onChange={changeCurve} layoutId="settings-volume-curve" />
        }
      />
      {!isApple && (
        <>
          <Divider />
          <SettingRow
            label="Normalize volume"
            hint={
              onSoloist
                ? "Not available with Soloist, which plays through Spotify's own player."
                : "Play every song at about the same loudness. Takes effect from the next song."
            }
            disabled={onSoloist}
            control={
              <Switch label="Normalize volume" checked={!!normalise} disabled={onSoloist} onChange={changeNormalise} />
            }
          />
        </>
      )}
    </Card>
  );
}

export function SoundSettings() {
  const isApple = useIsApple();
  const { data: backend } = usePlaybackBackend();
  const onSoloist = !isApple && backend?.active === "soloist";
  return (
    <>
      <EqualizerCard
        blocked={onSoloist ? "Soloist plays through its own audio output, so the equalizer can't reach it. Change the Spotify player in Playback to use it." : null}
      />
      <LevelsCard onSoloist={onSoloist} />
    </>
  );
}
