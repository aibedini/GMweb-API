import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Card, useMediaQuery } from "@heroui/react";
import { syncVisibleInbox, loadContactsOnDemand, listRecentEvents, listAggregateEventsPage, listContacts, listConversations, listChangedConversationHeads, getCursor, getBrowserSyncStatus, resetLocal, subscribeSyncAvailable, subscribeKeyMaintenance, type BrowserSyncStatus, type StoredContact, type StoredEvent } from "../lib/sync";
import { messagesForAggregate, reconcileConversationHead, type ConversationProjection } from "../lib/inbox";
import { createCommand, fetchCommand, fetchLinkedDeviceStatus, fetchLinkedSessions, fetchPrimaryCommandKey, fetchPrimaryTelemetry, fetchTrustSnapshot, health, CommandKeyError, type DeviceTelemetry, type EncryptedCommandType, type LinkedBrowserSession, type LinkedDeviceStatus, type PrimaryCommandKey, type TrustSnapshot } from "../lib/api";
import { encryptCommand, CommandCryptoError } from "../lib/commandCrypto";
import { getStoredDeviceIdentity, wipeDeviceKeys } from "../lib/deviceKeys";
import { clearPendingSend, loadPendingSends, savePendingSend, type PendingEncryptedSend } from "../lib/commandOutbox";
import { completeLinkedSession } from "../lib/pairing";
import { watchLinkStatus } from "../lib/linkProbe";
import { PairingScreen } from "../screens/PairingScreen";
import { PWA_BUILD_VERSION, loadedScriptFile } from "../lib/buildInfo";
import { collectWebDiagnostics, type WebDiagnosticReport } from "../lib/diagnostics";
import { MessageComposer } from "./MessageComposer";
import { applyReadConfirmation, contactTitle, phoneKey } from "../lib/inboxActions";
import { senderSearchText } from "../lib/senderIdentity";
import { resolveSendStatus, detectSendDivergence, diagnosticHash, findSendEvidence, type SendCorrelation } from "../lib/sendEvidence";
import { defaultModeFreshnessNotice, deriveSendReadiness, sendBlocked, sendReadinessNotice, simListIsHistorical } from "../lib/sendReadiness";
import { supportsPreferredSim } from "../lib/simRefresh";
import { markBrowserProjected, markBrowserRendered } from "../lib/sync/live-invalidation";
import { mergeThreadEvents, assertHistoryProgress, assertHistoryMergeProgress } from "../lib/threadHistory";
import {
  EMPTY_HISTORY_TRACE, IDLE_HISTORY, canLoadOlder, describeHistory, historyErrorMessage,
  isValidCursor, pagingFailed, pagingFromPage, pagingLoading, showLoadOlder,
  type HistoryPagingState, type HistoryTrace,
} from "../lib/threadPaging";
import { selectSmsSim, resolveSimRouting } from "../lib/simSelection";
import { describeSimTelemetry } from "../lib/simTelemetry";
import { authoritativePhonePresence, authoritativeTelemetryFreshness } from "../lib/deviceState";
import {
  IDLE_SIM_REFRESH, REFRESH_COMMAND_TYPE, REFRESH_TIMEOUT_MS, TELEMETRY_POLL_INTERVAL_MS,
  TELEMETRY_POLL_TIMEOUT_MS, planSimRefresh, refreshFailureForCommand, simRefreshCopy,
  simRefreshInFlight, telemetryAdvanced, type SimRefreshState,
} from "../lib/simRefresh";
import {
  IDLE_READ, readFailureCode, readStateForCommand, readStateKey, readSyncLabel, readSyncRetryable,
  readSyncTone, shouldAutoRead, type ReadSyncState,
} from "../lib/readSync";
import { androidError } from "../../../shared/smsStatus";

import { AppShell } from "./components/AppShell";
import { AppSidebar } from "./components/AppSidebar";
import { AppTopbar } from "./components/AppTopbar";
import { MobileBottomNav } from "./components/MobileBottomNav";
import { ConversationPane } from "./components/ConversationPane";
import { ConversationDetails } from "./components/ConversationDetails";
import { ConversationDetailsDrawer } from "./components/ConversationDetailsDrawer";
import { DeliveryDetailsDrawer } from "./components/DeliveryDetailsDrawer";
import { LinkedBrowsersDrawer } from "./components/LinkedBrowsersDrawer";
import { NewMessageView } from "./components/NewMessageView";
import { ThreadHeader } from "./components/ThreadHeader";
import { ThreadPane } from "./components/ThreadPane";
import { ThreadPlaceholder } from "./components/ThreadEmptyState";
import { SyncAlerts } from "./components/SyncAlerts";
import { DESTINATION_TITLES } from "./components/destinations";
import { withDaySeparators } from "./components/format";
import type { ConnectionState, ConversationFilter, ThreadItem, ThreadState } from "./components/types";
import { ContactsView } from "./views/ContactsView";
import { DeviceView } from "./views/DeviceView";
import { DiagnosticsView } from "./views/DiagnosticsView";
import { SecurityView } from "./views/SecurityView";
import { SettingsView } from "./views/SettingsView";

type TabKey = "inbox" | "contacts" | "connection" | "security" | "debug" | "settings";

/** Existing projection status mapping — unchanged (§15/§23). */
function messageStatus(status: number): string {
  if (status === 64) return "failed";
  if (status === 32) return "queued";
  if (status === 0) return "delivered";
  return "sent";
}

async function ensurePendingCommandId(pending: PendingEncryptedSend): Promise<string> {
  if (pending.commandId) return pending.commandId;
  const command = await createCommand({ type: "SEND_SMS", payload: pending.payload,
    idempotencyKey: pending.idempotencyKey, targetAgentId: pending.targetAgentId });
  await savePendingSend({ ...pending, commandId: command.commandId });
  return command.commandId;
}

