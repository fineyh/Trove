import { Check, Laptop, Plus, Smartphone, Tablet, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ipc from "../../../ipc/client";
import { cn } from "../../../lib/cn";
import { formatListTime } from "../../../lib/datetime";
import { useLibrariesStore } from "../../../stores/libraries";
import { toast } from "../../../stores/toast";
import type { LibraryInfo, PairAddress, PairCode, RemoteStatus } from "../../../types";
import { LibraryAvatar } from "../../library/LibraryAvatar";
import { Button, IconButton } from "../../ui/Button";
import { Segmented } from "../../ui/Segmented";
import { Switch } from "../../ui/Switch";
import { Group, Page, Row } from "../SettingsKit";
import { RemoteArt } from "./RemoteArt";

const TITLE = "移动端访问";

/** Looking at Trove from a phone or tablet (ADR-069): switch it on, choose
 *  what may be seen, scan. */
export function RemotePane() {
  const libraries = useLibrariesStore((s) => s.list);
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [switching, setSwitching] = useState(false);
  /** The code for one more device; the first one's is there by itself. */
  const [adding, setAdding] = useState(false);

  const refresh = useCallback(
    () =>
      ipc
        .remoteStatus()
        .then(setStatus)
        .catch((e) => toast.error("无法读取移动端访问的设置", e)),
    [],
  );

  useEffect(() => {
    void refresh();
    const un = ipc.onRemoteChanged(() => void refresh());
    return () => void un.then((f) => f());
  }, [refresh]);

  // Scanned: the list shows the new device, the code has done its work.
  const devices = status?.devices;
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!devices) return;
    const before = known.current;
    known.current = new Set(devices.map((d) => d.id));
    const added = before && devices.find((d) => !before.has(d.id));
    if (!added) return;
    setAdding(false);
    toast.success(`已添加 ${added.name}`);
  }, [devices]);

  const run = async (what: string, action: () => Promise<void>) => {
    try {
      await action();
    } catch (e) {
      toast.error(what, e);
    }
    await refresh();
  };

  const toggle = async (on: boolean) => {
    setSwitching(true);
    setAdding(false);
    await run(on ? "无法开启移动端访问" : "无法关闭移动端访问", () => ipc.remoteSetEnabled(on));
    setSwitching(false);
  };

  if (!status || !devices) return <Page title={TITLE}>{null}</Page>;
  const { running, spaces } = status;
  const problem = status.enabled ? status.problem : null;
  const ready = running && spaces.length > 0;
  const connecting = ready && (adding || devices.length === 0);

  return (
    <Page title={TITLE}>
      <section className="relative flex h-[148px] overflow-hidden rounded-2xl border border-app-border bg-app-panel">
        <div
          className={cn(
            "absolute inset-0 bg-gradient-to-r from-transparent via-transparent to-app-accent/[0.14] transition-opacity duration-slow",
            !running && "opacity-0",
          )}
        />
        <div className="relative flex min-w-0 flex-1 flex-col justify-between p-5">
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold">在手机和平板上查看</h2>
            <p className={cn("text-sm", problem ? "text-app-danger" : "text-app-secondary")}>
              {problem ?? "用浏览器打开，文件仍留在电脑上"}
            </p>
          </div>
          <label className="flex w-fit cursor-pointer items-center gap-2.5 text-sm font-medium">
            <Switch label={TITLE} checked={running} disabled={switching} onChange={(on) => void toggle(on)} />
            {running ? "已开启" : "已关闭"}
          </label>
        </div>
        <RemoteArt on={running} className="relative mr-5 mt-[14px] h-[120px] w-[225px] shrink-0" />
      </section>

      {running && (
        <section className="flex flex-col gap-2">
          <h2 className="px-1 text-xs font-medium text-app-secondary">可访问的空间</h2>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
            {libraries.map((l) => (
              <SpaceTile
                key={l.id}
                space={l}
                on={spaces.includes(l.id)}
                onChange={(on) => void run("无法保存设置", () => ipc.remoteSetSpace(l.id, on))}
              />
            ))}
          </div>
          {!ready && <p className="px-1 text-xs text-app-muted">选择空间后即可添加设备</p>}
        </section>
      )}

      {connecting && <Connect onClose={adding && devices.length > 0 ? () => setAdding(false) : undefined} />}

      {devices.length > 0 && (
        <Group
          title="已添加的设备"
          action={
            ready && !connecting ? (
              <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setAdding(true)} className="-mr-1 text-app-accent">
                添加设备
              </Button>
            ) : undefined
          }
        >
          {devices.map((d) => {
            const Icon = iconOf(d.name);
            return (
              <Row
                key={d.id}
                leading={
                  <span className="flex h-8 w-8 items-center justify-center rounded-[9px] bg-app-subtle text-app-secondary">
                    <Icon size={17} strokeWidth={1.75} />
                  </span>
                }
                label={d.name}
                description={`上次访问 ${formatListTime(d.lastSeen)}`}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  className="-mr-1.5 text-app-secondary hover:text-app-danger"
                  onClick={() => void run("无法移除", () => ipc.remoteRemoveDevice(d.id))}
                >
                  移除
                </Button>
              </Row>
            );
          })}
        </Group>
      )}

      {running && <p className="-mt-2 px-1 text-xs text-app-muted">仅在 Trove 运行时可用。局域网内的传输未加密。</p>}
    </Page>
  );
}

