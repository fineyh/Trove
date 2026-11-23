import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import * as ipc from "../../ipc/client";
import { useSecurityStore } from "../../stores/security";
import { downloadPct, phaseText, RELEASES_URL, useUpdateStore } from "../../stores/update";
import { errText } from "../../lib/errors";
import { isTauri } from "../../hooks/useIsTauri";
import type { BootErrorKind } from "../../types";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Notice } from "../ui/Notice";
import { ProgressBar } from "../ui/ProgressBar";
import { DragStrip } from "../ui/WindowControls";
import appIcon from "../../../src-tauri/icons/128x128@2x.png";

/** One sentence per cause: what happened, then what to do. The raw error
 *  stays under 详细信息. */
const SUMMARY: Record<BootErrorKind, string> = {
  keyring_missing: "数据文件夹中缺少密钥信息（keyring.json），无法打开空间。请将该文件放回原位置，或从备份恢复。",
  keyring_damaged: "密钥信息（keyring.json）已损坏，且无法自动修复。请从备份恢复。",
  newer_version: "数据由更高版本的 Trove 创建，更新后即可打开。",
  library_unreadable: "空间文件无法打开，可能已损坏。请从备份恢复。",
  data_dir: "无法访问数据文件夹。请检查磁盘空间和文件夹权限。",
  other: "启动过程中出现错误。",
};

/** Data from a newer Trove: the one remedy is a newer Trove, so offer it right
 *  here. The updater needs no session (it only reads ui.json). Checks on open
 *  unless the user turned automatic checks off. */