export default function App() {
  const [tab, setTab] = useState<TabKey>("inbox");
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [threadEvents, setThreadEvents] = useState<StoredEvent[]>([]);
  // History paging is ONE value so `hasMore` and its cursor can never drift
  // apart (see lib/threadPaging.ts for the invariant).
  const [history, setHistory] = useState<HistoryPagingState>(IDLE_HISTORY);
  const historyTrace = useRef<HistoryTrace>(EMPTY_HISTORY_TRACE);
  // Counts clicks on a visible Load Older control that could not proceed, so a
  // dead control is observable in diagnostics instead of vanishing silently.
  const LOAD_OLDER_VIOLATIONS = useRef(0);
  const historyLoadingRef = useRef(false);
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const syncError = useRef<string | null>(null);
  const reportSyncError = useCallback((cause: unknown) => {
    const text = cause instanceof Error ? cause.message : String(cause);
    syncError.current = text;
    setError(text);
  }, []);
  const clearSyncError = useCallback(() => {
    const stale = syncError.current;
    syncError.current = null;
    if (stale) setError(current => (current === stale ? null : current));
  }, []);
  const [trust, setTrust] = useState<TrustSnapshot | null>(null);
  const [version, setVersion] = useState("");
  const [online, setOnline] = useState(navigator.onLine);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [linkUnreachable, setLinkUnreachable] = useState(false);
  const [browserDeviceId, setBrowserDeviceId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [readSync, setReadSync] = useState<ReadSyncState>(IDLE_READ);
  const [readRetry, setReadRetry] = useState(0);
  const [readConfirmations, setReadConfirmations] = useState<Record<string, number>>({});
  const [viewedReadThrough, setViewedReadThrough] = useState<Record<string, number>>({});
  const [pageVisible, setPageVisible] = useState(document.visibilityState === "visible");
  const [bootstrapState, setBootstrapState] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<BrowserSyncStatus>(getBrowserSyncStatus());
  const [threadState, setThreadState] = useState<ThreadState>("IDLE");
  const [readyThreadId, setReadyThreadId] = useState<string | null>(null);
  const [threadFirstPageMs, setThreadFirstPageMs] = useState<number | null>(null);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [threadReload, setThreadReload] = useState(0);
  const [webDiagnostics, setWebDiagnostics] = useState<WebDiagnosticReport | null>(null);
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [conversationFilter, setConversationFilter] = useState<ConversationFilter>("all");
  const [composeOpen, setComposeOpen] = useState(false);
  const [recipientSearch, setRecipientSearch] = useState("");
  const [telemetry, setTelemetry] = useState<DeviceTelemetry | null>(null);
  const [deviceStatus, setDeviceStatus] = useState<LinkedDeviceStatus | null>(null);
  const [linkedBrowsers, setLinkedBrowsers] = useState<LinkedBrowserSession[]>([]);
  const [showLinkedBrowsers, setShowLinkedBrowsers] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [deliveryItem, setDeliveryItem] = useState<ThreadItem | null>(null);
  const [contacts, setContacts] = useState<StoredContact[]>([]);
  const [contactSearch, setContactSearch] = useState("");
  const [contactsBusy, setContactsBusy] = useState(false);
  const [contactsProgress, setContactsProgress] = useState(0);
  const [contactsCheckedAt, setContactsCheckedAt] = useState<number | null>(null);
  const [contactsError, setContactsError] = useState<string | null>(null);
  const [visibleContactCount, setVisibleContactCount] = useState(100);
  // PWA projection: paginated conversation read-model (replaces the old
  // listInboxEvents(100) inbox scan).
  const [conversationPage, setConversationPage] = useState<ConversationProjection[]>([]);
  const [selectedConversationCache, setSelectedConversationCache] = useState<ConversationProjection | null>(null);
  const [conversationNext, setConversationNext] = useState<string | { lastAt: number; aggregateId: string } | undefined>();
  const [conversationHasMore, setConversationHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  // The chosen line, as a SELECTION KEY (see `simKey`), not a subscription id.
  //
  // `simRef` is the durable, opaque identity Android can resolve at send time; a subscription id is
  // reassigned when SIMs move and is no longer published by current builds, so it cannot be the key a
  // choice is stored under.
  const [selectedSimKey, setSelectedSimKey] = useState<string | null>(() => {
    const saved = window.localStorage.getItem("gmweb:selected-sms-sim-key");
    return saved && saved.length > 0 ? saved : null;
  });
  const [composeRecipient, setComposeRecipient] = useState("");
  const [commandStatus, setCommandStatus] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [pendingMessage, setPendingMessage] = useState<{ clientMessageId: string; body: string; recipient: string; at: number; failure?: string } | null>(null);
  const sendEvidence = useRef<{ clientMessageId: string; status: string } | null>(null);
  const sendCorrelation = useRef<SendCorrelation | null>(null);
  // Carrier/message evidence for the in-flight send as REACTIVE state. The ref
  // above is not reactive, so a footer that only read it could keep showing the
  // low-truth command view after true delivery evidence had arrived.
  const [evidenceStatus, setEvidenceStatus] = useState<number | null>(null);
  // A preferred-SIM change is PENDING between the user's choice and Android's
  // confirmation. While pending, sending in that conversation is blocked so no
  // message can ever be submitted from the PREVIOUS line.
  //
  // The setter is intentionally NOT taken yet: the SET_CONVERSATION_PREFERRED_SIM
  // command workflow that would drive this transition is NOT implemented, so
  // nothing may pretend a change is pending. The routing guard below already
  // honours the flag the moment that workflow lands.
  const [simPreferencePending] = useState(false);
  // Privacy-safe divergence record: carrier evidence settled while the command
  // lifecycle still claimed the send was queued/in flight.
  const sendDivergenceSeen = useRef<string | null>(null);
  // Safe crypto failure diagnostics (code/stage/format/errorName) — never key
  // material, ciphertext, message body or recipient.
  const cryptoDiagnostic = useRef<string | null>(null);
  // Machine-readable reason for the last encrypted-command failure, set by the
  // canonical prepare helper so every command type reports the same way.
  const commandFailureCode = useRef<string | null>(null);
  const observedSendStatus = (id: string) => sendEvidence.current?.clientMessageId === id ? sendEvidence.current.status : null;
  // Keyed by `conversationId:readThroughSequence`: at most ONE live
  // MARK_THREAD_READ observation per read-through, so switching threads
  // rapidly cannot produce a command storm.
  const readInFlight = useRef(new Set<string>());
  // Durable read commands awaiting phone confirmation, keyed the same way, so
  // a still-pending read can be re-observed on resume instead of being lost.
  const pendingReadCommands = useRef(new Map<string, { commandId: string; state: string }>());
  const contactsLoading = useRef(false);
  const lastThreadSelection = useRef<string | null>(null);
  const recoveringSend = useRef(false);
  const loadingOlderRef = useRef(false);
  const hasLoadedOlderConversations = useRef(false);
  const messageScrollRef = useRef<HTMLDivElement>(null);
  const threadEventsRef = useRef<StoredEvent[]>([]);
  useEffect(() => { threadEventsRef.current = threadEvents; }, [threadEvents]);
  const conversationSearchRef = useRef<HTMLInputElement>(null);
  const scriptFile = useMemo(() => loadedScriptFile(), []);

  // Layout capability only. Visual breakpoints live in CSS (§38) so the shell
  // never depends on a JS breakpoint for correctness.
  const isWideViewport = useMediaQuery("(min-width: 768px)", { defaultValue: true });

  const [simRefresh, setSimRefresh] = useState<SimRefreshState>(IDLE_SIM_REFRESH);

  const refreshTelemetry = () => void fetchPrimaryTelemetry().then(value => {
    setTelemetry(value);
  }).catch(() => setTelemetry(null));

  // Guard against double-click enqueueing two concurrent refresh commands.
  const simRefreshInFlightRef = useRef(false);

  /**
   * "Refresh SIMs" asks the PHONE to re-report device telemetry through the
   * existing durable encrypted command channel, then PROVES the server stored a
   * newer report. Re-reading the telemetry we already have is not a refresh.
   */
  const refreshSims = async () => {
    if (simRefreshInFlightRef.current) return;
    simRefreshInFlightRef.current = true;
    setSimRefresh({ state: "REQUESTING" });
    try {
      // STEP 1/2: authoritative liveness + current telemetry.
      const [status, current] = await Promise.all([
        fetchLinkedDeviceStatus().catch(() => null),
        fetchPrimaryTelemetry().catch(() => null),
      ]);
      if (status) setDeviceStatus(status);
      if (current) setTelemetry(current);

      // STEP 3/4: one testable decision — can the phone receive it, and does
      // it advertise the capability?
      const plan = planSimRefresh(status, current);
      if (plan.action === "OFFLINE") { setSimRefresh({ state: "PHONE_OFFLINE" }); return; }
      if (plan.action === "UNSUPPORTED") { setSimRefresh({ state: "UNSUPPORTED" }); return; }
      if (plan.presence === "STALE") setSimRefresh({ state: "PHONE_STALE" });
      const baselineReceivedAt = plan.baselineReceivedAt;

      // STEP 5: durable encrypted command on the existing channel.
      const command = await submitEncryptedCommand(REFRESH_COMMAND_TYPE, {
        reason: "SIM_REFRESH", requestedAt: Date.now(),
      });
      setSimRefresh({ state: "WAITING_FOR_PHONE", commandId: command.commandId });

      // STEP 6: observe the real lifecycle. CREATE/ACCEPTED/COMPLETED are NOT
      // proof of a refresh on their own.
      const deadline = Date.now() + REFRESH_TIMEOUT_MS;
      let completed = false;
      while (Date.now() < deadline) {
        await new Promise(resolve => window.setTimeout(resolve, 500));
        const view = await fetchCommand(command.commandId);
        const failure = refreshFailureForCommand(view?.state);
        if (failure === "EXPIRED") { setSimRefresh({ state: "TIMED_OUT" }); return; }
        if (failure) {
          setSimRefresh({ state: "COMMAND_FAILED", errorCode: view?.result || view?.state || "FAILED" });
          return;
        }
        if (view?.state === "COMPLETED") { completed = true; break; }
      }
      if (!completed) { setSimRefresh({ state: "TIMED_OUT" }); return; }

      // STEP 7: COMPLETED only means Android says its POST succeeded. Prove a
      // NEW server receipt time actually exists.
      setSimRefresh({ state: "WAITING_FOR_TELEMETRY", commandId: command.commandId, baselineReceivedAt });
      const pollDeadline = Date.now() + TELEMETRY_POLL_TIMEOUT_MS;
      while (Date.now() < pollDeadline) {
        const next = await fetchPrimaryTelemetry().catch(() => null);
        if (telemetryAdvanced(baselineReceivedAt, next)) {
          // STEP 8: only now is this an update.
          setTelemetry(next);
          setSimRefresh({ state: "UPDATED", receivedAt: Number(next?.receivedAt) });
          return;
        }
        await new Promise(resolve => window.setTimeout(resolve, TELEMETRY_POLL_INTERVAL_MS));
      }
      setSimRefresh({ state: "TIMED_OUT" });
    } catch (cause) {
      setSimRefresh({ state: "COMMAND_FAILED", errorCode: readFailureCode(cause) });
    } finally {
      // STEP 9: presence/freshness must be current either way.
      void fetchLinkedDeviceStatus().then(setDeviceStatus).catch(() => {});
      simRefreshInFlightRef.current = false;
    }
  };

  const refresh = async () => {
    const [nextCursor, nextEvents, nextTrust, nextContacts] = await Promise.all([
      getCursor(), listRecentEvents(500), fetchTrustSnapshot(), listContacts(),
    ]);
    setCursor(nextCursor);
    setEvents(nextEvents);
    setTrust(nextTrust);
    setSyncStatus(getBrowserSyncStatus());
    const page = await listConversations({ limit: 100 });
    markBrowserProjected();
    setConversationPage(prev => prev.length > 100
      ? [...new Map([...prev, ...page.items].map(item => [item.aggregateId, item])).values()]
        .sort((a, b) => b.lastAt - a.lastAt || a.aggregateId.localeCompare(b.aggregateId))
      : page.items);
    requestAnimationFrame(() => markBrowserRendered());
    setConversationHasMore(prev => hasLoadedOlderConversations.current ? prev : page.hasMore);
    setConversationNext(prev => hasLoadedOlderConversations.current ? prev : page.next);
    setContacts(nextContacts);
  };

  const refreshCached = async () => {
    const [nextCursor, nextEvents, nextContacts, page] = await Promise.all([
      getCursor(), listRecentEvents(500), listContacts(), listConversations({ limit: 100 }),
    ]);
    setCursor(nextCursor);
    setEvents(nextEvents);
    setContacts(nextContacts);
    setConversationPage(prev => prev.length > 100
      ? [...new Map([...prev, ...page.items].map(item => [item.aggregateId, item])).values()]
        .sort((a, b) => b.lastAt - a.lastAt || a.aggregateId.localeCompare(b.aggregateId))
      : page.items);
    setConversationHasMore(prev => hasLoadedOlderConversations.current ? prev : page.hasMore);
    setConversationNext(prev => hasLoadedOlderConversations.current ? prev : page.next);
  };

  const refreshChanged = async (ids: string[]) => {
    const changed = await listChangedConversationHeads(ids);
    const removed = new Set(changed.removed);
    setConversationPage(previous => {
      const merged = new Map(previous.filter(row => !removed.has(row.aggregateId))
        .map(row => [row.aggregateId, row]));
      for (const row of changed.items) merged.set(row.aggregateId, row);
      return [...merged.values()].sort((a, b) => b.lastAt - a.lastAt || a.aggregateId.localeCompare(b.aggregateId));
    });
    markBrowserProjected();
    requestAnimationFrame(() => markBrowserRendered());
    setSyncStatus(getBrowserSyncStatus());
  };

  const loadOlderConversations = async () => {
    if (!conversationNext || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = await listConversations({ limit: 100, before: conversationNext });
      hasLoadedOlderConversations.current = true;
      setConversationPage(prev => {
        const merged = new Map([...prev, ...page.items].map(item => [item.aggregateId, item]));
        return [...merged.values()].sort((a, b) => b.lastAt - a.lastAt || a.aggregateId.localeCompare(b.aggregateId));
      });
      setConversationHasMore(page.hasMore);
      setConversationNext(page.next);
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  };

  const refreshContacts = async () => {
    if (contactsLoading.current || !capabilities.includes("CONTACTS_READ")) return;
    contactsLoading.current = true;
    setContactsBusy(true);
    setContactsError(null);
    setContactsProgress(0);
    try {
      await loadContactsOnDemand(setContactsProgress);
      setContacts(await listContacts());
      setContactsCheckedAt(Date.now());
    } catch (cause) {
      setContactsError(cause instanceof Error ? cause.message : String(cause));
    } finally { contactsLoading.current = false; setContactsBusy(false); }
  };

  useEffect(() => {
    // A late failure must not overwrite a version a later request already read.
    const loadVersion = () => void health().then((value) => setVersion(value.version))
      .catch(() => setVersion(current => current || "unreachable"));
    loadVersion();
    return watchLinkStatus({
      onUnreachable: () => setLinkUnreachable(true),
      onAnswer: (session, retried) => {
        setAuthed(session.authenticated);
        setCapabilities(session.capabilities || []);
        setBrowserDeviceId(session.deviceId || null);
        if (retried) loadVersion();
      },
    });
  }, []);

  useEffect(() => {
    if (!authed) return;
    setBootstrapState("BOOTSTRAPPING_SYNC");
    const authConfirmedAt = performance.now();
    void refreshCached()
      .then(() => {
        setBootstrapState("FIRST_PAINT_READY");
        performance.mark("gmweb-auth-to-cached-paint");
        console.info(`web_warm_start authToCachedPaintMs=${Math.round(performance.now() - authConfirmedAt)}`);
        return syncVisibleInbox();
      })
      .then(refresh)
      .then(() => {
        setSyncStatus(getBrowserSyncStatus());
        setBootstrapState(getBrowserSyncStatus().state === "UP_TO_DATE" ? "UP_TO_DATE" : "DEGRADED");
      })
      .catch(cause => {
        setBootstrapState("FAILED");
        setSyncStatus(getBrowserSyncStatus());
        reportSyncError(cause);
      });
    refreshTelemetry();
    const telemetryTimer = window.setInterval(refreshTelemetry, 60_000);
    // Presence transitions on a 90s/180s scale, so a 20s poll is responsive
    // without hammering the API.
    const refreshDeviceStatus = () => void fetchLinkedDeviceStatus().then(setDeviceStatus).catch(() => {});
    refreshDeviceStatus();
    const deviceStatusTimer = window.setInterval(refreshDeviceStatus, 20_000);
    const refreshLinkedBrowsers = () => void fetchLinkedSessions().then(setLinkedBrowsers).catch(() => setLinkedBrowsers([]));
    refreshLinkedBrowsers();
    const linkedBrowsersTimer = window.setInterval(refreshLinkedBrowsers, 60_000);
    const refreshVisible = () => void syncVisibleInbox().then(changed => {
      setSyncStatus(getBrowserSyncStatus());
      clearSyncError();
      if (changed) { setApplied(changed); setThreadReload(value => value + 1); void refresh(); }
    }).catch(cause => {
      setSyncStatus(getBrowserSyncStatus());
      reportSyncError(cause);
    });
    const visibleTimer = window.setInterval(refreshVisible, 30_000);
    const unsubscribe = subscribeSyncAvailable((count, ids) => {
      setApplied(count);
      setSyncStatus(getBrowserSyncStatus());
      setThreadReload(value => value + 1);
      void (ids?.length ? refreshChanged(ids) : refresh());
      void refreshContacts();
    }, () => {
      setAuthed(false);
      setEvents([]);
      setSelected(null);
      void resetLocal();
    }, cause => {
      setSyncStatus(getBrowserSyncStatus());
      reportSyncError(cause);
    }, syncVisibleInbox);
    const unsubscribeKeys = subscribeKeyMaintenance(() => {
      setSyncStatus(getBrowserSyncStatus());
      setThreadReload(value => value + 1);
      void refresh();
      void refreshContacts();
    });
    return () => { window.clearInterval(telemetryTimer); window.clearInterval(deviceStatusTimer); window.clearInterval(linkedBrowsersTimer); window.clearInterval(visibleTimer); unsubscribe(); unsubscribeKeys(); };
  }, [authed]);

  useEffect(() => {
    if (!authed || !capabilities.includes("CONTACTS_READ")) return;
    void refreshContacts();
  }, [authed, capabilities, tab]);

  useEffect(() => {
    const visible = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, []);

  // §31: Ctrl/Cmd+K focuses conversation search. Never hijacks a text field,
  // textarea, select or contenteditable region.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(event.ctrlKey || event.metaKey)) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) return;
      if (tab !== "inbox") return;
      event.preventDefault();
      conversationSearchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tab]);

  const contactNames = useMemo(() => new Map(contacts.map(contact => [phoneKey(contact.normalizedPhone), contact.displayName])), [contacts]);
  const conversations = useMemo(() => reconcileConversationHead(conversationPage, selected,
    selected ? messagesForAggregate(threadEvents, selected).at(-1) : undefined)
      .map(row => contactTitle(applyReadConfirmation(row, Math.max(readConfirmations[row.aggregateId] ?? -1,
        viewedReadThrough[row.aggregateId] ?? -1)), contactNames)),
    [conversationPage, selected, threadEvents, contactNames, readConfirmations, viewedReadThrough]);
  const filteredContacts = useMemo(() => {
    const query = contactSearch.trim().toLocaleLowerCase();
    return query ? contacts.filter(contact => `${contact.displayName}\n${contact.normalizedPhone}`.toLocaleLowerCase().includes(query)) : contacts;
  }, [contacts, contactSearch]);
  const recipientMatches = useMemo(() => {
    const query = recipientSearch.trim().toLocaleLowerCase();
    if (!query) return contacts.slice(0, 30);
    return contacts.filter(contact => `${contact.displayName}\n${contact.normalizedPhone}`.toLocaleLowerCase().includes(query)).slice(0, 30);
  }, [contacts, recipientSearch]);
  const selectRecipient = (phone: string) => {
    setComposeRecipient(phone);
    const matching = conversations.find(item => item.subtitle === phone || item.title === phone);
    setSelected(matching?.aggregateId ?? null);
    if (matching) setSelectedConversationCache(matching);
    setComposeOpen(false);
    setRecipientSearch("");
    setTab("inbox");
  };
  const unreadTotal = useMemo(() => conversations.reduce((sum, item) => sum + item.unreadCount, 0), [conversations]);
  const filteredConversations = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    const base = conversationFilter === "unread"
      ? conversations.filter(item => item.unreadCount > 0)
      : conversations;
    if (!query) return base;
    // Search must find branded senders. The conversation title may be a contact
    // name or a placeholder, so the RAW sender address is searched too:
    // "parsian" / "PARSIANBANK" / "Resalat" / "Ssh3" must all match.
    return base.filter((item) => [...senderSearchText(item.subtitle || item.title),
      ...`${item.title}\n${item.preview}`.toLocaleLowerCase()].join("\n").includes(query));
  }, [conversations, search, conversationFilter]);

  useEffect(() => {
    if (isWideViewport && !selected && !composeRecipient && !composeOpen && conversations[0]) setSelected(conversations[0].aggregateId);
  }, [conversations, selected, composeRecipient, composeOpen, isWideViewport]);

  const selectedConversation = conversations.find((item) => item.aggregateId === selected) ||
    (selectedConversationCache?.aggregateId === selected ? contactTitle(selectedConversationCache, contactNames) : null);
  const rawSelectedConversation = conversationPage.find(row => row.aggregateId === selected) ||
    (selectedConversationCache?.aggregateId === selected ? selectedConversationCache : null);
  const needsPhoneRead = Boolean(selectedConversation && rawSelectedConversation && !rawSelectedConversation.read &&
    (readConfirmations[selectedConversation.aggregateId] ?? -1) < selectedConversation.lastSequence);
  useEffect(() => {
    const changed = () => setOnline(navigator.onLine);
    window.addEventListener("online", changed);
    window.addEventListener("offline", changed);
    return () => {
      window.removeEventListener("online", changed);
      window.removeEventListener("offline", changed);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setThreadError(null);
    if (lastThreadSelection.current !== selected) {
      setHistory(IDLE_HISTORY);
      historyTrace.current = EMPTY_HISTORY_TRACE;
    }
    if (!selected || !authed) {
      lastThreadSelection.current = null;
      setThreadEvents([]);
      setHistory(IDLE_HISTORY);
      setThreadState("IDLE");
      return () => { cancelled = true; };
    }
    const sameThread = lastThreadSelection.current === selected;
    lastThreadSelection.current = selected;
    if (!sameThread) { setThreadEvents([]); setThreadState("LOADING"); }
    const startedAt = performance.now();
    void listAggregateEventsPage(selected, { limit: 10 }).then(page => {
      if (cancelled) return;
      setReadyThreadId(selected);
      setThreadFirstPageMs(Math.round(performance.now() - startedAt));
      // A refresh of the open thread MERGES the newest page: replacing it with
      // only the latest page dropped loaded history and re-laid-out the whole
      // list on every read-status event, which made the view jump. Without
      // overlap there may be a gap, so that case still starts over.
      const known = new Set(threadEventsRef.current.map(event => event.eventId));
      const overlaps = !page.hasMore || page.items.some(event => known.has(event.eventId));
      if (sameThread && overlaps) {
        // Merging newer arrivals must NOT rewind the user's deep history
        // cursor, but the invariant still has to hold afterwards.
        setThreadEvents(previous => mergeThreadEvents(previous, page.items));
        setHistory(previous => (!previous.hasMore || isValidCursor(previous.next)
          ? previous
          : pagingFromPage({ hasMore: false })));
      } else {
        setThreadEvents(page.items);
        // One atomic derivation for the whole (hasMore, next) pair.
        setHistory(pagingFromPage(page));
      }
      const rawMessages = page.items.filter(event => event.type === "MESSAGE_CREATED" || event.type === "MESSAGE_UPDATED");
      const readable = messagesForAggregate(page.items, selected);
      if (readable.length > 0) setThreadState("READY");
      else if (rawMessages.some(event => event.decryption?.state === "locked")) setThreadState("LOCKED");
      else if (rawMessages.some(event => event.decryption?.state === "invalid")) {
        setThreadState("FAILED");
        setThreadError("Message decryption failed");
      } else setThreadState("EMPTY");
    }).catch(cause => {
      if (cancelled) return;
      setThreadFirstPageMs(Math.round(performance.now() - startedAt));
      setThreadState("FAILED");
      setThreadError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { cancelled = true; };
  }, [selected, events, authed, threadReload]);
  const loadOlderThread = async () => {
    const cursor = history.next;
    // A VISIBLE control must never be a silent no-op. If the button rendered but
    // the handler cannot proceed, record which predicate failed and surface it
    // instead of returning with no feedback at all.
    const guardFailure = !selected ? "no_selection"
      : !canLoadOlder(history, threadState) ? (history.loading ? "already_loading" : "not_actionable")
        : !isValidCursor(cursor) ? "cursor_invalid"
          : historyLoadingRef.current ? "ref_locked" : null;
    if (guardFailure) {
      LOAD_OLDER_VIOLATIONS.current += 1;
      historyTrace.current = { ...historyTrace.current, lastRequestAt: Date.now(),
        lastReturnedCount: 0, lastNextCursorChanged: false };
      setHistory(previous => pagingFailed(previous, `LOAD_OLDER_INVARIANT_VIOLATION:${guardFailure}`));
      return;
    }
    historyLoadingRef.current = true;
    setHistory(pagingLoading);
    try {
      // The guard above already returned unless BOTH are usable, so these are
      // narrowed here for the type system without a second runtime check.
      const conversationId = selected!;
      const requestedCursor = cursor!;
      const page = await listAggregateEventsPage(conversationId, {
        limit: 20,
        ...(typeof requestedCursor === "string" ? { beforeState: requestedCursor } : { beforeSequence: requestedCursor }),
      });
      if (page.items.some(event => event.decryption?.state === "invalid")) throw new Error("DECRYPTION_FAILED");
      assertHistoryProgress(requestedCursor, page);
      // Prove progress by the MERGE, not by the cursor. A duplicate-only page
      // advanced the cursor while adding nothing, which rendered as a dead
      // button. Compute the merge first so it can be asserted.
      const merged = mergeThreadEvents(threadEvents, page.items);
      const mergedNewCount = merged.length - threadEvents.length;
      assertHistoryMergeProgress(requestedCursor, page, mergedNewCount);
      // ThreadPane keeps the reader's place across the prepend.
      setThreadEvents(merged);
      historyTrace.current = {
        lastRequestAt: Date.now(),
        lastReturnedCount: page.items.length,
        lastNextCursorChanged: page.next !== requestedCursor,
      };
      setHistory(pagingFromPage(page));
    } catch (cause) {
      historyTrace.current = {
        ...historyTrace.current, lastRequestAt: Date.now(), lastReturnedCount: 0, lastNextCursorChanged: false,
      };
      setHistory(previous => pagingFailed(previous, cause instanceof Error ? cause.message : "HISTORY_PAGE_FAILED"));
    } finally { historyLoadingRef.current = false; }
  };
  const messages = useMemo(() => selected ? messagesForAggregate(threadEvents, selected) : [], [threadEvents, selected]);
  const selectedRecipient = composeRecipient || messages.map(item => item.payload.address).find(Boolean);
  /**
   * The Android Telephony thread id for the OPEN conversation, taken from the
   * decrypted payloads Android already publishes (`GatewayEventFactory` emits
   * `androidThreadId` whenever it is > 0).
   *
   * WHY THIS IS SENT WITH SEND_SMS: Android's `SmsSender.chooseSim()` returns
   * `UseRequestOrDefault` when `threadId <= 0`, which BYPASSES the conversation's
   * sticky preferred-SIM check entirely. Because GMweb never sent
   * `androidThreadId`, every web-originated send took that bypass, so the
   * per-conversation preference was never enforced. Supplying the decrypted id
   * is what lets Android apply the preference it already stores.
   *
   * Never guessed: an absent value stays absent and Android behaves as before.
   */
  const selectedAndroidThreadId = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const value = messages[index]?.payload?.androidThreadId;
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    }
    const projected = selectedConversationCache?.aggregateId === selected
      ? selectedConversationCache?.androidThreadId : undefined;
    return typeof projected === "number" && Number.isSafeInteger(projected) && projected > 0
      ? projected : null;
  }, [messages, selectedConversationCache, selected]);
  const activeSims = telemetry?.smsSubscriptions?.items.filter(sim => sim.isActive && sim.sendCapable !== false) ?? [];
  // DISPLAY vs COMMAND: `chosenSim` is only ever for rendering. The command
  // subscription is derived separately so a display fallback can never silently
  // change what the phone is told to do.
  //
  // SIM ROUTING PRECEDENCE: a conversation with an Android-confirmed preferred
  // SIM sends from THAT line. The composer's global selection (and localStorage)
  // applies only where the conversation has no preference, so new-message
  // behaviour is unchanged and no conversation can be silently misrouted.
  const selectedPreferredRef = selectedConversationCache?.aggregateId === selected
    ? selectedConversationCache?.preferredSim?.simRef ?? null
    : null;
  const simRouting = resolveSimRouting({
    sims: telemetry?.smsSubscriptions?.items ?? [],
    conversationPreferredRef: selectedPreferredRef,
    // A change is only ever pending once the command workflow exists; today the
    // flag is driven by that state and defaults to false.
    preferencePending: simPreferencePending,
    composerKey: selectedSimKey,
  });
  const displayResolvedSim = simRouting.sim ?? selectSmsSim(activeSims, selectedSimKey);
  /**
   * The canonical selection key implied by the routing decision. Display,
   * readiness, the disabled Send state and the command payload all derive from
   * this single value, so they cannot contradict one another.
   */
  const canonicalSimKey: string | null = simRouting.commandTarget === null
    ? null
    : "simRef" in simRouting.commandTarget
      ? `ref:${simRouting.commandTarget.simRef}`
      : `sub:${simRouting.commandTarget.subscriptionId}`;
  const chooseSim = (choice: { simRef: string } | { subscriptionId: number } | null) => {
    // Store the choice as a KEY so a reload restores the same physical line rather than a number that
    // may since have been reassigned to a different card.
    const key = choice === null
      ? null
      : "simRef" in choice ? `ref:${choice.simRef}` : `sub:${choice.subscriptionId}`;
    setSelectedSimKey(key);
    if (key === null) window.localStorage.removeItem("gmweb:selected-sms-sim-key");
    else window.localStorage.setItem("gmweb:selected-sms-sim-key", key);
  };

  useEffect(() => {
    const correlation = sendCorrelation.current;
    const clientId = correlation?.clientMessageId;
    const matched = findSendEvidence(messages, correlation);
    if (clientId && matched) {
      const status = messageStatus(matched.payload.status);
      sendEvidence.current = { clientMessageId: clientId, status };
      // Carrier evidence is delivery truth and must be reactive, not only a ref,
      // so the footer re-renders the moment evidence lands.
      setEvidenceStatus(matched.payload.status ?? null);
      setCommandStatus(status);
      if (pendingMessage) setPendingMessage(null);
    }
  }, [messages, pendingMessage]);

  /**
   * THE canonical encrypted-command preparation.
   *
   * Every encrypted command type — SEND_SMS, MARK_THREAD_READ,
   * REFRESH_DEVICE_TELEMETRY — MUST go through this. Having SEND_SMS encrypt
   * separately (and forget to pass `encryptionPublicKeyFormat`) created two
   * crypto contracts; the READ and REFRESH paths only worked by lucky
   * format sniffing. One helper, one contract.
   *
   * Records a SAFE diagnostic (command type, stage, code) and the failure code
   * so the caller can surface a precise reason without duplicating this logic.
   */
  const prepareEncryptedCommand = async (
    type: EncryptedCommandType,
    payload: Record<string, unknown>,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<{ idempotencyKey: string; targetAgentId: string; encrypted: string }> => {
    let target: PrimaryCommandKey;
    try {
      target = await fetchPrimaryCommandKey();
    } catch (cause) {
      const code = cause instanceof CommandKeyError ? cause.code : "COMMAND_KEY_UNAVAILABLE";
      commandFailureCode.current = code;
      cryptoDiagnostic.current = `commandType=${type} stage=FETCH_COMMAND_KEY code=${code}`;
      throw cause;
    }
    // Never encrypt to a stale/absent target agent.
    if (!target.deviceId) {
      commandFailureCode.current = "COMMAND_KEY_UNAVAILABLE";
      cryptoDiagnostic.current = `commandType=${type} stage=FETCH_COMMAND_KEY code=COMMAND_KEY_UNAVAILABLE reason=no_device_id`;
      throw new CommandCryptoError({ code: "COMMAND_KEY_UNAVAILABLE", stage: "FETCH_COMMAND_KEY" });
    }
    try {
      const encrypted = await encryptCommand(
        target.encryptionPublicKey, type, idempotencyKey, { type, ...payload },
        target.encryptionPublicKeyFormat,
      );
      return { idempotencyKey, targetAgentId: target.deviceId, encrypted };
    } catch (cause) {
      if (cause instanceof CommandCryptoError) {
        commandFailureCode.current = cause.code;
        cryptoDiagnostic.current = `commandType=${type} ${cause.diagnostics()}`;
      } else {
        commandFailureCode.current = "ENCRYPTION_FAILED";
        cryptoDiagnostic.current = `commandType=${type} stage=ENCRYPT code=ENCRYPTION_FAILED error=${
          cause instanceof Error ? cause.name : "unknown"}`;
      }
      throw cause;
    }
  };

  /** Encrypt + create the durable command in one step (READ, REFRESH). */
  const submitEncryptedCommand = async (type: EncryptedCommandType, payload: Record<string, unknown>) => {
    const prepared = await prepareEncryptedCommand(type, payload);
    try {
      return await createCommand({
        type, payload: prepared.encrypted,
        idempotencyKey: prepared.idempotencyKey, targetAgentId: prepared.targetAgentId,
      });
    } catch (cause) {
      commandFailureCode.current = "COMMAND_CREATE_FAILED";
      throw cause;
    }
  };

  // §12.1: opening an unread conversation clears the Web unread UI FIRST, then
  // the phone is asked to confirm in the background.
  useEffect(() => {
    if (!selectedConversation) { setReadSync(IDLE_READ); return; }
    const { aggregateId, lastSequence } = selectedConversation;
    const confirmedSequence = Math.max(
      readConfirmations[aggregateId] ?? -1,
      viewedReadThrough[aggregateId] ?? -1,
    );
    const key = readStateKey(aggregateId, lastSequence);
    const auto = shouldAutoRead({
      tabActive: tab === "inbox",
      hasSelection: Boolean(selected),
      threadReady: threadState === "READY",
      readyThreadIdMatches: readyThreadId === selected,
      documentVisible: pageVisible,
      canMarkRead: capabilities.includes("MARK_READ"),
      lastSequence,
      confirmedSequence,
      alreadyInFlight: readInFlight.current.has(key),
    });
    if (!auto) {
      // Already read (locally or confirmed) -> reflect the authoritative state
      // instead of leaving a stale "syncing" label behind.
      if (lastSequence <= confirmedSequence && !readInFlight.current.has(key)) {
        setReadSync({ state: "CONFIRMED", sequence: lastSequence });
      }
      return;
    }

    // Optimistic local read-through happens BEFORE any network work, so the
    // badge, the row styling and the global unread total clear immediately.
    setViewedReadThrough(previous => ({
      ...previous, [aggregateId]: Math.max(previous[aggregateId] ?? -1, lastSequence),
    }));
    readInFlight.current.add(key);
    setReadSync({ state: "PREPARING_COMMAND", sequence: lastSequence });

    void (async () => {
      let commandId: string | null = null;
      try {
        const command = await submitEncryptedCommand("MARK_THREAD_READ", { conversationId: aggregateId });
        commandId = command.commandId;
        // Durable on the server: from here on the phone owns confirmation.
        setReadSync(readStateForCommand(command.state, lastSequence, command.commandId));
        // Observe the real lifecycle. A NON-TERMINAL command is never a failure:
        // the command is durable and may complete later, so after the window we
        // simply keep waiting instead of reporting "Read sync failed".
        let observed = command.state;
        for (let i = 0; i < 30; i++) {
          await new Promise(resolve => window.setTimeout(resolve, 1000));
          const view = await fetchCommand(command.commandId);
          if (view?.state) observed = view.state;
          if (observed === "COMPLETED") {
            setReadConfirmations(previous => ({
              ...previous, [aggregateId]: Math.max(previous[aggregateId] ?? -1, lastSequence),
            }));
            readInFlight.current.delete(key);
            pendingReadCommands.current.set(key, { commandId: command.commandId, state: observed });
            setReadSync({ state: "CONFIRMED", sequence: lastSequence });
            return;
          }
          if (observed === "FAILED" || observed === "EXPIRED") break;
          setReadSync(readStateForCommand(observed, lastSequence, command.commandId));
        }
        // Keep the command for resume re-observation; do NOT report failure.
        pendingReadCommands.current.set(key, { commandId: command.commandId, state: observed });
        if (observed === "FAILED" || observed === "EXPIRED") {
          readInFlight.current.delete(key);
          setReadSync(readStateForCommand(observed, lastSequence, command.commandId));
          return;
        }
        setReadSync(readStateForCommand(observed, lastSequence, command.commandId));
      } catch (cause) {
        readInFlight.current.delete(key);
        const errorCode = cause instanceof CommandCryptoError || cause instanceof CommandKeyError
          ? readFailureCode(cause.code)
          : readFailureCode(cause);
        setReadSync({ state: "FAILED", sequence: lastSequence, errorCode, commandId });
      }
    })();
  }, [selected, selectedConversation?.lastSequence, needsPhoneRead, readyThreadId, threadState,
      tab, capabilities, readRetry, pageVisible]);

  const signOut = async () => {
    setSigningOut(true);
    try {
      const response = await fetch("/api/v1/linked-session", { method: "DELETE", credentials: "include" });
      if (!response.ok && response.status !== 401) throw new Error("Could not unlink this browser. Check your connection and retry.");
      setAuthed(false);
      await resetLocal();
      await wipeDeviceKeys();
      window.localStorage.removeItem("gmweb:selected-sms-subscription");
      window.location.reload();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Sign out failed. Retry."); }
    finally { setSigningOut(false); }
  };

  const send = async () => {
    const body = draft;
    if (!body.trim()) { setCommandStatus("EMPTY_BODY"); return; }
    if (!selectedRecipient) { setCommandStatus("NO_RECIPIENT"); return; }
    if (!capabilities.includes("SEND_MESSAGES")) { setCommandStatus("SEND_CAPABILITY_MISSING"); return; }
    // SEND-RACE PROTECTION. If this conversation's preferred SIM cannot be used
    // right now — inactive, unresolvable, or awaiting Android confirmation of a
    // change — the message must NOT be submitted on any other line. Blocking
    // here is what makes "sent from the wrong SIM" unrepresentable, because the
    // command target is derived from the same routing decision.
    if (simRouting.blocked) {
      commandFailureCode.current = `SIM_ROUTING_${simRouting.blocked}`;
      setCommandStatus(`SIM_ROUTING_${simRouting.blocked}`);
      return;
    }
    // Structured readiness owns the gate. The old `simHelp()` string blocked
    // every send on stale telemetry, including PHONE_DEFAULT.
    if (sendBlockedNow) {
      commandFailureCode.current = readiness.state;
      setCommandStatus(readiness.state);
      return;
    }
    if (recoveringSend.current || sending) return;
    recoveringSend.current = true;
    setSending(true);
    const clientMessageId = commandStatus !== "COMPLETED" && !commandStatus?.startsWith("Command completed") &&
      pendingMessage?.body === body && !pendingMessage.failure && pendingMessage.recipient === selectedRecipient
      ? pendingMessage.clientMessageId : crypto.randomUUID();
    setCommandStatus("Preparing send…");
    sendEvidence.current = null;
    setPendingMessage({ clientMessageId, body, recipient: selectedRecipient, at: Date.now() });
    sendCorrelation.current = { clientMessageId, body, startedAt: Date.now() };
    let failureCode = "COMMAND_CREATE_FAILED";
    try {      const identity = await getStoredDeviceIdentity();
      if (!identity) { failureCode = "BROWSER_IDENTITY_UNAVAILABLE"; throw new Error(failureCode); }
      const pendingRows = (await loadPendingSends()).filter(row => row.browserDeviceId === identity.deviceId);
      const existing = pendingRows.find(row =>
        row.clientMessageId === clientMessageId && row.browserDeviceId === identity.deviceId);
      if (!existing && pendingRows.length > 0) {
        setPendingMessage(null);
        setCommandStatus("Previous send pending; waiting for phone");
        return;
      }
      let pending: PendingEncryptedSend | undefined = existing;
      if (!pending) {
        setCommandStatus("Encrypting…");
        // Canonical crypto path — identical to READ and REFRESH.
        const prepared = await prepareEncryptedCommand("SEND_SMS", {
          phone: selectedRecipient, body, clientMessageId,
          // PHONE_DEFAULT omits any routing target entirely so Android resolves the CURRENT default at
          // execution time. An explicit choice sends the opaque `simRef` the phone can resolve against
          // its live inventory; a legacy phone gets its subscription id instead.
          //
          // The target comes from `simRouting` alone — the canonical decision —
          // with NO independent fallback to the global composer key. A fallback
          // here would reintroduce a second source of truth and allow a
          // conversation pinned to SIM A to be sent from another line.
          ...(simRouting.commandTarget ?? {}),
          // Thread identity is what makes Android enforce the conversation's
          // sticky preferred SIM. Omitting it silently disables that check.
          ...(selectedAndroidThreadId ? { androidThreadId: selectedAndroidThreadId } : {}),
        });
        pending = { browserDeviceId: identity.deviceId, clientMessageId,
          idempotencyKey: prepared.idempotencyKey, payload: prepared.encrypted,
          targetAgentId: prepared.targetAgentId, createdAt: Date.now() };
        failureCode = "LOCAL_OUTBOX_FAILED";
        await savePendingSend(pending); // durable encrypted retry identity before HTTP
        setCommandStatus("Queued locally");
      }
      failureCode = "COMMAND_CREATE_FAILED";
      const commandId = await ensurePendingCommandId(pending);
      if (sendCorrelation.current?.clientMessageId === clientMessageId) {
        sendCorrelation.current = { ...sendCorrelation.current, commandId };
      }
      setCommandStatus("Accepted by GMweb; waiting for phone");
      if (!existing) setDraft(current => current === body ? "" : current);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        failureCode = "COMMAND_POLL_FAILED";
        const state = await fetchCommand(commandId);
        setCommandStatus(observedSendStatus(clientMessageId) || (state?.state === "COMPLETED" ? "Command completed; waiting for Android evidence" :
          state?.state === "FAILED" ? (state.result || "COMMAND_FAILED") : state?.state === "EXPIRED" ? "COMMAND_EXPIRED" :
    state?.state === "DELIVERED_TO_AGENT" ? "Pulled by phone" : ["ACCEPTED_BY_AGENT", "EXECUTING"].includes(state?.state || "") ? "Submitting" : "Queued"));
        if (state && ["FAILED", "EXPIRED"].includes(state.state)) {
          if (!existing) setDraft(body);
          setPendingMessage(current => current?.clientMessageId === clientMessageId ? { ...current,
            failure: state.state === "FAILED" ? `Failed · ${androidError(state.result || "Phone did not report a reason")}` : "Request expired; phone outcome unconfirmed" } : current);
          await clearPendingSend(pending.clientMessageId);
          break;
        }
        if (state?.state === "COMPLETED") {
          await clearPendingSend(pending.clientMessageId);
          break;
        }
      }
    } catch {
      // A lost response may follow a committed command. Retain the encrypted
      // envelope and identity so the next retry cannot create a second SMS.
      // The canonical prepare helper records the precise crypto/command reason.
      setCommandStatus(observedSendStatus(clientMessageId) || commandFailureCode.current || failureCode);
    } finally {
      recoveringSend.current = false;
      setSending(false);
    }
  };

  useEffect(() => {
    if (!authed) return;
    let recovering = false;
    const recover = () => void Promise.all([loadPendingSends(), getStoredDeviceIdentity()]).then(async ([pendingRows, identity]) => {
      if (recovering) return;
      recovering = true;
      try {
        for (const pending of pendingRows) {
          if (recoveringSend.current) return;
          if (pending.browserDeviceId !== identity?.deviceId) continue;
          setCommandStatus("Recovering pending send");
          try {
            const commandId = await ensurePendingCommandId(pending);
            if (!sendCorrelation.current || sendCorrelation.current.clientMessageId === pending.clientMessageId) {
              sendCorrelation.current = { ...sendCorrelation.current, clientMessageId: pending.clientMessageId, commandId };
            }
            const state = await fetchCommand(commandId);
          setCommandStatus(observedSendStatus(pending.clientMessageId) || (state?.state === "COMPLETED" ? "Command completed; waiting for Android evidence" :
            state?.state === "FAILED" ? (state.result || "COMMAND_FAILED") : state?.state === "EXPIRED" ? "COMMAND_EXPIRED" :
    state?.state === "DELIVERED_TO_AGENT" ? "Pulled by phone" : ["ACCEPTED_BY_AGENT", "EXECUTING"].includes(state?.state || "") ? "Submitting" : "Queued"));
            if (state && ["COMPLETED", "FAILED", "EXPIRED"].includes(state.state))
              await clearPendingSend(pending.clientMessageId);
          } catch {
            setCommandStatus("Pending send needs retry");
            return;
          }
        }
      } finally { recovering = false; }
    }).catch(() => { recovering = false; setCommandStatus("Pending send needs retry"); });
    recover();
    const timer = window.setInterval(recover, 30_000);
    return () => window.clearInterval(timer);
  }, [authed]);

  const pull = async () => {
    setBusy(true);
    setError(null);
    try {
      const count = await syncVisibleInbox();
      setApplied(count);
      setThreadReload(value => value + 1);
      if (tab === "contacts") await refreshContacts();
      await refresh();
      setSyncStatus(getBrowserSyncStatus());
    } catch (cause) {
      reportSyncError(cause);
      setSyncStatus(getBrowserSyncStatus());
    } finally {
      setBusy(false);
    }
  };

  const runDiagnostics = async () => {
    setDiagnosticsBusy(true);
    try {
      setWebDiagnostics(await collectWebDiagnostics(selected ? {
        aggregateId: selected,
        events: threadEvents,
        state: threadState,
        firstPageDurationMs: threadFirstPageMs,
        lastPageError: history.error || threadError,
        // §32: enough to tell "no deeper history on the phone" apart from
        // "the client lost its cursor" in the field.
        history: describeHistory(history, historyTrace.current),
      } : undefined, {
        phonePresence,
        phoneTelemetryAgeMs: telemetry?.receivedAt == null ? null : Math.max(0, Date.now() - telemetry.receivedAt),
        simState: simTelemetry.state,
        simActiveCount: simTelemetry.active.length,
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDiagnosticsBusy(false);
    }
  };

  /* ------------------------------------------------------------ view model */

  // ONE model for the send status. Precedence is explicit and total, so message
  // evidence (carrier truth) can never be overwritten by the command lifecycle:
  // "Delivered bubble + Queued footer" is unrepresentable by construction.
  const resolvedSendStatus = resolveSendStatus({ evidenceStatus, commandStatus });
  useEffect(() => {
    const divergence = detectSendDivergence({ evidenceStatus, commandStatus });
    if (!divergence) return;
    const key = `${divergence.evidenceState}:${divergence.commandState ?? "none"}`;
    if (sendDivergenceSeen.current === key) return;
    sendDivergenceSeen.current = key;
    // Never downgrade true delivery evidence; record it instead so the command
    // ACK path can be investigated separately. Ids are hashed, never raw.
    console.warn(divergence.code, {
      clientMessageIdHash: diagnosticHash(sendEvidence.current?.clientMessageId),
      commandState: divergence.commandState,
      evidenceState: divergence.evidenceState,
      commandStatus: divergence.commandStatus,
    });
  }, [evidenceStatus, commandStatus]);

  const connection: ConnectionState = !online
    ? "offline"
    : version === "unreachable"
      ? "unreachable"
      : version
        ? "connected"
        : "checking";
  const connectionDetail = `GMweb API ${version || "checking"} · browser ${online ? "online" : "offline"}`;

  const threadItems = useMemo<ThreadItem[]>(() => {
    const items: ThreadItem[] = messages.map(item => ({
      key: item.payload.messageId || item.event.eventId,
      direction: item.payload.direction,
      body: item.payload.body,
      dateMs: item.payload.dateMs,
      status: item.payload.status,
      clientMessageId: item.payload.clientMessageId ?? null,
    }));
    if (pendingMessage && pendingMessage.recipient === selectedRecipient) {
      items.push({
        key: `pending-${pendingMessage.clientMessageId}`,
        direction: "out",
        body: pendingMessage.body,
        dateMs: pendingMessage.at,
        pending: true,
        failure: pendingMessage.failure ?? null,
        progress: resolvedSendStatus.text,
        clientMessageId: pendingMessage.clientMessageId,
      });
    }
    return items;
  }, [messages, pendingMessage, selectedRecipient, resolvedSendStatus.text]);

  const threadRows = useMemo(() => withDaySeparators(threadItems), [threadItems]);

  const lastOutgoing = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].payload.direction === "out") {
        return { status: messages[index].payload.status, at: messages[index].payload.dateMs };
      }
    }
    return { status: null, at: null };
  }, [messages]);

  const payloadState = events.some(event => event.decryption?.state === "decrypted")
    ? "E2EE locally decrypted"
    : events.length
      ? "See payload diagnostics"
      : "No payloads received";

  // Presence comes from the SERVER's view of authenticated phone activity.
  // Both the normal UI and the refresh flow use this ONE helper so there is
  // never a second liveness algorithm to drift out of sync.
  // Capability, not a version guess: a phone that cannot execute SET_CONVERSATION_PREFERRED_SIM must
  // not be shown a control for it.
  const canSetPreferredSim = supportsPreferredSim(deviceStatus, telemetry);
  const phonePresence = authoritativePhonePresence(deviceStatus, telemetry);
  const telemetryFreshness = authoritativeTelemetryFreshness(deviceStatus, telemetry);
  const phoneLastActivityAt = deviceStatus
    ? deviceStatus.phone.lastActivityAt
    : telemetry?.receivedAt ?? null;
  const simTelemetry = describeSimTelemetry(telemetry, Date.now(), phonePresence, telemetryFreshness);

  // ONE deterministic send-readiness model owns composer gating (replaces the
  // legacy simHelp() string, which blocked every send on stale telemetry).
  const readiness = deriveSendReadiness({
    draft, hasRecipient: Boolean(selectedRecipient), recipientAddress: selectedRecipient,
    canSend: capabilities.includes("SEND_MESSAGES"),
    // ONE decision: readiness consumes the CANONICAL routing result rather than
    // the raw global composer key, so the banner, the disabled Send button and
    // the encrypted payload can never disagree about which line is in play.
    selectedSimKey: canonicalSimKey,
    simRoutingBlocked: simRouting.blocked,
    // An EXISTING conversation we can see history for must not be submitted
    // without a verified thread identity: Android's chooseSim() bypasses the
    // sticky preferred-SIM check when threadId <= 0. A genuinely new message has
    // no thread yet and stays unaffected.
    threadIdentityMissing: Boolean(selected) && messages.length > 0 && selectedAndroidThreadId === null,
    sending, phonePresence, telemetryFreshness, sim: simTelemetry,
  });
  const sendBlockedNow = sendBlocked(readiness);
  const simInstructions = sendReadinessNotice(readiness);
  // Informational only; never gates PHONE_DEFAULT sending.
  const freshnessNotice = readiness.state === "READY_DEFAULT"
    ? defaultModeFreshnessNotice(telemetryFreshness,
      displayResolvedSim ? `${displayResolvedSim.displayName} · ${displayResolvedSim.carrierName}` : null)
    : null;

  const conversationsLoading = conversationPage.length === 0 && bootstrapState === "BOOTSTRAPPING_SYNC";
  const emptyInboxMessage = conversations.length === 0 ? "No conversations yet" : "No matching conversations";
  const mobileView = selected || composeOpen || composeRecipient ? "thread" : "list";
  // §6/§40: the bottom navigation is only dropped on a TRUE phone-sized
  // viewport, where the full-screen thread genuinely needs the room. On a
  // tablet the list and thread are side by side and navigation stays.
  const hideBottomNav = !isWideViewport && tab === "inbox" && mobileView === "thread";
  const destination = DESTINATION_TITLES[tab];
  const linkedOnlineCount = linkedBrowsers.filter(row => row.onlineNow).length;

  const navigate = (key: TabKey) => setTab(key);

  if (authed === null) {
    return (
      <div className="pairing-shell">
        <Card className="pairing-card">
          <Card.Content className="flex flex-col items-center gap-5 p-6 sm:p-8">
            <div className="pairing-brand">
              <span className="pairing-brand__mark" aria-hidden="true">M</span>
              <div>
                <h1 className="view-title" style={{ fontSize: 18 }}>GMweb Messages</h1>
              </div>
            </div>
            {linkUnreachable ? (
              <Alert status="warning">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>Server unreachable</Alert.Title>
                  <Alert.Description>
                    The link status could not be checked. This does not unlink this browser. Retrying automatically…
                  </Alert.Description>
                </Alert.Content>
              </Alert>
            ) : (
              <p className="text-sm text-muted" role="status">Checking this browser&apos;s link…</p>
            )}
          </Card.Content>
        </Card>
      </div>
    );
  }

  if (authed === false) {
    return (
      <PairingScreen
        apiVersion={version || "checking"}
        pwaVersion={PWA_BUILD_VERSION}
        scriptFile={scriptFile}
        onLinked={async (link) => {
          if (!link) throw new Error("Pairing approval context is missing");
          setBootstrapState("CREATING_LINKED_SESSION");
          await completeLinkedSession(link.pairingSessionId, link.pollSecret, link.deviceId, link.certificate, link.origin);
          const probe = await fetch("/api/v1/linked-session", { credentials: "include" });
          const session = await probe.json().catch(() => ({}));
          if (!probe.ok || session.authenticated !== true) throw new Error("Linked session cookie was not established");
          setCapabilities(session.capabilities || []);
          setBrowserDeviceId(session.deviceId || null);
          setAuthed(true);
        }}
        onRecoveryLinked={async () => {
          const probe = await fetch("/api/v1/linked-session", { credentials: "include" });
          const session = await probe.json().catch(() => ({}));
          if (!probe.ok || session.authenticated !== true) throw new Error("Restricted PWA session cookie was not established");
          setCapabilities(session.capabilities || []);
          setBrowserDeviceId(session.deviceId || null);
          setAuthed(true);
        }}
      />
    );
  }

  /* --------------------------------------------------------------- actions */

  const openConversation = (conversation: ConversationProjection) => {
    setComposeOpen(false);
    setComposeRecipient("");
    setSelected(conversation.aggregateId);
    setSelectedConversationCache(conversation);
  };

  const openComposer = () => {
    setComposeOpen(true);
    setSelected(null);
    setComposeRecipient("");
    setRecipientSearch("");
  };

  const leaveThread = () => {
    setSelected(null);
    setComposeRecipient("");
    setComposeOpen(false);
  };

  const syncAlerts = (
    <SyncAlerts syncStatus={syncStatus} error={error} busy={busy} onRetry={() => void pull()} />
  );

  const composer = (
    <MessageComposer
      draft={draft}
      onDraft={setDraft}
      sims={activeSims}
      selected={displayResolvedSim}
      onSim={chooseSim}
      notice={simInstructions}
      freshnessNotice={freshnessNotice?.message ?? null}
      simListHistorical={simListIsHistorical(telemetryFreshness)}
      retry={() => void refreshSims()}
      refreshNotice={simRefreshCopy(simRefresh)}
      refreshing={simRefreshInFlight(simRefresh)}
      send={() => void send()}
      sending={sending}
      canSend={capabilities.includes("SEND_MESSAGES")}
      status={resolvedSendStatus.text}
      useDefault={selectedSimKey === null}
    />
  );

  const threadNotices = (
    <>
      {capabilities.includes("MARK_READ") && selectedConversation ? (
        <div className="read-status-row" role="status">
          <span className={`read-status-row__label read-status-row__label--${readSyncTone(readSync)}`}>
            {readSyncLabel(readSync) ?? "Read"}
          </span>
          {readSyncRetryable(readSync) ? (
            <Button
              size="sm"
              variant="ghost"
              onPress={() => {
                readInFlight.current.delete(
                  readStateKey(selectedConversation.aggregateId, selectedConversation.lastSequence),
                );
                setReadRetry(value => value + 1);
              }}
            >
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      {history.error ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Could not load older messages</Alert.Title>
            <Alert.Description>{historyErrorMessage(history.error)}</Alert.Description>
          </Alert.Content>
          <Button
            size="sm"
            variant="ghost"
            isDisabled={!canLoadOlder(history, threadState)}
            onPress={() => void loadOlderThread()}
          >
            Retry
          </Button>
        </Alert>
      ) : null}
    </>
  );

  /* ---------------------------------------------------------------- views */

  const inboxView = (
    <div
      className={`messaging-layout${selectedConversation ? "" : " messaging-layout--no-details"}`}
      data-mobile-view={mobileView}
    >
      <ConversationPane
        conversations={filteredConversations}
        totalConversations={conversations.length}
        selectedId={selected}
        onSelect={openConversation}
        search={search}
        onSearch={setSearch}
        searchInputRef={conversationSearchRef}
        filter={conversationFilter}
        onFilter={setConversationFilter}
        unreadTotal={unreadTotal}
        loading={conversationsLoading}
        emptyMessage={emptyInboxMessage}
        hasMore={conversationHasMore}
        loadingMore={loadingOlder}
        onLoadMore={() => void loadOlderConversations()}
        onCompose={openComposer}
      />

      {composeOpen ? (
        <NewMessageView
          recipientSearch={recipientSearch}
          onRecipientSearch={setRecipientSearch}
          matches={recipientMatches}
          contactsAvailable={contacts.length > 0}
          contactsAccessMissing={!capabilities.includes("CONTACTS_READ")}
          onPickRecipient={selectRecipient}
          onBack={leaveThread}
        />
      ) : selectedConversation ? (
        <ThreadPane
          scrollRef={messageScrollRef}
          rows={threadRows}
          threadId={selected}
          state={threadState}
          error={threadError}
          onRetryThread={() => setThreadReload(value => value + 1)}
          header={
            <ThreadHeader
              title={selectedConversation.title}
              subtitle={[
                selectedConversation.subtitle,
                `Synced from Android · ${selectedConversation.aggregateId.slice(0, 8)}…`,
              ]
                .filter(Boolean)
                .join(" · ")}
              phone={selectedConversation.subtitle ?? selectedConversation.title}
              onBack={leaveThread}
              onDetails={() => setShowDetails(true)}
            />
          }
          notices={threadNotices}
          composer={composer}
          hasMore={showLoadOlder(history, threadState)}
          loadingOlder={history.loading}
          historyFailed={Boolean(history.error)}
          onLoadOlder={() => void loadOlderThread()}
          onOpenStatus={(item) => {
            setDeliveryItem(item);
            setDeliveryOpen(true);
          }}
        />
      ) : (
        <section className="thread-pane" aria-label="Conversation">
          <ThreadHeader
            title={composeRecipient ? contactNames.get(phoneKey(composeRecipient)) || composeRecipient : "New message"}
            subtitle={composeRecipient || "Choose a conversation or contact."}
            onBack={leaveThread}
          />
          <div className="thread-scroll scroll-region">
            <ThreadPlaceholder composeRecipient={composeRecipient} />
          </div>
          {composeRecipient ? composer : null}
        </section>
      )}

      {selectedConversation ? (
        <aside className="details-pane" aria-label="Conversation details">
          <div className="details-pane__head">
            <span className="details-section__label">Conversation details</span>
          </div>
          <ConversationDetails
            conversation={selectedConversation}
            capabilities={capabilities}
            syncStatus={syncStatus}
            telemetry={telemetry}
            lastOutgoingStatus={lastOutgoing.status}
            lastOutgoingAt={lastOutgoing.at}
          />
        </aside>
      ) : null}
    </div>
  );

  return (
    <AppShell
      sidebar={<AppSidebar active={tab} unreadTotal={unreadTotal} onNavigate={navigate} />}
      topbar={
        <AppTopbar
          title={destination.title}
          subtitle={destination.subtitle}
          connection={connection}
          connectionDetail={connectionDetail}
          phonePresence={phonePresence}
          // Last AUTHENTICATED ACTIVITY, not last telemetry: a stalled
          // telemetry channel must not read as "phone gone".
          phoneReceivedAt={phoneLastActivityAt}
          phoneModel={
            telemetry?.device
              ? `${telemetry.device.manufacturer ?? ""} ${telemetry.device.model ?? ""}`.trim() || null
              : null
          }
          syncStatus={syncStatus}
          syncBusy={busy}
          onSync={() => void pull()}
          linkedOnlineCount={linkedOnlineCount}
          onOpenLinkedBrowsers={() => setShowLinkedBrowsers(true)}
          onOpenSettings={() => setTab("settings")}
          onSignOut={() => void signOut()}
          signingOut={signingOut}
        />
      }
      alerts={syncAlerts}
      bottomNav={
        hideBottomNav ? undefined : (
          <MobileBottomNav active={tab} unreadTotal={unreadTotal} onNavigate={navigate} />
        )
      }
    >
      {tab === "inbox" ? inboxView : null}

      {tab === "contacts" ? (
        <ContactsView
          contacts={filteredContacts}
          total={contacts.length}
          search={contactSearch}
          onSearch={setContactSearch}
          visibleCount={visibleContactCount}
          onShowMore={() => setVisibleContactCount(count => Math.min(count + 100, filteredContacts.length))}
          busy={contactsBusy}
          progress={contactsProgress}
          checkedAt={contactsCheckedAt}
          error={contactsError}
          onRefresh={() => void refreshContacts()}
          canReadContacts={capabilities.includes("CONTACTS_READ")}
          onPick={selectRecipient}
        />
      ) : null}

      {tab === "connection" ? (
        <DeviceView
          apiVersion={version || "checking"}
          pwaVersion={PWA_BUILD_VERSION}
          scriptFile={scriptFile}
          cursor={cursor}
          appliedEvents={applied}
          latestSequence={events[0]?.sequence ?? 0}
          trust={trust}
          telemetry={telemetry}
          syncStatus={syncStatus}
          bootstrapState={bootstrapState}
          error={error}
          payloadState={payloadState}
          phonePresence={phonePresence}
          phoneLastActivityAt={phoneLastActivityAt}
          lastActivitySource={deviceStatus?.phone.lastActivitySource ?? null}
          runtimeAppVersion={deviceStatus?.runtime.appVersionName ?? null}
          runtimeAppVersionCode={deviceStatus?.runtime.appVersionCode ?? null}
          runtimeReceivedAt={deviceStatus?.runtime.receivedAt ?? null}
          simView={simTelemetry}
        />
      ) : null}

      {tab === "security" ? (
        <SecurityView
          decrypted={threadEvents.filter(event => event.decryption?.state === "decrypted").length}
          locked={threadEvents.filter(event => event.decryption?.state === "locked").length}
          invalid={threadEvents.filter(event => event.decryption?.state === "invalid").length}
          trust={trust}
          keyState={syncStatus.keyState}
          keyError={syncStatus.keyError}
          browserIdentity={webDiagnostics ? webDiagnostics.crypto.browserIdentity : null}
          verifiedPrimary={webDiagnostics ? webDiagnostics.crypto.verifiedPrimary : null}
        />
      ) : null}

      {tab === "debug" ? (
        <DiagnosticsView
          report={webDiagnostics}
          busy={diagnosticsBusy}
          syncBusy={busy}
          onRun={() => void runDiagnostics()}
          onRetrySync={() => void pull()}
        />
      ) : null}

      {tab === "settings" ? (
        <SettingsView
          apiVersion={version || "checking"}
          pwaVersion={PWA_BUILD_VERSION}
          scriptFile={scriptFile}
          buildRevision={webDiagnostics?.session.buildRevision ?? null}
          linkedOnlineCount={linkedOnlineCount}
          linkedTotal={linkedBrowsers.length}
          onOpenLinkedBrowsers={() => setShowLinkedBrowsers(true)}
          onOpenDiagnostics={() => setTab("debug")}
          onSignOut={() => void signOut()}
          signingOut={signingOut}
        />
      ) : null}

      <LinkedBrowsersDrawer
        isOpen={showLinkedBrowsers}
        onOpenChange={setShowLinkedBrowsers}
        sessions={linkedBrowsers}
        browserDeviceId={browserDeviceId}
        signingOut={signingOut}
        onUnlink={() => void signOut()}
      />

      <DeliveryDetailsDrawer
        isOpen={deliveryOpen}
        onOpenChange={setDeliveryOpen}
        item={deliveryItem}
        messageId={deliveryItem?.key}
      />

      <ConversationDetailsDrawer
        isOpen={showDetails}
        onOpenChange={setShowDetails}
        conversation={selectedConversation}
        capabilities={capabilities}
        syncStatus={syncStatus}
        telemetry={telemetry}
        lastOutgoingStatus={lastOutgoing.status}
        lastOutgoingAt={lastOutgoing.at}
        canSetPreferredSim={canSetPreferredSim}
      />
    </AppShell>
  );
}
