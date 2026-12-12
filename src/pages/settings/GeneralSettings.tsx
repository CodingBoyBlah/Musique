import { requestNotificationPermission } from "../../api/media";
import { usePrefsStore } from "../../store/prefs.store";
import { usePlayerStore } from "../../store/player.store";
import { Switch } from "../../components/ui/Switch";
import { Card, Divider, SettingRow } from "./ui";

/* Parts of the app that can be switched off entirely. */
function FeaturesCard() {
  const showStats = usePrefsStore((s) => s.showStats);
  const setShowStats = usePrefsStore((s) => s.setShowStats);
  const showFriends = usePrefsStore((s) => s.showFriends);
  const setShowFriends = usePrefsStore((s) => s.setShowFriends);
  return (
    <Card title="Features">
      <SettingRow
        label="Friend activity"
        hint="A panel in the top bar showing what people you follow are playing, and their Jams."
        control={
          <Switch
            label="Friend activity"
            checked={showFriends}
            onChange={(v) => {
              setShowFriends(v);
              if (!v && usePlayerStore.getState().friendsOpen) usePlayerStore.getState().toggleFriends();
            }}
          />
        }
      />
      <Divider />
      <SettingRow
        label="Listening stats"
        hint="A Stats page in the sidebar with your listening time, streaks and top songs, worked out on this computer."
        control={<Switch label="Listening stats" checked={showStats} onChange={setShowStats} />}
      />
    </Card>
  );
}

/* What Musique does around the music: telling you a song started, and not
   letting a stray close cut one off. */
function WhilePlayingCard() {
  const notifyOnTrack = usePrefsStore((s) => s.notifyOnTrack);
  const setNotifyOnTrack = usePrefsStore((s) => s.setNotifyOnTrack);
  const promptOnClose = usePrefsStore((s) => s.promptOnClose);
  const setPromptOnClose = usePrefsStore((s) => s.setPromptOnClose);
  return (
    <Card title="While playing">
      <SettingRow
        label="Song notifications"
        hint="Show a desktop notification when a new song starts."
        control={
          <Switch
            label="Song notifications"
            checked={notifyOnTrack}
            onChange={(v) => {
              setNotifyOnTrack(v);
              if (v) requestNotificationPermission();
            }}
          />
        }
      />
      <Divider />
      <SettingRow
        label="Confirm before quitting"
        hint="Ask first when you close Musique while music is playing."
        control={<Switch label="Confirm before quitting" checked={promptOnClose} onChange={setPromptOnClose} />}
      />
    </Card>
  );
}

export function GeneralSettings() {
  return (
    <>
      <FeaturesCard />
      <WhilePlayingCard />
    </>
  );
}
