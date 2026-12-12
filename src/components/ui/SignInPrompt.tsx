import { useEffect, useState } from "react";
import { AlertTriangle, ChevronRight, Loader2 } from "../../lib/icons";
import { getPlaybackBackend } from "../../api/playback";
import { useAuth } from "../../hooks/useAuth";
import { MusiqueLogo } from "./MusiqueLogo";
import "./SignInPrompt.css";

/* The services' own marks (Simple Icons), in their brand colours. */
function SpotifyLogo() {
  return (
    <svg width={22} height={22} viewBox="0 0 24 24" fill="#1ED760" aria-hidden="true">
      <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z" />
    </svg>
  );
}

function AppleMusicLogo() {
  return (
    <svg width={22} height={22} viewBox="0 0 24 24" fill="#FA2D48" aria-hidden="true">
      <path d="M23.994 6.124a9.23 9.23 0 00-.24-2.19c-.317-1.31-1.062-2.31-2.18-3.043a5.022 5.022 0 00-1.877-.726 10.496 10.496 0 00-1.564-.15c-.04-.003-.083-.01-.124-.013H5.986c-.152.01-.303.017-.455.026-.747.043-1.49.123-2.193.4-1.336.53-2.3 1.452-2.865 2.78-.192.448-.292.925-.363 1.408-.056.392-.088.785-.1 1.18 0 .032-.007.062-.01.093v12.223c.01.14.017.283.027.424.05.815.154 1.624.497 2.373.65 1.42 1.738 2.353 3.234 2.801.42.127.856.187 1.293.228.555.053 1.11.06 1.667.06h11.03a12.5 12.5 0 001.57-.1c.822-.106 1.596-.35 2.295-.81a5.046 5.046 0 001.88-2.207c.186-.42.293-.87.37-1.324.113-.675.138-1.358.137-2.04-.002-3.8 0-7.595-.003-11.393zm-6.423 3.99v5.712c0 .417-.058.827-.244 1.206-.29.59-.76.962-1.388 1.14-.35.1-.706.157-1.07.173-.95.045-1.773-.6-1.943-1.536a1.88 1.88 0 011.038-2.022c.323-.16.67-.25 1.018-.324.378-.082.758-.153 1.134-.24.274-.063.457-.23.51-.516a.904.904 0 00.02-.193c0-1.815 0-3.63-.002-5.443a.725.725 0 00-.026-.185c-.04-.15-.15-.243-.304-.234-.16.01-.318.035-.475.066-.76.15-1.52.303-2.28.456l-2.325.47-1.374.278c-.016.003-.032.01-.048.013-.277.077-.377.203-.39.49-.002.042 0 .086 0 .13-.002 2.602 0 5.204-.003 7.805 0 .42-.047.836-.215 1.227-.278.64-.77 1.04-1.434 1.233-.35.1-.71.16-1.075.172-.96.036-1.755-.6-1.92-1.544-.14-.812.23-1.685 1.154-2.075.357-.15.73-.232 1.108-.31.287-.06.575-.116.86-.177.383-.083.583-.323.6-.714v-.15c0-2.96 0-5.922.002-8.882 0-.123.013-.25.042-.37.07-.285.273-.448.546-.518.255-.066.515-.112.774-.165.733-.15 1.466-.296 2.2-.444l2.27-.46c.67-.134 1.34-.27 2.01-.403.22-.043.442-.088.663-.106.31-.025.523.17.554.482.008.073.012.148.012.223.002 1.91.002 3.822 0 5.732z" />
    </svg>
  );
}

type Service = "spotify" | "apple";

/* One way in: the service's mark, what it does, what it needs. The whole row
   is the button. While its sign-in runs the line underneath says what to do
   and the arrow turns into a spinner; the swap blurs through rather than
   cutting between two sets of words. */
