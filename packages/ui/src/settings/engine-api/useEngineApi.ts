import { useCallback, useEffect, useRef, useState } from "react";
import type { IProviderSettingsService } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import {
  orvletEngineApiKeySchema,
  orvletEngineApiSnapshotSchema,
  type OrvletEngineApiRunning,
  type OrvletEngineApiSnapshot,
} from "@orvlet/shared/orvlet-engine-api";

type Service = Pick<IProviderSettingsService, "getOrvletEngineApiSnapshot" | "revealOrvletEngineApiKey"> & Partial<Pick<IProviderSettingsService, "rotateOrvletEngineApiKey">>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useEngineApi(service: Service, platform: Pick<IPlatformService, "writeClipboardText">) {
  const [view, setView] = useState<OrvletEngineApiSnapshot>();
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const latest = useRef(service);
  latest.current = service;
  const generation = useRef(0);
  const actionToken = useRef<object | undefined>(undefined);
  const pendingRead = useRef<{ own: number; promise: Promise<OrvletEngineApiSnapshot> } | undefined>(undefined);
  const rotating = useRef(false);
  const currentView = useRef<OrvletEngineApiSnapshot | undefined>(undefined);
  const current = useCallback((own: number) => generation.current === own && latest.current === service && document.visibilityState !== "hidden", [service]);

  const commit = useCallback((snapshot: OrvletEngineApiSnapshot) => {
    const previous = currentView.current;
    if (snapshot.process !== "running" || previous?.process !== "running" || snapshot.epoch !== previous.epoch) {
      actionToken.current = undefined; setBusy(false); setSecret(null); setCopied(null);
    }
    currentView.current = snapshot;
    setView(snapshot);
  }, []);
  const fail = useCallback((failure: unknown, own: number) => {
    if (!current(own)) return;
    generation.current++;
    actionToken.current = undefined; setBusy(false);
    currentView.current = undefined; setView(undefined); setSecret(null); setCopied(null);
    setError(message(failure));
  }, [current]);
  const read = useCallback((own: number): Promise<OrvletEngineApiSnapshot> => {
    if (!current(own)) return Promise.reject(new Error("The Engine API page is no longer current."));
    if (rotating.current && currentView.current) return Promise.resolve(currentView.current);
    if (pendingRead.current?.own === own) return pendingRead.current.promise;
    const promise = (async () => {
      const snapshot = orvletEngineApiSnapshotSchema.parse(await service.getOrvletEngineApiSnapshot());
      if (!current(own)) throw new Error("The Engine API page is no longer current.");
      commit(snapshot);
      return snapshot;
    })();
    const pending = { own, promise };
    pendingRead.current = pending;
    void promise.finally(() => { if (pendingRead.current === pending) pendingRead.current = undefined; }).catch(() => {});
    return promise;
  }, [service, current, commit]);

  useEffect(() => {
    const changed = () => {
      if (document.visibilityState === "hidden") {
        generation.current++; actionToken.current = undefined; currentView.current = undefined;
        setSecret(null); setView(undefined); setCopied(null); setBusy(false);
      }
      setVisible(document.visibilityState !== "hidden");
    };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  useEffect(() => {
    const own = ++generation.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        await read(own);
        if (current(own)) timer = setTimeout(() => void poll(), 2_000);
      } catch (failure) { fail(failure, own); }
    };
    if (visible && !error) void poll();
    return () => { generation.current++; actionToken.current = undefined; clearTimeout(timer); setSecret(null); setBusy(false); };
  }, [read, current, fail, visible, error]);

  async function verified(expected: OrvletEngineApiRunning, own: number) {
    const snapshot = await read(own);
    if (snapshot.process !== "running" || snapshot.epoch !== expected.epoch || snapshot.origin !== expected.origin)
      throw new Error("The Engine changed. Review the current endpoint before copying or revealing a key.");
    return snapshot;
  }
  async function write(text: string) {
    if (!platform.writeClipboardText) throw new Error("The clipboard is unavailable in this window.");
    await platform.writeClipboardText(text);
  }
  async function action(operation: (snapshot: OrvletEngineApiRunning, own: number) => Promise<void>) {
    const snapshot = currentView.current, own = generation.current;
    if (actionToken.current || snapshot?.process !== "running" || !current(own)) return;
    const token = {};
    actionToken.current = token;
    setBusy(true); setCopied(null);
    try { await operation(snapshot, own); }
    catch (failure) { if (actionToken.current === token) fail(failure, own); }
    finally {
      if (actionToken.current === token) {
        actionToken.current = undefined;
        if (current(own)) setBusy(false);
      }
    }
  }

  return {
    view, error, secret, busy, copied,
    retry: () => setError(null),
    hideKey: () => setSecret(null),
    revealKey: (copy: boolean) => action(async (expected, own) => {
      await verified(expected, own);
      const key = orvletEngineApiKeySchema.parse(await service.revealOrvletEngineApiKey(expected.epoch));
      if (key.epoch !== expected.epoch) throw new Error("The Engine returned a key for another process. Refresh this page.");
      await verified(expected, own);
      if (copy) {
        await write(key.token);
        if (current(own)) setCopied("Key copied");
      } else if (current(own)) setSecret(key.token);
    }),
    rotateKey: (confirmedEpoch: string) => action(async (expected, own) => {
      if (expected.epoch !== confirmedEpoch || !service.rotateOrvletEngineApiKey) {
        throw new Error("Refresh the Engine API page before rotating its key.");
      }
      const wasRevealed = secret !== null;
      setSecret(null);
      // Drain an earlier poll, then suspend new polls until the new epoch is committed.
      await verified(expected, own);
      rotating.current = true;
      try {
        const snapshot = orvletEngineApiSnapshotSchema.parse(await service.rotateOrvletEngineApiKey(expected.epoch));
        if (!current(own)) return;
        if (snapshot.process !== "running" || snapshot.epoch === expected.epoch || snapshot.generation !== expected.generation) {
          throw new Error("Refresh the Engine API page to get the current key.");
        }
        const key = wasRevealed
          ? orvletEngineApiKeySchema.parse(await service.revealOrvletEngineApiKey(snapshot.epoch))
          : null;
        if (!current(own)) return;
        if (key && key.epoch !== snapshot.epoch) throw new Error("Refresh the Engine API page to get the current key.");
        commit(snapshot);
        setSecret(key?.token ?? null);
        setCopied("Loopback key rotated");
      } finally {
        rotating.current = false;
      }
    }),
    copySnippet: (make: (snapshot: OrvletEngineApiRunning) => string) => action(async (expected, own) => {
      const snapshot = await verified(expected, own);
      const text = make(snapshot);
      if (!current(own)) return;
      await write(text);
      if (current(own)) setCopied("Example copied");
    }),
  };
}
