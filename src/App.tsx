import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Sidebar } from "./components/layout/Sidebar";
import { ChatList } from "./components/layout/ChatList";
import { ChatView } from "./components/layout/ChatView";
import { UnlockScreen } from "./components/layout/UnlockScreen";
import { BootErrorScreen } from "./components/layout/BootErrorScreen";
import { NewConversationDialog } from "./components/dialogs/NewConversationDialog";
import { SettingsDialog } from "./components/dialogs/SettingsDialog";
import { ProfileDrawer } from "./components/profile/ProfileDrawer";
import { InfoDock } from "./components/info/InfoDock";
import { MapView } from "./components/map/MapView";
import { StatsView } from "./components/stats/StatsView";
import { FavoritesView } from "./components/favorites/FavoritesView";
import { AudioTracker } from "./components/chat/AudioMessage";
import { useAudioStore } from "./stores/audio";
import { LibraryLockedView } from "./components/library/LibraryLockedView";
import {
  CreateLibraryDialog,
  LibrarySettingsDialog,
} from "./components/library/LibraryDialogs";
import { MoveConversationDialog } from "./components/library/MoveConversationDialog";
import { RecoveryCodeDialog } from "./components/library/RecoveryCodeDialog";
import { DragStrip, WindowControls } from "./components/ui/WindowControls";
import {
  onConvChanged,
  onImportProgress,
  onPlayed,
  onLibrariesChanged,
  onSecurityChanged,
  onVolumesChanged,
  openUrl,
} from "./ipc/client";
import { useConversationsStore } from "./stores/conversations";
import { useConvMediaStore } from "./stores/convMedia";
import { useImportJobStore } from "./stores/importJob";
import { useCurrentLibrary, useLibrariesStore } from "./stores/libraries";
import { useMessagesStore } from "./stores/messages";
import { useSecurityStore } from "./stores/security";
import { useSessionStore } from "./stores/session";
import { useSettingsStore } from "./stores/settings";
import { isTauri } from "./hooks/useIsTauri";
import { useIdleLock } from "./hooks/useIdleLock";
import { usePresenceTracker } from "./lib/viewTracker";
import { closeAllPlayerWindows } from "./lib/playerWindow";
import { BrokenManagerDialog } from "./components/settings/panes/BrokenManagerDialog";
import { startThumbWorker, kickThumbs } from "./lib/thumbWorker";

