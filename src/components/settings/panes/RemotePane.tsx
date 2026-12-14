import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ipc from "../../../ipc/client";
import { formatListTime } from "../../../lib/datetime";
import { useLibrariesStore } from "../../../stores/libraries";
import { toast } from "../../../stores/toast";
import type { PairAddress, PairCode, RemoteStatus } from "../../../types";
import { LibraryAvatar } from "../../library/LibraryAvatar";
import { Button } from "../../ui/Button";
import { Segmented } from "../../ui/Segmented";
import { Switch } from "../../ui/Switch";
import { Group, Page, Row } from "../SettingsKit";

/** Looking at Trove from a phone (ADR-069). */
export function RemotePane() {
  const libraries = useLibrariesStore((s) => s.list);
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [switching, setSwitching] = useState(false);

  const refresh = useCallback(
    () =>
      ipc
        .remoteStatus()
        .then(setStatus)
        .catch((e) => toast.error("无法读取手机查看的设置", e)),
    [],
  );

  useEffect(() => {
    void refresh();
    const un = ipc.onRemoteChanged(() => void refresh());
    return () => void un.then((f) => f());
  }, [refresh]);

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
    await run(on ? "无法开启手机查看" : "无法关闭手机查看", () => ipc.remoteSetEnabled(on));
    setSwitching(false);
  };

  if (!status) return <Page title="手机查看">{null}</Page>;
  const { running, spaces, devices } = status;

  return (
    <Page title="手机查看">
      <Group footer="仅在 Trove 运行时可用，手机和电脑需在同一 Wi-Fi。局域网内的传输未加密。">
        <Row
          label="手机查看"
          description={
            status.enabled && status.problem ? <span className="text-app-danger">{status.problem}</span> : undefined
          }
        >
          <Switch label="手机查看" checked={running} disabled={switching} onChange={(on) => void toggle(on)} />
        </Row>
      </Group>

      {running && (
        <Group title="可查看的空间" footer={spaces.length === 0 ? "至少打开一个空间才能添加手机" : undefined}>
          {libraries.map((l) => (
            <Row
              key={l.id}
              leading={<LibraryAvatar name={l.name} icon={l.icon} color={l.color} size={28} locked={!l.unlocked} />}
              label={l.name}
              description={l.encrypted ? "锁定时手机无法查看" : undefined}
            >
              <Switch
                label={l.name}
                checked={spaces.includes(l.id)}
                onChange={(on) => void run("无法保存设置", () => ipc.remoteSetSpace(l.id, on))}
              />
            </Row>
          ))}
        </Group>
      )}

      {running && spaces.length > 0 && <AddPhone />}

      {devices.length > 0 && (
        <Group title="已添加的手机">
          {devices.map((d) => (
            <Row key={d.id} label={d.name} description={`上次使用 ${formatListTime(d.lastSeen)}`}>
              <Button
                size="sm"
                variant="danger-secondary"
                onClick={() => void run("无法移除", () => ipc.remoteRemoveDevice(d.id))}
              >
                移除
              </Button>
            </Row>
          ))}
        </Group>
      )}
    </Page>
  );
}

/** The QR, replaced before it runs out and whenever a phone has used it. */
function AddPhone() {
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

  if (!code) return null;
  const address = code.addresses.find((a) => a.url === picked) ?? code.addresses[0];
  return (
    <Group title="添加手机" footer="无法连接时，请在 Windows 防火墙中允许 Trove">
      {address ? (
        <div className="flex items-center gap-6 p-4">
          <Qr {...address} />
          <div className="flex min-w-0 flex-col items-start gap-3">
            <span className="text-sm">用手机相机扫描</span>
            {code.addresses.length > 1 && (
              <Segmented
                value={address.url}
                onChange={setPicked}
                options={code.addresses.map((a) => ({ value: a.url, label: a.tailscale ? "Tailscale" : hostOf(a.url) }))}
              />
            )}
            <span className="select-text text-xs text-app-muted">{address.url}</span>
          </div>
        </div>
      ) : (
        <Row label="电脑未连接网络" />
      )}
    </Group>
  );
}

const hostOf = (url: string) => new URL(url).hostname;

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
      viewBox={`-4 -4 ${size + 8} ${size + 8}`}
      shapeRendering="crispEdges"
      className="h-[180px] w-[180px] shrink-0 rounded-lg bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