function iconOf(name: string) {
  if (/iPad|Tab/i.test(name)) return Tablet;
  return name === "Mac" || name === "Windows" ? Laptop : Smartphone;
}

function SpaceTile({ space, on, onChange }: { space: LibraryInfo; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={cn(
        "flex h-[60px] min-w-0 items-center gap-3 rounded-xl border px-3 text-left transition-colors duration-fast",
        on
          ? "border-app-accent/60 bg-app-accent/[0.07] dark:bg-app-accent/[0.12]"
          : "border-app-border bg-app-panel hover:border-app-muted/50",
      )}
    >
      <LibraryAvatar name={space.name} icon={space.icon} color={space.color} size={32} locked={!space.unlocked} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">{space.name}</span>
        {space.encrypted && <span className="truncate text-xs text-app-muted">锁定时不可访问</span>}
      </span>
      <span
        className={cn(
          "flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full transition-colors duration-fast",
          on ? "bg-app-accent text-app-on-accent" : "border-[1.5px] border-app-border",
        )}
      >
        {on && <Check size={12} strokeWidth={3} />}
      </span>
    </button>
  );
}

/** The QR, replaced before it runs out and whenever a device has used it. */
function Connect({ onClose }: { onClose?: () => void }) {
  const [code, setCode] = useState<PairCode | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const timer = useRef(0);

  useEffect(() => {
    let gone = false;
    const renew = async () => {
      window.clearTimeout(timer.current);
      try {
        const next = await ipc.remotePairCode();
        if (gone) return;
        setCode(next);
        // Without a network, look again soon.
        const wait = next.addresses.length === 0 ? 5_000 : next.expiresInMs - 15_000;
        timer.current = window.setTimeout(() => void renew(), wait);
      } catch (e) {
        if (!gone) toast.error("无法生成二维码", e);
      }
    };
    void renew();
    const un = ipc.onRemoteChanged(() => void renew());
    return () => {
      gone = true;
      window.clearTimeout(timer.current);
      void un.then((f) => f());
      void ipc.remoteClearCode();
    };
  }, []);

  const address = code ? (code.addresses.find((a) => a.url === picked) ?? code.addresses[0]) : undefined;
  return (
    <section className="relative flex min-h-[200px] items-center gap-6 rounded-2xl border border-app-border bg-app-panel p-5">
      {address ? (
        <Qr {...address} />
      ) : (
        <div className="flex h-[160px] w-[160px] shrink-0 items-center justify-center rounded-xl bg-app-subtle text-xs text-app-muted">
          {code && "未连接网络"}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-semibold">扫码连接</h2>
          <p className="text-sm text-app-secondary">
            {address?.tailscale ? "设备需登录同一 Tailscale 网络" : "设备与电脑需连接同一 Wi-Fi，推荐 5 GHz 频段"}
          </p>
        </div>
        {code && code.addresses.length > 1 && address && (
          <Segmented
            value={address.url}
            onChange={setPicked}
            options={code.addresses.map((a) => ({ value: a.url, label: labelOf(a, code.addresses) }))}
          />
        )}
        {address && (
          <span className="max-w-full select-text truncate rounded-lg bg-app-subtle px-2.5 py-1.5 text-xs tabular-nums text-app-secondary">
            {address.url}
          </span>
        )}
        <p className="text-xs text-app-muted">无法连接时，请在 Windows 防火墙中允许 Trove</p>
      </div>
      {onClose && <IconButton label="收起" noTip size="sm" icon={<X size={14} />} onClick={onClose} className="absolute right-2.5 top-2.5" />}
    </section>
  );
}

/** Only a computer in several networks needs their addresses to tell them apart. */
function labelOf(a: PairAddress, all: PairAddress[]): string {
  if (a.tailscale) return "Tailscale";
  return all.filter((x) => !x.tailscale).length > 1 ? new URL(a.url).hostname : "局域网";
}

/** Always dark on white: cameras may not read it the other way round. */
function Qr({ size, cells }: Pick<PairAddress, "size" | "cells">) {
  const path = useMemo(() => {
    let d = "";
    for (let i = 0; i < cells.length; i++) if (cells[i] === "1") d += `M${i % size} ${Math.floor(i / size)}h1v1h-1z`;
    return d;
  }, [size, cells]);
  return (
    <svg
      role="img"
      aria-label="二维码"
      viewBox={`-3 -3 ${size + 6} ${size + 6}`}
      shapeRendering="crispEdges"
      className="h-[160px] w-[160px] shrink-0 rounded-xl bg-white ring-1 ring-app-border"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