function UpdateCard() {
  const info = useUpdateStore((s) => s.info);
  const phase = useUpdateStore((s) => s.phase);
  const error = useUpdateStore((s) => s.error);
  const channel = useUpdateStore((s) => s.channel);
  const check = useUpdateStore((s) => s.check);
  const install = useUpdateStore((s) => s.install);
  const setChannel = useUpdateStore((s) => s.setChannel);
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void ipc
      .appEnvironment()
      .then((e) => !cancelled && setVersion(e?.version ?? null))
      .catch(() => {});
    void ipc
      .getUiPrefs()
      .then((p) => {
        if (!cancelled && p.updateAuto) void useUpdateStore.getState().check({ silent: true });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const current = info && info.channel === channel ? info : null;
  const available = current?.available ? current : null;
  const updating = phase.kind === "downloading" || phase.kind === "installing";

  const status =
    phaseText(phase) ??
    (available
      ? available.date && `发布于 ${available.date}`
      : current
        ? channel === "stable"
          ? "正式版暂无更新"
          : "暂无可用更新"
        : version && `当前版本 ${version}`);

  const openReleases = () => void ipc.openUrl(RELEASES_URL).catch(() => {});

  let action: React.ReactNode;
  if (available || updating)
    action = (
      <Button variant="primary" size="sm" onClick={() => void install()} loading={updating}>
        {updating ? "正在更新" : "下载并安装"}
      </Button>
    );
  else if (current && channel === "stable")
    // The data may come from a preview build.
    action = (
      <Button size="sm" onClick={() => void setChannel("beta").catch(() => {})} loading={phase.kind === "checking"}>
        检查预览版
      </Button>
    );
  else
    action = (
      <Button variant="primary" size="sm" onClick={() => void check()} loading={phase.kind === "checking"}>
        检查更新
      </Button>
    );

  return (
    <div className="flex w-full flex-col gap-3">
      <div className="flex w-full flex-col gap-3 rounded-xl border border-app-border bg-app-panel px-4 py-3">
        <div className="flex items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-medium">
              {available ? `新版本 ${available.latestVersion}` : "软件更新"}
            </span>
            {status && <span className="truncate text-xs tabular-nums text-app-muted">{status}</span>}
          </div>
          {action}
        </div>
        {phase.kind === "downloading" && <ProgressBar value={downloadPct(phase)} />}
      </div>
      {error && !updating && (
        <Notice tone="danger">
          <div className="flex flex-col items-start gap-1">
            <span>{error}</span>
            <button type="button" onClick={openReleases} className="text-app-accent hover:underline">
              前往下载页
            </button>
          </div>
        </Notice>
      )}
    </div>
  );
}

/** Startup failed (R4.1, ADR-045). The backend has no session, so this
 *  screen only offers what works without one: open the data folder,
 *  restore a backup, retry. */
export function BootErrorScreen() {
  const bootError = useSecurityStore((s) => s.bootError);
  const [showDetail, setShowDetail] = useState(false);
  const [pendingImport, setPendingImport] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const updating = useUpdateStore((s) => s.phase.kind === "downloading" || s.phase.kind === "installing");

  if (!bootError) return null;

  const newer = bootError.kind === "newer_version";

  const relaunch = async () => {
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  };

  const openFolder = () => {
    setError(null);
    void ipc.openPath(bootError.dataDir).catch((e) => setError(errText(e)));
  };

  const pickBackup = async () => {
    setError(null);
    if (!isTauri()) return;
    try {
      const src = await openDialog({
        multiple: false,
        directory: false,
        filters: [{ name: "Trove 备份", extensions: ["trovebackup"] }],
      });
      if (typeof src === "string") setPendingImport(src);
    } catch (e) {
      setError(errText(e));
    }
  };

  const restore = async () => {
    if (!pendingImport) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.importBackup(pendingImport);
      await relaunch();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
      setPendingImport(null);
    }
  };

  return (
    <div className="relative flex h-screen w-screen items-center justify-center bg-app">
      <DragStrip />
      <div className="flex w-full max-w-[440px] animate-pop-in flex-col items-center gap-6 px-6">
        <img src={appIcon} alt="" className="h-16 w-16" draggable={false} />
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="text-lg font-semibold">Trove 无法启动</div>
          <div className="text-sm text-app-secondary [text-wrap:balance]">{SUMMARY[bootError.kind] ?? SUMMARY.other}</div>
        </div>

        {newer ? (
          <>
            <UpdateCard />
            {/* Retrying can't help here: the same build reads the same data. */}
            <div className="-mt-3 flex flex-wrap justify-center gap-1">
              <Button variant="ghost" size="sm" className="text-app-secondary" onClick={openFolder}>
                打开数据文件夹
              </Button>
              <Button variant="ghost" size="sm" className="text-app-secondary" onClick={pickBackup} disabled={busy || updating}>
                从备份恢复…
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={openFolder}>打开数据文件夹</Button>
            <Button onClick={pickBackup} disabled={busy}>
              从备份恢复…
            </Button>
            <Button variant="primary" onClick={() => void relaunch()} disabled={busy}>
              重试
            </Button>
          </div>
        )}

        {error && <Notice tone="danger">{error}</Notice>}

        <div className="flex w-full flex-col items-center gap-2">
          <button
            type="button"
            onClick={() => setShowDetail((v) => !v)}
            className="flex items-center gap-1 text-xs text-app-muted hover:text-app-secondary"
          >
            {showDetail ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            详细信息
          </button>
          {showDetail && (
            <div className="selectable max-h-40 w-full overflow-auto whitespace-pre-wrap break-words rounded-lg bg-app-subtle px-3 py-2 font-mono text-2xs text-app-secondary">
              {bootError.detail}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={pendingImport !== null}
        variant="danger"
        title="从备份恢复"
        message={
          <div className="flex flex-col gap-2">
            <span>将用备份替换当前数据，并重新启动 Trove。现有数据会移到数据文件夹中的 backups 文件夹。</span>
            <span className="selectable break-all font-mono text-xs text-app-muted">{pendingImport}</span>
          </div>
        }
        confirmText="恢复并重启"
        busy={busy}
        onConfirm={restore}
        onCancel={() => setPendingImport(null)}
      />
    </div>
  );
}