export default function App() {
  const ready = useSecurityStore((s) => s.ready);
  const unlocked = useSecurityStore((s) => s.status?.appUnlocked === true);
  const bootFailed = useSecurityStore((s) => s.bootError !== null);

  useEffect(() => {
    void useSecurityStore.getState().refresh();
    // Locking the app (from here, the idle timer or another window) and
    // password changes all come through this event.
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void onSecurityChanged(() => void useSecurityStore.getState().refresh()).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useExternalLinks();
  useClosePlayersWithMain();

  return (
    <>
      {!ready ? <BlankScreen /> : bootFailed ? <BootErrorScreen /> : unlocked ? <Shell /> : <UnlockScreen />}
      <WindowControls />
    </>
  );
}

/** While the first status call is in flight: nothing to show, but the window
 *  can already be moved. */
function BlankScreen() {
  return (
    <div className="relative h-screen w-screen bg-app">
      <DragStrip />
    </div>
  );
}

/** Everything behind the app lock. Mounted only while the app is unlocked,
 *  so locking tears down every subscription and cache with it. */
function Shell() {
  const librariesReady = useLibrariesStore((s) => s.ready);
  const current = useLibrariesStore((s) => s.current);
  const lib = useCurrentLibrary();
  const open = lib?.unlocked === true;

  // Libraries + app-wide settings once; forget them on lock.
  useEffect(() => {
    void useLibrariesStore.getState().refresh();
    void useSettingsStore.getState().loadSettings();
    return () => {
      // Popups keep playing what they loaded; locked means nothing on screen.
      void closeAllPlayerWindows();
      useLibrariesStore.getState().clear();
      resetLibraryCaches();
      useSessionStore.getState().setSettingsOpen(false);
      useSessionStore.getState().setView("chats");
      useSessionStore.getState().setLibraryDialog(null);
    };
  }, []);

  // Switching library (or it locking / unlocking) replaces everything on
  // screen: ids are per library, so nothing cached can carry over.
  useEffect(() => {
    resetLibraryCaches();
    useSessionStore.getState().resetForLibrary();
    if (current !== null && open) {
      void useConversationsStore.getState().refresh();
    }
  }, [current, open]);

  useBackendEvents();
  useThumbnailWorker();
  useIdleLock();
  usePresenceTracker(currentLibOrNull);

  if (!librariesReady) return <BlankScreen />;

  return (
    <div className="flex h-screen w-screen">
      <Sidebar />
      {lib && !open ? (
        <LibraryLockedView lib={lib} />
      ) : (
        <>
          <ChatList />
          <ChatView />
          <ProfileDrawer />
          <InfoDock />
          <FavoritesView />
          <MapView />
          <StatsView />
        </>
      )}
      <NewConversationDialog />
      <SettingsDialog />
      <CreateLibraryDialog />
      <LibrarySettingsDialog />
      <MoveConversationDialog />
      <RecoveryCodeDialog />
      <AudioTracker />
      {lib && open && <MissingFilesDialog lib={lib.id} />}
    </div>
  );
}

/** 「重新链接」on a missing message opens this straight away. */
function MissingFilesDialog({ lib }: { lib: string }) {
  const open = useSessionStore((s) => s.missingFilesOpen);
  const setOpen = useSessionStore((s) => s.setMissingFilesOpen);
  return open ? <BrokenManagerDialog lib={lib} onClose={() => setOpen(false)} /> : null;
}

function resetLibraryCaches() {
  // A recording from another space (or a locked one) stops.
  useAudioStore.getState().stop();
  useMessagesStore.getState().reset();
  useConvMediaStore.getState().reset();
  useConversationsStore.getState().reset();
}

const currentLibOrNull = () => useLibrariesStore.getState().current;

function isCurrent(lib: string): boolean {
  return useLibrariesStore.getState().current === lib;
}

function useBackendEvents() {
  useEffect(() => {
    const unlisteners: (() => void)[] = [];
    let cancelled = false;
    const keep = (p: Promise<() => void>) =>
      void p.then((fn) => {
        if (cancelled) fn();
        else unlisteners.push(fn);
      });

    keep(onLibrariesChanged(() => void useLibrariesStore.getState().refresh()));

    keep(
      onConvChanged((payload) => {
        if (!isCurrent(payload.lib)) return;
        void useConversationsStore.getState().refresh();
        // The watcher / volume monitor changed this conversation's media set,
        // so the viewer+grid cache is stale whether or not it is on screen.
        // In place, or an open viewer would go blank.
        void useConvMediaStore.getState().refresh(payload.convId);
        if (useSessionStore.getState().activeConversationId === payload.convId) {
          // In place: a reload would throw a reader of old messages back to
          // the newest page (todo 2.5).
          void useMessagesStore.getState().refresh(payload.convId);
        }
      }),
    );

    keep(
      onVolumesChanged((lib) => {
        if (!isCurrent(lib)) return;
        void useConversationsStore.getState().refresh();
        const activeId = useSessionStore.getState().activeConversationId;
        if (activeId !== null) {
          void useConvMediaStore.getState().refresh(activeId);
          void useMessagesStore.getState().refresh(activeId);
        }
        // Files on the returning volume can be thumbnailed now.
        kickThumbs(lib);
      }),
    );

    // 导入跑在后台线程上，进度靠事件推上来（见 ImportProgressBar）
    keep(onImportProgress((payload) => useImportJobStore.getState().apply(payload)));

    // Plays are counted by the backend, whichever window was watching (ADR-054).
    keep(
      onPlayed((p) => {
        if (isCurrent(p.lib)) useMessagesStore.getState().applyPlayed(p.messageId, p.playCount);
      }),
    );

    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, []);
}

/** Keep the thumbnail worker running for every open library. */
function useThumbnailWorker() {
  const openIds = useLibrariesStore((s) =>
    s.list
      .filter((l) => l.unlocked)
      .map((l) => l.id)
      .join(","),
  );
  useEffect(() => {
    if (!isTauri()) return;
    return startThumbWorker(openIds ? openIds.split(",") : []);
  }, [openIds]);
}

/** Route external links to the OS browser. Without this, clicking an http(s)
 *  link inside the WebView (e.g. the map's OpenStreetMap attribution)
 *  navigates the whole app away with no back button. */
function useExternalLinks() {
  useEffect(() => {
    if (!isTauri()) return;
    const onClick = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement | null)?.closest?.("a");
      const href = anchor?.getAttribute("href");
      if (href && /^https?:\/\//i.test(href)) {
        e.preventDefault();
        void openUrl(href);
      }
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
}

/** Video player popups are separate OS windows; Tauri only exits once every
 *  window is gone. Close them all when the main window is closing. */
function useClosePlayersWithMain() {
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void getCurrentWindow()
      .onCloseRequested(async () => {
        await closeAllPlayerWindows();
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