function ServiceButton({
  service,
  title,
  detail,
  waiting,
  waitingTitle,
  waitingDetail,
  disabled,
  dimmed,
  error,
  onClick,
  order,
}: {
  service: Service;
  title: string;
  detail: string;
  waiting: boolean;
  waitingTitle: string;
  waitingDetail: string;
  disabled: boolean;
  dimmed: boolean;
  error: string | null;
  onClick: () => void;
  order: number;
}) {
  return (
    <div className="si-option si-in" style={{ ["--i" as string]: order }}>
      <button
        type="button"
        className="si-service focus-ring"
        data-service={service}
        data-dimmed={dimmed || undefined}
        aria-busy={waiting || undefined}
        disabled={disabled}
        onClick={onClick}
      >
        <span className="si-mark" aria-hidden>
          {service === "spotify" ? <SpotifyLogo /> : <AppleMusicLogo />}
        </span>
        <span className="si-text" key={waiting ? "waiting" : "idle"}>
          <span className="si-name">{waiting ? waitingTitle : title}</span>
          <span className="si-detail">{waiting ? waitingDetail : detail}</span>
        </span>
        <span className="si-end" aria-hidden>
          {waiting ? <Loader2 size={16} className="si-spin" /> : <ChevronRight size={16} className="si-chevron" />}
        </span>
      </button>
      {error && (
        <p className="si-error" role="alert">
          <AlertTriangle size={13} aria-hidden /> {error}
        </p>
      )}
    </div>
  );
}

/* The signed-out page: centred, the logo, a line of welcome, and the two ways
   in. Nothing else to read or decide. */
export function SignInPrompt({
  heading,
  title,
  description,
}: {
  heading?: string;
  title: string;
  description: string;
}) {
  const { login, loginApple, cancelAppleLogin, loggingIn, loginError, appleLoginError } = useAuth();

  // which sign-in the browser step looks like, so the waiting line is right
  const [native, setNative] = useState(false);
  useEffect(() => {
    getPlaybackBackend()
      .then((b) => setNative(b.active === "native"))
      .catch(() => {});
  }, []);

  // which button started the sign-in that is waiting, so only that one says so
  const [pending, setPending] = useState<Service>("spotify");
  const waitingSpotify = loggingIn && pending === "spotify";
  const waitingApple = loggingIn && pending === "apple";

  return (
    <div className="si-page">
      <section className="si-stage" aria-label="Sign in">
        {heading && <p className="si-eyebrow si-in" style={{ ["--i" as string]: 0 }}>{heading}</p>}
        <MusiqueLogo size={60} className="si-logo si-in" style={{ ["--i" as string]: 0 }} />
        <h1 className="si-title si-in" style={{ ["--i" as string]: 1 }}>{title}</h1>
        <p className="si-sub si-in" style={{ ["--i" as string]: 2 }}>{description}</p>

        <div className="si-options">
          <ServiceButton
            service="spotify"
            order={3}
            title="Continue with Spotify"
            detail="Premium plays in full. Free uses YouTube Music."
            waiting={waitingSpotify}
            waitingTitle="Waiting for Spotify"
            waitingDetail={native ? "Approve Spotify for Desktop in your browser." : "Approve ncspot, then Spotify desktop, in your browser."}
            disabled={loggingIn}
            dimmed={waitingApple}
            error={loggingIn ? null : loginError}
            onClick={() => {
              setPending("spotify");
              login();
            }}
          />
          <ServiceButton
            service="apple"
            order={4}
            title="Continue with Apple Music"
            detail="Needs an Apple Music subscription."
            waiting={waitingApple}
            waitingTitle="Finish in Apple's window"
            waitingDetail="Click here to cancel."
            disabled={loggingIn && !waitingApple}
            dimmed={waitingSpotify}
            error={loggingIn ? null : appleLoginError}
            onClick={() => {
              if (waitingApple) {
                cancelAppleLogin();
                return;
              }
              setPending("apple");
              loginApple();
            }}
          />
        </div>
      </section>
    </div>
  );
}
