import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSessionStore } from "../../stores/session";
import { useSettingsStore } from "../../stores/settings";
import { IconButton } from "../ui/Button";
import { useEscapeLayer } from "../ui/Modal";
import { ChangelogPage } from "../settings/ChangelogPage";
import { SettingsNav } from "../settings/SettingsNav";
import { DEFAULT_SECTION, isSection, type SettingsSection } from "../settings/types";
import { GeneralPane } from "../settings/panes/GeneralPane";
import { SecurityPane } from "../settings/panes/SecurityPane";
import { RemotePane } from "../settings/panes/RemotePane";
import { BackupPane } from "../settings/panes/BackupPane";
import { AboutPane } from "../settings/panes/AboutPane";

export function SettingsDialog() {
  const open = useSessionStore((s) => s.settingsOpen);
  const setOpen = useSessionStore((s) => s.setSettingsOpen);
  const initial = useSessionStore((s) => s.settingsSection);
  const load = useSettingsStore((s) => s.load);

  const [section, setSection] = useState<SettingsSection>(DEFAULT_SECTION);
  // 更新日志 is a level below 关于; going back lands where the page was left.
  const [changelog, setChangelog] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const leftAt = useRef(0);

  useEffect(() => {
    if (open) {
      setSection(isSection(initial) ? initial : DEFAULT_SECTION);
      setChangelog(false);
      leftAt.current = 0;
      void load();
    }
  }, [open, initial, load]);

  useEscapeLayer(open, () => setOpen(false));

  useLayoutEffect(() => {
    if (changelog || !pane.current) return;
    pane.current.scrollTop = leftAt.current;
    leftAt.current = 0;
  }, [changelog]);

  const openChangelog = () => {
    leftAt.current = pane.current?.scrollTop ?? 0;
    setChangelog(true);
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-40 flex animate-fade-in items-center justify-center bg-black/30 p-6 dark:bg-black/50"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        className="relative flex h-[min(680px,88vh)] w-full max-w-[880px] animate-pop-in overflow-hidden rounded-2xl bg-app shadow-xl ring-1 ring-black/5 dark:ring-white/10"
      >
        <SettingsNav
          active={section}
          onSelect={(s) => {
            setSection(s);
            leftAt.current = 0;
            setChangelog(false);
          }}
        />
        {changelog ? (
          <ChangelogPage onBack={() => setChangelog(false)} />
        ) : (
          <div ref={pane} className="min-w-0 flex-1 overflow-y-auto px-8 pt-6">
            <PaneSwitch section={section} onOpenChangelog={openChangelog} />
          </div>
        )}
        <IconButton
          label="关闭"
          noTip
          icon={<X size={16} />}
          onClick={() => setOpen(false)}
          className="absolute right-3 top-3"
        />
      </div>
    </div>,
    document.body,
  );
}

function PaneSwitch({ section, onOpenChangelog }: { section: SettingsSection; onOpenChangelog: () => void }) {
  switch (section) {
    case "general":
      return <GeneralPane />;
    case "security":
      return <SecurityPane />;
    case "remote":
      return <RemotePane />;
    case "backup":
      return <BackupPane />;
    case "about":
      return <AboutPane onOpenChangelog={onOpenChangelog} />;
  }
}
